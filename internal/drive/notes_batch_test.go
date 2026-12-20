package drive_test

import (
	"net/http"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const notesBatchPath = notesBasePath + "/batch"

func postNotesBatch(t *testing.T, f driveFixture, ids ...string) (*http.Response, drive.NoteBatch) {
	t.Helper()
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBatchPath,
		map[string]any{"item_ids": ids}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	return resp, apiclient.Decode[drive.NoteBatch](t, raw)
}

func latestSeqHeader(t *testing.T, resp *http.Response) int64 {
	t.Helper()
	seq, err := strconv.ParseInt(resp.Header.Get("X-Outpost-Latest-Seq"), 10, 64)
	if err != nil {
		t.Fatalf("X-Outpost-Latest-Seq = %q: %v", resp.Header.Get("X-Outpost-Latest-Seq"), err)
	}
	return seq
}

func batchItemIDs(batch drive.NoteBatch) []string {
	ids := make([]string, 0, len(batch.Items))
	for _, item := range batch.Items {
		ids = append(ids, item.ID)
	}
	return ids
}

func TestNotesBatchReturnsFullNotesMissingIDsAndLatestSeq(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	defaultNoteFolder(t, f.TI, f.AliceCookie)
	alphaContent := "---\ntitle: Launch Plan\ntags: [work]\n---\n# Overview\n\nShip it #project/launch\n\n## Details\n\nMore.\n"
	alpha := createNoteHTTP(t, f, map[string]any{"name": "Alpha.md", "content": alphaContent}, nil)
	bravo := createNoteHTTP(t, f, map[string]any{"name": "Bravo.md", "content": "plain bravo"}, nil)
	text := seedDownloadFile(t, f, "notes.txt", "not markdown")
	unknown, err := id.New(id.PrefixItem)
	if err != nil {
		t.Fatal(err)
	}
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+alpha.ID+"/pin",
		map[string]bool{"pinned": true}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")

	listResp, listRaw := driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath)
	apiclient.AssertStatus(t, listResp, listRaw, http.StatusOK, "")
	listSeq := latestSeqHeader(t, listResp)
	if listSeq <= 0 {
		t.Fatalf("GET /notes X-Outpost-Latest-Seq = %d, want a recorded change", listSeq)
	}

	resp, batch := postNotesBatch(t, f, alpha.ID, unknown, text.ID, bravo.ID, alpha.ID)
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("Cache-Control = %q", got)
	}
	if seq := latestSeqHeader(t, resp); seq != listSeq {
		t.Fatalf("batch X-Outpost-Latest-Seq = %d, want %d (no changes since the listing)", seq, listSeq)
	}
	if got := batchItemIDs(batch); !slices.Equal(got, []string{alpha.ID, bravo.ID}) {
		t.Fatalf("batch items = %v, want [alpha bravo] once each in request order", got)
	}
	if !slices.Equal(batch.MissingIDs, []string{unknown, text.ID}) || len(batch.TruncatedIDs) != 0 {
		t.Fatalf("missing=%v truncated=%v, want missing [unknown text] and nothing truncated", batch.MissingIDs, batch.TruncatedIDs)
	}

	first := batch.Items[0]
	if first.Content != alphaContent || first.ETag != alpha.ETag || first.Name != "Alpha.md" || first.Path != alpha.Path || !first.InNoteFolder {
		t.Fatalf("alpha document = %+v, want the created note's bytes, ETag and path", first.NoteDocument)
	}
	if !first.Pinned || first.Title != "Launch Plan" {
		t.Fatalf("alpha pinned=%v title=%q, want pinned with the YAML title", first.Pinned, first.Title)
	}
	if !slices.Contains(first.Tags, "work") || !slices.Contains(first.Tags, "project/launch") {
		t.Fatalf("alpha tags = %v, want YAML and inline tags", first.Tags)
	}
	wantHeadings := []notemeta.Heading{{Text: "Overview", Level: 1, Line: 5}, {Text: "Details", Level: 2, Line: 9}}
	if !slices.Equal(first.Headings, wantHeadings) {
		t.Fatalf("alpha headings = %+v, want %+v", first.Headings, wantHeadings)
	}

	second := batch.Items[1]
	if second.Content != "plain bravo" || second.Pinned || second.Title != "Bravo" || second.Tags == nil || len(second.Tags) != 0 || second.Headings == nil || len(second.Headings) != 0 {
		t.Fatalf("bravo = %+v, want unpinned with filename title and empty non-null tags and headings", second)
	}

	// The batch returns the same document the single-note read does.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+bravo.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	// The item-level title shadows the document's, so restore it to compare.
	batchDoc := second.NoteDocument
	batchDoc.Title = second.Title
	if single := apiclient.Decode[drive.NoteDocument](t, raw); single != batchDoc {
		t.Fatalf("batch document %+v differs from GET %+v", batchDoc, single)
	}

	// A pinned note moved out of the Notes tree is a standalone Markdown file
	// and no longer pinned; a trashed note is missing.
	moved := createNoteHTTP(t, f, map[string]any{"name": "Moved.md", "content": "moved out"}, nil)
	trashed := createNoteHTTP(t, f, map[string]any{"name": "Trashed.md", "content": "trashed"}, nil)
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+moved.ID+"/pin",
		map[string]bool{"pinned": true}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	driveTransfer(t, f, "", "move", []string{moved.ID})
	trashDriveSelection(t, f, trashed.ID)
	_, batch = postNotesBatch(t, f, moved.ID, trashed.ID)
	if len(batch.Items) != 1 || batch.Items[0].ID != moved.ID || batch.Items[0].InNoteFolder || batch.Items[0].Pinned {
		t.Fatalf("moved-out note = %+v, want one standalone unpinned item", batch.Items)
	}
	if !slices.Equal(batch.MissingIDs, []string{trashed.ID}) {
		t.Fatalf("missing = %v, want the trashed note", batch.MissingIDs)
	}

	for name, ids := range map[string][]string{"empty": {}, "null": nil, "over 100": slices.Repeat([]string{alpha.ID}, drive.MaxNoteBatchItems+1)} {
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBatchPath,
			map[string]any{"item_ids": ids}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		// Request validation rejects these before the service sees them.
		if resp.StatusCode != http.StatusUnprocessableEntity || strings.Contains(string(raw), "invalid_selection") {
			t.Fatalf("%s item_ids: status %d, want a 422 validation error: %s", name, resp.StatusCode, raw)
		}
	}
}

func TestNotesBatchByteBudgetAlwaysReturnsFirstNoteWhole(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	folder := defaultNoteFolder(t, f.TI, f.AliceCookie)
	storage := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	contents := map[string]string{
		"Nine.md":      strings.Repeat("n", 9<<20),                // over the 8 MiB budget, under the 10 MiB note limit
		"FiveA.md":     strings.Repeat("a", 5<<20),                // two of these pass the budget together
		"FiveB.md":     strings.Repeat("b", 5<<20),                //
		"Small.md":     "small",                                   //
		"Oversized.md": strings.Repeat("o", drive.MaxNoteBytes+1), // never readable through Notes
	}
	for name, content := range contents {
		apiclient.WriteFixtureFile(t, filepath.Join(storage, folder.Path, name), []byte(content))
	}
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatalf("ScanExisting: %v", err)
	}
	resp, raw := driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+"?limit=200")
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	ids := map[string]string{}
	for _, note := range apiclient.Decode[drive.NoteList](t, raw).Items {
		ids[note.Name] = note.ID
	}
	for name := range contents {
		if ids[name] == "" {
			t.Fatalf("note %s was not indexed: %v", name, ids)
		}
	}
	unknown, err := id.New(id.PrefixItem)
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name                      string
		request                   []string
		items, missing, truncated []string
	}{
		{"first note above the budget is whole", []string{"Nine.md", "Small.md"}, []string{"Nine.md"}, nil, []string{"Small.md"}},
		{"a later note that passes the budget waits", []string{"Small.md", "Nine.md"}, []string{"Small.md"}, nil, []string{"Nine.md"}},
		{"everything after the cutoff waits in order", []string{"FiveA.md", "FiveB.md", "Small.md"}, []string{"FiveA.md"}, nil, []string{"FiveB.md", "Small.md"}},
		{"a missing first ID still lets the next note through whole", []string{"unknown", "Nine.md", "Small.md"}, []string{"Nine.md"}, []string{"unknown"}, []string{"Small.md"}},
		{"a note over the 10 MiB limit is missing", []string{"Oversized.md", "Small.md"}, []string{"Small.md"}, []string{"Oversized.md"}, nil},
		{"a note over the 10 MiB limit does not hold back later notes", []string{"Small.md", "Oversized.md", "FiveA.md"}, []string{"Small.md", "FiveA.md"}, []string{"Oversized.md"}, nil},
	}
	resolve := func(names []string) []string {
		out := []string{}
		for _, name := range names {
			if name == "unknown" {
				out = append(out, unknown)
			} else {
				out = append(out, ids[name])
			}
		}
		return out
	}
	for _, tc := range cases {
		_, batch := postNotesBatch(t, f, resolve(tc.request)...)
		if got := batchItemIDs(batch); !slices.Equal(got, resolve(tc.items)) {
			t.Fatalf("%s: items %v, want %v", tc.name, got, tc.items)
		}
		if !slices.Equal(batch.MissingIDs, resolve(tc.missing)) || !slices.Equal(batch.TruncatedIDs, resolve(tc.truncated)) {
			t.Fatalf("%s: missing %v truncated %v, want %v and %v", tc.name, batch.MissingIDs, batch.TruncatedIDs, tc.missing, tc.truncated)
		}
		for _, item := range batch.Items {
			if want := contents[item.Name]; item.Content != want {
				t.Fatalf("%s: %s returned %d bytes, want all %d", tc.name, item.Name, len(item.Content), len(want))
			}
		}
	}
}

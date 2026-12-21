package drive_test

import (
	"cmp"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestNotesRecentViewStrictRecencyAcrossPagesWithManyPinnedNotes(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	subfolder := driveCreateFolder(t, f, root.ID, "Projects", nil)
	storage := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)

	type seededNote struct {
		id         string
		title      string
		relPath    string
		modifiedAt time.Time
		pinned     bool
	}

	base := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	var seeded []seededNote

	createSeed := func(parentID, name string, mtime time.Time, pinned bool) seededNote {
		t.Helper()
		payload := map[string]any{"name": name, "content": "# " + strings.TrimSuffix(name, ".md") + "\n"}
		if parentID != "" {
			payload["parent_id"] = parentID
		}
		doc := createNoteHTTP(t, f, payload, nil)
		if pinned {
			resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+doc.ID+"/pin",
				map[string]bool{"pinned": true}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
			apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
		}
		n := seededNote{
			id:         doc.ID,
			title:      doc.Title,
			relPath:    doc.Path,
			modifiedAt: mtime,
			pinned:     pinned,
		}
		seeded = append(seeded, n)
		return n
	}

	// Create 28 pinned notes (>25) spanning distinct mtimes.
	for i := 1; i <= 28; i++ {
		parentID := ""
		if i%3 == 0 {
			parentID = subfolder.ID
		}
		createSeed(parentID, fmt.Sprintf("Pinned %02d.md", i), base.Add(time.Duration(i)*time.Minute), true)
	}

	// Unpinned notes newer than every pinned note.
	newestUnpinned := createSeed("", "Newest Unpinned.md", base.Add(100*time.Minute), false)
	secondNewestUnpinned := createSeed(subfolder.ID, "Second Newest Unpinned.md", base.Add(90*time.Minute), false)

	// Unpinned note interleaved in the middle of pinned notes.
	createSeed("", "Middle Unpinned.md", base.Add(15*time.Minute+30*time.Second), false)

	// Exact modified_ns tie between an unpinned note ("AlphaTie") and a pinned note ("BetaTie"):
	// pin state must NOT boost BetaTie ahead of AlphaTie; sort_name ASC must put AlphaTie first.
	tieTime := base.Add(20*time.Minute + 30*time.Second)
	createSeed("", "BetaTie.md", tieTime, true)
	createSeed("", "AlphaTie.md", tieTime, false)

	// Exact modified_ns AND exact title tie across two folders:
	// first-created (smaller UUIDv7 ID) is unpinned, second-created (larger UUIDv7 ID) is pinned;
	// pin state must NOT boost the pinned copy ahead of the smaller-ID unpinned copy.
	sameNameTie := base.Add(10*time.Minute + 30*time.Second)
	createSeed("", "SameTitle.md", sameNameTie, false)
	createSeed(subfolder.ID, "SameTitle.md", sameNameTie, true)

	// Apply deterministic mtimes on disk and rescan once.
	for _, n := range seeded {
		full := filepath.Join(storage, filepath.FromSlash(n.relPath))
		if err := os.Chtimes(full, n.modifiedAt, n.modifiedAt); err != nil {
			t.Fatalf("chtimes %s: %v", n.relPath, err)
		}
	}
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatalf("ScanExisting: %v", err)
	}

	// Confirm default view (and explicit view=all) still floats all 30 pinned notes
	// ahead of even the newest unpinned note when limit=25.
	for _, q := range []string{"?limit=25", "?view=all&limit=25"} {
		resp, raw := driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+q)
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		page := apiclient.Decode[drive.NoteList](t, raw)
		if len(page.Items) != 25 || !page.HasMore {
			t.Fatalf("default view %s expected 25 pinned notes with has_more=true, got len=%d has_more=%v", q, len(page.Items), page.HasMore)
		}
		for _, item := range page.Items {
			if !item.Pinned || item.ID == newestUnpinned.id {
				t.Fatalf("default view %s failed to float pinned notes first: got %+v", q, item)
			}
		}
	}

	// Independent expected order for view=recent: modified_at DESC, lower(title) ASC, id ASC.
	expected := slices.Clone(seeded)
	slices.SortFunc(expected, func(a, b seededNote) int {
		if c := cmp.Compare(b.modifiedAt.UnixNano(), a.modifiedAt.UnixNano()); c != 0 {
			return c
		}
		if c := cmp.Compare(strings.ToLower(a.title), strings.ToLower(b.title)); c != 0 {
			return c
		}
		return cmp.Compare(a.id, b.id)
	})
	wantIDs := make([]string, len(expected))
	wantPinned := make(map[string]bool, len(expected))
	for i, n := range expected {
		wantIDs[i] = n.id
		wantPinned[n.id] = n.pinned
	}

	// Paginate across multiple page sizes (10 and 7) so boundaries cut across pinned runs and tied timestamps.
	for _, limit := range []int{10, 7} {
		var got []drive.ListedNote
		cursor := ""
		pages := 0
		for {
			query := url.Values{"view": {"recent"}, "limit": {fmt.Sprintf("%d", limit)}}
			if cursor != "" {
				query.Set("cursor", cursor)
			}
			resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?"+query.Encode(), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
			if resp.Header.Get("Cache-Control") != "private, no-store" || resp.Header.Get("X-Outpost-Latest-Seq") == "" {
				t.Fatalf("view=recent missing expected headers: %v", resp.Header)
			}
			page := apiclient.Decode[drive.NoteList](t, raw)
			pages++
			got = append(got, page.Items...)
			if len(got) > len(seeded) {
				t.Fatalf("limit=%d paginated more items than exist: got %d > %d", limit, len(got), len(seeded))
			}
			if !page.HasMore {
				if page.NextCursor != nil {
					t.Fatalf("limit=%d returned next_cursor when has_more=false: %v", limit, *page.NextCursor)
				}
				break
			}
			if page.NextCursor == nil || *page.NextCursor == "" {
				t.Fatalf("limit=%d returned has_more=true without next_cursor", limit)
			}
			cursor = *page.NextCursor
		}

		if pages < 4 {
			t.Fatalf("limit=%d expected at least 4 pages for %d notes, got %d", limit, len(seeded), pages)
		}
		gotIDs := make([]string, len(got))
		for i, item := range got {
			gotIDs[i] = item.ID
			if item.Pinned != wantPinned[item.ID] {
				t.Fatalf("limit=%d note %s (%s) pinned=%v, want %v", limit, item.ID, item.Title, item.Pinned, wantPinned[item.ID])
			}
		}
		if !slices.Equal(gotIDs, wantIDs) {
			t.Fatalf("view=recent limit=%d order mismatch:\n got: %v\nwant: %v", limit, gotIDs, wantIDs)
		}
		if got[0].ID != newestUnpinned.id || got[1].ID != secondNewestUnpinned.id {
			t.Fatalf("view=recent limit=%d did not place newest unpinned notes first: got[0]=%s got[1]=%s", limit, got[0].ID, got[1].ID)
		}
	}
}

func TestNotesRecentViewExclusionsAndPreview(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	subfolder := driveCreateFolder(t, f, root.ID, "Journal", nil)
	outside := driveCreateFolder(t, f, "", "Outside", nil)
	storage := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)

	older := createNoteHTTP(t, f, map[string]any{
		"name":    "Older.md",
		"content": "# Older\n\nOlder preview line.\n",
	}, nil)
	newer := createNoteHTTP(t, f, map[string]any{
		"name":      "Newer.md",
		"parent_id": subfolder.ID,
		"content":   "# Newer\n\nNewer preview line.\n",
	}, nil)
	trashed := createNoteHTTP(t, f, map[string]any{
		"name":    "Trashed.md",
		"content": "# Trashed\n",
	}, nil)
	movedOut := createNoteHTTP(t, f, map[string]any{
		"name":    "MovedOut.md",
		"content": "# MovedOut\n",
	}, nil)

	// Pin older note to verify pin does not beat newer unpinned note in recent view.
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+older.ID+"/pin",
		map[string]bool{"pinned": true}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")

	// Trash one note and move another outside registered Note Folders.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath,
		trashSelection(trashed.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	driveTransfer(t, f, outside.ID, "move", []string{movedOut.ID})

	// Seed hidden note, hidden folder note, and non-markdown file inside Notes/.
	apiclient.WriteFixtureFile(t, filepath.Join(storage, "Notes", ".hidden.md"), []byte("# Hidden\n"))
	apiclient.WriteFixtureFile(t, filepath.Join(storage, "Notes", ".secret", "Inside.md"), []byte("# Secret\n"))
	apiclient.WriteFixtureFile(t, filepath.Join(storage, "Notes", "Plain.txt"), []byte("plain"))

	base := time.Date(2026, 7, 1, 9, 0, 0, 0, time.UTC)
	for relPath, mtime := range map[string]time.Time{
		older.Path: base.Add(1 * time.Hour),
		newer.Path: base.Add(2 * time.Hour),
	} {
		if err := os.Chtimes(filepath.Join(storage, filepath.FromSlash(relPath)), mtime, mtime); err != nil {
			t.Fatalf("chtimes %s: %v", relPath, err)
		}
	}
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatalf("ScanExisting: %v", err)
	}

	resp, raw = driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+"?view=recent&preview=true")
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	list := apiclient.Decode[drive.NoteList](t, raw)
	if len(list.Items) != 2 {
		t.Fatalf("view=recent returned %d items, want 2: %+v", len(list.Items), list.Items)
	}
	if list.Items[0].ID != newer.ID || list.Items[0].Pinned || !strings.Contains(list.Items[0].PreviewMarkdown, "Newer preview line.") {
		t.Fatalf("unexpected first recent item: %+v", list.Items[0])
	}
	if list.Items[1].ID != older.ID || !list.Items[1].Pinned || !strings.Contains(list.Items[1].PreviewMarkdown, "Older preview line.") {
		t.Fatalf("unexpected second recent item: %+v", list.Items[1])
	}
}

func TestNotesRecentViewValidationAndCursorScope(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	createNoteHTTP(t, f, map[string]any{"name": "First.md", "content": "# First\n#work\n"}, nil)
	createNoteHTTP(t, f, map[string]any{"name": "Second.md", "content": "# Second\n"}, nil)

	// Invalid combinations with view=recent return 422 invalid_note_view.
	for _, q := range []string{
		"?view=recent&parent_id=" + root.ID,
		"?view=recent&direct=true",
		"?view=recent&pinned=true",
		"?view=recent&tag=work",
		"?view=recent&sort=name",
		"?view=recent&sort=created",
	} {
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+q, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "invalid_note_view")
	}

	// Unknown view value is rejected by OpenAPI enum validation, and internal Go
	// callers receive distinct sentinel errors for unknown views vs. invalid filters.
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?view=bogus", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "")
	if _, err := f.TI.Instance.Drive().ListNotes(t.Context(), f.Alice.WorkspaceID, drive.NoteListOptions{View: "bogus"}); !errors.Is(err, drive.ErrUnknownNoteView) {
		t.Fatalf("ListNotes(View=bogus) err = %v, want ErrUnknownNoteView", err)
	}
	if _, err := f.TI.Instance.Drive().ListNotes(t.Context(), f.Alice.WorkspaceID, drive.NoteListOptions{View: "recent", Pinned: true}); !errors.Is(err, drive.ErrInvalidNoteView) {
		t.Fatalf("ListNotes(View=recent, Pinned=true) err = %v, want ErrInvalidNoteView", err)
	}

	// Cursor from view=recent cannot be reused on default/all view and vice versa.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?view=recent&limit=1", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	recentPage := apiclient.Decode[drive.NoteList](t, raw)
	if recentPage.NextCursor == nil {
		t.Fatalf("expected next_cursor from view=recent: %+v", recentPage)
	}

	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?limit=1&cursor="+url.QueryEscape(*recentPage.NextCursor), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "invalid_cursor")

	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?view=all&limit=1&cursor="+url.QueryEscape(*recentPage.NextCursor), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "invalid_cursor")

	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?limit=1", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	defaultPage := apiclient.Decode[drive.NoteList](t, raw)
	if defaultPage.NextCursor == nil {
		t.Fatalf("expected next_cursor from default view: %+v", defaultPage)
	}

	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?view=recent&limit=1&cursor="+url.QueryEscape(*defaultPage.NextCursor), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "invalid_cursor")
}

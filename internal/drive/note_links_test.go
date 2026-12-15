package drive_test

import (
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func TestNoteWikilinkResolution(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	local := defaultNoteFolder(t, f.TI, f.AliceCookie)
	other := driveCreateFolder(t, f, local.ID, "Other Notes", nil)
	projects := driveCreateFolder(t, f, local.ID, "Projects", nil)
	source := createNoteHTTP(t, f, map[string]any{"name": "Plan.md", "parent_id": projects.ID}, nil)
	near := createNoteHTTP(t, f, map[string]any{"name": "Café.md", "content": "---\naliases: [Coffee]\n---\n# First Steps\n"}, nil)
	far := createNoteHTTP(t, f, map[string]any{"name": "Café.md", "parent_id": other.ID}, nil)

	for _, tc := range []struct {
		target, status, id string
		line               int
	}{
		{"CAFE\u0301#first-steps|Start here", "ambiguous", "", 0},
		{"Coffee", "resolved", near.ID, 0},
		{"Other Notes/Café", "resolved", far.ID, 0},
		{"#Heading", "resolved", source.ID, 0},
		{"Future Note", "missing", "", 0},
		{"../../Outside", "missing", "", 0},
	} {
		t.Run(tc.target, func(t *testing.T) {
			query := url.Values{"target": {tc.target}}
			resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+source.ID+"/wikilink?"+query.Encode(), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
			got := apiclient.Decode[struct {
				Status    string              `json:"status"`
				Target    struct{ ID string } `json:"target"`
				Line      int                 `json:"heading_line"`
				Creatable bool                `json:"creatable"`
			}](t, raw)
			if got.Status != tc.status || got.Target.ID != tc.id || got.Line != tc.line || got.Creatable != (tc.target == "Future Note") {
				t.Fatalf("unexpected resolution: %+v", got)
			}
		})
	}
}

func TestNoteWikilinkSuggestionsAndCreate(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	notes := defaultNoteFolder(t, f.TI, f.AliceCookie)
	folder := driveCreateFolder(t, f, notes.ID, "Projects", nil)
	other := driveCreateFolder(t, f, notes.ID, "Other", nil)
	source := createNoteHTTP(t, f, map[string]any{"name": "Plan.md", "parent_id": folder.ID}, nil)
	first := createNoteHTTP(t, f, map[string]any{"name": "Leaf.md", "parent_id": folder.ID, "content": "---\naliases: [Green]\n---\n# Growth\n"}, nil)
	createNoteHTTP(t, f, map[string]any{"name": "Leaf.md", "parent_id": other.ID}, nil)

	type suggestion struct {
		Target string
		Label  string
	}
	for query, want := range map[string]suggestion{
		"Green":           {Target: "Projects/Leaf|Green", Label: "Green"},
		"Projects/Leaf#G": {Target: "Projects/Leaf#Growth", Label: "Growth"},
	} {
		values := url.Values{"q": {query}}
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+source.ID+"/wikilink-suggestions?"+values.Encode(), nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		got := apiclient.Decode[struct{ Items []suggestion }](t, raw)
		if len(got.Items) != 1 || got.Items[0] != want {
			t.Fatalf("suggestions for %q = %+v, want %+v", query, got.Items, want)
		}
	}

	create := func(target string, status int, code string) []byte {
		t.Helper()
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/"+source.ID+"/wikilink", map[string]string{"target": target}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, raw, status, code)
		return raw
	}
	create("Leaf", http.StatusConflict, "wikilink_unavailable")
	create("Green", http.StatusConflict, "wikilink_unavailable")
	create("Projects/Leaf", http.StatusConflict, "wikilink_unavailable")
	got := apiclient.Decode[struct{ ID, Path, Content string }](t, create("Future Note#Start|Next", http.StatusCreated, ""))
	if got.Path != "Notes/Projects/Future Note.md" || got.Content != "" || got.ID == first.ID {
		t.Fatalf("unexpected created Note: %+v", got)
	}
	create("Future Note", http.StatusConflict, "wikilink_unavailable")
}

func TestNoteRelatedLinks(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	notes := defaultNoteFolder(t, f.TI, f.AliceCookie)
	folder := driveCreateFolder(t, f, notes.ID, "Projects", nil)
	target := createNoteHTTP(t, f, map[string]any{"name": "Café.md", "content": "---\naliases: [Coffee]\n---\n# First Steps\n"}, nil)
	image := successfulUpload(t, f, notes.ID, "Photo.png", []byte("fixture"), nil)
	content := "\uFEFF---\r\naliases: ['[[Café]]']\r\n---\r\nIntro [[Coffee#First Steps|Start here]].\r\n![[Photo.png|180]]\r\n[Read](<../Caf%C3%A9.md#first-steps> \"a title\")\r\n`[[Café]]` and \\[[Café]]\r\n%% [[Café]] %%\r\n~~~md\r\n[[Café]]\r\n~~~\r\n![[Café#First Steps]]\r\n[[Absent]]"
	source := createNoteHTTP(t, f, map[string]any{"name": "Plan.md", "parent_id": folder.ID, "content": content}, nil)
	type ref struct {
		Note        struct{ ID string }
		Target      *struct{ ID string }
		Excerpt     string
		Line        int
		HeadingLine int `json:"heading_line"`
	}
	read := func(id string) struct{ Backlinks, Outgoing []ref } {
		t.Helper()
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+id+"/related", nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		return apiclient.Decode[struct{ Backlinks, Outgoing []ref }](t, raw)
	}
	out := read(source.ID).Outgoing
	if len(out) != 5 {
		t.Fatalf("outgoing = %+v", out)
	}
	for i, want := range []string{target.ID, image.ID, target.ID, target.ID, ""} {
		got := ""
		if out[i].Target != nil {
			got = out[i].Target.ID
		}
		if got != want {
			t.Errorf("outgoing[%d] = %q, want %q", i, got, want)
		}
	}
	back := read(target.ID).Backlinks
	if len(back) != 3 || back[0].Note.ID != source.ID || back[0].Excerpt != "Intro [[Coffee#First Steps|Start here]]." || back[0].Line != 4 || out[2].HeadingLine != 4 {
		t.Fatalf("backlinks = %+v, outgoing = %+v", back, out)
	}

	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+source.ID, map[string]string{"content": "Quiet now."}, f.AliceCookie, map[string]string{
		"Origin": f.TI.URL, "If-Match": source.ETag,
	})
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if got := read(target.ID).Backlinks; len(got) != 0 {
		t.Fatalf("edited-away references remain: %+v", got)
	}
}

func TestS3NoteLinksProjectOnCommit(t *testing.T) {
	t.Parallel()
	const bucket = "notes-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Notes/", nil, time.Time{})
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	vault := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")
	target := createNoteHTTP(t, f, map[string]any{"name": "Remote.md", "parent_id": vault.ID, "content": "# Heading"}, nil)
	source := createNoteHTTP(t, f, map[string]any{"name": "From.md", "parent_id": vault.ID, "content": "[[Remote#Heading]]"}, nil)
	getLinks := func() []drive.RelatedNoteLink {
		t.Helper()
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+source.ID+"/related", nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		return apiclient.Decode[drive.RelatedNoteLinks](t, raw).Outgoing
	}
	if got := getLinks(); len(got) != 1 || got[0].Target == nil || got[0].Target.ID != target.ID || got[0].HeadingLine != 1 {
		t.Fatalf("committed S3 links = %+v", got)
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = source.ETag
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+source.ID, map[string]string{"content": "[[Future]]"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if got := getLinks(); len(got) != 1 || got[0].Destination != "Future" || got[0].Target != nil {
		t.Fatalf("updated S3 links = %+v", got)
	}
}

func TestNoteLinksExternalRename(t *testing.T) {
	t.Parallel()
	f := apiclient.NewSingleUserFixture(t)
	target := createNoteHTTP(t, f, map[string]any{"name": "Notebook.md"}, nil)
	contents := "[[Notebook]]\n[Label][destination]\n\n[destination]: <Notebook.md> \"Title\"\n"
	source := createNoteHTTP(t, f, map[string]any{"name": "Links.md", "content": contents}, nil)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)

	read := func(id string) drive.RelatedNoteLinks {
		t.Helper()
		resp, raw := driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+"/"+id+"/related")
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		return apiclient.Decode[drive.RelatedNoteLinks](t, raw)
	}
	linked := read(target.ID).Backlinks
	if len(linked) != 2 || linked[0].Line != 1 || linked[1].Line != 2 || linked[0].Note.ID != source.ID {
		t.Fatalf("initial Note links = %+v", linked)
	}
	oldPath := filepath.Join(root, filepath.FromSlash(target.Path))
	if err := os.Rename(oldPath, filepath.Join(filepath.Dir(oldPath), "Moved.md")); err != nil {
		t.Fatal(err)
	}
	eventuallyDrive(t, "external rename changes link resolution", func() bool {
		out := read(source.ID).Outgoing
		return len(out) == 2 && out[0].Target == nil && out[1].Target == nil
	})
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, target.ID); got.Name != "Moved.md" {
		t.Fatalf("external move did not preserve identity: %+v", got)
	}
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, source.ID); got.Content != contents {
		t.Fatal("an external move rewrote the referring Markdown")
	}
}

func TestNoteLinkContentIsScopedForBearerReads(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	secret := createNoteHTTP(t, f, map[string]any{"name": "Private Target.md"}, nil)
	createNoteHTTP(t, f, map[string]any{"name": "Private Source.md", "content": "Private excerpt [[Private Target]]"}, nil)
	client := driveFixture{TI: f.TI, AliceCookie: f.BobCookie}
	source := createNoteHTTP(t, client, map[string]any{"name": "Own Source.md", "content": "[[Private Target]]"}, nil)
	status, tokens := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("Bearer exchange returned %d", status)
	}
	for _, suffix := range []string{"/related", "/wikilink?target=Private", "/wikilink-suggestions?q=Private"} {
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+secret.ID+suffix, nil, nil, apiclient.BearerHeader(tokens.Access))
		apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+source.ID+"/related", nil, nil, apiclient.BearerHeader(tokens.Access))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	got := apiclient.Decode[drive.RelatedNoteLinks](t, raw)
	if len(got.Backlinks) != 0 || len(got.Outgoing) != 1 || got.Outgoing[0].Target != nil {
		t.Fatalf("related links crossed Workspaces: %+v", got)
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+source.ID+"/wikilink-suggestions?q=Private", nil, nil, apiclient.BearerHeader(tokens.Access))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if suggestions := apiclient.Decode[drive.WikilinkSuggestions](t, raw); len(suggestions.Items) != 0 {
		t.Fatalf("suggestions crossed Workspaces: %+v", suggestions)
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/"+source.ID+"/wikilink", map[string]string{"target": "Private Target"}, nil, apiclient.BearerHeader(tokens.Access))
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("read-only Bearer could attempt creation: %d %s", resp.StatusCode, raw)
	}
}

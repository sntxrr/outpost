package drive_test

import (
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func TestProtectedNotesTree(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	items := listDrive(t, f.TI, f.AliceCookie, "").Items
	if len(items) != 1 || items[0].ID != root.ID || items[0].Name != "Notes" {
		t.Fatalf("fresh Workspace root = %+v", items)
	}

	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashSelection(root.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusConflict, "protected_notes")
	assertProtectedNotesRenameAndMove(t, f, root)
}

func assertProtectedNotesRenameAndMove(t *testing.T, f driveFixture, root drive.NoteFolder) {
	t.Helper()
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+root.ID, map[string]string{"name": "Renamed"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusConflict, "protected_notes")
	destination := driveCreateFolder(t, f, "", "Destination", nil)
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer",
		transferBody(destination.ID, "move", []string{root.ID}), f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusConflict, "protected_notes")
}

func TestNotesTreeReportsCaseEquivalentCollision(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	attached := t.TempDir()
	apiclient.WriteFixtureFile(t, filepath.Join(attached, "notes", "Existing.md"), []byte("keep"))
	resp, raw := apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, adminUserPath+"/"+f.Alice.ID+"/storage", attached)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	resp, raw = driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+"/folders")
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	status := apiclient.Decode[drive.NoteFolderList](t, raw)
	if len(status.Items) != 0 || !strings.Contains(status.Unavailable, "Notes/") || !strings.Contains(status.Unavailable, "occupied") {
		t.Fatalf("Notes status = %+v", status)
	}
	items := listDrive(t, f.TI, f.AliceCookie, "").Items
	if len(items) != 1 || items[0].Name != "notes" {
		t.Fatalf("case-equivalent folder was duplicated or renamed: %+v", items)
	}
}

func TestNotesTreeFormerFoldersPreserveOutsideFiles(t *testing.T) {
	t.Parallel()
	f := apiclient.NewSingleUserFixture(t)
	root := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")

	legacy := driveCreateFolder(t, f, "", "Legacy", nil)
	storage := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	body := []byte("# Existing note\r\n")
	apiclient.WriteFixtureFile(t, filepath.Join(storage, "Legacy", "Existing.md"), body)
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO note_folders (workspace_id, item_id) VALUES (?, ?)", f.Alice.WorkspaceID, legacy.ID); err != nil {
		t.Fatal(err)
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, raw := driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+"/folders")
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	folders := apiclient.Decode[drive.NoteFolderList](t, raw)
	if !slices.Equal(folders.FormerFolders, []string{"Legacy"}) || len(folders.Items) != 1 || folders.Items[0].ID != root.ID {
		t.Fatalf("Notes folder status = %+v", folders)
	}

	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashSelection(legacy.ID, root.ID), f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusConflict, "protected_notes")
	apiclient.AssertFileBytes(t, filepath.Join(storage, "Legacy", "Existing.md"), body)
	legacyFile := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+legacy.ID).Items, "Existing.md")
	if doc := getNoteHTTP(t, f.TI, f.AliceCookie, legacyFile.ID); doc.InNoteFolder || doc.Content != string(body) {
		t.Fatalf("legacy Markdown should open standalone with its original contents: %+v", doc)
	}

	driveTransfer(t, f, root.ID, "move", []string{legacy.ID})
	child := createNoteHTTP(t, f, map[string]any{"parent_id": legacy.ID, "name": "Child.md"}, nil)
	if child.Path != "Notes/Legacy/Child.md" {
		t.Fatalf("nested note path = %q", child.Path)
	}
	apiclient.AssertFileBytes(t, filepath.Join(storage, "Notes", "Legacy", "Existing.md"), body)
}

func TestNotesOrganizeAndPersistView(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	subfolder := driveCreateFolder(t, f, root.ID, "Research", nil)
	otherFolder := driveCreateFolder(t, f, "", "Outside", nil)
	zulu := createNoteHTTP(t, f, map[string]any{"name": "Zulu.md"}, nil)
	alpha := createNoteHTTP(t, f, map[string]any{"name": "Alpha.md"}, nil)
	child := createNoteHTTP(t, f, map[string]any{"name": "Child.md", "parent_id": subfolder.ID}, nil)
	// Change Zulu after Alpha was created to distinguish Modified from Created.
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = zulu.ETag
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+zulu.ID, map[string]string{"content": "edited"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")

	assertOrder := func(sort string, want ...string) {
		t.Helper()
		var got []string
		cursor := ""
		for {
			query := url.Values{"parent_id": {root.ID}, "direct": {"true"}, "sort": {sort}, "limit": {"1"}}
			if cursor != "" {
				query.Set("cursor", cursor)
			}
			resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?"+query.Encode(), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
			page := apiclient.Decode[drive.NoteList](t, raw)
			for _, note := range page.Items {
				got = append(got, note.ID)
			}
			if len(got) > len(want) {
				t.Fatalf("sort %s returned extra notes: %v", sort, got)
			}
			if !page.HasMore {
				break
			}
			cursor = *page.NextCursor
		}
		if !slices.Equal(got, want) {
			t.Fatalf("sort %s returned %v, want %v", sort, got, want)
		}
	}

	assertOrder("modified", zulu.ID, alpha.ID)
	assertOrder("name", alpha.ID, zulu.ID)
	assertOrder("created", alpha.ID, zulu.ID)
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+zulu.ID+"/pin", map[string]bool{"pinned": true}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	assertOrder("name", zulu.ID, alpha.ID)

	moved := driveTransfer(t, f, subfolder.ID, "move", []string{zulu.ID})
	if len(moved) != 1 || moved[0].ID != zulu.ID {
		t.Fatalf("move lost note identity: %+v", moved)
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?parent_id="+subfolder.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	notes := apiclient.Decode[drive.NoteList](t, raw).Items
	if len(notes) != 2 || notes[0].ID != zulu.ID || notes[1].ID != child.ID {
		t.Fatalf("moved pinned note should lead nested listing: %+v", notes)
	}
	const preferencesPath = "/api/v1/me/preferences"
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, preferencesPath,
		map[string]string{"notes_layout": "comfortable", "notes_sort": "created"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	resp, raw = driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+"?parent_id="+subfolder.ID)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	notes = apiclient.Decode[drive.NoteList](t, raw).Items
	if len(notes) != 2 || !notes[0].Pinned || notes[0].ID != zulu.ID {
		t.Fatalf("pin did not survive restarting: %+v", notes)
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, preferencesPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if prefs := apiclient.Decode[settings.Preferences](t, raw); prefs.NotesLayout != "comfortable" || prefs.NotesSort != "created" {
		t.Fatalf("Notes preferences did not survive restarting: %+v", prefs)
	}
	driveTransfer(t, f, otherFolder.ID, "move", []string{zulu.ID})
	if doc := getNoteHTTP(t, f.TI, f.AliceCookie, zulu.ID); doc.InNoteFolder {
		t.Fatalf("note moved outside registration should open in Drive: %+v", doc)
	}
}

func TestNotesMetadataBearerScope(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	folder := defaultNoteFolder(t, f.TI, f.AliceCookie)
	note := createNoteHTTP(t, f, map[string]any{"name": "Private.md"}, nil)
	aliceReadStatus, aliceRead := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.AliceCookie, "workspace:read"))
	bobWriteStatus, bobWrite := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read workspace:write"))
	if aliceReadStatus != http.StatusOK || bobWriteStatus != http.StatusOK {
		t.Fatalf("test Bearer exchanges returned %d and %d", aliceReadStatus, bobWriteStatus)
	}

	for _, tc := range []struct {
		method  string
		path    string
		payload any
	}{
		{http.MethodPut, notesBasePath + "/" + note.ID + "/pin", map[string]bool{"pinned": true}},
	} {
		resp, raw := apiclient.DoJSON(t, f.TI, tc.method, tc.path, tc.payload, nil, apiclient.BearerHeader(aliceRead.Access))
		apiclient.AssertStatus(t, resp, raw, http.StatusForbidden, "insufficient_scope")
		resp, raw = apiclient.DoJSON(t, f.TI, tc.method, tc.path, tc.payload, nil, apiclient.BearerHeader(bobWrite.Access))
		apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}

	listPath := notesBasePath + "?preview=true&parent_id=" + folder.ID
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, listPath, nil, nil, apiclient.BearerHeader(bobWrite.Access))
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, listPath, nil, nil, apiclient.BearerHeader(aliceRead.Access))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	items := apiclient.Decode[drive.NoteList](t, raw).Items
	if len(items) != 1 || items[0].ID != note.ID || items[0].Pinned {
		t.Fatalf("denied mutations changed the owner's notes: %+v", items)
	}
}

func TestWorkspaceS3NotesTree(t *testing.T) {
	t.Parallel()
	const bucket = "notes-tree"
	writable := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	readOnly := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	readOnly.FailWrite(http.MethodPut, "*", http.StatusForbidden)
	readOnly.Put(bucket, "existing/Notes/Nested/Entry.md", []byte("# Read only"), time.Time{})
	readOnly.Put(bucket, "missing/Keep.txt", []byte("keep"), time.Time{})

	for _, tc := range []struct {
		name, prefix, reason string
		server               *fakes3.Server
	}{
		{name: "read existing", prefix: "existing", server: readOnly},
		{name: "read missing", prefix: "missing", server: readOnly, reason: "lacks Write permission"},
		{name: "create missing", prefix: "create", server: writable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(tc.server.Client()))
			if tc.server == readOnly {
				attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, tc.server, bucket, tc.prefix, true)
			} else {
				attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, tc.server, bucket, tc.prefix)
			}
			resp, raw := driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+"/folders")
			apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
			status := apiclient.Decode[drive.NoteFolderList](t, raw)
			if tc.reason != "" {
				if len(status.Items) != 0 || !strings.Contains(status.Unavailable, "s3://"+bucket+"/"+tc.prefix+"/Notes/") ||
					!strings.Contains(status.Unavailable, tc.reason) {
					t.Fatalf("Notes status = %+v", status)
				}
				return
			}
			if len(status.Items) != 1 || status.Items[0].Path != "Notes" {
				t.Fatalf("Notes status = %+v", status)
			}
			if tc.server == writable {
				root := status.Items[0]
				assertProtectedNotesRenameAndMove(t, f, root)
				if _, exists := writable.Object(bucket, tc.prefix+"/Notes/"); !exists {
					t.Fatal("Notes folder was not created in S3")
				}
				other := driveCreateFolder(t, f, "", "Other", nil)
				resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashSelection(other.ID, root.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
				apiclient.AssertStatus(t, resp, raw, http.StatusConflict, "protected_notes")
				if _, exists := writable.Object(bucket, tc.prefix+"/Other/"); !exists {
					t.Fatal("mixed Trash removed an ordinary folder")
				}
			}
		})
	}
}

func TestWorkspaceS3NotesListPreviews(t *testing.T) {
	t.Parallel()
	const bucket = "notes-previews"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	largeFrontmatter := "---\n" + strings.Repeat("meta: hidden-yaml-value\n", 150) + "---\n\n# BigFM\n\nBody after large frontmatter.\n"
	s3.Put(bucket, "ws/Notes/Scanned.md", []byte("---\nprivate: secret\n---\n# Scanned\n\nScanned S3 body preview.\n"), time.Time{})
	s3.Put(bucket, "ws/Notes/BigFM.md", []byte(largeFrontmatter), time.Time{})
	s3.Put(bucket, "ws/Notes/Empty.md", []byte(""), time.Time{})

	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	eventuallyDrive(t, "S3 note previews indexed", func() bool {
		var indexed int
		err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM note_metadata WHERE workspace_id = ? AND preview_markdown IS NOT NULL`,
			f.Alice.WorkspaceID).Scan(&indexed)
		return err == nil && indexed == 3
	})

	listPreviews := func() map[string]drive.ListedNote {
		t.Helper()
		resp, raw := driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+"?preview=true")
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		out := map[string]drive.ListedNote{}
		for _, item := range apiclient.Decode[drive.NoteList](t, raw).Items {
			out[item.Title] = item
		}
		return out
	}

	// Indexed S3 notes return previews directly from SQLite with zero S3 GET calls.
	s3.ResetStats()
	got := listPreviews()
	if got := s3.GetCount(); got != 0 {
		t.Fatalf("indexed S3 preview listing made %d S3 GET requests, want 0", got)
	}
	if !strings.Contains(got["Scanned"].PreviewMarkdown, "Scanned S3 body preview.") {
		t.Fatalf("Scanned preview = %q", got["Scanned"].PreviewMarkdown)
	}
	if strings.Contains(got["Scanned"].PreviewMarkdown, "private: secret") {
		t.Fatalf("Scanned preview leaked frontmatter: %q", got["Scanned"].PreviewMarkdown)
	}
	if !strings.Contains(got["BigFM"].PreviewMarkdown, "Body after large frontmatter.") ||
		strings.Contains(got["BigFM"].PreviewMarkdown, "hidden-yaml-value") {
		t.Fatalf("BigFM preview = %q", got["BigFM"].PreviewMarkdown)
	}
	if got["Empty"].PreviewMarkdown != "" {
		t.Fatalf("Empty preview = %q, want empty", got["Empty"].PreviewMarkdown)
	}

	assertStoredPreview := func(itemID, wantSubstring string) {
		t.Helper()
		var stored string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT preview_markdown FROM note_metadata WHERE workspace_id = ? AND item_id = ?`,
			f.Alice.WorkspaceID, itemID).Scan(&stored); err != nil {
			t.Fatalf("read stored preview_markdown for %s: %v", itemID, err)
		}
		if !strings.Contains(stored, wantSubstring) {
			t.Fatalf("stored preview_markdown for %s = %q, want substring %q", itemID, stored, wantSubstring)
		}
	}

	// Creating and saving a note on S3 immediately updates preview_markdown with zero S3 GETs on list.
	created := createNoteHTTP(t, f, map[string]any{
		"name":    "Created.md",
		"content": "# Created\n\nInitial S3 body line.\n",
	}, nil)
	assertStoredPreview(created.ID, "Initial S3 body line.")
	// Drain the eager upload thumbnail probe so S3 GET counts reflect ListNotes alone.
	_, _ = f.TI.Instance.Drive().OpenThumbnail(t.Context(), f.Alice.WorkspaceID, created.ID, false)
	s3.ResetStats()
	got = listPreviews()
	if s3.GetCount() != 0 {
		t.Fatalf("listing after S3 create made %d S3 GETs, want 0", s3.GetCount())
	}
	if !strings.Contains(got["Created"].PreviewMarkdown, "Initial S3 body line.") {
		t.Fatalf("Created preview = %q", got["Created"].PreviewMarkdown)
	}

	saveHeaders := apiclient.SameOriginHeaders(f.TI)
	saveHeaders["If-Match"] = created.ETag
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+created.ID,
		map[string]string{"content": "# Created\n\nUpdated S3 preview line.\n"}, f.AliceCookie, saveHeaders)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	assertStoredPreview(created.ID, "Updated S3 preview line.")
	_, _ = f.TI.Instance.Drive().OpenThumbnail(t.Context(), f.Alice.WorkspaceID, created.ID, false)
	s3.ResetStats()
	got = listPreviews()
	if s3.GetCount() != 0 {
		t.Fatalf("listing after S3 save made %d S3 GETs, want 0", s3.GetCount())
	}
	if !strings.Contains(got["Created"].PreviewMarkdown, "Updated S3 preview line.") {
		t.Fatalf("Updated Created preview = %q", got["Created"].PreviewMarkdown)
	}

	// Unindexed S3 rows fall back to a bounded Range GET without failing the listing.
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		`UPDATE note_metadata SET preview_markdown = NULL WHERE workspace_id = ? AND item_id = ?`,
		f.Alice.WorkspaceID, created.ID); err != nil {
		t.Fatal(err)
	}
	s3.ResetStats()
	got = listPreviews()
	if s3.GetCount() != 1 {
		t.Fatalf("unindexed S3 fallback made %d S3 GETs, want 1", s3.GetCount())
	}
	if ranges := s3.RangeHeaders(); len(ranges) != 1 || !strings.HasPrefix(ranges[0], "bytes=0-") {
		t.Fatalf("expected bounded Range header on S3 fallback, got %v", ranges)
	}
	if !strings.Contains(got["Created"].PreviewMarkdown, "Updated S3 preview line.") {
		t.Fatalf("S3 fallback preview = %q", got["Created"].PreviewMarkdown)
	}

	// Renaming an S3 note (move mutation with nil local root) succeeds without error
	// and queues a background S3 refresh that repopulates the missing preview_markdown.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+created.ID,
		map[string]string{"name": "Renamed.md"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	eventuallyDrive(t, "S3 move queued preview refresh", func() bool {
		var stored string
		err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT COALESCE(preview_markdown, '') FROM note_metadata WHERE workspace_id = ? AND item_id = ? AND preview_markdown IS NOT NULL`,
			f.Alice.WorkspaceID, created.ID).Scan(&stored)
		return err == nil && strings.Contains(stored, "Updated S3 preview line.")
	})
	got = listPreviews()
	if !strings.Contains(got["Renamed"].PreviewMarkdown, "Updated S3 preview line.") {
		t.Fatalf("Renamed S3 preview = %q", got["Renamed"].PreviewMarkdown)
	}

	// Read-only S3 workspace also returns indexed previews.
	roServer := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	roServer.FailWrite(http.MethodPut, "*", http.StatusForbidden)
	roServer.Put(bucket, "ro/Notes/ReadOnly.md", []byte("# ReadOnly\n\nRead-only S3 preview.\n"), time.Time{})
	roFixture := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(roServer.Client()))
	attachWorkspaceS3(t, roFixture.TI, roFixture.AdminCookie, roFixture.Alice.ID, roServer, bucket, "ro", true)
	eventuallyDrive(t, "read-only S3 note preview indexed", func() bool {
		var indexed int
		err := roFixture.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM note_metadata WHERE workspace_id = ? AND preview_markdown IS NOT NULL`,
			roFixture.Alice.WorkspaceID).Scan(&indexed)
		return err == nil && indexed == 1
	})
	roServer.ResetStats()
	resp, raw = driveGetAfterIndex(t, roFixture.TI, roFixture.AliceCookie, notesBasePath+"?preview=true")
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if roServer.GetCount() != 0 {
		t.Fatalf("read-only S3 preview listing made %d S3 GETs, want 0", roServer.GetCount())
	}
	roItems := apiclient.Decode[drive.NoteList](t, raw).Items
	if len(roItems) != 1 || !strings.Contains(roItems[0].PreviewMarkdown, "Read-only S3 preview.") {
		t.Fatalf("read-only S3 items = %+v", roItems)
	}
}

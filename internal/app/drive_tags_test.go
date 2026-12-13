package app_test

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	driveTagsPath     = "/api/v1/drive/tags"
	driveBulkTagsPath = driveItemsPath + "/tags"
)

func setDriveItemTagsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, itemID string, tags []string, showHidden bool) (drive.ItemTags, int64) {
	t.Helper()
	endpoint := driveItemsPath + "/" + itemID + "/tags"
	if showHidden {
		endpoint += "?show_hidden=true"
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPut, endpoint, map[string]any{"tags": tags}, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("PUT drive item tags Cache-Control = %q, want private, no-store", got)
	}
	seqText := resp.Header.Get("X-Outpost-Latest-Seq")
	seq, err := strconv.ParseInt(seqText, 10, 64)
	if err != nil || seq < 0 {
		t.Fatalf("PUT drive item tags X-Outpost-Latest-Seq = %q (%v)", seqText, err)
	}
	return decodeIsolation[drive.ItemTags](t, body), seq
}

func bulkUpdateDriveItemTagsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, payload map[string]any) (drive.BulkTagResult, int64) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, driveBulkTagsPath, payload, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("POST drive bulk tags Cache-Control = %q, want private, no-store", got)
	}
	seqText := resp.Header.Get("X-Outpost-Latest-Seq")
	seq, err := strconv.ParseInt(seqText, 10, 64)
	if err != nil || seq < 0 {
		t.Fatalf("POST drive bulk tags X-Outpost-Latest-Seq = %q (%v)", seqText, err)
	}
	return decodeIsolation[drive.BulkTagResult](t, body), seq
}

func listDriveTagsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, headers map[string]string, params url.Values) drive.DriveTagList {
	t.Helper()
	endpoint := driveTagsPath
	if len(params) > 0 {
		endpoint += "?" + params.Encode()
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("GET drive tags Cache-Control = %q, want private, no-store", got)
	}
	return decodeIsolation[drive.DriveTagList](t, body)
}

func countDriveTagRowsInDB(t *testing.T, ti *testutil.TestInstance, workspaceID, itemID string) (tagsCount, pathsCount int) {
	t.Helper()
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM drive_item_tags WHERE workspace_id = ? AND item_id = ?`,
		workspaceID, itemID,
	).Scan(&tagsCount); err != nil {
		t.Fatalf("count drive_item_tags: %v", err)
	}
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM drive_item_tag_paths WHERE workspace_id = ? AND item_id = ?`,
		workspaceID, itemID,
	).Scan(&pathsCount); err != nil {
		t.Fatalf("count drive_item_tag_paths: %v", err)
	}
	return tagsCount, pathsCount
}

func TestDriveTagsCRUDValidationFolderNonInheritanceAndPagination(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)

	folder := driveCreateFolder(t, f, "", "Projects", nil)
	childA := successfulUpload(t, f, folder.ID, "budget.pdf", []byte("%PDF-1.4\nbudget\n"), nil).Item
	childB := successfulUpload(t, f, folder.ID, "spec.txt", []byte("plain spec"), nil).Item
	rootFile := successfulUpload(t, f, "", "receipt.txt", []byte("receipt"), nil).Item

	// 1. Tag folder and files with mixed case, leading #, duplicates, and nested paths.
	seqBefore := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	folderTags, seqAfterFolder := setDriveItemTagsHTTP(t, f, f.aliceCookie, folder.ID, []string{"#Work/Client-A", "work/client-a", "Active"}, false)
	if !slices.Equal(folderTags.Tags, []string{"active", "work/client-a"}) ||
		!slices.Equal(folderTags.ExplicitTags, []string{"active", "work/client-a"}) ||
		len(folderTags.ContentTags) != 0 {
		t.Fatalf("folder tag summary = %+v", folderTags)
	}
	if seqAfterFolder <= seqBefore {
		t.Fatalf("expected X-Outpost-Latest-Seq to advance (%d <= %d)", seqAfterFolder, seqBefore)
	}

	// Re-applying identical tags is a no-op (no new workspace_changes row).
	_, seqNoop := setDriveItemTagsHTTP(t, f, f.aliceCookie, folder.ID, []string{"ACTIVE", "#work/client-a"}, false)
	if seqNoop != seqAfterFolder {
		t.Fatalf("no-op tag PUT advanced seq from %d to %d", seqAfterFolder, seqNoop)
	}

	// Tag childA with two sibling nested tags under "work" to prove parent "work" counts childA ONCE.
	setDriveItemTagsHTTP(t, f, f.aliceCookie, childA.ID, []string{"work/q1", "work/q2", "finance"}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, rootFile.ID, []string{"finance", "zeta"}, false)

	// 2. Folder non-inheritance: childB inside tagged folder has NO tags; childA has only its own tags.
	gotFolder := getDriveItem(t, f.ti, f.aliceCookie, folder.ID)
	if !slices.Equal(gotFolder.Tags, []string{"active", "work/client-a"}) ||
		!slices.Equal(gotFolder.ExplicitTags, []string{"active", "work/client-a"}) ||
		len(gotFolder.ContentTags) != 0 {
		t.Fatalf("GET folder tags = %+v", gotFolder)
	}
	listedChildren := listDrive(t, f.ti, f.aliceCookie, "?parent_id="+folder.ID)
	listedA := driveItemNamed(t, listedChildren.Items, "budget.pdf")
	listedB := driveItemNamed(t, listedChildren.Items, "spec.txt")
	if !slices.Equal(listedA.Tags, []string{"finance", "work/q1", "work/q2"}) ||
		!slices.Equal(listedA.ExplicitTags, []string{"finance", "work/q1", "work/q2"}) {
		t.Fatalf("listed childA tags = %+v", listedA)
	}
	if len(listedB.Tags) != 0 || len(listedB.ExplicitTags) != 0 {
		t.Fatalf("untagged child inside tagged folder inherited tags: %+v", listedB)
	}

	// Verify zero sidecar files were created on disk.
	wsDir := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	entries, err := os.ReadDir(filepath.Join(wsDir, "Projects"))
	if err != nil {
		t.Fatalf("ReadDir Projects: %v", err)
	}
	var diskNames []string
	for _, entry := range entries {
		diskNames = append(diskNames, entry.Name())
	}
	slices.Sort(diskNames)
	if !slices.Equal(diskNames, []string{"budget.pdf", "spec.txt"}) {
		t.Fatalf("unexpected sidecar files in Projects: %v", diskNames)
	}

	// 3. Validation errors: representative invalid tags, 50-tag cap with deduplication, and >50 cap returning too_many_tags.
	for _, bad := range [][]string{
		{"#828"},
		{"a//b"},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodPut, driveItemsPath+"/"+childB.ID+"/tags", map[string]any{"tags": bad}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_tag")
	}

	fifty := make([]string, 50)
	for i := range fifty {
		fifty[i] = fmt.Sprintf("cap-%02d", i)
	}
	fiftyWithDup := append(slices.Clone(fifty), "#CAP-00")
	fiftyRes, _ := setDriveItemTagsHTTP(t, f, f.aliceCookie, childB.ID, fiftyWithDup, false)
	if len(fiftyRes.ExplicitTags) != 50 {
		t.Fatalf("50 distinct + duplicate tags len = %d, want 50", len(fiftyRes.ExplicitTags))
	}
	fiftyOne := append(slices.Clone(fifty), "cap-50")
	resp, body := doJSONReq(t, f.ti, http.MethodPut, driveItemsPath+"/"+childB.ID+"/tags", map[string]any{"tags": fiftyOne}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "too_many_tags")

	// Clearing explicit tags with [] drops all tags cleanly (zero-management lifecycle).
	cleared, _ := setDriveItemTagsHTTP(t, f, f.aliceCookie, childB.ID, []string{}, false)
	if len(cleared.Tags) != 0 || len(cleared.ExplicitTags) != 0 || len(cleared.ContentTags) != 0 {
		t.Fatalf("cleared tags = %+v, want empty", cleared)
	}

	// 4. GET /api/v1/drive/tags: sort=count & sort=name with cursor pagination and tie-breaking.
	// Active tag counts:
	//   finance: 2 (childA, rootFile)
	//   work: 2 (folder via work/client-a, childA via work/q1+work/q2 counted once)
	//   active: 1 (folder)
	//   work/client-a: 1 (folder)
	//   work/q1: 1 (childA)
	//   work/q2: 1 (childA)
	//   zeta: 1 (rootFile)
	var byCount []drive.DriveTag
	var cursor string
	for {
		params := url.Values{"sort": {"count"}, "limit": {"2"}}
		if cursor != "" {
			params.Set("cursor", cursor)
		}
		page := listDriveTagsHTTP(t, f, f.aliceCookie, nil, params)
		byCount = append(byCount, page.Items...)
		if !page.HasMore {
			break
		}
		if page.NextCursor == nil || *page.NextCursor == "" {
			t.Fatalf("expected next_cursor when has_more=true: %+v", page)
		}
		cursor = *page.NextCursor
	}
	wantByCount := []drive.DriveTag{
		{Path: "finance", Count: 2},
		{Path: "work", Count: 2},
		{Path: "active", Count: 1},
		{Path: "work/client-a", Count: 1},
		{Path: "work/q1", Count: 1},
		{Path: "work/q2", Count: 1},
		{Path: "zeta", Count: 1},
	}
	if !slices.Equal(byCount, wantByCount) {
		t.Fatalf("GET /api/v1/drive/tags?sort=count = %+v, want %+v", byCount, wantByCount)
	}

	var byName []drive.DriveTag
	cursor = ""
	for {
		params := url.Values{"sort": {"name"}, "limit": {"3"}}
		if cursor != "" {
			params.Set("cursor", cursor)
		}
		page := listDriveTagsHTTP(t, f, f.aliceCookie, nil, params)
		byName = append(byName, page.Items...)
		if !page.HasMore {
			break
		}
		cursor = *page.NextCursor
	}
	wantByName := []drive.DriveTag{
		{Path: "active", Count: 1},
		{Path: "finance", Count: 2},
		{Path: "work", Count: 2},
		{Path: "work/client-a", Count: 1},
		{Path: "work/q1", Count: 1},
		{Path: "work/q2", Count: 1},
		{Path: "zeta", Count: 1},
	}
	if !slices.Equal(byName, wantByName) {
		t.Fatalf("GET /api/v1/drive/tags?sort=name = %+v, want %+v", byName, wantByName)
	}

	// Mismatched sort cursor is rejected with 422.
	pageOneCount := listDriveTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"sort": {"count"}, "limit": {"1"}})
	resp, body = doJSONReq(t, f.ti, http.MethodGet, driveTagsPath+"?sort=name&cursor="+url.QueryEscape(*pageOneCount.NextCursor), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")
}

func TestDriveTagsBulkAtomicAndNoteFolderBoundary(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)

	notesFolder := defaultNoteFolder(t, f.ti, f.aliceCookie)
	note := createNoteHTTP(t, f, map[string]any{
		"name":    "Journal.md",
		"content": "# Journal\n\n#note-owned\n",
	}, nil)
	notePDF := successfulUpload(t, f, notesFolder.ID, "attachment.pdf", []byte("%PDF-1.4\n"), nil).Item
	noteSubfolder := driveCreateFolder(t, f, notesFolder.ID, "Attachments", nil)
	standaloneMD := successfulUpload(t, f, "", "readme.md", []byte("# Standalone\n"), nil).Item
	plainFile := successfulUpload(t, f, "", "slides.txt", []byte("slides"), nil).Item

	// 1. Direct PUT on Note Folder .md is rejected with 422.
	resp, body := doJSONReq(t, f.ti, http.MethodPut, driveItemsPath+"/"+note.ID+"/tags", map[string]any{"tags": []string{"project"}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "note_folder_markdown")

	// Non-.md files and folders inside Notes/ (and Notes itself) CAN be Drive-tagged normally.
	setDriveItemTagsHTTP(t, f, f.aliceCookie, notePDF.ID, []string{"pdf-attachment"}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, noteSubfolder.ID, []string{"sub-folder"}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, notesFolder.ID, []string{"notes-root-folder"}, false)

	driveTags := listDriveTagsHTTP(t, f, f.aliceCookie, nil, nil)
	gotPaths := make(map[string]int, len(driveTags.Items))
	for _, dt := range driveTags.Items {
		gotPaths[dt.Path] = dt.Count
	}
	if gotPaths["pdf-attachment"] != 1 || gotPaths["sub-folder"] != 1 || gotPaths["notes-root-folder"] != 1 {
		t.Fatalf("non-.md / folders in Notes missing from GET /api/v1/drive/tags: %+v", driveTags.Items)
	}
	if _, leaked := gotPaths["note-owned"]; leaked {
		t.Fatalf("Note tag leaked into GET /api/v1/drive/tags: %+v", driveTags.Items)
	}

	// 2. Query-time boundary when moving a tagged standalone .md file INTO Notes and back OUT.
	setDriveItemTagsHTTP(t, f, f.aliceCookie, standaloneMD.ID, []string{"standalone-tag"}, false)
	if got := getDriveItem(t, f.ti, f.aliceCookie, standaloneMD.ID); !slices.Equal(got.Tags, []string{"standalone-tag"}) {
		t.Fatalf("standalone .md before move = %v", got.Tags)
	}

	// Move standaloneMD into Notes/: tags disappear from Drive item payload and Drive tag counts,
	// direct Drive tag write is rejected with 422, yet DB rows remain intact.
	driveTransfer(t, f, notesFolder.ID, "move", []string{standaloneMD.ID})
	inNotesItem := getDriveItem(t, f.ti, f.aliceCookie, standaloneMD.ID)
	if len(inNotesItem.Tags) != 0 || len(inNotesItem.ExplicitTags) != 0 {
		t.Fatalf("moved-into-Notes .md still exposed Drive tags: %+v", inNotesItem)
	}
	for _, dt := range listDriveTagsHTTP(t, f, f.aliceCookie, nil, nil).Items {
		if dt.Path == "standalone-tag" {
			t.Fatalf("moved-into-Notes .md tag still counted in GET /api/v1/drive/tags: %+v", dt)
		}
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPut, driveItemsPath+"/"+standaloneMD.ID+"/tags", map[string]any{"tags": []string{"blocked"}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "note_folder_markdown")

	// Move standaloneMD back OUT of Notes/ to root: preserved explicit Drive tag reappears immediately!
	driveTransfer(t, f, "", "move", []string{standaloneMD.ID})
	restoredStandalone := getDriveItem(t, f.ti, f.aliceCookie, standaloneMD.ID)
	if !slices.Equal(restoredStandalone.Tags, []string{"standalone-tag"}) {
		t.Fatalf("moved-out-of-Notes .md lost preserved explicit tags: %+v", restoredStandalone)
	}

	// 3. Bulk tag mutation: mixed selection skips Note Folder .md cleanly; Note-only selection returns 422.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveBulkTagsPath, map[string]any{
		"item_ids": []string{note.ID},
		"add":      []string{"bulk-a"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "note_folder_markdown")

	bulkRes, _ := bulkUpdateDriveItemTagsHTTP(t, f, f.aliceCookie, map[string]any{
		"item_ids": []string{plainFile.ID, note.ID, standaloneMD.ID},
		"add":      []string{"#Batch/One", "shared-tag"},
		"remove":   []string{"standalone-tag"},
	})
	if bulkRes.UpdatedCount != 2 || !slices.Equal(bulkRes.SkippedItemIDs, []string{note.ID}) || len(bulkRes.Items) != 2 {
		t.Fatalf("mixed bulk tag result = %+v", bulkRes)
	}
	if !slices.Equal(bulkRes.Items[0].Tags, []string{"batch/one", "shared-tag"}) {
		t.Fatalf("bulk item 0 tags = %v", bulkRes.Items[0].Tags)
	}
	if !slices.Equal(bulkRes.Items[1].Tags, []string{"batch/one", "shared-tag"}) {
		t.Fatalf("bulk item 1 tags = %v", bulkRes.Items[1].Tags)
	}

	// Re-applying identical bulk add is a no-op (updated_count == 0).
	noopBulk, _ := bulkUpdateDriveItemTagsHTTP(t, f, f.aliceCookie, map[string]any{
		"item_ids": []string{plainFile.ID},
		"add":      []string{"batch/one"},
	})
	if noopBulk.UpdatedCount != 0 {
		t.Fatalf("noop bulk updated_count = %d, want 0", noopBulk.UpdatedCount)
	}

	// Overlap between add and remove -> 422; neither add nor remove -> 422.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveBulkTagsPath, map[string]any{
		"item_ids": []string{plainFile.ID},
		"add":      []string{"dup"},
		"remove":   []string{"#DUP"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_tag")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveBulkTagsPath, map[string]any{
		"item_ids": []string{plainFile.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_tag")

	// 4. Atomic 50-tag cap rollback: plainFile has 2 tags, nearCap has 49 tags; adding 2 tags fails with 422
	//    and leaves plainFile completely untouched!
	nearCap := successfulUpload(t, f, "", "near-cap.txt", []byte("cap"), nil).Item
	fortyNine := make([]string, 49)
	for i := range fortyNine {
		fortyNine[i] = fmt.Sprintf("bulk-cap-%02d", i)
	}
	setDriveItemTagsHTTP(t, f, f.aliceCookie, nearCap.ID, fortyNine, false)

	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveBulkTagsPath, map[string]any{
		"item_ids": []string{plainFile.ID, nearCap.ID},
		"add":      []string{"overflow-1", "overflow-2"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "too_many_tags")

	if got := getDriveItem(t, f.ti, f.aliceCookie, plainFile.ID); !slices.Equal(got.Tags, []string{"batch/one", "shared-tag"}) {
		t.Fatalf("rolled-back bulk tag mutated plainFile: %v", got.Tags)
	}
}

func TestDriveTagsLifecycleMoveRenameCopyTrashRestorePurgeAndHidden(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)

	srcFolder := driveCreateFolder(t, f, "", "Source", nil)
	destFolder := driveCreateFolder(t, f, "", "Dest", nil)
	nestedFolder := driveCreateFolder(t, f, srcFolder.ID, "Sub", nil)
	taggedChild := successfulUpload(t, f, nestedFolder.ID, "plan.txt", []byte("plan body"), nil).Item
	untaggedChild := successfulUpload(t, f, nestedFolder.ID, "plain.txt", []byte("plain body"), nil).Item
	singleFile := successfulUpload(t, f, "", "single.txt", []byte("single body"), nil).Item

	setDriveItemTagsHTTP(t, f, f.aliceCookie, srcFolder.ID, []string{"folder-tag"}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, nestedFolder.ID, []string{"sub-tag"}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, taggedChild.ID, []string{"child-tag/deep"}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, singleFile.ID, []string{"single-tag"}, false)

	// 1. Rename preserves tags on both file and folder.
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+singleFile.ID, map[string]string{"name": "single-renamed.txt"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	renamed := decodeIsolation[drive.RenameResult](t, body)
	if !slices.Equal(renamed.Tags, []string{"single-tag"}) {
		t.Fatalf("renamed file tags = %v, want [single-tag]", renamed.Tags)
	}

	// 2. Move preserves tags.
	moved := driveTransfer(t, f, destFolder.ID, "move", []string{singleFile.ID})
	if len(moved) != 1 || !slices.Equal(moved[0].Tags, []string{"single-tag"}) {
		t.Fatalf("moved file tags = %+v, want [single-tag]", moved)
	}

	// 3. Local Copy clones explicit tags for single file AND copied folder + tagged descendants (no inheritance).
	copiedSingle := driveTransfer(t, f, "", "copy", []string{singleFile.ID})
	if len(copiedSingle) != 1 || copiedSingle[0].ID == singleFile.ID || !slices.Equal(copiedSingle[0].Tags, []string{"single-tag"}) {
		t.Fatalf("copied single file = %+v", copiedSingle)
	}
	// Editing copy's tags does not affect the original.
	setDriveItemTagsHTTP(t, f, f.aliceCookie, copiedSingle[0].ID, []string{"copy-only"}, false)
	if orig := getDriveItem(t, f.ti, f.aliceCookie, singleFile.ID); !slices.Equal(orig.Tags, []string{"single-tag"}) {
		t.Fatalf("editing copy mutated original tags: %v", orig.Tags)
	}

	copiedFolderRes := driveTransfer(t, f, destFolder.ID, "copy", []string{srcFolder.ID})
	if len(copiedFolderRes) != 1 || copiedFolderRes[0].ID == srcFolder.ID || !slices.Equal(copiedFolderRes[0].Tags, []string{"folder-tag"}) {
		t.Fatalf("copied folder = %+v", copiedFolderRes)
	}
	copiedSub := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+copiedFolderRes[0].ID).Items, "Sub")
	if !slices.Equal(copiedSub.Tags, []string{"sub-tag"}) {
		t.Fatalf("copied subfolder tags = %v, want [sub-tag]", copiedSub.Tags)
	}
	copiedSubChildren := listDrive(t, f.ti, f.aliceCookie, "?parent_id="+copiedSub.ID).Items
	copiedTagged := driveItemNamed(t, copiedSubChildren, "plan.txt")
	copiedUntagged := driveItemNamed(t, copiedSubChildren, "plain.txt")
	if !slices.Equal(copiedTagged.Tags, []string{"child-tag/deep"}) {
		t.Fatalf("copied tagged child tags = %v, want [child-tag/deep]", copiedTagged.Tags)
	}
	if len(copiedUntagged.Tags) != 0 {
		t.Fatalf("copied untagged child got inherited tags: %v", copiedUntagged.Tags)
	}

	// 4. Trash excludes item from active tag counts while keeping DB rows and rejecting direct/bulk tag writes (404); Restore brings them back.
	trashDriveSelection(t, f, copiedSingle[0].ID)
	resp, body = doJSONReq(t, f.ti, http.MethodPut, driveItemsPath+"/"+copiedSingle[0].ID+"/tags", map[string]any{"tags": []string{"blocked-trash"}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveBulkTagsPath, map[string]any{"item_ids": []string{copiedSingle[0].ID}, "add": []string{"blocked-trash"}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	for _, dt := range listDriveTagsHTTP(t, f, f.aliceCookie, nil, nil).Items {
		if dt.Path == "copy-only" {
			t.Fatalf("trashed item tag still active in GET /api/v1/drive/tags: %+v", dt)
		}
	}
	tagsRows, pathRows := countDriveTagRowsInDB(t, f.ti, f.alice.WorkspaceID, copiedSingle[0].ID)
	if tagsRows != 1 || pathRows != 1 {
		t.Fatalf("trashed item tag rows = (%d, %d), want (1, 1)", tagsRows, pathRows)
	}

	restoreDriveItem(t, f, copiedSingle[0].ID)
	if restored := getDriveItem(t, f.ti, f.aliceCookie, copiedSingle[0].ID); !slices.Equal(restored.Tags, []string{"copy-only"}) {
		t.Fatalf("restored item tags = %v, want [copy-only]", restored.Tags)
	}
	foundCopyOnly := false
	for _, dt := range listDriveTagsHTTP(t, f, f.aliceCookie, nil, nil).Items {
		if dt.Path == "copy-only" && dt.Count == 1 {
			foundCopyOnly = true
		}
	}
	if !foundCopyOnly {
		t.Fatal("restored item tag missing from GET /api/v1/drive/tags")
	}

	// 5. Permanent delete (DeleteTrash) and EmptyTrash cascade-delete Drive tag rows cleanly.
	trashDriveSelection(t, f, copiedSingle[0].ID)
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, driveTrashPath+"/"+copiedSingle[0].ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	tagsRows, pathRows = countDriveTagRowsInDB(t, f.ti, f.alice.WorkspaceID, copiedSingle[0].ID)
	if tagsRows != 0 || pathRows != 0 {
		t.Fatalf("DeleteTrash left orphaned tag rows = (%d, %d)", tagsRows, pathRows)
	}

	trashDriveSelection(t, f, singleFile.ID)
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, driveTrashPath, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	tagsRows, pathRows = countDriveTagRowsInDB(t, f.ti, f.alice.WorkspaceID, singleFile.ID)
	if tagsRows != 0 || pathRows != 0 {
		t.Fatalf("EmptyTrash left orphaned tag rows = (%d, %d)", tagsRows, pathRows)
	}

	// 6. Hidden dotfile: requires show_hidden=true to tag and read, never counted in GET /api/v1/drive/tags or GET /api/v1/tags.
	wsDir := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	driveFixtureFile(t, filepath.Join(wsDir, ".env.local"), []byte("SECRET=1"))
	scanDriveDownloads(t, f.ti)
	hiddenListing := listDrive(t, f.ti, f.aliceCookie, "?show_hidden=true")
	hiddenItem := driveItemNamed(t, hiddenListing.Items, ".env.local")

	resp, body = doJSONReq(t, f.ti, http.MethodPut, driveItemsPath+"/"+hiddenItem.ID+"/tags", map[string]any{"tags": []string{"hidden-only"}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	setDriveItemTagsHTTP(t, f, f.aliceCookie, hiddenItem.ID, []string{"hidden-only"}, true)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"/"+hiddenItem.ID+"?show_hidden=true", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	gotHidden := decodeIsolation[drive.Item](t, body)
	if !slices.Equal(gotHidden.Tags, []string{"hidden-only"}) {
		t.Fatalf("hidden item tags = %v, want [hidden-only]", gotHidden.Tags)
	}
	for _, dt := range listDriveTagsHTTP(t, f, f.aliceCookie, nil, nil).Items {
		if dt.Path == "hidden-only" {
			t.Fatalf("hidden item tag leaked into GET /api/v1/drive/tags: %+v", dt)
		}
	}
	for _, st := range listSharedTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"prefix": {"hidden-only"}}).Items {
		t.Fatalf("hidden item tag leaked into GET /api/v1/tags: %+v", st)
	}

	_ = untaggedChild
}

func TestDriveTagsSSEItemChanged(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)

	fileA := successfulUpload(t, f, "", "sse-a.txt", []byte("a"), nil).Item
	fileB := successfulUpload(t, f, "", "sse-b.txt", []byte("b"), nil).Item

	baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

	waitForItemChanged := func(wantID string) {
		t.Helper()
		for {
			ev := readWorkspaceEvent(t, stream)
			if ev.Pillar == "drive" && ev.ResourceType == "item" && ev.ResourceID == wantID && ev.Op == "upsert" {
				return
			}
		}
	}

	setDriveItemTagsHTTP(t, f, f.aliceCookie, fileA.ID, []string{"live-sse"}, false)
	waitForItemChanged(fileA.ID)

	bulkUpdateDriveItemTagsHTTP(t, f, f.aliceCookie, map[string]any{
		"item_ids": []string{fileB.ID},
		"add":      []string{"bulk-sse"},
	})
	waitForItemChanged(fileB.ID)
}

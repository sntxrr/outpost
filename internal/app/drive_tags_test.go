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
	"strings"
	"testing"
	"time"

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

func TestDriveStandaloneMarkdownContentTagsMergeBytesAndNotesBoundary(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)

	saveMarkdown := func(itemID, etag, content string) drive.NoteSaveResult {
		t.Helper()
		headers := sameOriginHeaders(f.ti)
		headers["If-Match"] = etag
		resp, body := doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+itemID, map[string]string{"content": content}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[drive.NoteSaveResult](t, body)
	}
	driveTagCounts := func() map[string]int {
		t.Helper()
		out := make(map[string]int)
		for _, dt := range listDriveTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"limit": {"100"}}).Items {
			out[dt.Path] = dt.Count
		}
		return out
	}
	sharedTagByName := func(prefix string) map[string]struct{ count, note, drive int64 } {
		t.Helper()
		out := make(map[string]struct{ count, note, drive int64 })
		for _, st := range listSharedTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"prefix": {prefix}}).Items {
			out[st.Path] = struct{ count, note, drive int64 }{st.Count, st.NoteCount, st.DriveCount}
		}
		return out
	}

	// 1. Upload a standalone Drive .md file with YAML tags: and inline #tags (plus numeric/code exclusions).
	origContent := "---\ntags:\n  - Frontmatter-Tag\n  - work/Q1\n  - \"#Shared\"\n---\n# Guide\n\nBody #Inline/Child #shared #828 `#code-ignored`\n"
	guide := successfulUpload(t, f, "", "guide.md", []byte(origContent), nil).Item

	wantInitialContent := []string{"frontmatter-tag", "inline/child", "shared", "work/q1"}
	gotGuide := getDriveItem(t, f.ti, f.aliceCookie, guide.ID)
	if !slices.Equal(gotGuide.ContentTags, wantInitialContent) ||
		len(gotGuide.ExplicitTags) != 0 ||
		!slices.Equal(gotGuide.Tags, wantInitialContent) {
		t.Fatalf("uploaded standalone .md tags = %+v, want content %v", gotGuide, wantInitialContent)
	}
	counts := driveTagCounts()
	for _, path := range []string{"frontmatter-tag", "inline", "inline/child", "shared", "work", "work/q1"} {
		if counts[path] != 1 {
			t.Fatalf("GET /api/v1/drive/tags[%q] = %d, want 1 (all=%v)", path, counts[path], counts)
		}
	}
	for _, excluded := range []string{"828", "code-ignored"} {
		if _, exists := counts[excluded]; exists {
			t.Fatalf("excluded token %q leaked into GET /api/v1/drive/tags: %v", excluded, counts)
		}
	}
	if got := sharedTagByName("frontmatter-tag")["frontmatter-tag"]; got.count != 1 || got.drive != 1 || got.note != 0 {
		t.Fatalf("GET /api/v1/tags frontmatter-tag = %+v, want count=1 drive=1 note=0", got)
	}

	// 2. Merge explicit DB tags without mutating .md bytes or ETag.
	wsDir := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	guideDiskPath := filepath.Join(wsDir, "guide.md")
	beforeDoc := getNoteHTTP(t, f.ti, f.aliceCookie, guide.ID)

	mergedSummary, _ := setDriveItemTagsHTTP(t, f, f.aliceCookie, guide.ID, []string{"db-only", "#SHARED", "work/q2"}, false)
	if !slices.Equal(mergedSummary.ExplicitTags, []string{"db-only", "shared", "work/q2"}) ||
		!slices.Equal(mergedSummary.ContentTags, wantInitialContent) ||
		!slices.Equal(mergedSummary.Tags, []string{"db-only", "frontmatter-tag", "inline/child", "shared", "work/q1", "work/q2"}) {
		t.Fatalf("merged PUT summary = %+v", mergedSummary)
	}
	// Shared/work ancestor counts must count guide.md once, not once per source or child.
	counts = driveTagCounts()
	if counts["shared"] != 1 || counts["work"] != 1 || counts["db-only"] != 1 || counts["work/q2"] != 1 {
		t.Fatalf("merged GET /api/v1/drive/tags counts = %v", counts)
	}
	// Verify byte-for-byte preservation on disk and unchanged ETag.
	diskBytes, err := os.ReadFile(guideDiskPath)
	if err != nil {
		t.Fatalf("ReadFile guide.md: %v", err)
	}
	if string(diskBytes) != origContent {
		t.Fatalf("explicit Drive tag edit mutated guide.md bytes: got %q", diskBytes)
	}
	afterDoc := getNoteHTTP(t, f.ti, f.aliceCookie, guide.ID)
	if afterDoc.ETag != beforeDoc.ETag || afterDoc.Content != origContent {
		t.Fatalf("explicit Drive tag edit changed ETag/content: before=%q after=%q", beforeDoc.ETag, afterDoc.ETag)
	}

	// Clearing explicit tags leaves content-sourced tags intact and file bytes untouched.
	clearedSummary, _ := setDriveItemTagsHTTP(t, f, f.aliceCookie, guide.ID, []string{}, false)
	if len(clearedSummary.ExplicitTags) != 0 ||
		!slices.Equal(clearedSummary.ContentTags, wantInitialContent) ||
		!slices.Equal(clearedSummary.Tags, wantInitialContent) {
		t.Fatalf("after clearing explicit tags = %+v", clearedSummary)
	}
	// Bulk explicit tag addition also preserves file bytes and content tags.
	bulkUpdateDriveItemTagsHTTP(t, f, f.aliceCookie, map[string]any{
		"item_ids": []string{guide.ID},
		"add":      []string{"db-keep"},
	})
	if diskBytes, err = os.ReadFile(guideDiskPath); err != nil || string(diskBytes) != origContent {
		t.Fatalf("bulk explicit tag edit mutated guide.md bytes: err=%v bytes=%q", err, diskBytes)
	}

	// 3. Saving standalone .md replaces ONLY source='content' tags and preserves source='explicit'.
	saved := saveMarkdown(guide.ID, afterDoc.ETag, "# Guide\n\nUpdated #updated-inline\n")
	gotAfterSave := getDriveItem(t, f.ti, f.aliceCookie, guide.ID)
	if !slices.Equal(gotAfterSave.ExplicitTags, []string{"db-keep"}) ||
		!slices.Equal(gotAfterSave.ContentTags, []string{"updated-inline"}) ||
		!slices.Equal(gotAfterSave.Tags, []string{"db-keep", "updated-inline"}) {
		t.Fatalf("after markdown save tags = %+v", gotAfterSave)
	}
	counts = driveTagCounts()
	if counts["updated-inline"] != 1 || counts["db-keep"] != 1 || counts["frontmatter-tag"] != 0 || counts["inline"] != 0 {
		t.Fatalf("counts after markdown save = %v", counts)
	}

	// Saving empty markdown clears all content tags while keeping explicit tags.
	saveMarkdown(guide.ID, saved.ETag, "")
	gotEmpty := getDriveItem(t, f.ti, f.aliceCookie, guide.ID)
	if !slices.Equal(gotEmpty.ExplicitTags, []string{"db-keep"}) || len(gotEmpty.ContentTags) != 0 || !slices.Equal(gotEmpty.Tags, []string{"db-keep"}) {
		t.Fatalf("after empty markdown save tags = %+v", gotEmpty)
	}

	// 4. Moves across the Note Folder boundary (folder subtree and single .md file).
	notesFolder := defaultNoteFolder(t, f.ti, f.aliceCookie)
	subFolder := driveCreateFolder(t, f, notesFolder.ID, "Sub", nil)
	vaultNote := createNoteHTTP(t, f, map[string]any{
		"parent_id": subFolder.ID,
		"name":      "vault-note.md",
		"content":   "---\ntags:\n  - vault-yaml\n---\n# Vault\n\nBody #vault/child\n",
	}, nil)
	vaultPDF := successfulUpload(t, f, subFolder.ID, "diagram.pdf", []byte("%PDF-1.4\n"), nil).Item
	setDriveItemTagsHTTP(t, f, f.aliceCookie, vaultPDF.ID, []string{"pdf-tag"}, false)

	// While in Notes/, vault-note.md is Notes-owned (not in Drive tags, never double-counted in GET /api/v1/tags).
	if inNotes := getDriveItem(t, f.ti, f.aliceCookie, vaultNote.ID); len(inNotes.Tags) != 0 || len(inNotes.ContentTags) != 0 {
		t.Fatalf("Note inside Notes/ exposed Drive tags: %+v", inNotes)
	}
	counts = driveTagCounts()
	if counts["vault-yaml"] != 0 || counts["vault"] != 0 || counts["pdf-tag"] != 1 {
		t.Fatalf("Drive counts while Sub is in Notes/ = %v", counts)
	}
	if got := sharedTagByName("vault-yaml")["vault-yaml"]; got.count != 1 || got.note != 1 || got.drive != 0 {
		t.Fatalf("shared tag vault-yaml in Notes = %+v, want count=1 note=1 drive=0", got)
	}

	// Move entire folder subtree Notes/Sub OUT of Notes/ to Drive root: content tags extract immediately!
	driveTransfer(t, f, "", "move", []string{subFolder.ID})
	movedOutNote := getDriveItem(t, f.ti, f.aliceCookie, vaultNote.ID)
	if !slices.Equal(movedOutNote.ContentTags, []string{"vault-yaml", "vault/child"}) ||
		!slices.Equal(movedOutNote.Tags, []string{"vault-yaml", "vault/child"}) {
		t.Fatalf("subtree moved out of Notes/ missing content tags: %+v", movedOutNote)
	}
	counts = driveTagCounts()
	if counts["vault-yaml"] != 1 || counts["vault"] != 1 || counts["vault/child"] != 1 || counts["pdf-tag"] != 1 {
		t.Fatalf("Drive counts after moving Sub out of Notes/ = %v", counts)
	}
	if got := sharedTagByName("vault-yaml")["vault-yaml"]; got.count != 1 || got.note != 0 || got.drive != 1 {
		t.Fatalf("shared tag vault-yaml outside Notes = %+v, want count=1 note=0 drive=1", got)
	}

	// Add explicit tag to vault-note.md, then move Sub BACK INTO Notes/.
	setDriveItemTagsHTTP(t, f, f.aliceCookie, vaultNote.ID, []string{"survived-roundtrip"}, false)
	driveTransfer(t, f, notesFolder.ID, "move", []string{subFolder.ID})

	// Query-time active_note_folders hides Drive tags immediately while preserving explicit DB tags.
	if backInNotes := getDriveItem(t, f.ti, f.aliceCookie, vaultNote.ID); len(backInNotes.Tags) != 0 || len(backInNotes.ExplicitTags) != 0 || len(backInNotes.ContentTags) != 0 {
		t.Fatalf("moved back into Notes/ still exposed Drive tags: %+v", backInNotes)
	}
	counts = driveTagCounts()
	if counts["survived-roundtrip"] != 0 || counts["vault-yaml"] != 0 || counts["vault"] != 0 || counts["pdf-tag"] != 1 {
		t.Fatalf("Drive counts after moving Sub back into Notes/ = %v", counts)
	}
	if got := sharedTagByName("survived-roundtrip"); len(got) != 0 {
		t.Fatalf("explicit tag on Note inside Notes/ leaked into GET /api/v1/tags: %+v", got)
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPut, driveItemsPath+"/"+vaultNote.ID+"/tags", map[string]any{"tags": []string{"blocked"}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "note_folder_markdown")

	// Edit vault-note.md while in Notes/, then move the single file back OUT of Notes/.
	noteDoc := getNoteHTTP(t, f.ti, f.aliceCookie, vaultNote.ID)
	saveMarkdown(vaultNote.ID, noteDoc.ETag, "---\ntags:\n  - vault-yaml\n---\n# Vault\n\nBody #edited-in-notes\n")
	movedSingle := driveTransfer(t, f, "", "move", []string{vaultNote.ID})
	if len(movedSingle) != 1 ||
		!slices.Equal(movedSingle[0].ExplicitTags, []string{"survived-roundtrip"}) ||
		!slices.Equal(movedSingle[0].ContentTags, []string{"edited-in-notes", "vault-yaml"}) ||
		!slices.Equal(movedSingle[0].Tags, []string{"edited-in-notes", "survived-roundtrip", "vault-yaml"}) {
		t.Fatalf("single .md moved back out of Notes/ = %+v", movedSingle)
	}

	// 5. Renaming standalone .md -> .txt clears content tags while keeping explicit tags; .txt -> .md re-extracts them.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+vaultNote.ID, map[string]string{"name": "vault-note.txt"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	asTxt := decodeIsolation[drive.RenameResult](t, body)
	if len(asTxt.ContentTags) != 0 || !slices.Equal(asTxt.ExplicitTags, []string{"survived-roundtrip"}) || !slices.Equal(asTxt.Tags, []string{"survived-roundtrip"}) {
		t.Fatalf("renamed .md -> .txt tags = %+v", asTxt)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+vaultNote.ID, map[string]string{"name": "vault-note.md"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	asMD := decodeIsolation[drive.RenameResult](t, body)
	if !slices.Equal(asMD.ExplicitTags, []string{"survived-roundtrip"}) ||
		!slices.Equal(asMD.ContentTags, []string{"edited-in-notes", "vault-yaml"}) ||
		!slices.Equal(asMD.Tags, []string{"edited-in-notes", "survived-roundtrip", "vault-yaml"}) {
		t.Fatalf("renamed .txt -> .md tags = %+v", asMD)
	}
}

func TestDriveTagSearchShorthandCombinationSortingTrashAndBM25(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)

	hitIDs := func(res drive.SearchResults) []string {
		ids := make([]string, len(res.Items))
		for i, item := range res.Items {
			ids[i] = item.ID
		}
		return ids
	}

	projects := driveCreateFolder(t, f, "", "Projects", nil)
	sub := driveCreateFolder(t, f, projects.ID, "Q2", nil)

	// Items with distinct sizes and modification times for sort + cursor testing.
	fileA := successfulUpload(t, f, sub.ID, "alpha-budget.pdf", []byte("%PDF-1.4\n"+strings.Repeat("a", 500)), nil).Item
	f.ti.Clock.Advance(time.Minute)
	fileB := successfulUpload(t, f, projects.ID, "beta-spec.txt", []byte("plain spec #828 and #foo! literal \"#tag\" text"), nil).Item
	waitForDriveBodyHit(t, f, "828", fileB.ID)
	f.ti.Clock.Advance(time.Minute)
	fileMD := successfulUpload(t, f, projects.ID, "gamma-runbook.md", []byte("---\ntags:\n  - pillb\n---\n# Guide\n\nBody with #urgent/ops.\n"), nil).Item
	f.ti.Clock.Advance(time.Minute)
	hiddenFile := successfulUpload(t, f, projects.ID, ".secret-tagged.txt", []byte("hidden file"), nil).Item
	f.ti.Clock.Advance(time.Minute)
	archivedFile := successfulUpload(t, f, projects.ID, "delta-old.txt", []byte("old doc"), nil).Item
	f.ti.Clock.Advance(time.Minute)
	// BM25 ranking trio: filename match vs tag match vs body match for "zephyr".
	bm25Name := successfulUpload(t, f, "", "zephyr-summary.txt", []byte("unrelated body"), nil).Item
	bm25Tag := successfulUpload(t, f, "", "misc-card.txt", []byte("unrelated body"), nil).Item
	bm25Body := successfulUpload(t, f, "", "notes-archive.txt", []byte("mentions zephyr inside bm25bodyready text"), nil).Item
	waitForDriveBodyHit(t, f, "bm25bodyready", bm25Body.ID)

	setDriveItemTagsHTTP(t, f, f.aliceCookie, fileA.ID, []string{"pilla/sub", "urgent"}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, fileB.ID, []string{"pillb"}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, archivedFile.ID, []string{"pilla", "urgent", "archived"}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, hiddenFile.ID, []string{"pilla", "urgent"}, true)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, sub.ID, []string{"pilla"}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, bm25Tag.ID, []string{"zephyr"}, false)

	// 1. Repeatable ?tag= params (OR semantics + nested ancestor match) with no free-text query
	//    returns matching Drive items (files and folders) with parent paths and structured tags[].
	orRes := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"tag": {"pillA", "PILLB"}, "sort": {"name"}})
	wantOR := []string{fileA.ID, fileB.ID, archivedFile.ID, fileMD.ID, sub.ID}
	if !slices.Equal(hitIDs(orRes), wantOR) || orRes.TotalCount != len(wantOR) {
		t.Fatalf("GET /api/v1/drive/search?tag=pillA&tag=PILLB = %v (total=%d), want %v", hitIDs(orRes), orRes.TotalCount, wantOR)
	}
	if orRes.Items[0].Path != "Projects/Q2/alpha-budget.pdf" || orRes.Items[0].ParentID != sub.ID {
		t.Fatalf("expected parent path and parent_id on tag-only hit, got %+v", orRes.Items[0])
	}
	if !slices.Equal(orRes.Items[0].Tags, []string{"pilla/sub", "urgent"}) {
		t.Fatalf("fileA search hit tags = %v, want [pilla/sub urgent]", orRes.Items[0].Tags)
	}
	if !slices.Equal(orRes.Items[3].Tags, []string{"pillb", "urgent/ops"}) {
		t.Fatalf("fileMD search hit tags = %v, want [pillb urgent/ops]", orRes.Items[3].Tags)
	}

	// 2. Combined (pillA OR pillB) AND #urgent -#archived (both #tag shorthand and tag: alias).
	for _, q := range []string{"#urgent -#archived", "tag:urgent -tag:archived"} {
		comb := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{
			"tag":  {"pilla", "pillb"},
			"q":    {q},
			"sort": {"name"},
		})
		wantComb := []string{fileA.ID, fileMD.ID}
		if !slices.Equal(hitIDs(comb), wantComb) || comb.TotalCount != 2 {
			t.Fatalf("combined query %q = %v (total=%d), want %v", q, hitIDs(comb), comb.TotalCount, wantComb)
		}
	}

	// 3. include_hidden=true surfaces tagged hidden dotfiles; default hides them.
	withHidden := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{
		"tag":            {"pilla"},
		"q":              {"#urgent -#archived"},
		"include_hidden": {"true"},
		"sort":           {"name"},
	})
	wantHidden := []string{hiddenFile.ID, fileA.ID}
	if !slices.Equal(hitIDs(withHidden), wantHidden) {
		t.Fatalf("include_hidden tag search = %v, want %v", hitIDs(withHidden), wantHidden)
	}

	// 4. Sorting (newest, oldest, size) and cursor pagination on pure tag queries + mismatched cursor 422.
	p1 := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"tag": {"pilla", "pillb"}, "q": {"#urgent -#archived"}, "sort": {"size"}, "limit": {"1"}})
	if p1.TotalCount != 2 || len(p1.Items) != 1 || p1.Items[0].ID != fileA.ID || !p1.HasMore || p1.NextCursor == nil {
		t.Fatalf("sort=size page1 = %+v, want fileA first", p1)
	}
	p2 := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"tag": {"pilla", "pillb"}, "q": {"#urgent -#archived"}, "sort": {"size"}, "limit": {"1"}, "cursor": {*p1.NextCursor}})
	if p2.TotalCount != 2 || len(p2.Items) != 1 || p2.Items[0].ID != fileMD.ID || p2.HasMore || p2.NextCursor != nil {
		t.Fatalf("sort=size page2 = %+v, want fileMD second", p2)
	}
	// Mismatched tag param with cursor returns 422.
	badCurResp, badCurBody := doJSONReq(t, f.ti, http.MethodGet,
		driveSearchPath+"?"+url.Values{"tag": {"pilla"}, "q": {"#urgent -#archived"}, "sort": {"size"}, "cursor": {*p1.NextCursor}}.Encode(),
		nil, f.aliceCookie, nil)
	assertAccountStatus(t, badCurResp, badCurBody, http.StatusUnprocessableEntity, "")

	newest := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"tag": {"pilla", "pillb"}, "q": {"#urgent -#archived"}, "sort": {"newest"}})
	if !slices.Equal(hitIDs(newest), []string{fileMD.ID, fileA.ID}) {
		t.Fatalf("sort=newest = %v, want [fileMD fileA]", hitIDs(newest))
	}
	oldest := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"tag": {"pilla", "pillb"}, "q": {"#urgent -#archived"}, "sort": {"oldest"}})
	if !slices.Equal(hitIDs(oldest), []string{fileA.ID, fileMD.ID}) {
		t.Fatalf("sort=oldest = %v, want [fileA fileMD]", hitIDs(oldest))
	}

	// 5. Invalid repeatable tag param returns 422 invalid_tag; >20 tags returns 422.
	badTagResp, badTagBody := doJSONReq(t, f.ti, http.MethodGet, driveSearchPath+"?tag=%23828", nil, f.aliceCookie, nil)
	assertAccountStatus(t, badTagResp, badTagBody, http.StatusUnprocessableEntity, "invalid_tag")
	manyTags := url.Values{}
	for i := range 21 {
		manyTags.Add("tag", fmt.Sprintf("many-%02d", i))
	}
	tooManyResp, tooManyBody := doJSONReq(t, f.ti, http.MethodGet, driveSearchPath+"?"+manyTags.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, tooManyResp, tooManyBody, http.StatusUnprocessableEntity, "")

	// 6. Plain-text fallback for #828, #foo!, and "#tag" never returns 422 and finds literal content.
	for _, plainQ := range []string{"#828", "#foo!", `"#tag"`} {
		res := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {plainQ}})
		if res.TotalCount != 1 || len(res.Items) != 1 || res.Items[0].ID != fileB.ID {
			t.Fatalf("plain-text fallback query %q = %+v, want fileB %s", plainQ, res, fileB.ID)
		}
	}

	// 7. BM25 ranking: name (10.0) > tags (8.0) > body_text (1.0).
	bm25Res := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"zephyr"}, "sort": {"relevance"}})
	wantBM25 := []string{bm25Name.ID, bm25Tag.ID, bm25Body.ID}
	if !slices.Equal(hitIDs(bm25Res), wantBM25) {
		t.Fatalf("BM25 relevance order for zephyr = %v, want [name=%s tag=%s body=%s]", hitIDs(bm25Res), bm25Name.ID, bm25Tag.ID, bm25Body.ID)
	}

	// 8. Note Folder .md boundary: moving a tagged .md into Notes/ hides it from Drive #tag search;
	//    moving it back out restores Drive #tag search immediately.
	notesFolder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Notes")
	setDriveItemTagsHTTP(t, f, f.aliceCookie, fileMD.ID, []string{"roundtrip-only"}, false)
	if beforeMove := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"#roundtrip-only"}}); beforeMove.TotalCount != 1 {
		t.Fatalf("expected fileMD before moving into Notes/, got %+v", beforeMove)
	}
	driveTransfer(t, f, notesFolder.ID, "move", []string{fileMD.ID})
	if inNotes := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"#roundtrip-only"}}); inNotes.TotalCount != 0 {
		t.Fatalf("Note Folder .md leaked into Drive #tag search: %+v", inNotes)
	}
	if inNotesPlain := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"roundtrip-only"}}); inNotesPlain.TotalCount != 0 {
		t.Fatalf("Note Folder .md leaked into Drive drive_fts.tags plain search: %+v", inNotesPlain)
	}
	if inNotesNeg := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"gamma-runbook -#archived"}}); slices.Contains(hitIDs(inNotesNeg), fileMD.ID) {
		t.Fatalf("Note Folder .md leaked into Drive negative-tag search: %+v", inNotesNeg)
	}
	driveTransfer(t, f, projects.ID, "move", []string{fileMD.ID})
	if backOut := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"#roundtrip-only"}}); backOut.TotalCount != 1 || backOut.Items[0].ID != fileMD.ID {
		t.Fatalf("expected fileMD after moving back out of Notes/, got %+v", backOut)
	}
	if backOutNeg := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"gamma-runbook -#archived"}}); !slices.Contains(hitIDs(backOutNeg), fileMD.ID) {
		t.Fatalf("expected standalone fileMD in Drive negative-tag search after leaving Notes/, got %+v", backOutNeg)
	}

	// 9. Trash lifecycle: trashing removes item from active #tag search, surfaces in in:trash #tag
	//    with tags[] hydrated, restoring brings it back, and permanent purge removes it.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, map[string]any{"item_ids": []string{fileA.ID}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	if activeAfterTrash := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"#pilla #urgent -#archived"}}); activeAfterTrash.TotalCount != 0 {
		t.Fatalf("trashed item appeared in active #tag search: %+v", activeAfterTrash)
	}
	trashTagRes := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"in:trash #pilla #urgent"}})
	if trashTagRes.TotalCount != 1 || len(trashTagRes.Items) != 1 || trashTagRes.Items[0].ID != fileA.ID || !trashTagRes.Items[0].InTrash {
		t.Fatalf("in:trash #pilla #urgent = %+v, want trashed fileA %s", trashTagRes, fileA.ID)
	}
	if !slices.Equal(trashTagRes.Items[0].Tags, []string{"pilla/sub", "urgent"}) {
		t.Fatalf("trashed search hit tags = %v, want [pilla/sub urgent]", trashTagRes.Items[0].Tags)
	}
	trashParamRes := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"in_trash": {"true"}, "tag": {"pilla"}})
	if trashParamRes.TotalCount != 1 || trashParamRes.Items[0].ID != fileA.ID {
		t.Fatalf("in_trash=true&tag=pilla = %+v, want fileA %s", trashParamRes, fileA.ID)
	}

	// Restore and verify active search returns fileA again.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveTrashPath+"/"+fileA.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if restored := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"#pilla #urgent -#archived"}}); restored.TotalCount != 1 || restored.Items[0].ID != fileA.ID {
		t.Fatalf("restored item missing from active #tag search: %+v", restored)
	}

	// Bulk tag mutation makes tags immediately searchable.
	bulkUpdateDriveItemTagsHTTP(t, f, f.aliceCookie, map[string]any{
		"item_ids": []string{fileA.ID, fileB.ID},
		"add":      []string{"bulk-searchable"},
	})
	bulkSearch := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"#bulk-searchable"}, "sort": {"name"}})
	if !slices.Equal(hitIDs(bulkSearch), []string{fileA.ID, fileB.ID}) {
		t.Fatalf("bulk tagged search = %v, want [%s %s]", hitIDs(bulkSearch), fileA.ID, fileB.ID)
	}

	// 10. Trashed .md file that came from Notes/ behaves consistently across in:trash #tag,
	//     in:trash plain-text drive_fts.tags, and SearchHit.Tags (once trashed it is no longer
	//     in an active Note Folder).
	driveTransfer(t, f, notesFolder.ID, "move", []string{fileMD.ID})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, map[string]any{"item_ids": []string{fileMD.ID}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	trashedNoteTag := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"in:trash #roundtrip-only"}})
	if trashedNoteTag.TotalCount != 1 || trashedNoteTag.Items[0].ID != fileMD.ID || !slices.Contains(trashedNoteTag.Items[0].Tags, "roundtrip-only") {
		t.Fatalf("in:trash #roundtrip-only = %+v, want trashed fileMD with tag", trashedNoteTag)
	}
	trashedNotePlain := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"in:trash roundtrip-only"}})
	if trashedNotePlain.TotalCount != 1 || trashedNotePlain.Items[0].ID != fileMD.ID {
		t.Fatalf("in:trash plain-text roundtrip-only = %+v, want trashed fileMD", trashedNotePlain)
	}
}

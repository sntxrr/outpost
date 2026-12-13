package app_test

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

func TestSharedTagsAndTaskTagsCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	// Alice has a Note, a Task, and a Drive file with private tags + a shared tag name.
	aliceNote := createNoteHTTP(t, f, map[string]any{
		"name":    "Alice Secret.md",
		"content": "# Alice\n\n#alicesecret/note #common\n",
	}, nil)
	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Alice private tagged task",
		"tags":  []string{"alicesecret/task", "common"},
	})
	aliceDrive := successfulUpload(t, f, "", "alice-secret.txt", []byte("alice drive"), nil).Item
	setDriveItemTagsHTTP(t, f, f.aliceCookie, aliceDrive.ID, []string{"alicesecret/drive", "common"}, false)

	// Bob has his own Note, Task, and Drive file with private tags + same "common" tag name.
	bobFixture := isolationFixture{ti: f.ti, aliceCookie: f.bobCookie}
	bobNote := createNoteHTTP(t, bobFixture, map[string]any{
		"name":    "Bob Secret.md",
		"content": "# Bob\n\n#bobsecret/note #common\n",
	}, nil)
	bobTask := createTaskHTTP(t, f, f.bobCookie, map[string]any{
		"title": "Bob private tagged task",
		"tags":  []string{"bobsecret/task", "common"},
	})
	bobDrive := successfulUpload(t, bobFixture, "", "bob-secret.txt", []byte("bob drive"), nil).Item
	setDriveItemTagsHTTP(t, f, f.bobCookie, bobDrive.ID, []string{"bobsecret/drive", "common"}, false)

	// Admin has her own Note, Task, and Drive file with private tags + same "common" tag name.
	adminFixture := isolationFixture{ti: f.ti, aliceCookie: f.adminCookie}
	adminNote := createNoteHTTP(t, adminFixture, map[string]any{
		"name":    "Admin Secret.md",
		"content": "# Admin\n\n#adminsecret/note #common\n",
	}, nil)
	adminTask := createTaskHTTP(t, f, f.adminCookie, map[string]any{
		"title": "Admin private tagged task",
		"tags":  []string{"adminsecret/task", "common"},
	})
	adminDrive := successfulUpload(t, adminFixture, "", "admin-secret.txt", []byte("admin drive"), nil).Item
	setDriveItemTagsHTTP(t, f, f.adminCookie, adminDrive.ID, []string{"adminsecret/drive", "common"}, false)

	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth token exchange status %d", status)
	}

	// Capture Alice's sort=count cursors for Notes and Drive tags so we can verify cross-workspace rejection.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/tags?sort=count&limit=1", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceNoteTagsPage := decodeIsolation[drive.NoteTagList](t, body)
	if aliceNoteTagsPage.NextCursor == nil {
		t.Fatalf("expected Alice sort=count next_cursor, got %+v", aliceNoteTagsPage)
	}
	aliceDriveTagsPage := listDriveTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"sort": {"count"}, "limit": {"1"}})
	if aliceDriveTagsPage.NextCursor == nil {
		t.Fatalf("expected Alice drive sort=count next_cursor, got %+v", aliceDriveTagsPage)
	}
	aliceDriveNamePage := listDriveTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"sort": {"name"}, "limit": {"1"}})
	if aliceDriveNamePage.NextCursor == nil {
		t.Fatalf("expected Alice drive sort=name next_cursor, got %+v", aliceDriveNamePage)
	}
	// Create a second tagged Alice Drive file so Alice gets a Drive tag-search cursor for cross-workspace rejection checks.
	aliceDrive2 := successfulUpload(t, f, "", "alice-secret-2.txt", []byte("alice drive 2"), nil).Item
	setDriveItemTagsHTTP(t, f, f.aliceCookie, aliceDrive2.ID, []string{"alicesecret/extra"}, false)
	aliceDriveSearchPage := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"tag": {"alicesecret"}, "sort": {"name"}, "limit": {"1"}})
	if aliceDriveSearchPage.NextCursor == nil {
		t.Fatalf("expected Alice drive tag-search next_cursor, got %+v", aliceDriveSearchPage)
	}

	callers := []struct {
		name            string
		cookie          *http.Cookie
		headers         map[string]string
		wantTaskID      string
		wantNoteID      string
		wantDriveID     string
		wantOwnTag      string
		wantOwnNoteTag  string
		wantOwnDriveTag string
		wantCommonCnt   int64
		forbiddenTags   []string
	}{
		{"Alice session", f.aliceCookie, nil, aliceTask.ID, aliceNote.ID, aliceDrive.ID, "alicesecret/task", "alicesecret/note", "alicesecret/drive", 3, []string{"bobsecret", "bobsecret/note", "bobsecret/task", "bobsecret/drive", "adminsecret", "adminsecret/note", "adminsecret/task", "adminsecret/drive"}},
		{"Bob session", f.bobCookie, nil, bobTask.ID, bobNote.ID, bobDrive.ID, "bobsecret/task", "bobsecret/note", "bobsecret/drive", 3, []string{"alicesecret", "alicesecret/note", "alicesecret/task", "alicesecret/drive", "alicesecret/extra", "adminsecret", "adminsecret/note", "adminsecret/task", "adminsecret/drive"}},
		{"Bob Bearer", nil, bearer(tokens.Access), bobTask.ID, bobNote.ID, bobDrive.ID, "bobsecret/task", "bobsecret/note", "bobsecret/drive", 3, []string{"alicesecret", "alicesecret/note", "alicesecret/task", "alicesecret/drive", "alicesecret/extra", "adminsecret", "adminsecret/note", "adminsecret/task", "adminsecret/drive"}},
		{"Admin session", f.adminCookie, nil, adminTask.ID, adminNote.ID, adminDrive.ID, "adminsecret/task", "adminsecret/note", "adminsecret/drive", 3, []string{"alicesecret", "alicesecret/note", "alicesecret/task", "alicesecret/drive", "alicesecret/extra", "bobsecret", "bobsecret/note", "bobsecret/task", "bobsecret/drive"}},
	}

	for _, caller := range callers {
		t.Run(caller.name, func(t *testing.T) {
			// 1. GET /api/v1/tags only exposes caller's own tags and counts, ignoring foreign workspace_id query params.
			shared := listSharedTagsHTTP(t, f, caller.cookie, caller.headers, url.Values{
				"workspace_id": {f.alice.WorkspaceID},
			})
			foundCommon := false
			for _, item := range shared.Items {
				for _, bad := range caller.forbiddenTags {
					if item.Path == bad {
						t.Fatalf("GET /api/v1/tags leaked foreign tag %q to %s", bad, caller.name)
					}
				}
				if item.Path == "common" {
					foundCommon = true
					if item.Count != caller.wantCommonCnt || item.DriveCount != 1 {
						t.Fatalf("common tag counts for %s = (count=%d, drive=%d), want (count=%d, drive=1)", caller.name, item.Count, item.DriveCount, caller.wantCommonCnt)
					}
				}
			}
			if !foundCommon {
				t.Fatalf("expected 'common' tag for %s, got %+v", caller.name, shared.Items)
			}

			// Prefix lookup for Alice's secret tag returns 0 items for Bob/Admin.
			if caller.wantTaskID != aliceTask.ID {
				probe := listSharedTagsHTTP(t, f, caller.cookie, caller.headers, url.Values{"prefix": {"alicesecret"}})
				if len(probe.Items) != 0 {
					t.Fatalf("prefix=alicesecret leaked to %s: %+v", caller.name, probe.Items)
				}
			}

			// 2. GET /api/v1/tasks/tags only exposes caller's own Task tags.
			taskTags := listTaskTagsHTTP(t, f, caller.cookie, caller.headers)
			seenOwn := false
			for _, tt := range taskTags.Items {
				if tt.Path == caller.wantOwnTag {
					seenOwn = true
				}
				for _, bad := range caller.forbiddenTags {
					if tt.Path == bad {
						t.Fatalf("GET /api/v1/tasks/tags leaked foreign tag %q to %s", bad, caller.name)
					}
				}
			}
			if !seenOwn {
				t.Fatalf("GET /api/v1/tasks/tags missing own tag %q for %s: %+v", caller.wantOwnTag, caller.name, taskTags.Items)
			}

			// 3. GET /api/v1/tasks?tag=common and GET /api/v1/search?q=tag:common never leak foreign tasks.
			resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?tag=common", nil, caller.cookie, caller.headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			page := decodeIsolation[struct {
				Items []tasks.TaskResource `json:"items"`
			}](t, body)
			if len(page.Items) != 1 || page.Items[0].ID != caller.wantTaskID {
				t.Fatalf("GET /api/v1/tasks?tag=common for %s = %+v, want only %s", caller.name, page.Items, caller.wantTaskID)
			}

			for _, unifiedQ := range []string{"tag:common", "#common"} {
				unified := searchWorkspace(t, f, caller.cookie, caller.headers, url.Values{"q": {unifiedQ}})
				if len(unified.Tasks) != 1 || unified.Tasks[0].ID != caller.wantTaskID {
					t.Fatalf("unified %q tasks for %s = %+v, want only %s", unifiedQ, caller.name, unified.Tasks, caller.wantTaskID)
				}
				if len(unified.Notes) != 1 || unified.Notes[0].ID != caller.wantNoteID {
					t.Fatalf("unified %q notes for %s = %+v, want only %s", unifiedQ, caller.name, unified.Notes, caller.wantNoteID)
				}
				if len(unified.Drive) != 1 || unified.Drive[0].ID != caller.wantDriveID {
					t.Fatalf("unified %q drive for %s = %+v, want only %s", unifiedQ, caller.name, unified.Drive, caller.wantDriveID)
				}
				for _, hitTags := range [][]string{unified.Tasks[0].Tags, unified.Notes[0].Tags, unified.Drive[0].Tags} {
					if len(hitTags) == 0 {
						t.Fatalf("unified %q missing structured tags[] for %s", unifiedQ, caller.name)
					}
					for _, tag := range hitTags {
						for _, bad := range caller.forbiddenTags {
							if tag == bad {
								t.Fatalf("unified %q leaked foreign tag %q to %s", unifiedQ, bad, caller.name)
							}
						}
					}
				}
			}

			// 3b. GET /api/v1/notes/tags?sort=count only exposes caller's own Note tags and counts.
			resp, body = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/tags?sort=count", nil, caller.cookie, caller.headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			noteTags := decodeIsolation[drive.NoteTagList](t, body)
			seenOwnNoteTag := false
			for _, nt := range noteTags.Items {
				if nt.Path == caller.wantOwnNoteTag {
					seenOwnNoteTag = true
				}
				if nt.Path == "common" && nt.Count != 1 {
					t.Fatalf("GET /api/v1/notes/tags?sort=count common count for %s = %d, want 1", caller.name, nt.Count)
				}
				for _, bad := range caller.forbiddenTags {
					if nt.Path == bad {
						t.Fatalf("GET /api/v1/notes/tags?sort=count leaked foreign tag %q to %s", bad, caller.name)
					}
				}
			}
			if !seenOwnNoteTag {
				t.Fatalf("GET /api/v1/notes/tags?sort=count missing own tag %q for %s: %+v", caller.wantOwnNoteTag, caller.name, noteTags.Items)
			}
			if caller.wantNoteID != aliceNote.ID {
				resp, body = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/tags?sort=count&cursor="+url.QueryEscape(*aliceNoteTagsPage.NextCursor), nil, caller.cookie, caller.headers)
				assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")
			}

			// 3c. Repeatable tag params on GET /api/v1/notes/search and GET /api/v1/notes never leak foreign Notes.
			multiTagQuery := url.Values{"tag": {"common", "alicesecret/note", "bobsecret/note", "adminsecret/note"}}.Encode()
			resp, body = doJSONReq(t, f.ti, http.MethodGet, notesSearchPath+"?"+multiTagQuery, nil, caller.cookie, caller.headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			noteSearch := decodeIsolation[drive.NoteSearchResults](t, body)
			if noteSearch.TotalCount != 1 || len(noteSearch.Items) != 1 || noteSearch.Items[0].ID != caller.wantNoteID {
				t.Fatalf("GET /api/v1/notes/search?%s for %s = %+v, want only %s", multiTagQuery, caller.name, noteSearch, caller.wantNoteID)
			}

			resp, body = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"?"+multiTagQuery, nil, caller.cookie, caller.headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			noteList := decodeIsolation[drive.NoteList](t, body)
			if len(noteList.Items) != 1 || noteList.Items[0].ID != caller.wantNoteID {
				t.Fatalf("GET /api/v1/notes?%s for %s = %+v, want only %s", multiTagQuery, caller.name, noteList, caller.wantNoteID)
			}
			// 3d. GET /api/v1/drive/tags (sort=count and sort=name) only exposes caller's own Drive tags and rejects foreign cursors.
			for _, sortMode := range []string{"count", "name"} {
				driveTags := listDriveTagsHTTP(t, f, caller.cookie, caller.headers, url.Values{"sort": {sortMode}})
				seenOwnDriveTag := false
				for _, dt := range driveTags.Items {
					if dt.Path == caller.wantOwnDriveTag {
						seenOwnDriveTag = true
					}
					if dt.Path == "common" && dt.Count != 1 {
						t.Fatalf("GET /api/v1/drive/tags?sort=%s common count for %s = %d, want 1", sortMode, caller.name, dt.Count)
					}
					for _, bad := range caller.forbiddenTags {
						if dt.Path == bad {
							t.Fatalf("GET /api/v1/drive/tags?sort=%s leaked foreign tag %q to %s", sortMode, bad, caller.name)
						}
					}
				}
				if !seenOwnDriveTag {
					t.Fatalf("GET /api/v1/drive/tags?sort=%s missing own tag %q for %s: %+v", sortMode, caller.wantOwnDriveTag, caller.name, driveTags.Items)
				}
			}
			if caller.wantNoteID != aliceNote.ID {
				resp, body = doJSONReq(t, f.ti, http.MethodGet, driveTagsPath+"?sort=count&cursor="+url.QueryEscape(*aliceDriveTagsPage.NextCursor), nil, caller.cookie, caller.headers)
				assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")
				resp, body = doJSONReq(t, f.ti, http.MethodGet, driveTagsPath+"?sort=name&cursor="+url.QueryEscape(*aliceDriveNamePage.NextCursor), nil, caller.cookie, caller.headers)
				assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")
			}

			// 3e. GET /api/v1/drive/search with repeatable tag params and #tag shorthand never leaks foreign Drive items,
			//     never exposes foreign tags on hits, and rejects foreign Drive tag-search cursors.
			driveMultiTag := searchDrive(t, f.ti, caller.cookie, caller.headers, url.Values{
				"tag": {"common", "alicesecret/drive", "bobsecret/drive", "adminsecret/drive"},
			})
			if driveMultiTag.TotalCount != 1 || len(driveMultiTag.Items) != 1 || driveMultiTag.Items[0].ID != caller.wantDriveID {
				t.Fatalf("GET /api/v1/drive/search multi-tag for %s = %+v, want only %s", caller.name, driveMultiTag, caller.wantDriveID)
			}
			for _, tag := range driveMultiTag.Items[0].Tags {
				for _, bad := range caller.forbiddenTags {
					if tag == bad {
						t.Fatalf("GET /api/v1/drive/search hit leaked foreign tag %q to %s", bad, caller.name)
					}
				}
			}
			driveHash := searchDrive(t, f.ti, caller.cookie, caller.headers, url.Values{"q": {"#common"}})
			if driveHash.TotalCount != 1 || len(driveHash.Items) != 1 || driveHash.Items[0].ID != caller.wantDriveID {
				t.Fatalf("GET /api/v1/drive/search?q=#common for %s = %+v, want only %s", caller.name, driveHash, caller.wantDriveID)
			}
			if caller.wantDriveID != aliceDrive.ID {
				probeDrive := searchDrive(t, f.ti, caller.cookie, caller.headers, url.Values{"q": {"#alicesecret"}})
				if probeDrive.TotalCount != 0 || len(probeDrive.Items) != 0 {
					t.Fatalf("GET /api/v1/drive/search?q=#alicesecret leaked to %s: %+v", caller.name, probeDrive)
				}
				resp, body = doJSONReq(t, f.ti, http.MethodGet,
					driveSearchPath+"?"+url.Values{"tag": {"alicesecret"}, "sort": {"name"}, "limit": {"1"}, "cursor": {*aliceDriveSearchPage.NextCursor}}.Encode(),
					nil, caller.cookie, caller.headers)
				assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")
			}
		})
	}

	// 4. Bulk tag action with mixed/foreign task IDs returns 404 without mutating either task.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "tag",
		"task_ids": []string{bobTask.ID, aliceTask.ID},
		"add_tags": []string{"injected"},
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	if got := getTaskHTTP(t, f, f.aliceCookie, aliceTask.ID); len(got.Tags) != 2 {
		t.Fatalf("foreign bulk tag mutated Alice's task tags: %v", got.Tags)
	}
	if got := getTaskHTTP(t, f, f.bobCookie, bobTask.ID); len(got.Tags) != 2 {
		t.Fatalf("failed mixed bulk tag mutated Bob's task tags: %v", got.Tags)
	}

	// 5. Bulk Drive tag mutation with mixed/foreign Drive item IDs returns 404 without mutating either item.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveBulkTagsPath, map[string]any{
		"item_ids": []string{bobDrive.ID, aliceDrive.ID},
		"add":      []string{"injected-drive"},
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	if got := getDriveItem(t, f.ti, f.aliceCookie, aliceDrive.ID); len(got.Tags) != 2 {
		t.Fatalf("foreign bulk Drive tag mutated Alice's item tags: %v", got.Tags)
	}
	if got := getDriveItem(t, f.ti, f.bobCookie, bobDrive.ID); len(got.Tags) != 2 {
		t.Fatalf("failed mixed bulk Drive tag mutated Bob's item tags: %v", got.Tags)
	}
}

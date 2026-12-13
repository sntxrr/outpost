package app_test

import (
	"net/http"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	sharedTagsPath = "/api/v1/tags"
	taskTagsPath   = "/api/v1/tasks/tags"
	noteTagsPath   = "/api/v1/notes/tags"
)

func listSharedTagsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, headers map[string]string, params url.Values) tasks.SharedTagList {
	t.Helper()
	path := sharedTagsPath
	if len(params) > 0 {
		path += "?" + params.Encode()
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("shared tags Cache-Control = %q, want private, no-store", got)
	}
	return decodeIsolation[tasks.SharedTagList](t, body)
}

func listTaskTagsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, headers map[string]string) tasks.TaskTagList {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, taskTagsPath, nil, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("task tags Cache-Control = %q, want private, no-store", got)
	}
	return decodeIsolation[tasks.TaskTagList](t, body)
}

func listNoteTagsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie) drive.NoteTagList {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, noteTagsPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[drive.NoteTagList](t, body)
}

func TestSharedTagsMergeRankingAndLimit(t *testing.T) {
	t.Parallel()
	// Start the fake clock 24h ahead of real wall-clock time so newly created
	// Note files on disk (whose filesystem mtime uses host wall clock and may
	// be re-indexed by the background watcher) are always strictly older than
	// Tasks created on the fake clock.
	start := time.Now().UTC().Truncate(time.Second).Add(24 * time.Hour)
	f := newSingleUserFixture(t, testutil.WithStartTime(start))

	// Create Notes with tags (mixed-case, nested, and note-only).
	createNoteHTTP(t, f, map[string]any{
		"name":    "Outpost Plan.md",
		"content": "# Outpost Plan\n\n#Project/Outpost #Shared #NoteOnly\n",
	}, nil)
	createNoteHTTP(t, f, map[string]any{
		"name":    "Outbox Notes.md",
		"content": "# Outbox\n\n#Outbox #Shared\n",
	}, nil)

	// Create Tasks with advancing clock so MRU ordering is strictly ordered.
	f.ti.Clock.Set(start.Add(1 * time.Minute))
	t1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Ship outpost sync",
		"tags":  []string{"#project/outpost", "Shared", "alpha"},
	})
	f.ti.Clock.Set(start.Add(2 * time.Minute))
	createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Outline quarterly roadmap",
		"tags":  []string{"outline", "beta"},
	})
	f.ti.Clock.Set(start.Add(3 * time.Minute))
	createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Prepare outline slides",
		"tags":  []string{"outline", "gamma"},
	})
	f.ti.Clock.Set(start.Add(4 * time.Minute))
	createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "House chores",
		"tags":  []string{"home", "delta", "epsilon"},
	})
	f.ti.Clock.Set(start.Add(5 * time.Minute))
	createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Latest errand",
		"tags":  []string{"zeta", "eta"},
	})
	// Archived and trashed tasks must not contribute to active tag counts.
	f.ti.Clock.Set(start.Add(6 * time.Minute))
	archivedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Old archived task",
		"tags":  []string{"archived-only", "shared"},
	})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+archivedTask.ID+"/archive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	trashedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Trashed task",
		"tags":  []string{"trashed-only", "shared"},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+trashedTask.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// 1. Bare '#' / empty prefix returns at most 8 most recently used tags (newest first).
	mru := listSharedTagsHTTP(t, f, f.aliceCookie, nil, nil)
	if len(mru.Items) != 8 {
		t.Fatalf("MRU shared tags len = %d, want 8 (%+v)", len(mru.Items), mru.Items)
	}
	// Latest task tags (eta, zeta at +5m) must come first, then +4m tags (delta, epsilon, home),
	// and archived-only / trashed-only must be absent.
	for _, item := range mru.Items {
		if item.Path == "archived-only" || item.Path == "trashed-only" {
			t.Fatalf("inactive tag leaked into GET /api/v1/tags: %+v", item)
		}
	}
	if mru.Items[0].Path != "eta" || mru.Items[1].Path != "zeta" {
		t.Fatalf("top 2 MRU tags = [%s, %s], want [eta, zeta] (all: %+v)", mru.Items[0].Path, mru.Items[1].Path, mru.Items)
	}

	// 2. Case-insensitive merge: "shared" sums 2 Notes + 1 active Task = 3, newest timestamp from task (+1m).
	sharedRes := listSharedTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"prefix": {"#ShArEd"}})
	if len(sharedRes.Items) != 1 {
		t.Fatalf("prefix=#ShArEd got %+v, want 1 item", sharedRes.Items)
	}
	gotShared := sharedRes.Items[0]
	if gotShared.Path != "shared" || gotShared.Count != 3 || gotShared.NoteCount != 2 || gotShared.TaskCount != 1 {
		t.Fatalf("merged shared tag = %+v, want path=shared count=3 note=2 task=1", gotShared)
	}
	wantSharedTS := start.Add(1 * time.Minute)
	if gotShared.LastUsedAt == nil || !gotShared.LastUsedAt.Equal(wantSharedTS) {
		t.Fatalf("merged shared last_used_at = %v, want %v", gotShared.LastUsedAt, wantSharedTS)
	}

	// 3. Prefix + nested-segment ranking with count tie-breaking:
	// Query "out" matches:
	//   - prefix matches: "outline" (count=2) before "outbox" (count=1)
	//   - nested-segment prefix match: "project/outpost" (count=2, 1 Note + 1 Task)
	outRes := listSharedTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"prefix": {"out"}})
	gotOutPaths := make([]string, len(outRes.Items))
	for i, item := range outRes.Items {
		gotOutPaths[i] = item.Path
	}
	wantOutPaths := []string{"outline", "outbox", "project/outpost"}
	if !slices.Equal(gotOutPaths, wantOutPaths) {
		t.Fatalf("prefix=out order = %v, want %v (items: %+v)", gotOutPaths, wantOutPaths, outRes.Items)
	}
	if outRes.Items[2].NoteCount != 1 || outRes.Items[2].TaskCount != 1 || outRes.Items[2].Count != 2 {
		t.Fatalf("project/outpost merged counts = %+v, want note=1 task=1 count=2", outRes.Items[2])
	}

	// 4. Limit cap respected; > 8 rejected with 422.
	limited := listSharedTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"limit": {"3"}})
	if len(limited.Items) != 3 {
		t.Fatalf("limit=3 returned %d items", len(limited.Items))
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, sharedTagsPath+"?limit=9", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	// 5. GET /api/v1/notes/tags stays strictly Notes-only (unchanged).
	noteTags := listNoteTagsHTTP(t, f, f.aliceCookie)
	noteTagCounts := make(map[string]int, len(noteTags.Items))
	for _, nt := range noteTags.Items {
		noteTagCounts[nt.Path] = nt.Count
	}
	if noteTagCounts["shared"] != 2 || noteTagCounts["project/outpost"] != 1 || noteTagCounts["project"] != 1 || noteTagCounts["noteonly"] != 1 {
		t.Fatalf("GET /api/v1/notes/tags = %+v, want Notes-only counts", noteTags.Items)
	}
	if _, leaked := noteTagCounts["home"]; leaked {
		t.Fatalf("Task-only tag leaked into GET /api/v1/notes/tags: %+v", noteTags.Items)
	}

	// 6. GET /api/v1/tasks/tags returns nested Task tags only (including ancestor "project"), excluding Notes-only/archived/trashed.
	taskTags := listTaskTagsHTTP(t, f, f.aliceCookie, nil)
	taskTagCounts := make(map[string]int64, len(taskTags.Items))
	for _, tt := range taskTags.Items {
		taskTagCounts[tt.Path] = tt.Count
	}
	if taskTagCounts["project"] != 1 || taskTagCounts["project/outpost"] != 1 || taskTagCounts["outline"] != 2 || taskTagCounts["shared"] != 1 {
		t.Fatalf("GET /api/v1/tasks/tags = %+v, unexpected counts", taskTags.Items)
	}
	for _, forbidden := range []string{"noteonly", "outbox", "archived-only", "trashed-only"} {
		if _, found := taskTagCounts[forbidden]; found {
			t.Fatalf("unexpected tag %q in GET /api/v1/tasks/tags: %+v", forbidden, taskTags.Items)
		}
	}

	// 7. Restoring trashed task brings its tags back into active counts.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+trashedTask.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	restoredTagRes := listSharedTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"prefix": {"trashed-only"}})
	if len(restoredTagRes.Items) != 1 || restoredTagRes.Items[0].TaskCount != 1 {
		t.Fatalf("restored task tag missing from GET /api/v1/tags: %+v", restoredTagRes.Items)
	}

	// 8. Exact match ranks strictly ahead of higher-count longer prefixes and nested matches.
	createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Workshop 1", "tags": []string{"workshop"}})
	createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Workshop 2", "tags": []string{"workshop"}})
	createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Work 1", "tags": []string{"work"}})
	createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Nested work", "tags": []string{"team/workspace"}})
	workRes := listSharedTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"prefix": {"work"}})
	gotWorkPaths := make([]string, len(workRes.Items))
	for i, item := range workRes.Items {
		gotWorkPaths[i] = item.Path
	}
	wantWorkPaths := []string{"work", "workshop", "team/workspace"}
	if !slices.Equal(gotWorkPaths, wantWorkPaths) {
		t.Fatalf("prefix=work order = %v, want %v (items: %+v)", gotWorkPaths, wantWorkPaths, workRes.Items)
	}
	_ = t1
}

func TestTasksTagsCRUDFilterBulkAndCrossPillarSearch(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)
	f := newSingleUserFixture(t, testutil.WithStartTime(start))

	// Create a Note tagged #Work/Q2 for cross-Pillar Unified Search verification (Story 79).
	workNote := createNoteHTTP(t, f, map[string]any{
		"name":    "Q2 Launch Brief.md",
		"content": "# Q2 Launch Brief\n\n#Work/Q2 launch checklist.\n",
	}, nil)

	// 1. Create tasks with normalized/deduplicated tags and reject invalid tags.
	tWorkQ2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Finalize Q2 metrics",
		"tags":  []string{"#Work/Q2", "Urgent", "work/q2"},
	})
	if !slices.Equal(tWorkQ2.Tags, []string{"urgent", "work/q2"}) {
		t.Fatalf("created task tags = %v, want [urgent work/q2]", tWorkQ2.Tags)
	}
	tHome := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Fix kitchen faucet",
		"tags":  []string{"home"},
	})
	tNetwork := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":       "Audit office router",
		"description": "Mentions work/q2 in description only",
		"tags":        []string{"network"},
	})
	// Parent with no tags whose subtask carries work/ops — Board filter for tag=work should include it.
	tParent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Parent container task",
	})
	tSub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Tagged subtask",
		"parent_id": tParent.ID,
		"tags":      []string{"work/ops"},
	})
	if !slices.Equal(tSub.Tags, []string{"work/ops"}) {
		t.Fatalf("subtask tags = %v, want [work/ops]", tSub.Tags)
	}

	// Reject invalid tag on create (all-digits or empty segment).
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath, map[string]any{
		"title": "Bad tag task",
		"tags":  []string{"12345"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// 2. PATCH omitting tags preserves existing tags; PATCH with tags replaces whole list; PATCH [] clears.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = tHome.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+tHome.ID, map[string]any{
		"title": "Fix kitchen sink faucet",
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	patched := decodeIsolation[tasks.TaskResource](t, body)
	if !slices.Equal(patched.Tags, []string{"home"}) {
		t.Fatalf("PATCH omitting tags altered tags: %v", patched.Tags)
	}

	patchHeaders["If-Match"] = patched.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+tHome.ID, map[string]any{
		"tags": []string{"home/plumbing", "errand"},
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	patched = decodeIsolation[tasks.TaskResource](t, body)
	if !slices.Equal(patched.Tags, []string{"errand", "home/plumbing"}) {
		t.Fatalf("PATCH replacing tags = %v, want [errand home/plumbing]", patched.Tags)
	}

	// 3. Repeatable `tag` OR filter on GET /api/v1/tasks (including nested parent matching).
	listByTags := func(tags ...string) []string {
		params := url.Values{"view": {"board"}}
		for _, tg := range tags {
			params.Add("tag", tg)
		}
		resp, body := doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?"+params.Encode(), nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		page := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
		refs := make([]string, len(page.Items))
		for i, item := range page.Items {
			refs[i] = item.Ref
		}
		slices.Sort(refs)
		return refs
	}

	// tag=work matches tWorkQ2 (work/q2) AND tParent (via subtask work/ops), NOT tNetwork ("network") or tHome.
	gotWork := listByTags("work")
	wantWork := []string{tWorkQ2.Ref, tParent.Ref}
	slices.Sort(wantWork)
	if !slices.Equal(gotWork, wantWork) {
		t.Fatalf("GET /api/v1/tasks?tag=work = %v, want %v (must exclude %s)", gotWork, wantWork, tNetwork.Ref)
	}

	// Repeatable OR filter: tag=work&tag=home returns union of work/* and home/*.
	gotUnion := listByTags("work", "home")
	wantUnion := []string{tWorkQ2.Ref, tHome.Ref, tParent.Ref}
	slices.Sort(wantUnion)
	if !slices.Equal(gotUnion, wantUnion) {
		t.Fatalf("GET /api/v1/tasks?tag=work&tag=home = %v, want %v", gotUnion, wantUnion)
	}

	// Invalid tag filter returns 422.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?tag=123", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// 4. Bulk tag action: add_tags + remove_tags updates tasks_fts, versions, and workspace_changes.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":      "tag",
		"task_ids":    []string{tWorkQ2.ID, tHome.ID},
		"add_tags":    []string{"#Sprint/42"},
		"remove_tags": []string{"errand"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bulkRes := decodeIsolation[tasks.BulkTasksResult](t, body)
	if bulkRes.Action != "tag" || bulkRes.UpdatedCount != 2 || len(bulkRes.Tasks) != 2 {
		t.Fatalf("bulk tag result = %+v", bulkRes)
	}
	if !slices.Equal(bulkRes.Tasks[0].Tags, []string{"sprint/42", "urgent", "work/q2"}) {
		t.Fatalf("bulk tagged task 0 tags = %v", bulkRes.Tasks[0].Tags)
	}
	if !slices.Equal(bulkRes.Tasks[1].Tags, []string{"home/plumbing", "sprint/42"}) {
		t.Fatalf("bulk tagged task 1 tags = %v", bulkRes.Tasks[1].Tags)
	}

	// Re-applying identical bulk tag is a no-op (updated_count == 0).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "tag",
		"task_ids": []string{tHome.ID},
		"add_tags": []string{"sprint/42"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	noopRes := decodeIsolation[tasks.BulkTasksResult](t, body)
	if noopRes.UpdatedCount != 0 {
		t.Fatalf("no-op bulk tag updated_count = %d, want 0", noopRes.UpdatedCount)
	}

	// Overlapping add_tags and remove_tags returns 422.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":      "tag",
		"task_ids":    []string{tHome.ID},
		"add_tags":    []string{"ops"},
		"remove_tags": []string{"ops"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// 5. tasks_fts + Tasks search tag:/-tag: and #tag/-#tag + sidebar OR + structured tags[] + cross-Pillar Unified Search.
	// Both tag:work and #work match nested children work/q2 and work/ops, NOT network (even though network's description says "work/q2").
	for _, q := range []string{"tag:work", "#Work"} {
		searchWork := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {q}})
		gotSearchWork := taskHitRefs(searchWork)
		slices.Sort(gotSearchWork)
		wantSearchWork := []string{tWorkQ2.Ref, tSub.Ref}
		slices.Sort(wantSearchWork)
		if !slices.Equal(gotSearchWork, wantSearchWork) {
			t.Fatalf("tasks search %q = %v, want %v", q, gotSearchWork, wantSearchWork)
		}
		for _, hit := range searchWork.Items {
			switch hit.ID {
			case tWorkQ2.ID:
				if !slices.Equal(hit.Tags, []string{"sprint/42", "urgent", "work/q2"}) {
					t.Fatalf("tWorkQ2 search hit tags = %v, want [sprint/42 urgent work/q2]", hit.Tags)
				}
			case tSub.ID:
				if !slices.Equal(hit.Tags, []string{"work/ops"}) {
					t.Fatalf("tSub search hit tags = %v, want [work/ops]", hit.Tags)
				}
			}
		}
	}

	// -#work and -tag:work exclude work/* tasks.
	for _, q := range []string{"tag:sprint -tag:work", "#sprint -#work"} {
		searchSprintNotWork := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {q}})
		if len(searchSprintNotWork.Items) != 1 || searchSprintNotWork.Items[0].ID != tHome.ID {
			t.Fatalf("tasks search %q = %+v, want only %s", q, searchSprintNotWork.Items, tHome.ID)
		}
		if !slices.Equal(searchSprintNotWork.Items[0].Tags, []string{"home/plumbing", "sprint/42"}) {
			t.Fatalf("tHome search hit tags = %v, want [home/plumbing sprint/42]", searchSprintNotWork.Items[0].Tags)
		}
	}

	// Repeatable ?tag= (sidebar OR) combined with typed #tag (AND) and -#tag (NOT) mirrors Notes and Drive.
	orTasks := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"tag": {"work", "home"}})
	gotORTasks := taskHitRefs(orTasks)
	slices.Sort(gotORTasks)
	wantORTasks := []string{tWorkQ2.Ref, tHome.Ref, tSub.Ref}
	slices.Sort(wantORTasks)
	if !slices.Equal(gotORTasks, wantORTasks) {
		t.Fatalf("tasks search ?tag=work&tag=home = %v, want %v", gotORTasks, wantORTasks)
	}
	comboTasks := searchTasksHTTP(t, f, f.aliceCookie, url.Values{
		"tag": {"work", "home"},
		"q":   {"#sprint -#home"},
	})
	if comboTasks.TotalCount != 1 || len(comboTasks.Items) != 1 || comboTasks.Items[0].ID != tWorkQ2.ID {
		t.Fatalf("tasks search (work OR home) AND #sprint -#home = %+v, want only %s", comboTasks, tWorkQ2.ID)
	}
	// Cursor pagination with reordered/deduped repeatable ?tag= reuses cursor; mismatched tag set returns 422.
	tagPage1 := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"tag": {"home", "work"}, "limit": {"1"}})
	if tagPage1.TotalCount != 3 || len(tagPage1.Items) != 1 || tagPage1.NextCursor == nil {
		t.Fatalf("tasks search ?tag= page 1 = %+v", tagPage1)
	}
	tagPage2 := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"tag": {"#WORK", "Home", "work"}, "limit": {"1"}, "cursor": {*tagPage1.NextCursor}})
	if tagPage2.TotalCount != 3 || len(tagPage2.Items) != 1 || tagPage2.Items[0].ID == tagPage1.Items[0].ID {
		t.Fatalf("tasks search ?tag= page 2 = %+v", tagPage2)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksSearchPath+"?"+url.Values{
		"tag": {"work"}, "limit": {"1"}, "cursor": {*tagPage1.NextCursor},
	}.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	// Plain-text fallbacks (#828, #foo!, "#work") never fail and do not pin task numbers.
	tPlainHash := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":       "Plain hash issue #828 and #foo!",
		"description": `Literal "#work" text without explicit tags.`,
	})
	for _, plainQ := range []string{"#828", "#foo!", `"#work"`} {
		plainRes := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {plainQ}})
		if len(plainRes.Items) == 0 || !slices.ContainsFunc(plainRes.Items, func(h tasks.TaskSearchHit) bool { return h.ID == tPlainHash.ID }) {
			t.Fatalf("tasks search plain fallback %q = %+v, want %s", plainQ, plainRes, tPlainHash.ID)
		}
	}
	plain828 := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"#828"}})
	if len(plain828.Items) != 1 || plain828.Items[0].ID != tPlainHash.ID || plain828.Items[0].Pinned || len(plain828.Items[0].Tags) != 0 {
		t.Fatalf("tasks search #828 hit = %+v, want unpinned %s with empty tags", plain828.Items, tPlainHash.ID)
	}

	// Full-text query matches indexed tasks_fts.tags column (after bulk tag added sprint/42).
	searchPlumbing := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"plumbing"}})
	if len(searchPlumbing.Items) != 1 || searchPlumbing.Items[0].ID != tHome.ID {
		t.Fatalf("tasks FTS search 'plumbing' (tag only) = %+v, want %s", searchPlumbing.Items, tHome.ID)
	}

	// Cross-Pillar Unified Search: GET /api/v1/search?q=tag:work and ?q=#work return Notes, Tasks, and Drive with structured tags[]!
	workDrive := successfulUpload(t, f, "", "work-budget.pdf", []byte("%PDF-1.4\n"), nil).Item
	setDriveItemTagsHTTP(t, f, f.aliceCookie, workDrive.ID, []string{"work/q2", "finance"}, false)
	for _, q := range []string{"tag:work", "#work"} {
		unified := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {q}})
		if len(unified.Notes) != 1 || unified.Notes[0].ID != workNote.ID || !slices.Equal(unified.Notes[0].Tags, []string{"work/q2"}) {
			t.Fatalf("unified search %q Notes = %+v, want %s with tags [work/q2]", q, unified.Notes, workNote.ID)
		}
		if len(unified.Drive) != 1 || unified.Drive[0].ID != workDrive.ID || !slices.Equal(unified.Drive[0].Tags, []string{"finance", "work/q2"}) {
			t.Fatalf("unified search %q Drive = %+v, want %s with tags [finance work/q2]", q, unified.Drive, workDrive.ID)
		}
		gotUnifiedTaskIDs := make([]string, len(unified.Tasks))
		for i, hit := range unified.Tasks {
			gotUnifiedTaskIDs[i] = hit.ID
			if len(hit.Tags) == 0 {
				t.Fatalf("unified search %q Task %s missing structured tags[]", q, hit.ID)
			}
		}
		slices.Sort(gotUnifiedTaskIDs)
		wantUnifiedTaskIDs := []string{tWorkQ2.ID, tSub.ID}
		slices.Sort(wantUnifiedTaskIDs)
		if !slices.Equal(gotUnifiedTaskIDs, wantUnifiedTaskIDs) {
			t.Fatalf("unified search %q Tasks = %v, want %v", q, gotUnifiedTaskIDs, wantUnifiedTaskIDs)
		}
	}

	// PATCH with empty tags array clears all tags and removes task from tag: search and tasks_fts.
	freshHome := getTaskHTTP(t, f, f.aliceCookie, tHome.ID)
	patchHeaders["If-Match"] = freshHome.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+tHome.ID, map[string]any{
		"tags": []string{},
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	cleared := decodeIsolation[tasks.TaskResource](t, body)
	if len(cleared.Tags) != 0 {
		t.Fatalf("cleared tags = %v, want empty", cleared.Tags)
	}
	afterClear := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"plumbing"}})
	if len(afterClear.Items) != 0 {
		t.Fatalf("cleared tag still matched tasks_fts: %+v", afterClear.Items)
	}

	// Archive a tagged task and verify in:archive tag:work finds it.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+tWorkQ2.ID+"/archive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	archTagRes := searchTasksHTTP(t, f, f.aliceCookie, url.Values{"q": {"in:archive tag:work"}})
	if len(archTagRes.Items) != 1 || archTagRes.Items[0].ID != tWorkQ2.ID {
		t.Fatalf("in:archive tag:work = %+v, want %s", archTagRes.Items, tWorkQ2.ID)
	}
}

func TestSharedTagsMergesDriveCountsAndLastUsedAt(t *testing.T) {
	t.Parallel()
	// Start the fake clock 24h ahead of host wall-clock so newly created Notes
	// files on disk have strictly older mtimes than Task and Drive tag writes.
	start := time.Now().UTC().Truncate(time.Second).Add(24 * time.Hour)
	f := newSingleUserFixture(t, testutil.WithStartTime(start))

	// Note with #Project/Outpost and #Shared.
	createNoteHTTP(t, f, map[string]any{
		"name":    "Shared Brief.md",
		"content": "# Shared Brief\n\n#Project/Outpost #Shared\n",
	}, nil)

	// Task at +1m with #project/outpost and #shared.
	f.ti.Clock.Set(start.Add(1 * time.Minute))
	createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Task milestone",
		"tags":  []string{"project/outpost", "shared"},
	})

	// Drive file + Drive folder at +2m with #Project/Outpost, #Shared, and #DriveLatest.
	f.ti.Clock.Set(start.Add(2 * time.Minute))
	driveFile := successfulUpload(t, f, "", "deck.pdf", []byte("%PDF-1.4\n"), nil).Item
	driveFolder := driveCreateFolder(t, f, "", "Client Assets", nil)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, driveFile.ID, []string{"#Project/Outpost", "SHARED", "drive-latest"}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, driveFolder.ID, []string{"shared"}, false)

	// Trashed Drive file at +3m must NOT contribute to active counts or last_used_at.
	f.ti.Clock.Set(start.Add(3 * time.Minute))
	trashedDrive := successfulUpload(t, f, "", "old.txt", []byte("old"), nil).Item
	setDriveItemTagsHTTP(t, f, f.aliceCookie, trashedDrive.ID, []string{"trashed-drive-only", "shared"}, false)
	trashDriveSelection(t, f, trashedDrive.ID)

	// 1. Empty-prefix MRU puts the newest Drive tags at +2m first and excludes trashed Drive tags.
	mru := listSharedTagsHTTP(t, f, f.aliceCookie, nil, nil)
	for _, item := range mru.Items {
		if item.Path == "trashed-drive-only" {
			t.Fatalf("trashed Drive tag leaked into GET /api/v1/tags: %+v", item)
		}
	}
	wantDriveTS := start.Add(2 * time.Minute)
	if len(mru.Items) == 0 || mru.Items[0].LastUsedAt == nil || !mru.Items[0].LastUsedAt.Equal(wantDriveTS) {
		t.Fatalf("top MRU shared tag = %+v, want last_used_at=%v", mru.Items, wantDriveTS)
	}

	// 2. Case-insensitive merge across Notes + Tasks + Drive:
	// "shared" = 1 Note + 1 Task + 2 Drive (file + folder) = 4, newest timestamp = +2m (from Drive).
	sharedRes := listSharedTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"prefix": {"#SHARED"}})
	if len(sharedRes.Items) != 1 {
		t.Fatalf("prefix=#SHARED = %+v, want 1 item", sharedRes.Items)
	}
	gotShared := sharedRes.Items[0]
	if gotShared.Path != "shared" || gotShared.NoteCount != 1 || gotShared.TaskCount != 1 || gotShared.DriveCount != 2 || gotShared.Count != 4 {
		t.Fatalf("merged shared tag = %+v, want note=1 task=1 drive=2 count=4", gotShared)
	}
	if gotShared.LastUsedAt == nil || !gotShared.LastUsedAt.Equal(wantDriveTS) {
		t.Fatalf("merged shared last_used_at = %v, want %v", gotShared.LastUsedAt, wantDriveTS)
	}

	// 3. Nested-segment match "out" finds "project/outpost" with 1 Note + 1 Task + 1 Drive = 3.
	outRes := listSharedTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"prefix": {"out"}})
	if len(outRes.Items) != 1 || outRes.Items[0].Path != "project/outpost" ||
		outRes.Items[0].NoteCount != 1 || outRes.Items[0].TaskCount != 1 || outRes.Items[0].DriveCount != 1 || outRes.Items[0].Count != 3 {
		t.Fatalf("prefix=out = %+v, want project/outpost (1+1+1=3)", outRes.Items)
	}

	// 4. Restoring the trashed Drive file brings its tag back into GET /api/v1/tags.
	restoreDriveItem(t, f, trashedDrive.ID)
	restoredRes := listSharedTagsHTTP(t, f, f.aliceCookie, nil, url.Values{"prefix": {"trashed-drive-only"}})
	if len(restoredRes.Items) != 1 || restoredRes.Items[0].DriveCount != 1 || restoredRes.Items[0].Count != 1 {
		t.Fatalf("restored Drive tag missing from GET /api/v1/tags: %+v", restoredRes.Items)
	}

	// 5. GET /api/v1/notes/tags and GET /api/v1/tasks/tags remain strictly scoped (no Drive-only tags).
	for _, nt := range listNoteTagsHTTP(t, f, f.aliceCookie).Items {
		if nt.Path == "drive-latest" {
			t.Fatalf("Drive-only tag leaked into GET /api/v1/notes/tags: %+v", nt)
		}
	}
	for _, tt := range listTaskTagsHTTP(t, f, f.aliceCookie, nil).Items {
		if tt.Path == "drive-latest" {
			t.Fatalf("Drive-only tag leaked into GET /api/v1/tasks/tags: %+v", tt)
		}
	}
}

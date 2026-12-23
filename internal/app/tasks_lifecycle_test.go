package app_test

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestTasksArchiveUnarchiveViewAndArchiveDone(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	inboxID, todoID, doneID := cols[0].ID, cols[1].ID, cols[3].ID

	// Create parent task + 2 subtasks, plus a second standalone task in Inbox.
	parent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Quarterly report",
		"column_id": todoID,
		"due_date":  "2026-12-06",
	})
	sub1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Gather numbers",
		"parent_id": parent.ID,
		"due_date":  "2026-12-06",
	})
	sub2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Draft summary",
		"parent_id": parent.ID,
	})

	// Open SSE stream to observe archive / unarchive change notifications.
	baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

	// Stale If-Match on archive returns 412 with current_etag.
	staleHeaders := sameOriginHeaders(f.ti)
	staleHeaders["If-Match"] = `"stale"`
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+parent.Ref+"/archive", nil, f.aliceCookie, staleHeaders)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")

	// Archive parent by T- ref with Idempotency-Key -> cascades to active subtasks.
	const archiveIdemKey = "aaaa1111-1111-4111-8111-111111111111"
	archHeaders := sameOriginHeaders(f.ti)
	archHeaders["Idempotency-Key"] = archiveIdemKey
	archHeaders["If-Match"] = parent.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+parent.Ref+"/archive", nil, f.aliceCookie, archHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	archivedParent := decodeIsolation[tasks.TaskResource](t, body)
	if archivedParent.ArchivedAt == nil || resp.Header.Get("ETag") != archivedParent.ETag {
		t.Fatalf("archive response = %+v, ETag=%q", archivedParent, resp.Header.Get("ETag"))
	}

	// Idempotency replay returns identical result without bumping version.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+parent.Ref+"/archive", nil, f.aliceCookie, archHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	replay := decodeIsolation[tasks.TaskResource](t, body)
	if replay.Version != archivedParent.Version {
		t.Fatalf("idempotent archive replay version = %d, want %d", replay.Version, archivedParent.Version)
	}

	// SSE received upsert events for parent + both cascaded subtasks.
	seenArchived := make([]string, 0, 3)
	for range 3 {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar != "tasks" || ev.ResourceType != "task" || ev.Op != "upsert" {
			t.Fatalf("unexpected archive SSE event: %+v", ev)
		}
		seenArchived = append(seenArchived, ev.ResourceID)
	}
	for _, wantID := range []string{parent.ID, sub1.ID, sub2.ID} {
		if !slices.Contains(seenArchived, wantID) {
			t.Fatalf("archive SSE events %v missing %s", seenArchived, wantID)
		}
	}

	// Archived parent & subtasks disappear from Board, Today counts, and default search,
	// while appearing in GET /tasks?view=archive (with embedded subtasks) and in:archive search.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/counts", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	counts := decodeIsolation[tasks.CountsResource](t, body)
	if counts.TodayCount != 0 {
		t.Fatalf("today_count after archiving due parent+subtask = %d, want 0", counts.TodayCount)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=archive", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	archivePage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(archivePage.Items) != 1 || archivePage.Items[0].ID != parent.ID {
		t.Fatalf("view=archive items = %+v, want only parent with embedded subtasks", archivePage.Items)
	}
	if len(archivePage.Items[0].Subtasks) != 2 {
		t.Fatalf("archived parent embedded subtasks = %+v, want 2", archivePage.Items[0].Subtasks)
	}

	// Default search excludes archived tasks; in:archive finds them.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/search?q=Quarterly", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	defaultSearch := decodeIsolation[tasks.TaskSearchResults](t, body)
	if len(defaultSearch.Items) != 0 {
		t.Fatalf("default search returned archived task: %+v", defaultSearch.Items)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/search?q=Quarterly+in:archive", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	archSearch := decodeIsolation[tasks.TaskSearchResults](t, body)
	if len(archSearch.Items) != 1 || archSearch.Items[0].ID != parent.ID {
		t.Fatalf("in:archive search = %+v, want parent %s", archSearch.Items, parent.ID)
	}

	// Unarchive parent restores parent and both subtasks back to To Do.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+parent.ID+"/unarchive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	unarchived := decodeIsolation[tasks.TaskResource](t, body)
	if unarchived.ArchivedAt != nil || unarchived.ColumnID != todoID {
		t.Fatalf("unarchived parent = %+v, want active in To Do", unarchived)
	}
	gotParent := getTaskHTTP(t, f, f.aliceCookie, parent.ID)
	if len(gotParent.Subtasks) != 2 || gotParent.Subtasks[0].ArchivedAt != nil || gotParent.Subtasks[1].ArchivedAt != nil {
		t.Fatalf("unarchived parent subtasks = %+v, want 2 active subtasks", gotParent.Subtasks)
	}
	for range 3 {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar != "tasks" || ev.Op != "upsert" {
			t.Fatalf("unexpected unarchive SSE event: %+v", ev)
		}
	}

	// Archive-done on non-Done column returns 422.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, taskColumnsAPIPath+"/"+inboxID+"/archive-done", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Complete two ordinary tasks (one with a subtask) and one recurring task in Done.
	doneA := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Old done task", "column_id": inboxID})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+doneA.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	f.ti.Clock.Advance(2 * time.Hour)

	doneB := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Newer done task", "column_id": inboxID})
	doneBSub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Newer done sub", "parent_id": doneB.ID})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+doneB.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Seed a finished recurring task waiting in Done (must NOT be archived by archive-done).
	recDone := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Weekly review", "column_id": inboxID, "due_date": "2026-12-06"})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+recDone.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE tasks SET recurrence_freq = 'weekly', return_date = '2026-12-13' WHERE id = ?`, recDone.ID); err != nil {
		t.Fatalf("mark recurring task: %v", err)
	}

	// POST /tasks/columns/{doneID}/archive-done archives doneA & doneB (plus doneBSub) and skips recDone.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, taskColumnsAPIPath+"/"+doneID+"/archive-done", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	archDoneRes := decodeIsolation[tasks.ArchiveDoneResult](t, body)
	if archDoneRes.ArchivedCount != 2 || len(archDoneRes.ArchivedTaskIDs) != 2 {
		t.Fatalf("archive-done result = %+v, want count=2", archDoneRes)
	}
	if !slices.Contains(archDoneRes.ArchivedTaskIDs, doneA.ID) || !slices.Contains(archDoneRes.ArchivedTaskIDs, doneB.ID) {
		t.Fatalf("archive-done IDs = %v, want [%s, %s]", archDoneRes.ArchivedTaskIDs, doneA.ID, doneB.ID)
	}
	if got := getTaskHTTP(t, f, f.aliceCookie, doneBSub.ID); got.ArchivedAt == nil {
		t.Fatalf("subtask of archive-done parent was not archived: %+v", got)
	}
	if got := getTaskHTTP(t, f, f.aliceCookie, recDone.ID); got.ArchivedAt != nil {
		t.Fatalf("recurring task waiting in Done was archived by archive-done: %+v", got)
	}

	// view=archive orders most recently finished first (doneB before doneA) and supports cursor pagination.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=archive&limit=1", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	page1 := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(page1.Items) != 1 || page1.Items[0].ID != doneB.ID || !page1.HasMore || page1.NextCursor == nil || *page1.NextCursor == "" {
		t.Fatalf("archive page 1 = %+v, want [doneB] with cursor", page1)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=archive&limit=1&after="+*page1.NextCursor, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	page2 := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(page2.Items) != 1 || page2.Items[0].ID != doneA.ID || page2.HasMore {
		t.Fatalf("archive page 2 = %+v, want [doneA] last page", page2)
	}
}

func TestTasksTrashRestoreOrphanSubtaskPermanentDeleteAndEmpty(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	inboxID, todoID, doingID := cols[0].ID, cols[1].ID, cols[2].ID

	// 1. Parent with 2 subtasks: trash subEarly separately, move parent to In Progress, then restore subEarly ->
	//    restores under live parent in parent's NEW Column (In Progress)!
	parentLive := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Live parent", "column_id": todoID})
	subEarly := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Subtask deleted solo", "parent_id": parentLive.ID})
	subWithParent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Subtask kept with parent", "parent_id": parentLive.ID})

	resp, body := doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+subEarly.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// Move live parent to In Progress while subEarly is in Trash.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+parentLive.ID+"/move", map[string]any{
		"column_id": doingID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// view=trash lists standalone deleted subtask with ParentTitle populated.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=trash", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	trashPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(trashPage.Items) != 1 || trashPage.Items[0].ID != subEarly.ID ||
		trashPage.Items[0].ParentID == nil || *trashPage.Items[0].ParentID != parentLive.ID ||
		trashPage.Items[0].ParentTitle == nil || *trashPage.Items[0].ParentTitle != "Live parent" {
		t.Fatalf("view=trash standalone subtask = %+v", trashPage.Items)
	}

	// Restore subEarly -> returns under live parent in parent's current Column (doingID).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+subEarly.Ref+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	restoredUnderParent := decodeIsolation[tasks.TaskResource](t, body)
	if restoredUnderParent.DeletedAt != nil || restoredUnderParent.ParentID == nil || *restoredUnderParent.ParentID != parentLive.ID || restoredUnderParent.ColumnID != doingID {
		t.Fatalf("restored subtask under live parent = %+v, want parent=%s col=%s", restoredUnderParent, parentLive.ID, doingID)
	}

	// 2. Delete subEarly again at T0, advance 1m, delete parentLive (with subWithParent) at T1.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+subEarly.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	f.ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+parentLive.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// view=trash embeds both trashed subtasks under parentLive rather than duplicating them as top-level items.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=trash", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	trashPage = decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(trashPage.Items) != 1 || trashPage.Items[0].ID != parentLive.ID || len(trashPage.Items[0].Subtasks) != 2 {
		t.Fatalf("view=trash with trashed parent = %+v, want parent with 2 embedded subtasks", trashPage.Items)
	}

	// Restore parentLive -> restores parentLive AND subWithParent (same deleted_at), while leaving subEarly (deleted earlier) in Trash!
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+parentLive.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := getTaskHTTP(t, f, f.aliceCookie, subWithParent.ID); got.DeletedAt != nil {
		t.Fatalf("subWithParent should be restored with parent: %+v", got)
	}
	if got := getTaskHTTP(t, f, f.aliceCookie, subEarly.ID); got.DeletedAt == nil {
		t.Fatalf("subEarly (deleted separately before parent) should remain in Trash: %+v", got)
	}

	// 3. Orphaned Subtask restore when parent IS in Trash -> restores as top-level Task in Inbox.
	parentTrashed := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Trashed parent", "column_id": todoID})
	subOrphanA := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Orphan while parent trashed", "parent_id": parentTrashed.ID})
	// Check off subOrphanA before trashing parent to verify Inbox invariant (open top-level task on restore).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+subOrphanA.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+parentTrashed.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+subOrphanA.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	restoredOrphanA := decodeIsolation[tasks.TaskResource](t, body)
	if restoredOrphanA.DeletedAt != nil || restoredOrphanA.ParentID != nil || restoredOrphanA.ColumnID != inboxID || restoredOrphanA.CompletedAt != nil {
		t.Fatalf("orphan subtask restored while parent in Trash = %+v, want top-level open task in Inbox", restoredOrphanA)
	}

	// 4. Orphaned Subtask restore when parent is permanently purged:
	//    Delete subOrphanB separately, then trash parentPurged, then permanently delete parentPurged ->
	//    subOrphanB survives in Trash and restores as a top-level Task in Inbox!
	parentPurged := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Purged parent", "column_id": todoID})
	subOrphanB := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Orphan after parent purged", "parent_id": parentPurged.ID})
	subCascade := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Subtask purged with parent", "parent_id": parentPurged.ID})

	// Permanent delete of an active (non-trashed) task returns 404.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+parentPurged.ID+"/permanent", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+subOrphanB.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	f.ti.Clock.Advance(time.Minute)
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+parentPurged.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// Subscribe to SSE before permanent delete to verify delete events.
	baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+parentPurged.ID+"/permanent", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// Parent and cascaded subtask are permanently gone (404), including from tasks_fts.
	for _, goneID := range []string{parentPurged.ID, subCascade.ID} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/"+goneID, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		var ftsCount int
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM tasks_fts WHERE task_id = ?`, goneID).Scan(&ftsCount); err != nil {
			t.Fatalf("count tasks_fts(%s): %v", goneID, err)
		}
		if ftsCount != 0 {
			t.Fatalf("tasks_fts still contains permanently deleted task %s", goneID)
		}
	}

	// Verify SSE delivered upsert for detached subOrphanB + delete for parentPurged and subCascade.
	seenDelete := make([]string, 0, 2)
	for range 3 {
		ev := readWorkspaceEvent(t, stream)
		if ev.Op == "delete" {
			seenDelete = append(seenDelete, ev.ResourceID)
		}
	}
	for _, wantID := range []string{parentPurged.ID, subCascade.ID} {
		if !slices.Contains(seenDelete, wantID) {
			t.Fatalf("permanent delete SSE events %v missing %s", seenDelete, wantID)
		}
	}

	// Restore subOrphanB -> returns as top-level Task in Inbox.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+subOrphanB.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	restoredOrphanB := decodeIsolation[tasks.TaskResource](t, body)
	if restoredOrphanB.DeletedAt != nil || restoredOrphanB.ParentID != nil || restoredOrphanB.ColumnID != inboxID {
		t.Fatalf("orphan subtask restored after parent purge = %+v, want top-level task in Inbox", restoredOrphanB)
	}

	// 5. Empty Trash purges all remaining trashed tasks (subEarly + parentTrashed), cleans tasks_fts,
	//    supports Idempotency-Key, and never reuses T- numbers!
	highestBeforeEmpty := subCascade.TaskNumber
	const emptyIdemKey = "bbbb2222-2222-4222-8222-222222222222"
	emptyHeaders := sameOriginHeaders(f.ti)
	emptyHeaders["Idempotency-Key"] = emptyIdemKey
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/trash/empty", nil, f.aliceCookie, emptyHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	emptyRes := decodeIsolation[tasks.EmptyTrashResult](t, body)
	if emptyRes.DeletedCount != 2 {
		t.Fatalf("empty trash deleted_count = %d, want 2 (subEarly + parentTrashed)", emptyRes.DeletedCount)
	}

	// Idempotent replay returns identical deleted_count.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/trash/empty", nil, f.aliceCookie, emptyHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	emptyReplay := decodeIsolation[tasks.EmptyTrashResult](t, body)
	if emptyReplay.DeletedCount != 2 {
		t.Fatalf("idempotent empty trash replay = %+v, want 2", emptyReplay)
	}

	// view=trash is now empty and tasks_fts row count matches canonical tasks row count.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=trash", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	emptyTrashPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(emptyTrashPage.Items) != 0 {
		t.Fatalf("view=trash after empty = %+v, want empty", emptyTrashPage.Items)
	}
	var tasksCnt, ftsCnt int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM tasks`).Scan(&tasksCnt); err != nil {
		t.Fatalf("count tasks: %v", err)
	}
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM tasks_fts`).Scan(&ftsCnt); err != nil {
		t.Fatalf("count tasks_fts: %v", err)
	}
	if tasksCnt != ftsCnt {
		t.Fatalf("tasks_fts drifted from tasks: tasks=%d tasks_fts=%d", tasksCnt, ftsCnt)
	}

	// Creating a new task allocates the next monotonic T- number (never reuses purged numbers).
	nextTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Fresh after purge"})
	if nextTask.TaskNumber != highestBeforeEmpty+1 {
		t.Fatalf("next task_number = %d, want %d (monotonic, never reused)", nextTask.TaskNumber, highestBeforeEmpty+1)
	}
}

func TestTasksBulkArchiveAndDelete(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)))

	cols := listTaskColumnsHTTP(t, f, f.aliceCookie)
	inboxID := cols[0].ID

	p1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Bulk archive parent", "column_id": inboxID})
	s1 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Bulk archive child", "parent_id": p1.ID})
	p2 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Bulk archive solo", "column_id": inboxID})

	p3 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Bulk delete parent", "column_id": inboxID})
	s3 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Bulk delete child", "parent_id": p3.ID})
	p4 := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Bulk delete solo", "column_id": inboxID})

	baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

	// 1. Bulk archive with both parent and its own subtask in task_ids -> archives each once, no duplicate SSE.
	const archBulkKey = "cccc3333-3333-4333-8333-333333333333"
	archHeaders := sameOriginHeaders(f.ti)
	archHeaders["Idempotency-Key"] = archBulkKey
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "archive",
		"task_ids": []string{p1.ID, s1.ID, p2.Ref},
	}, f.aliceCookie, archHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	archRes := decodeIsolation[tasks.BulkTasksResult](t, body)
	if archRes.Action != "archive" || archRes.UpdatedCount != 3 || len(archRes.Tasks) != 3 {
		t.Fatalf("bulk archive result = %+v, want action=archive updated=3 len=3", archRes)
	}
	for _, item := range archRes.Tasks {
		if item.ArchivedAt == nil {
			t.Fatalf("bulk archive returned non-archived task: %+v", item)
		}
	}
	seenArch := make([]string, 0, 3)
	for range 3 {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar != "tasks" || ev.Op != "upsert" {
			t.Fatalf("unexpected bulk archive SSE event: %+v", ev)
		}
		seenArch = append(seenArch, ev.ResourceID)
	}
	for _, wantID := range []string{p1.ID, s1.ID, p2.ID} {
		if !slices.Contains(seenArch, wantID) {
			t.Fatalf("bulk archive SSE events %v missing %s", seenArch, wantID)
		}
	}

	// 2. Bulk delete [s3, p3, p4] (subtask before parent) -> soft-deletes all 3 cleanly and emits 3 delete events.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "delete",
		"task_ids": []string{s3.ID, p3.ID, p4.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	delRes := decodeIsolation[tasks.BulkTasksResult](t, body)
	if delRes.Action != "delete" || delRes.UpdatedCount != 3 || len(delRes.Tasks) != 3 {
		t.Fatalf("bulk delete result = %+v, want action=delete updated=3 len=3", delRes)
	}
	for _, item := range delRes.Tasks {
		if item.DeletedAt == nil {
			t.Fatalf("bulk delete returned non-deleted task: %+v", item)
		}
	}
	seenDel := make([]string, 0, 3)
	for range 3 {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar != "tasks" || ev.Op != "delete" {
			t.Fatalf("unexpected bulk delete SSE event: %+v", ev)
		}
		seenDel = append(seenDel, ev.ResourceID)
	}
	for _, wantID := range []string{s3.ID, p3.ID, p4.ID} {
		if !slices.Contains(seenDel, wantID) {
			t.Fatalf("bulk delete SSE events %v missing %s", seenDel, wantID)
		}
	}

	// 3. Bulk delete can also soft-delete archived tasks (e.g. p2) and is atomic if any ID is invalid.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "delete",
		"task_ids": []string{p2.ID, "T-9999"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if got := getTaskHTTP(t, f, f.aliceCookie, p2.ID); got.DeletedAt != nil {
		t.Fatalf("atomic rollback failed: p2 was deleted: %+v", got)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/bulk", map[string]any{
		"action":   "delete",
		"task_ids": []string{p2.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := getTaskHTTP(t, f, f.aliceCookie, p2.ID); got.DeletedAt == nil {
		t.Fatalf("bulk delete on archived p2 did not set deleted_at: %+v", got)
	}
}

func TestTasksMaintenanceJobsEndToEndHTTPAndSSE(t *testing.T) {
	t.Parallel()
	t0 := time.Date(2026, 12, 6, 14, 0, 0, 0, time.UTC)
	f := newIsolationFixture(t, testutil.WithStartTime(t0))

	// Configure Alice's tasks_auto_archive = "1w" and Bob's = "never" via Preferences API.
	setAutoArchive := func(cookie *http.Cookie, value string) {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		prefs := decodeIsolation[struct {
			ETag string `json:"etag"`
		}](t, body)
		headers := sameOriginHeaders(f.ti)
		headers["If-Match"] = prefs.ETag
		resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
			"tasks_auto_archive": value,
		}, cookie, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}
	setAutoArchive(f.aliceCookie, "1w")
	setAutoArchive(f.bobCookie, "never")

	// Seed Alice: old Done task + subtask, recent Done task, old recurring Done task, old trashed task, recent trashed task.
	aliceOldDone := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice old done"})
	aliceOldDoneSub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice old done sub", "parent_id": aliceOldDone.ID})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+aliceOldDone.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	aliceRecentDone := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice recent done"})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+aliceRecentDone.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	aliceRecDone := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice recurring done", "due_date": "2026-12-06"})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+aliceRecDone.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	aliceOldTrash := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice expired trash"})
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+aliceOldTrash.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	aliceRecentTrash := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice fresh trash"})
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+aliceRecentTrash.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// Seed Bob: very old Done task (must NEVER auto-archive because Bob's preference is "never").
	bobOldDone := createTaskHTTP(t, f, f.bobCookie, map[string]any{"title": "Bob never archive"})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+bobOldDone.ID+"/complete", nil, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Backdate completion / deletion timestamps relative to t0+24h so a single 24h clock advance
	// triggers both daily maintenance jobs while keeping sessions and SSE connected.
	run1 := t0.Add(jobs.DailyPruningInterval)
	eightDaysAgo := db.FormatTime(run1.Add(-8 * 24 * time.Hour))
	thirtyOneDaysAgo := db.FormatTime(run1.Add(-31 * 24 * time.Hour))
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`UPDATE tasks SET completed_at = ? WHERE id IN (?, ?)`, []any{eightDaysAgo, aliceOldDone.ID, aliceOldDoneSub.ID}},
		{`UPDATE tasks SET completed_at = ?, recurrence_freq = 'weekly', return_date = '2026-12-20' WHERE id = ?`, []any{thirtyOneDaysAgo, aliceRecDone.ID}},
		{`UPDATE tasks SET completed_at = ? WHERE id = ?`, []any{thirtyOneDaysAgo, bobOldDone.ID}},
		{`UPDATE tasks SET deleted_at = ? WHERE id = ?`, []any{thirtyOneDaysAgo, aliceOldTrash.ID}},
	} {
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), stmt.sql, stmt.args...); err != nil {
			t.Fatalf("backdate %q: %v", stmt.sql, err)
		}
	}

	// Open Alice's SSE stream before advancing clock by 24h.
	baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := openWorkspaceStream(t, ctx, f.ti, f.aliceCookie, nil, baseSeq)

	f.ti.Clock.Advance(jobs.DailyPruningInterval)

	// Wait on the 3 observable SSE events from the two daily jobs:
	// upsert(aliceOldDone), upsert(aliceOldDoneSub), delete(aliceOldTrash).
	wantOps := map[string]string{
		aliceOldDone.ID:    "upsert",
		aliceOldDoneSub.ID: "upsert",
		aliceOldTrash.ID:   "delete",
	}
	gotOps := make(map[string]string, len(wantOps))
	for len(gotOps) < len(wantOps) {
		ev := readWorkspaceEvent(t, stream)
		if ev.Pillar != "tasks" || ev.ResourceType != "task" {
			continue
		}
		if wantOp, ok := wantOps[ev.ResourceID]; ok {
			if ev.Op != wantOp {
				t.Fatalf("SSE event for %s had op=%q, want %q", ev.ResourceID, ev.Op, wantOp)
			}
			gotOps[ev.ResourceID] = ev.Op
		}
	}

	// Verify HTTP views reflect auto-archive and Trash purge accurately.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=archive", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	archPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(archPage.Items) != 1 || archPage.Items[0].ID != aliceOldDone.ID || len(archPage.Items[0].Subtasks) != 1 {
		t.Fatalf("view=archive after daily job = %+v, want aliceOldDone with 1 subtask", archPage.Items)
	}
	if got := getTaskHTTP(t, f, f.aliceCookie, aliceRecentDone.ID); got.ArchivedAt != nil {
		t.Fatalf("aliceRecentDone was archived prematurely: %+v", got)
	}
	if got := getTaskHTTP(t, f, f.aliceCookie, aliceRecDone.ID); got.ArchivedAt != nil {
		t.Fatalf("aliceRecDone (recurring) was auto-archived: %+v", got)
	}
	if got := getTaskHTTP(t, f, f.bobCookie, bobOldDone.ID); got.ArchivedAt != nil {
		t.Fatalf("bobOldDone (preference=never) was auto-archived: %+v", got)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=trash", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	trashPage := decodeIsolation[pagination.Page[tasks.TaskResource]](t, body)
	if len(trashPage.Items) != 1 || trashPage.Items[0].ID != aliceRecentTrash.ID {
		t.Fatalf("view=trash after daily purge = %+v, want only aliceRecentTrash", trashPage.Items)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/"+aliceOldTrash.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
}

func TestTasksTrashFiltersExpiredRowsImmediatelyAndExposesRetentionDays(t *testing.T) {
	t.Parallel()
	t0 := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	f := newIsolationFixture(t, testutil.WithStartTime(t0))

	// Active task so non-trash views have items to verify retention_days is omitted.
	activeTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Active reference task",
		"due_date": "2026-12-20",
	})
	archivedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Archived reference task",
	})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+archivedTask.ID+"/archive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Non-trash views must omit retention_days completely from the JSON payload.
	for _, query := range []string{"", "?view=board", "?view=today", "?view=upcoming", "?view=archive"} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+query, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(body, &raw); err != nil {
			t.Fatalf("unmarshal %s: %v", query, err)
		}
		if _, exists := raw["retention_days"]; exists {
			t.Fatalf("GET /api/v1/tasks%s unexpectedly returned retention_days: %s", query, string(body))
		}
	}

	// Empty view=trash still exposes retention_days=30.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=trash", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	emptyTrashPage := decodeIsolation[tasks.TaskPageResult](t, body)
	if emptyTrashPage.RetentionDays != tasks.TrashRetentionDays {
		t.Fatalf("empty view=trash retention_days = %d, want %d", emptyTrashPage.RetentionDays, tasks.TrashRetentionDays)
	}

	// Seed trashed tasks spanning >30d, exact 30d (<= cutoff, expired), and 30d-1s (> cutoff, visible),
	// plus parent/subtask combinations across the boundary, and a live task linked to an expired vs fresh trashed task.
	expiredTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "ExpiredTrashToken old"})
	exact30dTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Exact30dTrashToken boundary"})
	freshTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "FreshTrashToken visible"})

	expiredParent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "ExpiredParentToken"})
	expiredSub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "ExpiredSubToken", "parent_id": expiredParent.ID})
	freshSubOfExpiredParent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "FreshSubOfExpiredParentToken", "parent_id": expiredParent.ID})

	freshParent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "FreshParentToken"})
	expiredSubOfFreshParent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "ExpiredSubOfFreshParentToken", "parent_id": freshParent.ID})

	// Link activeTask to expiredTask and freshTask before trashing them.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = activeTask.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+activeTask.ID, map[string]any{
		"links": []map[string]any{
			{"kind": "task", "target_id": expiredTask.ID},
			{"kind": "task", "target_id": freshTask.ID},
		},
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Trash all test targets via API so FTS and metadata match real usage.
	for _, id := range []string{
		expiredTask.ID,
		exact30dTask.ID,
		freshTask.ID,
		expiredParent.ID,
		expiredSubOfFreshParent.ID,
		freshParent.ID,
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+id, nil, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	}

	// Backdate deleted_at relative to t0 WITHOUT running the daily purge job.
	over30d := db.FormatTime(t0.Add(-(30*24*time.Hour + time.Second)))
	exact30d := db.FormatTime(t0.Add(-30 * 24 * time.Hour))
	under30d := db.FormatTime(t0.Add(-(30*24*time.Hour - time.Second)))
	for _, upd := range []struct {
		id string
		ts string
	}{
		{expiredTask.ID, over30d},
		{exact30dTask.ID, exact30d},
		{freshTask.ID, under30d},
		{expiredParent.ID, over30d},
		{expiredSub.ID, over30d},
		{freshSubOfExpiredParent.ID, under30d},
		{freshParent.ID, under30d},
		{expiredSubOfFreshParent.ID, over30d},
	} {
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE tasks SET deleted_at = ? WHERE id = ?`, upd.ts, upd.id); err != nil {
			t.Fatalf("backdate deleted_at for %s: %v", upd.id, err)
		}
	}

	// 1. GET /api/v1/tasks?view=trash filters expired (>30d and exact 30d) rows immediately and returns retention_days=30.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=trash", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	trashPage := decodeIsolation[tasks.TaskPageResult](t, body)
	if trashPage.RetentionDays != tasks.TrashRetentionDays {
		t.Fatalf("view=trash retention_days = %d, want %d", trashPage.RetentionDays, tasks.TrashRetentionDays)
	}
	gotIDs := make([]string, 0, len(trashPage.Items))
	byID := make(map[string]tasks.TaskResource, len(trashPage.Items))
	for _, item := range trashPage.Items {
		gotIDs = append(gotIDs, item.ID)
		byID[item.ID] = item
	}
	slices.Sort(gotIDs)
	wantIDs := []string{freshTask.ID, freshSubOfExpiredParent.ID, freshParent.ID}
	slices.Sort(wantIDs)
	if !slices.Equal(gotIDs, wantIDs) {
		t.Fatalf("view=trash items = %v, want %v", gotIDs, wantIDs)
	}
	if len(byID[freshParent.ID].Subtasks) != 0 {
		t.Fatalf("freshParent embedded expired subtask: %+v", byID[freshParent.ID].Subtasks)
	}
	if byID[freshSubOfExpiredParent.ID].ParentTitle != nil {
		t.Fatalf("freshSubOfExpiredParent leaked expired parent title: %q", *byID[freshSubOfExpiredParent.ID].ParentTitle)
	}

	// view=trash&parent_id=<expiredParent> returns 404; view=trash&parent_id=<freshParent> hides expiredSubOfFreshParent.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=trash&parent_id="+expiredParent.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"?view=trash&parent_id="+freshParent.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	parentSubTrashPage := decodeIsolation[tasks.TaskPageResult](t, body)
	if len(parentSubTrashPage.Items) != 0 || parentSubTrashPage.RetentionDays != tasks.TrashRetentionDays {
		t.Fatalf("view=trash&parent_id=freshParent = %+v, want 0 items & retention_days=30", parentSubTrashPage)
	}

	// 2. GET /api/v1/tasks/{id} returns 404 for >30d and exact-30d trashed rows (by ID and T- ref),
	//    returns 200 for fresh rows, and strips expired subtasks/parent title.
	for _, key := range []string{expiredTask.ID, expiredTask.Ref, exact30dTask.ID, exact30dTask.Ref} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/"+key, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}
	gotFresh := getTaskHTTP(t, f, f.aliceCookie, freshTask.ID)
	if gotFresh.ID != freshTask.ID || gotFresh.DeletedAt == nil {
		t.Fatalf("getTask(freshTask) = %+v, want trashed freshTask", gotFresh)
	}
	gotFreshParent := getTaskHTTP(t, f, f.aliceCookie, freshParent.ID)
	if len(gotFreshParent.Subtasks) != 0 {
		t.Fatalf("getTask(freshParent) leaked expired subtask: %+v", gotFreshParent.Subtasks)
	}
	gotFreshSub := getTaskHTTP(t, f, f.aliceCookie, freshSubOfExpiredParent.ID)
	if gotFreshSub.ParentTitle != nil {
		t.Fatalf("getTask(freshSubOfExpiredParent) leaked expired parent title: %q", *gotFreshSub.ParentTitle)
	}

	// 3. POST /api/v1/tasks/{id}/restore returns 404 for >30d and exact-30d trashed rows (by ID and T- ref).
	for _, key := range []string{expiredTask.ID, expiredTask.Ref, exact30dTask.ID, exact30dTask.Ref} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+key+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	// 4. in:trash search (text, pinned T- ref, and operator-only) immediately hides expired rows and counts only non-expired hits.
	for _, q := range []string{
		"in:trash+ExpiredTrashToken",
		"in:trash+Exact30dTrashToken",
		"in:trash+" + expiredTask.Ref,
		"in:trash+" + exact30dTask.Ref,
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/search?q="+q, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		searchRes := decodeIsolation[tasks.TaskSearchResults](t, body)
		if searchRes.TotalCount != 0 || len(searchRes.Items) != 0 {
			t.Fatalf("search %q returned expired hits: total=%d items=%+v", q, searchRes.TotalCount, searchRes.Items)
		}
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/search?q=in:trash", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	allTrashSearch := decodeIsolation[tasks.TaskSearchResults](t, body)
	if allTrashSearch.TotalCount != 3 || len(allTrashSearch.Items) != 3 {
		t.Fatalf("search in:trash = total=%d items=%+v, want 3 visible trashed tasks", allTrashSearch.TotalCount, allTrashSearch.Items)
	}

	// Paginated in:trash search uses current clock cutoff on page 2+ rather than freezing the page-1 cursor timestamp.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/search?q=in:trash&limit=1", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	trashSearchP1 := decodeIsolation[tasks.TaskSearchResults](t, body)
	if trashSearchP1.TotalCount != 3 || len(trashSearchP1.Items) != 1 || !trashSearchP1.HasMore || trashSearchP1.NextCursor == nil {
		t.Fatalf("paginated in:trash page 1 = %+v, want 1 of 3 with next_cursor", trashSearchP1)
	}
	// Advance clock by 2s so the 30d-1s tasks cross the <= cutoff; page 2 using the page-1 cursor must immediately return 0 hits.
	f.ti.Clock.Advance(2 * time.Second)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/search?q=in:trash&limit=1&cursor="+*trashSearchP1.NextCursor, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	trashSearchP2 := decodeIsolation[tasks.TaskSearchResults](t, body)
	if trashSearchP2.TotalCount != 0 || len(trashSearchP2.Items) != 0 {
		t.Fatalf("paginated in:trash page 2 after expiry = total=%d items=%+v, want 0", trashSearchP2.TotalCount, trashSearchP2.Items)
	}
	// Restore the 3 fresh tasks' deleted_at relative to the advanced clock (t0+2s) for the remaining checks below.
	stillFresh := db.FormatTime(t0.Add(2*time.Second).Add(-(30*24*time.Hour - time.Second)))
	for _, id := range []string{freshTask.ID, freshSubOfExpiredParent.ID, freshParent.ID} {
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE tasks SET deleted_at = ? WHERE id = ?`, stillFresh, id); err != nil {
			t.Fatalf("refresh deleted_at for %s: %v", id, err)
		}
	}

	// 5. Task links resolve expired trashed targets as deleted and fresh trashed targets as in_trash.
	gotActive := getTaskHTTP(t, f, f.aliceCookie, activeTask.ID)
	linkStatusByID := make(map[string]string, len(gotActive.Links))
	for _, l := range gotActive.Links {
		linkStatusByID[l.TargetID] = l.Status
	}
	if linkStatusByID[expiredTask.ID] != tasks.LinkStatusDeleted {
		t.Fatalf("link to expired trashed task status = %q, want %q", linkStatusByID[expiredTask.ID], tasks.LinkStatusDeleted)
	}
	if linkStatusByID[freshTask.ID] != tasks.LinkStatusInTrash {
		t.Fatalf("link to fresh trashed task status = %q, want %q", linkStatusByID[freshTask.ID], tasks.LinkStatusInTrash)
	}

	// 6. Fresh trashed task restores cleanly (30d-1s is still inside retention window).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+freshTask.Ref+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	restoredFresh := decodeIsolation[tasks.TaskResource](t, body)
	if restoredFresh.DeletedAt != nil {
		t.Fatalf("restore freshTask kept deleted_at: %+v", restoredFresh)
	}

	// 7. POST /api/v1/tasks/trash/empty reports only the 2 remaining non-expired trashed rows
	//    (freshParent + freshSubOfExpiredParent) in deleted_count, while still purging expired rows from storage.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/trash/empty", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	emptyRes := decodeIsolation[tasks.EmptyTrashResult](t, body)
	if emptyRes.DeletedCount != 2 {
		t.Fatalf("empty trash deleted_count = %d, want 2 (excluding expired rows)", emptyRes.DeletedCount)
	}
	var remainingTrashRows int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM tasks WHERE workspace_id = ? AND deleted_at IS NOT NULL`, f.alice.WorkspaceID).Scan(&remainingTrashRows); err != nil {
		t.Fatalf("count remaining trashed rows: %v", err)
	}
	if remainingTrashRows != 0 {
		t.Fatalf("remaining trashed rows after empty = %d, want 0", remainingTrashRows)
	}
}

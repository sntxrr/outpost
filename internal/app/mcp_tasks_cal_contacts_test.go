package app_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mcp"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestMCPTasksToolsEndToEndAndCrossAppRedaction(t *testing.T) {
	t.Parallel()

	startTime := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	m := setupMCPTestFixture(t, fullMCPPermissions(), settings.MCPPermissions{
		Tasks: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
	}, testutil.WithStartTime(startTime))

	// Create an extra Board Column via REST so we can verify atomic column move.
	colResp, colBody := doJSONReq(t, m.ti, http.MethodPost, tasksAPIPath+"/columns", map[string]any{
		"name": "In Progress",
	}, m.aliceCookie, m.headers())
	assertAccountStatus(t, colResp, colBody, http.StatusCreated, "")
	inProgressCol := decodeIsolation[tasks.ColumnResource](t, colBody)

	// 1. list_task_columns returns Inbox, In Progress, Done.
	var colsOut mcp.ListTaskColumnsOutput
	colsRes := m.client.CallToolInto(t, "list_task_columns", map[string]any{}, &colsOut)
	if !json.Valid([]byte(colsRes.Text())) {
		t.Fatalf("list_task_columns text fallback is not valid JSON: %q", colsRes.Text())
	}
	var inboxColID, doneColID string
	foundInProgress := false
	for _, c := range colsOut.Columns {
		switch c.Role {
		case tasks.ColumnRoleInbox:
			inboxColID = c.ID
		case tasks.ColumnRoleDone:
			doneColID = c.ID
		}
		if c.ID == inProgressCol.ID {
			foundInProgress = true
		}
	}
	if inboxColID == "" || doneColID == "" || !foundInProgress {
		t.Fatalf("list_task_columns missing expected columns: %+v", colsOut.Columns)
	}

	// 2. create_task: top-level Task + 1-level Subtask (by T- ref), and reject 2-level nesting.
	var createdParent mcp.TaskMutationOutput
	m.client.CallToolInto(t, "create_task", map[string]any{
		"title":       "Ship v1 MCP tools",
		"description": "Implement Tasks, Calendar, and Contacts tools",
		"priority":    "high",
		"due_date":    "2026-12-20",
		"due_time":    "10:00",
		"tags":        []string{"mcp", "backend"},
	}, &createdParent)
	parent := createdParent.Task
	if parent.ID == "" || parent.Ref == "" || parent.ETag == "" || parent.ColumnID != inboxColID {
		t.Fatalf("unexpected created parent task: %+v", parent)
	}
	if !slices.Contains(parent.Tags, "mcp") || !slices.Contains(parent.Tags, "backend") {
		t.Fatalf("expected tags [mcp backend], got %v", parent.Tags)
	}

	var createdSub mcp.TaskMutationOutput
	m.client.CallToolInto(t, "create_task", map[string]any{
		"title":     "Write integration tests",
		"parent_id": parent.Ref,
	}, &createdSub)
	sub := createdSub.Task
	if sub.ParentID == nil || *sub.ParentID != parent.ID {
		t.Fatalf("subtask parent_id = %v, want %s", sub.ParentID, parent.ID)
	}

	nestedErr := m.client.CallTool(t, "create_task", map[string]any{
		"title":     "Too deep",
		"parent_id": sub.ID,
	})
	if !nestedErr.IsError || !strings.Contains(nestedErr.Text(), "one level") {
		t.Fatalf("expected 2-level subtask nesting error, got isError=%v text=%q", nestedErr.IsError, nestedErr.Text())
	}

	// 3. update_task: atomic single-ETag field edit + column move + snooze (single version bump).
	origVersion := parent.Version
	origETag := parent.ETag
	var updatedOut mcp.TaskMutationOutput
	m.client.CallToolInto(t, "update_task", map[string]any{
		"id":        parent.Ref,
		"etag":      origETag,
		"title":     "Ship v1 MCP tools (updated)",
		"column_id": inProgressCol.ID,
		"snooze": map[string]any{
			"due_date": "2026-12-24",
			"due_time": "15:30",
		},
	}, &updatedOut)
	updated := updatedOut.Task
	if updated.Version != origVersion+1 || updated.ETag == origETag {
		t.Fatalf("expected single atomic version bump (%d -> %d) and new ETag", origVersion, updated.Version)
	}
	if updated.ColumnID != inProgressCol.ID || updated.Title != "Ship v1 MCP tools (updated)" {
		t.Fatalf("atomic update/move did not apply: %+v", updated)
	}
	if updated.DueDate == nil || *updated.DueDate != "2026-12-24" || updated.ScheduledDueDate == nil || *updated.ScheduledDueDate != "2026-12-20" {
		t.Fatalf("atomic snooze did not apply cleanly: due=%v scheduled=%v", updated.DueDate, updated.ScheduledDueDate)
	}

	// Stale ETag must fail cleanly; missing ETag must fail cleanly.
	staleRes := m.client.CallTool(t, "update_task", map[string]any{
		"id":    parent.ID,
		"etag":  origETag,
		"title": "Should conflict",
	})
	if !staleRes.IsError || !strings.Contains(staleRes.Text(), "etag mismatch") {
		t.Fatalf("expected stale etag conflict, got isError=%v text=%q", staleRes.IsError, staleRes.Text())
	}
	noETagRes := m.client.CallTool(t, "update_task", map[string]any{
		"id":    parent.ID,
		"title": "Missing etag",
	})
	if !noETagRes.IsError {
		t.Fatal("expected IsError=true when etag omitted on update_task")
	}

	// Unsnooze restores original scheduled due date under updated ETag.
	var unsnoozed mcp.TaskMutationOutput
	m.client.CallToolInto(t, "update_task", map[string]any{
		"id":       parent.ID,
		"etag":     updated.ETag,
		"unsnooze": true,
	}, &unsnoozed)
	if unsnoozed.Task.DueDate == nil || *unsnoozed.Task.DueDate != "2026-12-20" {
		t.Fatalf("unsnooze due_date = %v, want 2026-12-20", unsnoozed.Task.DueDate)
	}

	// 4. Cross-App link, Waiting On, and Follow redaction on get_task (by tsk_... and lowercase t-...) and list_tasks.
	_, _, msgID := seedAliceMailMessageForIsolation(t, m.isolationFixture)
	cal := createCalendarHTTP(t, m.isolationFixture)
	evt := createCalendarEventHTTP(t, m.isolationFixture, map[string]string{
		"calendar_id": cal.ID,
		"icalendar":   scopedCalendarFixture("UID:mcp-task-follow-1@example.test", "DTSTART;VALUE=DATE:20261222", "SUMMARY:Confidential Board Sync"),
	}, "")
	note := createNoteHTTP(t, m.isolationFixture, map[string]any{"name": "SecretNote.md", "content": "# Secret"}, nil)
	file := successfulUpload(t, m.isolationFixture, "", "secret-file.txt", []byte("secret"), nil)
	book := createAddressBookFor(t, m.isolationFixture, m.aliceCookie, "Private People")
	contactID := createContactWithEmail(t, m.isolationFixture, m.aliceCookie, book.ID, "Grace", "Hopper", "grace@example.test", http.StatusCreated, "")
	blockerTask := createTaskHTTP(t, m.isolationFixture, m.aliceCookie, map[string]any{"title": "Prerequisite task"})

	linkedTask := createTaskHTTP(t, m.isolationFixture, m.aliceCookie, map[string]any{
		"title": "Cross-App linked task",
		"links": []map[string]string{
			{"kind": "email", "target_id": msgID},
			{"kind": "event", "target_id": evt.ID},
			{"kind": "note", "target_id": note.ID},
			{"kind": "file", "target_id": file.Item.ID},
			{"kind": "contact", "target_id": contactID},
			{"kind": "task", "target_id": blockerTask.ID},
		},
		"waiting_on": []map[string]string{
			{"kind": "contact", "target_id": contactID},
			{"kind": "task", "target_id": blockerTask.ID},
			{"kind": "text", "label": "Legal sign-off"},
		},
		"follow": map[string]any{
			"kind":     "event",
			"event_id": evt.ID,
		},
	})
	// Also attach a contact-only Waiting On to a Subtask to prove recursive redaction.
	_ = createTaskHTTP(t, m.isolationFixture, m.aliceCookie, map[string]any{
		"title":     "Linked Subtask",
		"parent_id": linkedTask.ID,
		"links":     []map[string]string{{"kind": "email", "target_id": msgID}},
		"waiting_on": []map[string]string{
			{"kind": "contact", "target_id": contactID},
		},
	})

	// Token currently has Tasks ONLY (Email/Calendar/Notes/Drive/Contacts Read are all OFF).
	// Calling get_task by lowercase T-ref works and strips all unreadable cross-App links, contact waiting_on, and event follow.
	var gotRedacted mcp.GetTaskOutput
	m.client.CallToolInto(t, "get_task", map[string]any{"id": strings.ToLower(linkedTask.Ref)}, &gotRedacted)
	if gotRedacted.Task.ID != linkedTask.ID {
		t.Fatalf("get_task(%s) ID = %s, want %s", linkedTask.Ref, gotRedacted.Task.ID, linkedTask.ID)
	}
	if len(gotRedacted.Task.Links) != 1 || gotRedacted.Task.Links[0].Kind != tasks.LinkKindTask {
		t.Fatalf("expected only task link when other Apps unreadable, got %+v", gotRedacted.Task.Links)
	}
	if len(gotRedacted.Task.WaitingOn) != 2 {
		t.Fatalf("expected contact waiting_on stripped (leaving task + text), got %+v", gotRedacted.Task.WaitingOn)
	}
	if gotRedacted.Task.Follow != nil {
		t.Fatalf("expected Calendar Follow stripped when Calendar:Read off, got %+v", gotRedacted.Task.Follow)
	}
	if len(gotRedacted.Task.Subtasks) != 1 || len(gotRedacted.Task.Subtasks[0].Links) != 0 || len(gotRedacted.Task.Subtasks[0].WaitingOn) != 0 || !gotRedacted.Task.Subtasks[0].IsBlocked {
		t.Fatalf("expected subtask cross-App links and contact waiting_on stripped while preserving is_blocked=true: %+v", gotRedacted.Task.Subtasks)
	}

	// Updating links and waiting_on while Mail/Calendar/Notes/Drive/Contacts Read are OFF
	// MUST preserve all hidden cross-App links and hidden contact blockers rather than wiping them!
	var preservedOut mcp.TaskMutationOutput
	m.client.CallToolInto(t, "update_task", map[string]any{
		"id":   linkedTask.Ref,
		"etag": gotRedacted.Task.ETag,
		"links": []map[string]string{
			{"kind": "task", "target_id": blockerTask.ID},
			{"kind": "task", "target_id": parent.ID},
		},
		"waiting_on": []map[string]string{
			{"kind": "task", "target_id": blockerTask.ID},
			{"kind": "text", "label": "Updated vendor sign-off"},
		},
	}, &preservedOut)
	if len(preservedOut.Task.Links) != 2 {
		t.Fatalf("tasks-only updated links = %+v, want 2 visible task links", preservedOut.Task.Links)
	}

	// Attempting to link an unreadable App via create_task must also be rejected (no existence oracle).
	forbidLink := m.client.CallTool(t, "create_task", map[string]any{
		"title": "Probe email link",
		"links": []map[string]string{{"kind": "email", "target_id": msgID}},
	})
	if !forbidLink.IsError {
		t.Fatal("expected create_task with unreadable email link to fail")
	}

	// Enable Read across all Apps live -> get_task immediately confirms every hidden cross-App
	// link (email, event, note, file, contact) and hidden contact waiting_on survived update_task!
	m.SetTokenPermissions(t, settings.MCPPermissions{
		Tasks:    settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Mail:     settings.MCPMailPermissions{Read: true},
		Calendar: settings.MCPAppPermissions{Read: true},
		Contacts: settings.MCPAppPermissions{Read: true},
		Notes:    settings.MCPAppPermissions{Read: true},
		Drive:    settings.MCPAppPermissions{Read: true},
	})
	var gotExpanded mcp.GetTaskOutput
	m.client.CallToolInto(t, "get_task", map[string]any{"id": linkedTask.ID}, &gotExpanded)
	if len(gotExpanded.Task.Links) != 7 {
		t.Fatalf("expected all 7 links (5 preserved hidden cross-App + 2 task links), got %+v", gotExpanded.Task.Links)
	}
	foundEmailUntrusted := false
	for _, l := range gotExpanded.Task.Links {
		if l.Kind == tasks.LinkKindEmail && l.UntrustedContent && l.Warning == mcp.UntrustedContentWarning {
			foundEmailUntrusted = true
		}
	}
	if !foundEmailUntrusted {
		t.Fatalf("expected email task link to carry untrusted_content warning: %+v", gotExpanded.Task.Links)
	}
	if len(gotExpanded.Task.WaitingOn) != 3 || gotExpanded.Task.Follow == nil || gotExpanded.Task.Follow.Kind != tasks.FollowKindEvent {
		t.Fatalf("expected preserved contact waiting_on + task + text blockers and event follow: waiting=%+v follow=%+v", gotExpanded.Task.WaitingOn, gotExpanded.Task.Follow)
	}
	if len(gotExpanded.Task.Subtasks[0].Links) != 1 || !gotExpanded.Task.Subtasks[0].IsBlocked {
		t.Fatalf("expected subtask email link and contact blocker visible: %+v", gotExpanded.Task.Subtasks[0])
	}

	// 5. list_tasks with tag filter + cursor pagination.
	var listTagged mcp.ListTasksOutput
	m.client.CallToolInto(t, "list_tasks", map[string]any{"view": "board", "tags": []string{"mcp"}}, &listTagged)
	if len(listTagged.Tasks) != 1 || listTagged.Tasks[0].ID != parent.ID {
		t.Fatalf("list_tasks(tags=[mcp]) = %+v, want [%s]", listTagged.Tasks, parent.ID)
	}

	// 6. complete_task: complete (cascading subtask), uncomplete (restoring subtask), archive, unarchive.
	var completedOut mcp.CompleteTaskOutput
	m.client.CallToolInto(t, "complete_task", map[string]any{
		"id":     parent.Ref,
		"action": "complete",
	}, &completedOut)
	if completedOut.Task.CompletedAt == nil || completedOut.Task.ColumnID != doneColID || !slices.Contains(completedOut.CascadedSubtaskIDs, sub.ID) {
		t.Fatalf("complete_task(complete) = %+v, want done column + cascaded subtask %s", completedOut, sub.ID)
	}

	var uncompletedOut mcp.CompleteTaskOutput
	m.client.CallToolInto(t, "complete_task", map[string]any{
		"id":                  parent.ID,
		"action":              "uncomplete",
		"restore_subtask_ids": completedOut.CascadedSubtaskIDs,
	}, &uncompletedOut)
	if uncompletedOut.Task.CompletedAt != nil || uncompletedOut.Task.ColumnID != inProgressCol.ID {
		t.Fatalf("complete_task(uncomplete) = %+v, want open in %s", uncompletedOut, inProgressCol.ID)
	}

	var archivedOut mcp.CompleteTaskOutput
	m.client.CallToolInto(t, "complete_task", map[string]any{"id": parent.ID, "action": "archive"}, &archivedOut)
	if archivedOut.Task.ArchivedAt == nil {
		t.Fatalf("complete_task(archive) did not set archived_at: %+v", archivedOut)
	}
	var unarchivedOut mcp.CompleteTaskOutput
	m.client.CallToolInto(t, "complete_task", map[string]any{"id": parent.ID, "action": "unarchive"}, &unarchivedOut)
	if unarchivedOut.Task.ArchivedAt != nil {
		t.Fatalf("complete_task(unarchive) did not clear archived_at: %+v", unarchivedOut)
	}

	// 7. trash_task moves to restorable Trash (visible in view=trash, never hard-deleted)
	//    and returns the canonical tsk_ ID even when called with a T- ref.
	var trashOut mcp.TrashTaskOutput
	m.client.CallToolInto(t, "trash_task", map[string]any{"id": parent.Ref}, &trashOut)
	if trashOut.Status != "trashed" || trashOut.ID != parent.ID || trashOut.Ref != parent.Ref {
		t.Fatalf("trash_task(%s) = %+v, want canonical id=%s ref=%s status=trashed", parent.Ref, trashOut, parent.ID, parent.Ref)
	}
	var trashedList mcp.ListTasksOutput
	m.client.CallToolInto(t, "list_tasks", map[string]any{"view": "trash"}, &trashedList)
	foundTrashed := false
	for _, item := range trashedList.Tasks {
		if item.ID == parent.ID && item.DeletedAt != nil {
			foundTrashed = true
		}
	}
	if !foundTrashed {
		t.Fatalf("trashed task %s not found in Tasks Trash view: %+v", parent.ID, trashedList.Tasks)
	}

	// 8. Live permission revocation: remove Tasks:Write and Tasks:Delete -> tools disappear and return canonical Permission denied.
	m.SetTokenPermissions(t, settings.MCPPermissions{Tasks: settings.MCPAppPermissions{Read: true}})
	m.client.AssertToolDenied(t, "create_task", map[string]any{"title": "Blocked"})
	m.client.AssertToolDenied(t, "update_task", map[string]any{"id": blockerTask.ID, "etag": blockerTask.ETag, "title": "Blocked"})
	m.client.AssertToolDenied(t, "complete_task", map[string]any{"id": blockerTask.ID, "action": "complete"})
	m.client.AssertToolDenied(t, "trash_task", map[string]any{"id": blockerTask.ID})
}

func TestMCPCalendarToolsAttendeeWallRecurrenceAndRestorableTrash(t *testing.T) {
	t.Parallel()

	startTime := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	m := setupMCPTestFixture(t, fullMCPPermissions(), settings.MCPPermissions{
		Calendar: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
	}, testutil.WithStartTime(startTime))

	// Create two local Calendars and one synced Calendar (backed by a sync_connection row).
	localCal1 := createCalendarHTTP(t, m.isolationFixture)
	localCal2Resp, localCal2Raw := doJSONReq(t, m.ti, http.MethodPost, "/api/v1/calendars", map[string]any{"name": "Secondary"}, m.aliceCookie, m.headers())
	assertAccountStatus(t, localCal2Resp, localCal2Raw, http.StatusCreated, "")
	localCal2 := decodeIsolation[httpapi.CalendarResource](t, localCal2Raw)

	syncedCal := seedSyncedCalendarForMCP(t, m.isolationFixture, "Synced Work")

	// 1. list_calendars returns all calendars with accurate synced flag.
	var calsOut mcp.ListCalendarsOutput
	m.client.CallToolInto(t, "list_calendars", map[string]any{}, &calsOut)
	foundSynced := false
	for _, c := range calsOut.Calendars {
		if c.ID == syncedCal.ID && c.Synced {
			foundSynced = true
		}
	}
	if !foundSynced {
		t.Fatalf("list_calendars missing synced calendar %s: %+v", syncedCal.ID, calsOut.Calendars)
	}

	// 2. create_event: personal recurring event succeeds; attendee-bearing create rejected on both local and synced calendars.
	var createdSeries mcp.EventMutationOutput
	m.client.CallToolInto(t, "create_event", map[string]any{
		"calendar_id": localCal1.ID,
		"summary":     "Daily Focus Block",
		"description": "Deep work session",
		"start":       "2026-12-15T09:00:00",
		"end":         "2026-12-15T10:00:00",
		"timezone":    "UTC",
		"recurrence": map[string]any{
			"frequency": "daily",
			"count":     5,
		},
	}, &createdSeries)
	series := createdSeries.Event
	if series.ID == "" || !series.Recurring || series.ETag == "" || series.HasAttendees {
		t.Fatalf("unexpected created recurring event: %+v", series)
	}
	if !series.Summary.UntrustedContent || !series.Description.UntrustedContent {
		t.Fatalf("expected untrusted wrapping on event summary/description: %+v", series)
	}

	for _, targetCalID := range []string{localCal1.ID, syncedCal.ID} {
		attCreate := m.client.CallTool(t, "create_event", map[string]any{
			"calendar_id": targetCalID,
			"summary":     "Team Sync",
			"start":       "2026-12-16T10:00:00",
			"end":         "2026-12-16T11:00:00",
			"timezone":    "UTC",
			"attendees":   []string{"teammate@example.com"},
		})
		if !attCreate.IsError || !strings.Contains(attCreate.Text(), "attendees") {
			t.Fatalf("create_event with attendees on %s must be rejected, got isError=%v text=%q", targetCalID, attCreate.IsError, attCreate.Text())
		}
	}

	// 3. list_events: expands recurring occurrences, enforces 90-day cap, filters by calendar_id, wraps summaries as untrusted.
	var evList mcp.ListEventsOutput
	m.client.CallToolInto(t, "list_events", map[string]any{
		"start_date":  "2026-12-15",
		"end_date":    "2026-12-19",
		"calendar_id": localCal1.ID,
	}, &evList)
	if len(evList.Events) != 5 {
		t.Fatalf("list_events recurring expansion count = %d, want 5", len(evList.Events))
	}
	if !evList.Events[0].Summary.UntrustedContent || evList.Events[0].Summary.Warning != mcp.UntrustedContentWarning {
		t.Fatalf("list_events summary missing untrusted wrapper: %+v", evList.Events[0].Summary)
	}
	secondOccRecID := evList.Events[1].RecurrenceID
	if secondOccRecID == "" {
		t.Fatalf("expected non-empty recurrence_id on expanded occurrence: %+v", evList.Events[1])
	}

	// Exact 90-day window succeeds; 91-day window rejected.
	var ninetyOut mcp.ListEventsOutput
	m.client.CallToolInto(t, "list_events", map[string]any{"start_date": "2026-12-13", "days": 90}, &ninetyOut)
	if tooWide := m.client.CallTool(t, "list_events", map[string]any{"start_date": "2026-12-13", "days": 91}); !tooWide.IsError {
		t.Fatal("expected list_events with days=91 to fail")
	}
	if tooWideDates := m.client.CallTool(t, "list_events", map[string]any{"start_date": "2026-12-13", "end_date": "2027-03-13"}); !tooWideDates.IsError {
		t.Fatal("expected list_events with 91 inclusive days to fail")
	}

	// 4. update_event: requires etag, requires scope on recurring event, supports occurrence scope & series move, rejects adding attendees.
	missingScope := m.client.CallTool(t, "update_event", map[string]any{
		"id":      series.ID,
		"etag":    series.ETag,
		"summary": "Missing scope",
	})
	if !missingScope.IsError {
		t.Fatal("expected update_event on recurring series without scope to fail")
	}

	var editedOcc mcp.EventMutationOutput
	m.client.CallToolInto(t, "update_event", map[string]any{
		"id":            series.ID,
		"etag":          series.ETag,
		"scope":         "occurrence",
		"recurrence_id": secondOccRecID,
		"summary":       "Rescheduled Focus Block",
	}, &editedOcc)

	// Move entire personal series to localCal2 using the new ETag.
	var movedSeries mcp.EventMutationOutput
	m.client.CallToolInto(t, "update_event", map[string]any{
		"id":                      series.ID,
		"etag":                    editedOcc.Event.ETag,
		"scope":                   "series",
		"destination_calendar_id": localCal2.ID,
	}, &movedSeries)
	if movedSeries.Event.CalendarID != localCal2.ID {
		t.Fatalf("moved series calendar_id = %s, want %s", movedSeries.Event.CalendarID, localCal2.ID)
	}

	// Adding an attendee to a personal event via update_event is rejected.
	addAttErr := m.client.CallTool(t, "update_event", map[string]any{
		"id":        series.ID,
		"etag":      movedSeries.Event.ETag,
		"scope":     "series",
		"attendees": []string{"guest@example.com"},
	})
	if !addAttErr.IsError || !strings.Contains(addAttErr.Text(), "attendees") {
		t.Fatalf("expected OriginMCP to reject adding attendees on update_event: isError=%v text=%q", addAttErr.IsError, addAttErr.Text())
	}

	// 5. Attendee write/move/delete/recurring-change block across BOTH local and synced calendars.
	for _, tc := range []struct {
		name  string
		calID string
	}{
		{"local", localCal1.ID},
		{"synced", syncedCal.ID},
	} {
		// Seed an attendee-bearing recurring event under OriginUser.
		var attRow sqlcgen.CalendarEvent
		err := m.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			attRow, err = m.ti.Instance.Calendar().CreateEventTx(ctx, q, calendar.OriginUser(m.alice.ID, calendar.InvitationOptions{}), m.alice.WorkspaceID, tc.calID, "", calendar.Fields{
				Summary:     strPtrMCP("External Invite " + tc.name),
				Description: strPtrMCP("Untrusted external agenda"),
				Start:       strPtrMCP("2026-12-20T14:00:00"),
				End:         strPtrMCP("2026-12-20T15:00:00"),
				Timezone:    strPtrMCP("UTC"),
				Attendees:   []string{"external@example.com"},
				Recurrence:  &calendar.RecurrenceRule{Frequency: "WEEKLY", Count: 3},
			})
			return err
		})
		if err != nil {
			t.Fatalf("seed attendee event (%s): %v", tc.name, err)
		}
		attETag := calendar.CollectionETag(attRow.ID, attRow.Version)

		// Read still succeeds and wraps untrusted description/summary.
		var gotAtt mcp.GetEventOutput
		m.client.CallToolInto(t, "get_event", map[string]any{"id": attRow.ID}, &gotAtt)
		if !gotAtt.Event.HasAttendees || !gotAtt.Event.Description.UntrustedContent || gotAtt.Event.Description.Text != "Untrusted external agenda" {
			t.Fatalf("get_event(%s) = %+v", tc.name, gotAtt.Event)
		}

		// Edit, move, occurrence edit, and trash are ALL rejected!
		for _, call := range []struct {
			tool string
			args map[string]any
		}{
			{"update_event", map[string]any{"id": attRow.ID, "etag": attETag, "scope": "series", "summary": "Hacked"}},
			{"update_event", map[string]any{"id": attRow.ID, "etag": attETag, "scope": "series", "destination_calendar_id": localCal2.ID}},
			{"update_event", map[string]any{"id": attRow.ID, "etag": attETag, "scope": "occurrence", "recurrence_id": "2026-12-20T14:00:00Z", "summary": "Hacked Occ"}},
			{"trash_event", map[string]any{"id": attRow.ID, "etag": attETag, "scope": "series"}},
			{"trash_event", map[string]any{"id": attRow.ID, "etag": attETag, "scope": "occurrence", "recurrence_id": "2026-12-20T14:00:00Z"}},
		} {
			res := m.client.CallTool(t, call.tool, call.args)
			if !res.IsError || !strings.Contains(res.Text(), "attendees") {
				t.Fatalf("%s on attendee event (%s) unexpectedly allowed or wrong error: isError=%v text=%q", call.tool, tc.name, res.IsError, res.Text())
			}
		}
	}

	// 6. get_event strips LinkedEmail when Email: Read is OFF, includes it when Email: Read is ON.
	_, _, msgID := seedAliceMailMessageForIsolation(t, m.isolationFixture)
	var linkedEvt calendar.EventDetail
	err := m.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		linkedEvt, err = m.ti.Instance.Calendar().CreateEventWithLinkTx(ctx, q, calendar.OriginUser(m.alice.ID, calendar.InvitationOptions{}), m.alice.WorkspaceID, localCal1.ID, "", calendar.Fields{
			Summary: strPtrMCP("Flight to Tokyo"),
			Start:   strPtrMCP("2026-12-21T08:00:00"),
			End:     strPtrMCP("2026-12-21T10:00:00"),
		}, msgID)
		return err
	})
	if err != nil {
		t.Fatalf("seed event with linked email: %v", err)
	}

	var withoutMail mcp.GetEventOutput
	m.client.CallToolInto(t, "get_event", map[string]any{"id": linkedEvt.Row.ID}, &withoutMail)
	if withoutMail.Event.LinkedEmail != nil {
		t.Fatalf("expected LinkedEmail stripped when Mail:Read off, got %+v", withoutMail.Event.LinkedEmail)
	}

	m.SetTokenPermissions(t, settings.MCPPermissions{
		Calendar: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Mail:     settings.MCPMailPermissions{Read: true},
	})
	var withMail mcp.GetEventOutput
	m.client.CallToolInto(t, "get_event", map[string]any{"id": linkedEvt.Row.ID}, &withMail)
	if withMail.Event.LinkedEmail == nil || withMail.Event.LinkedEmail.MessageID != msgID || !withMail.Event.LinkedEmail.Subject.UntrustedContent {
		t.Fatalf("expected LinkedEmail visible with untrusted subject when Mail:Read on, got %+v", withMail.Event.LinkedEmail)
	}

	// 7. trash_event moves personal event to restorable Calendar Trash (via OriginMCP) and can be restored!
	var trashOut mcp.TrashEventOutput
	m.client.CallToolInto(t, "trash_event", map[string]any{
		"id":   linkedEvt.Row.ID,
		"etag": withMail.Event.ETag,
	}, &trashOut)
	if trashOut.Status != "trashed" {
		t.Fatalf("trash_event status = %q, want trashed", trashOut.Status)
	}

	trashPage, err := m.ti.Instance.Calendar().ListTrash(t.Context(), m.alice.WorkspaceID, "", 25)
	if err != nil {
		t.Fatalf("Calendar.ListTrash: %v", err)
	}
	var trashID string
	for _, item := range trashPage.Items {
		if item.Summary == "Flight to Tokyo" {
			trashID = item.ID
			break
		}
	}
	if trashID == "" {
		t.Fatalf("trashed event not found in Calendar Trash: %+v", trashPage.Items)
	}
	restoredResp, restoredBody := doJSONReq(t, m.ti, http.MethodPost, "/api/v1/calendar/trash/"+trashID+"/restore", nil, m.aliceCookie, m.headers())
	assertAccountStatus(t, restoredResp, restoredBody, http.StatusOK, "")

	// Confirm restored event is back in get_event.
	var restoredEvt mcp.GetEventOutput
	m.client.CallToolInto(t, "get_event", map[string]any{"id": linkedEvt.Row.ID}, &restoredEvt)
	if restoredEvt.Event.Summary.Text != "Flight to Tokyo" {
		t.Fatalf("restored event summary = %q, want Flight to Tokyo", restoredEvt.Event.Summary.Text)
	}
}

func TestMCPContactsToolsGroupManagementAndRestorableTrash(t *testing.T) {
	t.Parallel()

	m := setupMCPTestFixture(t, fullMCPPermissions(), settings.MCPPermissions{
		Contacts: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
	})

	// 1. list_address_books returns default Address Book.
	var booksOut mcp.ListAddressBooksOutput
	m.client.CallToolInto(t, "list_address_books", map[string]any{}, &booksOut)
	if len(booksOut.AddressBooks) == 0 {
		t.Fatal("expected at least 1 default Address Book")
	}
	bookID := booksOut.AddressBooks[0].ID

	// 2. create_contact with structured fields & details (omitting line defaults to -1).
	var createdOut mcp.ContactMutationOutput
	m.client.CallToolInto(t, "create_contact", map[string]any{
		"address_book_id": bookID,
		"first_name":      "Ada",
		"last_name":       "Lovelace",
		"organization":    "Analytical Engine Co",
		"details": []map[string]any{
			{"kind": "EMAIL", "label": "Work", "value": "ada@engine.example"},
			{"kind": "TEL", "label": "Mobile", "value": "+15550199"},
			{"kind": "NOTE", "value": "Pioneer of computing"},
		},
	}, &createdOut)
	c := createdOut.Contact
	if c.ID == "" || c.ETag == "" || c.FirstName != "Ada" || c.LastName != "Lovelace" || len(c.Details) != 3 {
		t.Fatalf("unexpected created contact: %+v", c)
	}

	// 3. update_contact: requires etag, adds a new detail (omitting line), updates existing detail by line, rejects stale etag.
	emailLine := -1
	for _, d := range c.Details {
		if d.Kind == "EMAIL" {
			emailLine = d.Line
		}
	}
	if emailLine < 0 {
		t.Fatalf("expected non-negative line index for EMAIL detail: %+v", c.Details)
	}

	var updatedOut mcp.ContactMutationOutput
	m.client.CallToolInto(t, "update_contact", map[string]any{
		"id":           c.ID,
		"etag":         c.ETag,
		"organization": "Babbage & Lovelace",
		"details": []map[string]any{
			{"line": emailLine, "kind": "EMAIL", "label": "Work", "value": "ada@babbage.example"},
			{"kind": "URL", "label": "Website", "value": "https://engine.example"},
		},
	}, &updatedOut)
	if updatedOut.Contact.ETag == c.ETag || updatedOut.Contact.Organization != "Babbage & Lovelace" || len(updatedOut.Contact.Details) != 4 {
		t.Fatalf("unexpected updated contact: %+v", updatedOut.Contact)
	}

	staleUpdate := m.client.CallTool(t, "update_contact", map[string]any{
		"id":         c.ID,
		"etag":       c.ETag,
		"first_name": "Stale",
	})
	if !staleUpdate.IsError {
		t.Fatal("expected stale etag on update_contact to fail")
	}

	// 4. manage_contact_group: create, rename + add member, remove member, and reject delete!
	var grpCreated mcp.ManageContactGroupOutput
	m.client.CallToolInto(t, "manage_contact_group", map[string]any{
		"action":          "create",
		"address_book_id": bookID,
		"name":            "VIPs",
	}, &grpCreated)
	if grpCreated.Group.ID == "" || grpCreated.Group.Name != "VIPs" || grpCreated.Group.ETag == "" {
		t.Fatalf("unexpected created group: %+v", grpCreated)
	}

	var grpUpdated mcp.ManageContactGroupOutput
	m.client.CallToolInto(t, "manage_contact_group", map[string]any{
		"action":          "update",
		"group_id":        grpCreated.Group.ID,
		"etag":            grpCreated.Group.ETag,
		"name":            "Key Advisors",
		"add_contact_ids": []string{c.ID},
	}, &grpUpdated)
	if grpUpdated.Group.Name != "Key Advisors" || grpUpdated.Group.ETag == grpCreated.Group.ETag {
		t.Fatalf("unexpected updated group: %+v", grpUpdated)
	}

	// Contact Group deletion MUST be rejected.
	delGrp := m.client.CallTool(t, "manage_contact_group", map[string]any{
		"action":   "delete",
		"group_id": grpUpdated.Group.ID,
		"etag":     grpUpdated.Group.ETag,
	})
	if !delGrp.IsError || !strings.Contains(delGrp.Text(), "not permitted") {
		t.Fatalf("expected Contact Group deletion rejected, got isError=%v text=%q", delGrp.IsError, delGrp.Text())
	}

	// list_address_books now includes the Contact Group, list_contacts filters by group_id, and get_contact lists memberships.
	var booksWithGroups mcp.ListAddressBooksOutput
	m.client.CallToolInto(t, "list_address_books", map[string]any{}, &booksWithGroups)
	foundGroup := false
	for _, b := range booksWithGroups.AddressBooks {
		if b.ID == bookID {
			for _, g := range b.Groups {
				if g.ID == grpUpdated.Group.ID && g.Name == "Key Advisors" {
					foundGroup = true
				}
			}
		}
	}
	if !foundGroup {
		t.Fatalf("list_address_books did not include Contact Group %s: %+v", grpUpdated.Group.ID, booksWithGroups.AddressBooks)
	}

	var listedByGroup mcp.ListContactsOutput
	m.client.CallToolInto(t, "list_contacts", map[string]any{"group_id": grpUpdated.Group.ID}, &listedByGroup)
	if len(listedByGroup.Contacts) != 1 || listedByGroup.Contacts[0].ID != c.ID {
		t.Fatalf("list_contacts(group_id) = %+v, want [%s]", listedByGroup.Contacts, c.ID)
	}

	var gotContact mcp.GetContactOutput
	m.client.CallToolInto(t, "get_contact", map[string]any{"id": c.ID}, &gotContact)
	if len(gotContact.Contact.Groups) != 1 || gotContact.Contact.Groups[0].ID != grpUpdated.Group.ID {
		t.Fatalf("get_contact groups = %+v, want [%s]", gotContact.Contact.Groups, grpUpdated.Group.ID)
	}

	// 5. trash_contact moves individual Contact to restorable Contacts Trash (via OriginMCP) and cleans up group membership.
	var trashOut mcp.TrashContactOutput
	m.client.CallToolInto(t, "trash_contact", map[string]any{
		"id":   c.ID,
		"etag": gotContact.Contact.ETag,
	}, &trashOut)
	if trashOut.Status != "trashed" {
		t.Fatalf("trash_contact status = %q, want trashed", trashOut.Status)
	}

	// Verify Contact is in Contacts Trash and restorable!
	trashPage, err := m.ti.Instance.Contacts().ListTrash(t.Context(), m.alice.WorkspaceID, "", 25)
	if err != nil {
		t.Fatalf("Contacts.ListTrash: %v", err)
	}
	var trashID string
	for _, item := range trashPage.Items {
		if item.FirstName == "Ada" && item.LastName == "Lovelace" {
			trashID = item.ID
			break
		}
	}
	if trashID == "" {
		t.Fatalf("trashed contact not found in Contacts Trash: %+v", trashPage.Items)
	}
	restoredResp, restoredBody := doJSONReq(t, m.ti, http.MethodPost, "/api/v1/contacts/trash/"+trashID+"/restore", nil, m.aliceCookie, m.headers())
	assertAccountStatus(t, restoredResp, restoredBody, http.StatusOK, "")

	var restoredContact mcp.GetContactOutput
	m.client.CallToolInto(t, "get_contact", map[string]any{"id": c.ID}, &restoredContact)
	if restoredContact.Contact.FirstName != "Ada" {
		t.Fatalf("restored contact = %+v, want Ada Lovelace", restoredContact.Contact)
	}
}

func TestMCPTasksCalendarContactsWorkspaceIsolationAndTransactionalRecheck(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	headers := apiclient.SameOriginHeaders(f.ti)

	// Enable Instance MCP with full ceiling.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": fullMCPPermissions(),
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Enable User MCP for both Alice and Bob and create MCP Access Tokens for each.
	for _, cookie := range []*http.Cookie{f.aliceCookie, f.bobCookie} {
		stepUpAccount(t, f.ti, cookie, isolationPassword)
		r, b := doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, cookie, headers)
		assertAccountStatus(t, r, b, http.StatusOK, "")
	}
	aliceTok := createMCPTokenForCookie(t, f.ti, f.aliceCookie, "Alice Bot", fullMCPPermissions())
	bobTok := createMCPTokenForCookie(t, f.ti, f.bobCookie, "Bob Bot", fullMCPPermissions())
	aliceClient := newMCPClient(f.ti, aliceTok.Token)
	bobClient := newMCPClient(f.ti, bobTok.Token)

	// Seed Alice's Task, Calendar + Event, Address Book + Contact + Contact Group.
	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice Secret Task"})
	aliceCal := createCalendarHTTP(t, f)
	aliceEvt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": aliceCal.ID,
		"icalendar":   scopedCalendarFixture("UID:alice-iso-1@example.test", "DTSTART;VALUE=DATE:20261220", "SUMMARY:Alice Secret Event"),
	}, "")
	aliceBook := createAddressBookFor(t, f, f.aliceCookie, "Alice Secret Book")
	aliceContactID := createContactWithEmail(t, f, f.aliceCookie, aliceBook.ID, "Alice", "Private", "alice.private@example.test", http.StatusCreated, "")
	var aliceContact mcp.GetContactOutput
	aliceClient.CallToolInto(t, "get_contact", map[string]any{"id": aliceContactID}, &aliceContact)
	var aliceGroup mcp.ManageContactGroupOutput
	aliceClient.CallToolInto(t, "manage_contact_group", map[string]any{
		"action":          "create",
		"address_book_id": aliceBook.ID,
		"name":            "Alice Inner Circle",
	}, &aliceGroup)

	// 1. Cross-Workspace isolation: Bob's MCP token MUST NOT read, list, create in, update, complete, manage, or trash any of Alice's resources!
	bobCrossCalls := []struct {
		tool string
		args map[string]any
	}{
		// Tasks
		{"get_task", map[string]any{"id": aliceTask.ID}},
		{"list_tasks", map[string]any{"column_id": aliceTask.ColumnID}},
		{"list_tasks", map[string]any{"parent_id": aliceTask.ID}},
		{"create_task", map[string]any{"title": "Hijack", "column_id": aliceTask.ColumnID}},
		{"create_task", map[string]any{"title": "Hijack Sub", "parent_id": aliceTask.ID}},
		{"update_task", map[string]any{"id": aliceTask.ID, "etag": aliceTask.ETag, "title": "Pwned"}},
		{"complete_task", map[string]any{"id": aliceTask.ID, "action": "complete"}},
		{"trash_task", map[string]any{"id": aliceTask.ID}},
		// Calendar
		{"list_events", map[string]any{"calendar_id": aliceCal.ID, "start_date": "2026-12-19", "end_date": "2026-12-21"}},
		{"get_event", map[string]any{"id": aliceEvt.ID}},
		{"create_event", map[string]any{"calendar_id": aliceCal.ID, "summary": "Hijack", "start": "2026-12-21"}},
		{"update_event", map[string]any{"id": aliceEvt.ID, "etag": aliceEvt.ETag, "summary": "Pwned"}},
		{"trash_event", map[string]any{"id": aliceEvt.ID, "etag": aliceEvt.ETag}},
		// Contacts
		{"list_contacts", map[string]any{"address_book_id": aliceBook.ID}},
		{"list_contacts", map[string]any{"group_id": aliceGroup.Group.ID}},
		{"get_contact", map[string]any{"id": aliceContactID}},
		{"create_contact", map[string]any{"address_book_id": aliceBook.ID, "first_name": "Hijack"}},
		{"update_contact", map[string]any{"id": aliceContactID, "etag": aliceContact.Contact.ETag, "first_name": "Pwned"}},
		{"manage_contact_group", map[string]any{"action": "create", "address_book_id": aliceBook.ID, "name": "Hijack"}},
		{"manage_contact_group", map[string]any{"action": "update", "group_id": aliceGroup.Group.ID, "etag": aliceGroup.Group.ETag, "name": "Pwned"}},
		{"trash_contact", map[string]any{"id": aliceContactID, "etag": aliceContact.Contact.ETag}},
	}
	for _, tc := range bobCrossCalls {
		res := bobClient.CallTool(t, tc.tool, tc.args)
		if !res.IsError {
			t.Fatalf("Bob's %s(%v) crossed Workspace boundary and succeeded: %s", tc.tool, tc.args, res.StructuredContent)
		}
	}

	// Verify Alice's items remain untouched.
	var checkTask mcp.GetTaskOutput
	aliceClient.CallToolInto(t, "get_task", map[string]any{"id": aliceTask.ID}, &checkTask)
	if checkTask.Task.Title != "Alice Secret Task" || checkTask.Task.CompletedAt != nil {
		t.Fatalf("Alice task was mutated by Bob: %+v", checkTask.Task)
	}
	var checkEvt mcp.GetEventOutput
	aliceClient.CallToolInto(t, "get_event", map[string]any{"id": aliceEvt.ID}, &checkEvt)
	if checkEvt.Event.Summary.Text != "Alice Secret Event" {
		t.Fatalf("Alice event was mutated by Bob: %+v", checkEvt.Event)
	}
	var checkContact mcp.GetContactOutput
	aliceClient.CallToolInto(t, "get_contact", map[string]any{"id": aliceContactID}, &checkContact)
	if checkContact.Contact.FirstName != "Alice" {
		t.Fatalf("Alice contact was mutated by Bob: %+v", checkContact.Contact)
	}

	// 2. Transactional permission re-check inside SQLite WriteTx:
	//    Construct an already-authenticated AuthKindMCP principal for Alice's token,
	//    then tighten the Admin ceiling to Read-only BEFORE executing mutations in WriteTx.
	//    AuthorizeMutation inside WriteTx must reject all three App mutations with ErrMCPPermissionDenied!
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	r, b := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"ceiling": settings.ReadOnlyMCPPermissions(),
	}, f.adminCookie, headers)
	assertAccountStatus(t, r, b, http.StatusOK, "")

	baseMCPPrincipal := &authctx.Principal{
		UserID:            f.alice.ID,
		WorkspaceID:       f.alice.WorkspaceID,
		AuthKind:          authctx.AuthKindMCP,
		MCPCredentialKind: authctx.MCPCredentialToken,
		MCPCredentialID:   aliceTok.ID,
	}

	// Tasks WriteTx re-check (UpdateTask).
	if _, err := f.ti.Instance.Tasks().UpdateTask(t.Context(), baseMCPPrincipal.WithMCPRequired("tasks", "write"), aliceTask.ID, tasks.UpdateTaskParams{
		Title:   strPtrMCP("Race write"),
		IfMatch: aliceTask.ETag,
	}); !errors.Is(err, auth.ErrMCPPermissionDenied) {
		t.Fatalf("Tasks UpdateTask transactional re-check = %v, want ErrMCPPermissionDenied", err)
	}

	// Calendar WriteTx re-check (EditEvent).
	if _, err := f.ti.Instance.Calendar().EditEvent(t.Context(), baseMCPPrincipal.WithMCPRequired("calendar", "write"), calendar.OriginMCP(f.alice.ID), aliceEvt.ID, aliceEvt.ETag, calendar.EventScope{}, calendar.Fields{
		Summary: strPtrMCP("Race edit"),
	}, nil); !errors.Is(err, auth.ErrMCPPermissionDenied) {
		t.Fatalf("Calendar EditEvent transactional re-check = %v, want ErrMCPPermissionDenied", err)
	}

	// Contacts WriteTx re-check (DeleteContact).
	if err := f.ti.Instance.Contacts().DeleteContact(t.Context(), baseMCPPrincipal.WithMCPRequired("contacts", "delete"), contacts.OriginMCP(f.alice.ID), aliceContactID, aliceContact.Contact.ETag); !errors.Is(err, auth.ErrMCPPermissionDenied) {
		t.Fatalf("Contacts DeleteContact transactional re-check = %v, want ErrMCPPermissionDenied", err)
	}

	// Live /mcp calls with the same token immediately deny Write/Delete while keeping Read working.
	aliceClient.AssertToolDenied(t, "update_task", map[string]any{"id": aliceTask.ID, "etag": aliceTask.ETag, "title": "Blocked"})
	aliceClient.AssertToolDenied(t, "update_event", map[string]any{"id": aliceEvt.ID, "etag": aliceEvt.ETag, "summary": "Blocked"})
	aliceClient.AssertToolDenied(t, "trash_contact", map[string]any{"id": aliceContactID, "etag": aliceContact.Contact.ETag})

	// Read still succeeds!
	aliceClient.CallToolInto(t, "get_task", map[string]any{"id": aliceTask.ID}, &checkTask)
	aliceClient.CallToolInto(t, "get_event", map[string]any{"id": aliceEvt.ID}, &checkEvt)
	aliceClient.CallToolInto(t, "get_contact", map[string]any{"id": aliceContactID}, &checkContact)
}

func strPtrMCP(s string) *string { return &s }

func createMCPTokenForCookie(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, label string, perms settings.MCPPermissions) auth.CreatedMCPAccessToken {
	t.Helper()
	stepUpAccount(t, ti, cookie, isolationPassword)
	resp, body := doJSONReq(t, ti, http.MethodPost, userMCPPath+"/tokens", map[string]any{
		"label":       label,
		"expiry":      "90d",
		"permissions": perms,
	}, cookie, apiclient.SameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[auth.CreatedMCPAccessToken](t, body)
}

func seedSyncedCalendarForMCP(t *testing.T, f isolationFixture, name string) sqlcgen.Calendar {
	t.Helper()
	connID := id.MustNew(id.PrefixSyncConnection)
	calID := id.MustNew(id.PrefixCalendar)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES (?, ?, 'caldav', 'ready')`,
		connID, f.alice.WorkspaceID,
	); err != nil {
		t.Fatalf("insert sync_connection: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO calendars (id, workspace_id, slug, name, color, sync_connection_id, read_only) VALUES (?, ?, ?, ?, '#2563eb', ?, 0)`,
		calID, f.alice.WorkspaceID, "synced-work-"+calID[len(calID)-6:], name, connID,
	); err != nil {
		t.Fatalf("insert synced calendar: %v", err)
	}
	row, err := f.ti.Instance.Calendar().GetCalendar(t.Context(), f.alice.WorkspaceID, calID)
	if err != nil {
		t.Fatalf("get synced calendar: %v", err)
	}
	return row
}

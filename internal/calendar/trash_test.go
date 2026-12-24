package calendar_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func strPtr(s string) *string { return &s }

func TestCalendarTrashLifecycleAndSearch(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})

	cal := h.createCalendar(t, "Work", false, false)

	// Create a standalone event and a recurring series.
	var standalone, series sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		standalone, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
			Summary:  strPtr("Dentist Appointment"),
			Start:    strPtr("2027-03-16T09:00:00"),
			End:      strPtr("2027-03-16T10:00:00"),
			Location: strPtr("Downtown Clinic"),
		})
		if err != nil {
			return err
		}
		series, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
			Summary: strPtr("Weekly Standup"),
			Start:   strPtr("2027-03-15T10:00:00"),
			End:     strPtr("2027-03-15T10:30:00"),
			Recurrence: &calendar.RecurrenceRule{
				Frequency: "WEEKLY",
				Count:     3,
			},
		})
		return err
	})
	if err != nil {
		t.Fatalf("create events: %v", err)
	}

	// Deleting a single occurrence of a recurring series moves that occurrence
	// snapshot into Calendar Trash with a unique evt_... ID while keeping the
	// live parent series active.
	delRes, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-03-15T10:00:00",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete single occurrence: %v", err)
	}
	if delRes.TrashID == "" || delRes.TrashID == series.ID {
		t.Fatalf("expected unique partial TrashID != series.ID, got %q", delRes.TrashID)
	}
	trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil {
		t.Fatalf("ListTrash after occurrence delete: %v", err)
	}
	if len(trash.Items) != 1 || trash.Items[0].ID != delRes.TrashID || trash.Items[0].TrashKind != calendar.TrashKindOccurrence {
		t.Fatalf("expected 1 partial occurrence trash item, got %+v", trash.Items)
	}
	// Restore the single occurrence so the rest of this test starts with empty Trash.
	if _, err := h.svc.RestoreTrashEvent(ctx, h.principal, delRes.TrashID); err != nil {
		t.Fatalf("restore single occurrence: %v", err)
	}
	trash, err = h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 0 {
		t.Fatalf("expected 0 trashed items after restoring single occurrence, got %d err=%v", len(trash.Items), err)
	}

	// Deleting the standalone event moves it to Trash and hides it from live reads and live search.
	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, standalone.ID, calendar.CollectionETag(standalone.ID, standalone.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("delete standalone: %v", err)
	}
	trash, err = h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil {
		t.Fatalf("ListTrash: %v", err)
	}
	if len(trash.Items) != 1 || trash.Items[0].ID != standalone.ID {
		t.Fatalf("expected standalone %s in Trash, got %+v", standalone.ID, trash.Items)
	}
	if trash.Items[0].Location != "Downtown Clinic" || trash.RetentionDays != calendar.TrashRetentionDays {
		t.Fatalf("unexpected trash item metadata: %+v (retention=%d)", trash.Items[0], trash.RetentionDays)
	}

	// Normal search hides trashed events; in:trash finds them.
	liveSearch, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: "Dentist", Limit: 20})
	if err != nil {
		t.Fatalf("live search: %v", err)
	}
	if len(liveSearch.Items) != 0 {
		t.Fatalf("expected trashed event hidden from live search, got %+v", liveSearch.Items)
	}
	trashSearch, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: "in:trash Dentist", Limit: 20})
	if err != nil {
		t.Fatalf("in:trash search: %v", err)
	}
	if len(trashSearch.Items) != 1 || trashSearch.Items[0].ID != standalone.ID || !trashSearch.Items[0].Trashed {
		t.Fatalf("expected trashed Dentist hit from in:trash search, got %+v", trashSearch.Items)
	}

	// Restoring brings it back to live Calendar and removes it from Trash & in:trash search.
	restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, standalone.ID)
	if err != nil {
		t.Fatalf("RestoreTrashEvent: %v", err)
	}
	if restored.Row.ID != standalone.ID || restored.Row.Summary != "Dentist Appointment" {
		t.Fatalf("unexpected restored event: %+v", restored.Row)
	}
	trashAfterRestore, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil {
		t.Fatalf("ListTrash after restore: %v", err)
	}
	if len(trashAfterRestore.Items) != 0 {
		t.Fatalf("expected empty Trash after restore, got %d", len(trashAfterRestore.Items))
	}
	liveAfterRestore, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: "Dentist", Limit: 20})
	if err != nil || len(liveAfterRestore.Items) != 1 {
		t.Fatalf("expected restored event in live search, got %+v err=%v", liveAfterRestore.Items, err)
	}

	// Deleting the entire recurring series moves it to Trash.
	refreshedSeries, err := h.svc.GetEvent(ctx, wsID, series.ID, "")
	if err != nil {
		t.Fatalf("GetEvent series: %v", err)
	}
	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, series.ID, calendar.CollectionETag(refreshedSeries.Row.ID, refreshedSeries.Row.Version), calendar.EventScope{
		Scope: "series",
	}); err != nil {
		t.Fatalf("delete entire series: %v", err)
	}
	// Also trash restored standalone via OriginDAV (native CalDAV client delete).
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteEventTx(ctx, q, calendar.OriginDAV(), restored.Row)
	}); err != nil {
		t.Fatalf("DAV delete: %v", err)
	}

	trash, err = h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 2 {
		t.Fatalf("expected 2 items in Trash (series + DAV-deleted event), got %d err=%v", len(trash.Items), err)
	}

	// Permanent delete removes one item; EmptyTrash removes the rest.
	if err := h.svc.PermanentDeleteTrashEvent(ctx, h.principal, series.ID); err != nil {
		t.Fatalf("PermanentDeleteTrashEvent: %v", err)
	}
	emptyCount, err := h.svc.EmptyTrash(ctx, h.principal)
	if err != nil {
		t.Fatalf("EmptyTrash: %v", err)
	}
	if emptyCount != 1 {
		t.Fatalf("expected EmptyTrash deleted_count=1, got %d", emptyCount)
	}
	trash, err = h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 0 {
		t.Fatalf("expected empty Trash after EmptyTrash, got %d err=%v", len(trash.Items), err)
	}
}

func TestCalendarTrashProviderMirrorSkipsTrashAndSyncedRestoreReassignsUID(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})

	syncedCal := h.createCalendar(t, "Google Work", true, false)

	// 1. ProviderMirror delete bypasses Trash completely.
	var mirrored sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		mirrored, err = h.svc.CreateEventTx(ctx, q, calendar.OriginProviderMirror(), wsID, syncedCal.ID, "", calendar.Fields{
			Summary: strPtr("Mirrored Remote Event"),
			Start:   strPtr("2027-03-17T11:00:00"),
			End:     strPtr("2027-03-17T12:00:00"),
		})
		return err
	})
	if err != nil {
		t.Fatalf("create mirrored event: %v", err)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), mirrored)
	}); err != nil {
		t.Fatalf("mirror delete: %v", err)
	}
	trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 0 {
		t.Fatalf("ProviderMirror delete must not enter Trash, got %d err=%v", len(trash.Items), err)
	}

	// 2. User delete on synced Calendar queues outbox delete AND enters Trash.
	// Restoring after the delete pushed (HasPendingEventDeleteTx == false) assigns a fresh UID
	// and queues an outbox upsert without triggering organizer emails.
	var syncedEvt sqlcgen.CalendarEvent
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		syncedEvt, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, syncedCal.ID, "", calendar.Fields{
			Summary: strPtr("Synced Recurring"),
			Start:   strPtr("2027-03-18T14:00:00"),
			End:     strPtr("2027-03-18T15:00:00"),
			Recurrence: &calendar.RecurrenceRule{
				Frequency: "DAILY",
				Count:     4,
			},
		})
		return err
	})
	if err != nil {
		t.Fatalf("create synced event: %v", err)
	}
	originalUID := syncedEvt.Uid
	h.outbox.reset()

	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, syncedEvt.ID, calendar.CollectionETag(syncedEvt.ID, syncedEvt.Version), calendar.EventScope{Scope: "series"}); err != nil {
		t.Fatalf("delete synced series: %v", err)
	}
	if len(h.outbox.calls) != 1 || h.outbox.calls[0].op != "delete" {
		t.Fatalf("expected 1 outbox delete call, got %+v", h.outbox.calls)
	}

	h.outbox.reset()
	restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, syncedEvt.ID)
	if err != nil {
		t.Fatalf("RestoreTrashEvent synced: %v", err)
	}
	if restored.Row.Uid == originalUID {
		t.Fatalf("expected fresh UID when restoring synced event after push, still got %q", restored.Row.Uid)
	}
	if !strings.Contains(restored.Row.Ical, "UID:"+restored.Row.Uid) {
		t.Fatalf("expected rewritten UID in restored iCalendar payload")
	}
	if len(h.outbox.calls) != 1 || h.outbox.calls[0].op != "upsert" {
		t.Fatalf("expected 1 outbox upsert call on restore, got %+v", h.outbox.calls)
	}
}

func TestCalendarTrashRestoreRecordsChangeAndDropsInvitationOnUIDClash(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})

	cal := h.createCalendar(t, "Work", false, false)
	mailAccID := id.MustNew(id.PrefixMailAccount)

	var evt sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: mailAccID, WorkspaceID: wsID, Name: "Work Mail", Email: "me@example.test",
			Color: "#2563eb", Provider: "custom", Protocol: "imap", AuthKind: "password",
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls", ImapUsername: "me@example.test",
			SmtpHost: "smtp.example.test", SmtpPort: 465, SmtpSecurity: "tls", SmtpUsername: "me@example.test",
			CredentialCipher: "cipher", State: "ready",
			CreatedAt: "2027-01-01T00:00:00Z", UpdatedAt: "2027-01-01T00:00:00Z",
		}); err != nil {
			return err
		}
		var err error
		evt, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
			Summary: strPtr("Invited Review"),
			Start:   strPtr("2027-03-19T14:00:00"),
			End:     strPtr("2027-03-19T15:00:00"),
		})
		if err != nil {
			return err
		}
		return q.UpsertCalendarEventInvitation(ctx, sqlcgen.UpsertCalendarEventInvitationParams{
			EventID:         evt.ID,
			WorkspaceID:     wsID,
			MailAccountID:   mailAccID,
			AttendeeAddress: "me@example.test",
			MessageIDHeader: "<invite-1@example.test>",
			ReferencesJson:  "[]",
			Now:             "2027-01-01T00:00:00Z",
		})
	})
	if err != nil {
		t.Fatalf("seed invited event: %v", err)
	}

	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, evt.ID, calendar.CollectionETag(evt.ID, evt.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("trash invited event: %v", err)
	}

	// Simulate another live event taking the same UID while the original sits in Trash.
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, inspectErr := calendar.Inspect(evt.Ical)
		if inspectErr != nil {
			return inspectErr
		}
		_, insertErr := h.svc.InsertEventTx(ctx, q, userOrigin, wsID, cal.ID, id.MustNew(id.PrefixEvent), "", payload)
		return insertErr
	})
	if err != nil {
		t.Fatalf("seed conflicting UID event: %v", err)
	}

	seqBefore, err := h.store.Queries().GetWorkspaceLatestSeq(ctx, wsID)
	if err != nil {
		t.Fatalf("GetWorkspaceLatestSeq: %v", err)
	}
	restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, evt.ID)
	if err != nil {
		t.Fatalf("RestoreTrashEvent on UID clash: %v", err)
	}
	if restored.Row.ID == evt.ID || restored.Row.Uid == evt.Uid {
		t.Fatalf("expected fresh ID and UID on UID clash, got id=%q uid=%q (old id=%q uid=%q)",
			restored.Row.ID, restored.Row.Uid, evt.ID, evt.Uid)
	}
	if _, invErr := h.store.Queries().GetCalendarEventInvitationRaw(ctx, sqlcgen.GetCalendarEventInvitationRawParams{
		WorkspaceID: wsID, EventID: restored.Row.ID,
	}); !errors.Is(invErr, sql.ErrNoRows) {
		t.Fatalf("expected no invitation link after UID reassignment, got err=%v", invErr)
	}

	changes, err := h.store.Queries().ListWorkspaceChangesSince(ctx, sqlcgen.ListWorkspaceChangesSinceParams{
		WorkspaceID: wsID, Seq: seqBefore, Limit: 20,
	})
	if err != nil {
		t.Fatalf("ListWorkspaceChangesSince: %v", err)
	}
	sawTrashDelete := false
	for _, ch := range changes {
		if ch.ResourceType == "calendar_trash" && ch.ResourceID == evt.ID && ch.Op == string(wsync.OpDelete) {
			sawTrashDelete = true
		}
	}
	if !sawTrashDelete {
		t.Fatalf("expected calendar_trash delete change on restore, got %+v", changes)
	}
}

func TestLocalCalendarBundleTrashAndRestore(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})
	mcpOrigin := calendar.OriginMCP(h.principal.UserID)

	workCal := h.createCalendar(t, "Work", false, false)
	syncedCal := h.createCalendar(t, "Google", true, false)
	readOnlyCal := h.createCalendar(t, "Feed", false, true)

	// 1. Refusals: synced calendar -> 409 synced_calendar, read-only -> 409 synced_calendar, MCP -> 403 mcp_forbidden, stale ETag -> 412.
	for _, tc := range []struct {
		name    string
		origin  calendar.Origin
		calID   string
		ifMatch string
		status  int
		code    string
	}{
		{"synced", userOrigin, syncedCal.ID, "", 409, "synced_calendar"},
		{"read_only", userOrigin, readOnlyCal.ID, "", 409, "synced_calendar"},
		{"mcp", mcpOrigin, workCal.ID, "", 403, "mcp_forbidden"},
		{"stale_etag", userOrigin, workCal.ID, `"stale-etag"`, 412, "precondition_failed"},
	} {
		err := h.svc.DeleteCalendar(ctx, h.principal, tc.origin, tc.calID, tc.ifMatch)
		var prob *httpx.Problem
		if !errors.As(err, &prob) || prob.Status != tc.status || prob.Code != tc.code {
			t.Fatalf("%s: DeleteCalendar err = %v, want status=%d code=%s", tc.name, err, tc.status, tc.code)
		}
	}

	// Seed preferences with calendar_default_id pointing to workCal.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		doc, _ := json.Marshal(map[string]any{"calendar_default_id": workCal.ID})
		return q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: wsID,
			Document:    string(doc),
			Revision:    1,
			UpdatedAt:   h.clk.Now().UTC().Format(time.RFC3339),
		})
	}); err != nil {
		t.Fatalf("seed prefs: %v", err)
	}

	// Create 3 events in workCal: soloEvt (individually trashed BEFORE calendar delete), liveEvt1, liveEvt2.
	var soloEvt, liveEvt1, liveEvt2 sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		soloEvt, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, workCal.ID, "", calendar.Fields{
			Summary: strPtr("Solo Pre-Trashed"),
			Start:   strPtr("2027-03-14T09:00:00"),
			End:     strPtr("2027-03-14T10:00:00"),
		})
		if err != nil {
			return err
		}
		liveEvt1, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, workCal.ID, "", calendar.Fields{
			Summary:  strPtr("Quarterly Planning"),
			Start:    strPtr("2027-03-16T11:00:00"),
			End:      strPtr("2027-03-16T12:00:00"),
			Location: strPtr("Boardroom A"),
		})
		if err != nil {
			return err
		}
		liveEvt2, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, workCal.ID, "", calendar.Fields{
			Summary: strPtr("Roadmap Sync"),
			Start:   strPtr("2027-03-17T15:00:00"),
			End:     strPtr("2027-03-17T16:00:00"),
		})
		return err
	})
	if err != nil {
		t.Fatalf("seed events: %v", err)
	}

	// Individually trash soloEvt BEFORE moving workCal to Trash.
	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, soloEvt.ID, calendar.CollectionETag(soloEvt.ID, soloEvt.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("trash soloEvt: %v", err)
	}

	// Move workCal to Trash.
	if err := h.svc.DeleteCalendar(ctx, h.principal, userOrigin, workCal.ID, calendar.CollectionETag(workCal.ID, workCal.Version)); err != nil {
		t.Fatalf("DeleteCalendar: %v", err)
	}

	// Live Calendar is gone; slug 'work' is freed so another 'Work' calendar can be created (to test slug collision on restore).
	if _, err := h.svc.GetCalendar(ctx, wsID, workCal.ID); err == nil {
		t.Fatal("expected deleted calendar to return 404")
	}
	collidingCal := h.createCalendar(t, "Work", false, false)
	if collidingCal.Slug != "work" {
		t.Fatalf("expected freed slug 'work', got %q", collidingCal.Slug)
	}

	// Independent Trash lists ONLY soloEvt (with calendar_id="" and preserved calendar_name="Work"), NOT bundled events.
	eventTrash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil {
		t.Fatalf("ListTrash: %v", err)
	}
	if len(eventTrash.Items) != 1 || eventTrash.Items[0].ID != soloEvt.ID || eventTrash.Items[0].CalendarID != "" || eventTrash.Items[0].CalendarName != "Work" {
		t.Fatalf("unexpected independent event trash: %+v", eventTrash.Items)
	}

	// Calendar Trash lists workCal bundle with event_count=2 and detail preview of both bundled events.
	calTrash, err := h.svc.ListTrashCalendars(ctx, wsID, "", 50)
	if err != nil {
		t.Fatalf("ListTrashCalendars: %v", err)
	}
	if len(calTrash.Items) != 1 || calTrash.Items[0].ID != workCal.ID || calTrash.Items[0].EventCount != 2 {
		t.Fatalf("unexpected calendar trash list: %+v", calTrash.Items)
	}
	detail, err := h.svc.GetTrashCalendar(ctx, wsID, workCal.ID)
	if err != nil {
		t.Fatalf("GetTrashCalendar: %v", err)
	}
	if len(detail.Events) != 2 || detail.Events[0].Summary != "Quarterly Planning" || detail.Events[1].Summary != "Roadmap Sync" {
		t.Fatalf("unexpected calendar trash detail events: %+v", detail.Events)
	}

	// in:trash search finds bundled events with CalendarTrashID set AND snapshotted Calendar name.
	searchRes, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: "in:trash Quarterly", Limit: 20})
	if err != nil {
		t.Fatalf("in:trash search bundled: %v", err)
	}
	if len(searchRes.Items) != 1 || searchRes.Items[0].ID != liveEvt1.ID || searchRes.Items[0].CalendarTrashID != workCal.ID || searchRes.Items[0].Calendar != "Work" {
		t.Fatalf("unexpected in:trash search hit for bundled event: %+v", searchRes.Items)
	}

	// MCP cannot restore a trashed Calendar bundle.
	if _, err := h.svc.RestoreTrashCalendar(ctx, h.principal, mcpOrigin, workCal.ID); err == nil {
		t.Fatal("expected MCP RestoreTrashCalendar refusal")
	}

	// Atomically restore workCal -> resolves slug collision to "work-2", allocates fresh ID, restores both events,
	// relinks soloEvt in Trash, and updates calendar_default_id in preferences!
	restoredBundle, err := h.svc.RestoreTrashCalendar(ctx, h.principal, userOrigin, workCal.ID)
	if err != nil {
		t.Fatalf("RestoreTrashCalendar: %v", err)
	}
	if restoredBundle.Calendar.ID == workCal.ID || restoredBundle.Calendar.Slug != "work-2" || restoredBundle.RestoredEvents != 2 {
		t.Fatalf("unexpected restored bundle: %+v", restoredBundle)
	}
	if _, err := h.svc.GetEvent(ctx, wsID, liveEvt1.ID, ""); err != nil {
		t.Fatalf("expected liveEvt1 restored: %v", err)
	}
	if _, err := h.svc.GetEvent(ctx, wsID, liveEvt2.ID, ""); err != nil {
		t.Fatalf("expected liveEvt2 restored: %v", err)
	}

	// Verify calendar_default_id was repointed to restoredBundle.Calendar.ID.
	prefRow, err := h.store.Queries().GetPreferences(ctx, wsID)
	if err != nil {
		t.Fatalf("GetPreferences: %v", err)
	}
	var prefsDoc map[string]any
	if err := json.Unmarshal([]byte(prefRow.Document), &prefsDoc); err != nil {
		t.Fatalf("unmarshal prefs: %v", err)
	}
	if prefsDoc["calendar_default_id"] != restoredBundle.Calendar.ID {
		t.Fatalf("expected calendar_default_id repointed to %q, got %v", restoredBundle.Calendar.ID, prefsDoc["calendar_default_id"])
	}

	// soloEvt stayed independent in Trash AND was relinked to restoredBundle.Calendar.ID.
	eventTrashAfter, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(eventTrashAfter.Items) != 1 || eventTrashAfter.Items[0].CalendarID != restoredBundle.Calendar.ID {
		t.Fatalf("expected soloEvt relinked to restored calendar %q, got %+v err=%v", restoredBundle.Calendar.ID, eventTrashAfter.Items, err)
	}

	// Delete restoredBundle and collidingCal, then permanently delete both from Trash -> workspace has ZERO local writable calendars left.
	if err := h.svc.DeleteCalendar(ctx, h.principal, userOrigin, restoredBundle.Calendar.ID, ""); err != nil {
		t.Fatalf("delete restoredBundle: %v", err)
	}
	if err := h.svc.DeleteCalendar(ctx, h.principal, userOrigin, collidingCal.ID, ""); err != nil {
		t.Fatalf("delete collidingCal: %v", err)
	}
	if err := h.svc.PermanentDeleteTrashCalendar(ctx, h.principal, restoredBundle.Calendar.ID); err != nil {
		t.Fatalf("PermanentDeleteTrashCalendar restoredBundle: %v", err)
	}
	if err := h.svc.PermanentDeleteTrashCalendar(ctx, h.principal, collidingCal.ID); err != nil {
		t.Fatalf("PermanentDeleteTrashCalendar collidingCal: %v", err)
	}

	// Restoring soloEvt now (when zero local writable calendars remain) safely creates a fallback local calendar!
	restoredSolo, err := h.svc.RestoreTrashEvent(ctx, h.principal, soloEvt.ID)
	if err != nil {
		t.Fatalf("RestoreTrashEvent fallback when no local calendar exists: %v", err)
	}
	if restoredSolo.Row.CalendarID == "" || restoredSolo.Row.CalendarID == syncedCal.ID || restoredSolo.Row.CalendarID == readOnlyCal.ID {
		t.Fatalf("expected restoredSolo placed in newly created local calendar, got %q", restoredSolo.Row.CalendarID)
	}
}

func TestCalendarTrashFiltersExpiredRowsImmediately(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})

	cal := h.createCalendar(t, "Main", false, false)
	oldCal := h.createCalendar(t, "Old Project", false, false)

	var oldEvt, freshEvt sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		oldEvt, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
			Summary: strPtr("ExpiredStandaloneToken"),
			Start:   strPtr("2027-03-16T09:00:00"),
			End:     strPtr("2027-03-16T10:00:00"),
		})
		if err != nil {
			return err
		}
		_, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, oldCal.ID, "", calendar.Fields{
			Summary: strPtr("ExpiredBundleToken"),
			Start:   strPtr("2027-03-17T09:00:00"),
			End:     strPtr("2027-03-17T10:00:00"),
		})
		return err
	})
	if err != nil {
		t.Fatalf("seed old events: %v", err)
	}
	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, oldEvt.ID, calendar.CollectionETag(oldEvt.ID, oldEvt.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("trash oldEvt: %v", err)
	}
	if err := h.svc.DeleteCalendar(ctx, h.principal, userOrigin, oldCal.ID, ""); err != nil {
		t.Fatalf("trash oldCal: %v", err)
	}

	// Advance clock past 30 days (without running daily maintenance purge).
	h.clk.Advance(31 * 24 * time.Hour)

	// Create and trash a fresh event + fresh calendar after the 31-day jump.
	freshCal := h.createCalendar(t, "Fresh Project", false, false)
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		freshEvt, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
			Summary: strPtr("FreshStandaloneToken"),
			Start:   strPtr("2027-04-20T09:00:00"),
			End:     strPtr("2027-04-20T10:00:00"),
		})
		return err
	})
	if err != nil {
		t.Fatalf("seed fresh event: %v", err)
	}
	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, freshEvt.ID, calendar.CollectionETag(freshEvt.ID, freshEvt.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("trash freshEvt: %v", err)
	}
	if err := h.svc.DeleteCalendar(ctx, h.principal, userOrigin, freshCal.ID, ""); err != nil {
		t.Fatalf("trash freshCal: %v", err)
	}

	// ListTrash hides expired event immediately.
	evList, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(evList.Items) != 1 || evList.Items[0].ID != freshEvt.ID {
		t.Fatalf("ListTrash should only return freshEvt, got %+v err=%v", evList.Items, err)
	}

	// ListTrashCalendars hides expired calendar immediately.
	calList, err := h.svc.ListTrashCalendars(ctx, wsID, "", 50)
	if err != nil || len(calList.Items) != 1 || calList.Items[0].ID != freshCal.ID {
		t.Fatalf("ListTrashCalendars should only return freshCal, got %+v err=%v", calList.Items, err)
	}

	// GetTrashCalendar, RestoreTrashEvent, and RestoreTrashCalendar all return 404 for expired items.
	assertNotFound := func(name string, err error) {
		t.Helper()
		var prob *httpx.Problem
		if !errors.As(err, &prob) || prob.Status != 404 {
			t.Fatalf("expected 404 problem for expired %s, got %v", name, err)
		}
	}
	_, err = h.svc.GetTrashCalendar(ctx, wsID, oldCal.ID)
	assertNotFound("GetTrashCalendar", err)
	_, err = h.svc.RestoreTrashEvent(ctx, h.principal, oldEvt.ID)
	assertNotFound("RestoreTrashEvent", err)
	_, err = h.svc.RestoreTrashCalendar(ctx, h.principal, userOrigin, oldCal.ID)
	assertNotFound("RestoreTrashCalendar", err)

	// in:trash search immediately hides both expired standalone and expired bundled events.
	for _, token := range []string{"ExpiredStandaloneToken", "ExpiredBundleToken"} {
		res, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: "in:trash " + token, Limit: 20})
		if err != nil {
			t.Fatalf("in:trash search %s: %v", token, err)
		}
		if len(res.Items) != 0 {
			t.Fatalf("expected 0 hits for expired %s, got %+v", token, res.Items)
		}
	}
	freshSearch, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: "in:trash FreshStandaloneToken", Limit: 20})
	if err != nil || len(freshSearch.Items) != 1 || freshSearch.Items[0].ID != freshEvt.ID {
		t.Fatalf("expected fresh hit, got %+v err=%v", freshSearch.Items, err)
	}

	// EmptyTrash reports only visible non-expired entries (freshEvt + freshCal = 2),
	// while still purging expired rows from storage.
	emptied, err := h.svc.EmptyTrash(ctx, h.principal)
	if err != nil {
		t.Fatalf("EmptyTrash: %v", err)
	}
	if emptied != 2 {
		t.Fatalf("EmptyTrash deleted_count = %d, want 2 (excluding expired rows)", emptied)
	}
}

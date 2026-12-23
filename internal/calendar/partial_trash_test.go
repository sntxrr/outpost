package calendar_test

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func expandOccurrenceKeys(t *testing.T, ctx context.Context, raw, start, end string) []calendar.Occurrence {
	t.Helper()
	win, err := calendar.NewOccurrenceWindow(start, end, "UTC")
	if err != nil {
		t.Fatalf("NewOccurrenceWindow: %v", err)
	}
	res, err := calendar.ExpandOccurrences(ctx, raw, win)
	if err != nil {
		t.Fatalf("ExpandOccurrences: %v", err)
	}
	return res.Occurrences
}

func TestCalendarPartialTrashOccurrencePlainAndOverride(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})

	cal := h.createCalendar(t, "Work", false, false)

	// Seed a recurring series (COUNT=5) with a linked email and a detached override on occurrence #3.
	var series sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		series, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, cal.ID, "", calendar.Fields{
			Summary:  strPtr("Weekly Planning"),
			Start:    strPtr("2027-03-15T10:00:00"),
			End:      strPtr("2027-03-15T11:00:00"),
			Timezone: strPtr("UTC"),
			Location: strPtr("Main Room"),
			Recurrence: &calendar.RecurrenceRule{
				Frequency: "WEEKLY",
				Count:     5,
			},
		})
		if err != nil {
			return err
		}
		return q.UpsertCalendarEventEmailLink(ctx, sqlcgen.UpsertCalendarEventEmailLinkParams{
			EventID:         series.ID,
			WorkspaceID:     wsID,
			MessageID:       id.MustNew(id.PrefixMessage),
			MailAccountID:   id.MustNew(id.PrefixMailAccount),
			MessageIDHeader: "<planning-thread@example.test>",
			Subject:         "Planning Kickoff",
			Sender:          "lead@example.test",
			SentAt:          "2027-03-01T09:00:00Z",
			CreatedAt:       "2027-03-01T09:00:00Z",
			UpdatedAt:       "2027-03-01T09:00:00Z",
		})
	})
	if err != nil {
		t.Fatalf("seed series: %v", err)
	}

	// Detach occurrence #3 (2027-03-29) with moved start, new title, and custom location.
	edited, err := h.svc.EditEvent(ctx, h.principal, userOrigin, series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-03-29T10:00:00Z",
	}, calendar.Fields{
		Summary:  strPtr("Quarterly Roadmap"),
		Start:    strPtr("2027-03-29T14:00:00"),
		End:      strPtr("2027-03-29T15:30:00"),
		Location: strPtr("Studio Lab 7"),
	}, nil)
	if err != nil {
		t.Fatalf("edit override occurrence: %v", err)
	}

	// 1. Delete plain occurrence #2 (2027-03-22).
	delPlain, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, series.ID, calendar.CollectionETag(edited.ID, edited.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-03-22T10:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete plain occurrence: %v", err)
	}
	if delPlain.TrashID == "" || delPlain.TrashID == series.ID {
		t.Fatalf("expected unique evt_... TrashID for plain occurrence, got %q", delPlain.TrashID)
	}

	// 2. Delete detached override occurrence #3 (2027-03-29).
	afterPlain, err := h.svc.GetEvent(ctx, wsID, series.ID, "")
	if err != nil {
		t.Fatalf("GetEvent after plain delete: %v", err)
	}
	if afterPlain.LinkedEmail == nil || afterPlain.LinkedEmail.Subject != "Planning Kickoff" {
		t.Fatalf("expected parent linked email preserved after occurrence delete, got %+v", afterPlain.LinkedEmail)
	}
	delOverride, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, series.ID, calendar.CollectionETag(afterPlain.Row.ID, afterPlain.Row.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-03-29T10:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete override occurrence: %v", err)
	}
	if delOverride.TrashID == "" || delOverride.TrashID == series.ID || delOverride.TrashID == delPlain.TrashID {
		t.Fatalf("expected distinct TrashID for override occurrence, got %q (plain=%q, series=%q)", delOverride.TrashID, delPlain.TrashID, series.ID)
	}

	// Both partial deletes coexist in Trash list and in:trash search.
	trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 2 {
		t.Fatalf("expected 2 coexisting partial trash items, got %+v err=%v", trash.Items, err)
	}
	byID := map[string]calendar.TrashEventItem{}
	for _, it := range trash.Items {
		byID[it.ID] = it
	}
	if plain := byID[delPlain.TrashID]; plain.TrashKind != calendar.TrashKindOccurrence || plain.ParentEventID != series.ID || plain.Recurring || plain.Summary != "Weekly Planning" || plain.StartsAt != "2027-03-22T10:00:00Z" {
		t.Fatalf("unexpected plain occurrence trash item: %+v", plain)
	}
	if ov := byID[delOverride.TrashID]; ov.TrashKind != calendar.TrashKindOccurrence || ov.ParentEventID != series.ID || ov.Recurring || ov.Summary != "Quarterly Roadmap" || ov.Location != "Studio Lab 7" || ov.StartsAt != "2027-03-29T14:00:00Z" {
		t.Fatalf("unexpected override occurrence trash item: %+v", ov)
	}

	searchHits, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: `in:trash "Studio Lab 7"`, Limit: 20})
	if err != nil || len(searchHits.Items) != 1 || searchHits.Items[0].ID != delOverride.TrashID {
		t.Fatalf("expected in:trash search to find detached override snapshot, got %+v err=%v", searchHits.Items, err)
	}

	// Live series currently has 3 occurrences (Mar 15, Apr 5, Apr 12).
	liveMid, err := h.svc.GetEvent(ctx, wsID, series.ID, "")
	if err != nil {
		t.Fatalf("GetEvent mid: %v", err)
	}
	if occs := expandOccurrenceKeys(t, ctx, liveMid.Row.Ical, "2027-03-01", "2027-05-01"); len(occs) != 3 {
		t.Fatalf("expected 3 live occurrences after 2 partial deletes, got %d", len(occs))
	}

	// 3. Restore plain occurrence #2 -> re-attaches cleanly into intact parent while keeping #3 excluded.
	restored1, err := h.svc.RestoreTrashEvent(ctx, h.principal, delPlain.TrashID)
	if err != nil {
		t.Fatalf("restore plain occurrence: %v", err)
	}
	if restored1.Row.ID != series.ID {
		t.Fatalf("expected re-attach into parent %s, got %s", series.ID, restored1.Row.ID)
	}
	if restored1.LinkedEmail == nil || restored1.LinkedEmail.Subject != "Planning Kickoff" {
		t.Fatalf("expected linked email preserved after re-attach, got %+v", restored1.LinkedEmail)
	}
	if occs := expandOccurrenceKeys(t, ctx, restored1.Row.Ical, "2027-03-01", "2027-05-01"); len(occs) != 4 {
		t.Fatalf("expected 4 live occurrences after restoring #2, got %d", len(occs))
	}

	// 4. Restore detached override #3 -> re-attaches cleanly into parent with custom summary, moved start, and location!
	restored2, err := h.svc.RestoreTrashEvent(ctx, h.principal, delOverride.TrashID)
	if err != nil {
		t.Fatalf("restore override occurrence: %v", err)
	}
	if restored2.Row.ID != series.ID {
		t.Fatalf("expected override re-attach into parent %s, got %s", series.ID, restored2.Row.ID)
	}
	occs := expandOccurrenceKeys(t, ctx, restored2.Row.Ical, "2027-03-01", "2027-05-01")
	if len(occs) != 5 {
		t.Fatalf("expected all 5 occurrences back after restoring override, got %d", len(occs))
	}
	foundOverride := false
	for _, occ := range occs {
		if occ.RecurrenceID == "2027-03-29T10:00:00Z" {
			foundOverride = true
			if occ.Summary != "Quarterly Roadmap" || occ.Start != "2027-03-29T14:00:00Z" || occ.Details.Location != "Studio Lab 7" {
				t.Fatalf("restored override lost fields: %+v", occ)
			}
		}
	}
	if !foundOverride {
		t.Fatalf("restored parent missing override occurrence 2027-03-29T10:00:00Z: %+v", occs)
	}
	if strings.Contains(restored2.Row.Ical, "EXDATE") {
		t.Fatalf("expected zero EXDATE lines left after restoring both occurrences:\n%s", restored2.Row.Ical)
	}
	trashAfter, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trashAfter.Items) != 0 {
		t.Fatalf("expected empty Trash after restoring both occurrences, got %+v err=%v", trashAfter.Items, err)
	}
}

func TestCalendarPartialTrashFollowingCountUntilOverridesAndStacked(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})

	cal := h.createCalendar(t, "Work", false, false)

	// Subtest A: COUNT=6 with a future detached override and a future EXDATE.
	rawCount := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Outpost//Test//EN",
		"BEGIN:VEVENT",
		"UID:count-series@example.test",
		"DTSTAMP:20270101T000000Z",
		"DTSTART:20270315T090000Z",
		"DTEND:20270315T100000Z",
		"RRULE:FREQ=DAILY;COUNT=6",
		"EXDATE:20270319T090000Z",
		"SUMMARY:Daily Scrum",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:count-series@example.test",
		"DTSTAMP:20270101T000000Z",
		"RECURRENCE-ID:20270318T090000Z",
		"DTSTART:20270318T150000Z",
		"DTEND:20270318T160000Z",
		"SUMMARY:Thursday Demo Override",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")

	var countSeries sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, err := calendar.Inspect(rawCount)
		if err != nil {
			return err
		}
		countSeries, err = h.svc.InsertEventTx(ctx, q, userOrigin, wsID, cal.ID, id.MustNew(id.PrefixEvent), "", payload)
		return err
	})
	if err != nil {
		t.Fatalf("seed count series: %v", err)
	}

	delFollow, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, countSeries.ID, calendar.CollectionETag(countSeries.ID, countSeries.Version), calendar.EventScope{
		Scope:        "following",
		RecurrenceID: "2027-03-17T09:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete following: %v", err)
	}
	if delFollow.TrashID == "" || delFollow.TrashID == countSeries.ID {
		t.Fatalf("expected unique TrashID for following delete, got %q", delFollow.TrashID)
	}

	// Parent truncated to Mar 15..16 (2 occurrences).
	truncated, err := h.svc.GetEvent(ctx, wsID, countSeries.ID, "")
	if err != nil {
		t.Fatalf("GetEvent truncated: %v", err)
	}
	if occs := expandOccurrenceKeys(t, ctx, truncated.Row.Ical, "2027-03-01", "2027-04-01"); len(occs) != 2 {
		t.Fatalf("expected 2 live occurrences after truncation, got %d", len(occs))
	}

	// Trash lists the following tail as recurring, and in:trash finds the future override too!
	trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 1 || trash.Items[0].TrashKind != calendar.TrashKindFollowing || !trash.Items[0].Recurring {
		t.Fatalf("unexpected following trash list: %+v err=%v", trash.Items, err)
	}
	ovHits, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: `in:trash "Thursday Demo Override"`, Limit: 20})
	if err != nil || len(ovHits.Items) != 1 || ovHits.Items[0].ID != delFollow.TrashID {
		t.Fatalf("expected in:trash search to find future override inside following snapshot, got %+v err=%v", ovHits.Items, err)
	}

	// Restore following -> re-attaches into parent restoring exact COUNT=6, future override, and future EXDATE!
	restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, delFollow.TrashID)
	if err != nil {
		t.Fatalf("restore following: %v", err)
	}
	if restored.Row.ID != countSeries.ID {
		t.Fatalf("expected re-attach into parent %s, got %s", countSeries.ID, restored.Row.ID)
	}
	if !strings.Contains(restored.Row.Ical, "RRULE:FREQ=DAILY;COUNT=6") {
		t.Fatalf("expected original COUNT=6 restored verbatim, got:\n%s", restored.Row.Ical)
	}
	if !strings.Contains(restored.Row.Ical, "EXDATE:20270319T090000Z") {
		t.Fatalf("expected future EXDATE restored, got:\n%s", restored.Row.Ical)
	}
	if !strings.Contains(restored.Row.Ical, "SUMMARY:Thursday Demo Override") {
		t.Fatalf("expected future override restored, got:\n%s", restored.Row.Ical)
	}
	// 6 occurrences minus 1 EXDATE on Mar 19 = 5 live occurrences.
	if occs := expandOccurrenceKeys(t, ctx, restored.Row.Ical, "2027-03-01", "2027-04-01"); len(occs) != 5 {
		t.Fatalf("expected 5 live occurrences (6 - 1 EXDATE) after restore, got %d", len(occs))
	}

	// Subtest B: Prior UNTIL restores faithfully.
	rawUntil := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Outpost//Test//EN",
		"BEGIN:VEVENT",
		"UID:until-series@example.test",
		"DTSTAMP:20270101T000000Z",
		"DTSTART:20270401T090000Z",
		"DTEND:20270401T100000Z",
		"RRULE:FREQ=DAILY;UNTIL=20270406T090000Z",
		"SUMMARY:Until Series",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	var untilSeries sqlcgen.CalendarEvent
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, err := calendar.Inspect(rawUntil)
		if err != nil {
			return err
		}
		untilSeries, err = h.svc.InsertEventTx(ctx, q, userOrigin, wsID, cal.ID, id.MustNew(id.PrefixEvent), "", payload)
		return err
	})
	if err != nil {
		t.Fatalf("seed until series: %v", err)
	}
	delUntil, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, untilSeries.ID, calendar.CollectionETag(untilSeries.ID, untilSeries.Version), calendar.EventScope{
		Scope:        "following",
		RecurrenceID: "2027-04-04T09:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete until following: %v", err)
	}
	restoredUntil, err := h.svc.RestoreTrashEvent(ctx, h.principal, delUntil.TrashID)
	if err != nil {
		t.Fatalf("restore until following: %v", err)
	}
	if restoredUntil.Row.ID != untilSeries.ID || !strings.Contains(restoredUntil.Row.Ical, "RRULE:FREQ=DAILY;UNTIL=20270406T090000Z") {
		t.Fatalf("expected prior UNTIL restored into parent %s, got id=%s ical:\n%s", untilSeries.ID, restoredUntil.Row.ID, restoredUntil.Row.Ical)
	}

	// Subtest C: Stacked following deletes — out-of-order restore falls back to independent tail series with fresh UID.
	cur, err := h.svc.GetEvent(ctx, wsID, untilSeries.ID, "")
	if err != nil {
		t.Fatalf("GetEvent untilSeries: %v", err)
	}
	delTail1, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, untilSeries.ID, calendar.CollectionETag(cur.Row.ID, cur.Row.Version), calendar.EventScope{
		Scope:        "following",
		RecurrenceID: "2027-04-05T09:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("first stacked following delete: %v", err)
	}
	cur, err = h.svc.GetEvent(ctx, wsID, untilSeries.ID, "")
	if err != nil {
		t.Fatalf("GetEvent after first stacked delete: %v", err)
	}
	delTail2, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, untilSeries.ID, calendar.CollectionETag(cur.Row.ID, cur.Row.Version), calendar.EventScope{
		Scope:        "following",
		RecurrenceID: "2027-04-03T09:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("second stacked following delete: %v", err)
	}
	// Restoring delTail1 while parent was further truncated at Apr 3 falls back cleanly to independent tail series!
	fallbackTail, err := h.svc.RestoreTrashEvent(ctx, h.principal, delTail1.TrashID)
	if err != nil {
		t.Fatalf("restore out-of-order stacked following: %v", err)
	}
	if fallbackTail.Row.ID == untilSeries.ID || fallbackTail.Row.Uid == untilSeries.Uid {
		t.Fatalf("expected independent fallback tail with fresh ID & UID, got id=%s uid=%s", fallbackTail.Row.ID, fallbackTail.Row.Uid)
	}
	if occs := expandOccurrenceKeys(t, ctx, fallbackTail.Row.Ical, "2027-04-01", "2027-04-10"); len(occs) != 2 {
		t.Fatalf("expected 2 occurrences (Apr 5..6) in independent tail series, got %d", len(occs))
	}
	// Meanwhile restoring delTail2 still matches parent's truncated fingerprint and re-attaches Apr 3..4 cleanly!
	reattachedTail2, err := h.svc.RestoreTrashEvent(ctx, h.principal, delTail2.TrashID)
	if err != nil {
		t.Fatalf("restore matching stacked following: %v", err)
	}
	if reattachedTail2.Row.ID != untilSeries.ID {
		t.Fatalf("expected delTail2 to re-attach into parent %s, got %s", untilSeries.ID, reattachedTail2.Row.ID)
	}
	// Subtest D: Multi-value RDATE line spanning the following split restores verbatim
	// so an earlier deleted occurrence still matches the parent fingerprint and re-attaches.
	rawSpanRDATE := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Outpost//Test//EN",
		"BEGIN:VEVENT",
		"UID:span-rdate@example.test",
		"DTSTAMP:20270101T000000Z",
		"DTSTART:20270301T100000Z",
		"DTEND:20270301T110000Z",
		"RRULE:FREQ=DAILY;COUNT=5",
		"RDATE:20270302T150000Z,20270310T150000Z",
		"SUMMARY:Spanning RDATE Series",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	var spanSeries sqlcgen.CalendarEvent
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, err := calendar.Inspect(rawSpanRDATE)
		if err != nil {
			return err
		}
		spanSeries, err = h.svc.InsertEventTx(ctx, q, userOrigin, wsID, cal.ID, id.MustNew(id.PrefixEvent), "", payload)
		return err
	})
	if err != nil {
		t.Fatalf("seed spanning RDATE series: %v", err)
	}
	delSpanOcc, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, spanSeries.ID, calendar.CollectionETag(spanSeries.ID, spanSeries.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-03-02T10:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete earlier occurrence on spanning RDATE series: %v", err)
	}
	cur, _ = h.svc.GetEvent(ctx, wsID, spanSeries.ID, "")
	delSpanFollow, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, spanSeries.ID, calendar.CollectionETag(cur.Row.ID, cur.Row.Version), calendar.EventScope{
		Scope:        "following",
		RecurrenceID: "2027-03-04T10:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete following across spanning RDATE: %v", err)
	}
	if _, err := h.svc.RestoreTrashEvent(ctx, h.principal, delSpanFollow.TrashID); err != nil {
		t.Fatalf("restore following across spanning RDATE: %v", err)
	}
	restoredSpanOcc, err := h.svc.RestoreTrashEvent(ctx, h.principal, delSpanOcc.TrashID)
	if err != nil {
		t.Fatalf("restore earlier occurrence after following restore: %v", err)
	}
	if restoredSpanOcc.Row.ID != spanSeries.ID {
		t.Fatalf("expected earlier occurrence to re-attach into %s after spanning RDATE restore, got %s", spanSeries.ID, restoredSpanOcc.Row.ID)
	}
}

func TestCalendarSplitSeriesExoticRuleFallbackNeverRegressesDelete(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})

	cal := h.createCalendar(t, "Exotic", false, false)

	// An EXRULE whose first future occurrence (Mar 18) does not align with the
	// RRULE's first future occurrence (Mar 17) cannot re-anchor EXRULE in the
	// future half (SplitSeries returns past != nil, future == nil without error).
	exoticRaw := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Outpost//Test//EN",
		"BEGIN:VEVENT",
		"UID:exotic-exrule@example.test",
		"DTSTAMP:20270101T000000Z",
		"DTSTART:20270315T090000Z",
		"DTEND:20270315T100000Z",
		"RRULE:FREQ=DAILY;COUNT=6",
		"EXRULE:FREQ=DAILY;INTERVAL=3;COUNT=2",
		"SUMMARY:Exotic EXRULE Series",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")

	past, future, err := calendar.SplitSeries(ctx, exoticRaw, "2027-03-17T09:00:00Z", nil)
	if err != nil {
		t.Fatalf("SplitSeries exotic EXRULE fallback errored: %v", err)
	}
	if past == nil || future != nil {
		t.Fatalf("expected past != nil and future == nil for unsplittable EXRULE, got past=%v future=%v", past != nil, future != nil)
	}

	var evt sqlcgen.CalendarEvent
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, err := calendar.Inspect(exoticRaw)
		if err != nil {
			return err
		}
		evt, err = h.svc.InsertEventTx(ctx, q, userOrigin, wsID, cal.ID, id.MustNew(id.PrefixEvent), "", payload)
		return err
	})
	if err != nil {
		t.Fatalf("seed exotic event: %v", err)
	}
	res, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, evt.ID, calendar.CollectionETag(evt.ID, evt.Version), calendar.EventScope{
		Scope:        "following",
		RecurrenceID: "2027-03-17T09:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("exotic following delete must still succeed: %v", err)
	}
	if res.TrashID != "" {
		t.Fatalf("expected empty TrashID for unsplittable exotic fallback, got %q", res.TrashID)
	}
}

func TestCalendarPartialTrashRestoreFallbacksReadOnlyAndQuietOriginRestore(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	h.mailer.sender = calendar.InvitationSender{
		IdentityID: "sid_test",
		AccountID:  "acc_test",
		From:       calendar.Party{Name: "Organizer", Address: "org@example.test"},
	}

	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})
	notifyOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{
		SendFrom: "sid_test",
		SendTo:   []string{"guest@example.test"},
	})

	calA := h.createCalendar(t, "Cal A", false, false)
	calB := h.createCalendar(t, "Cal B", false, false)

	createSeries := func(summary string, attendees []string) sqlcgen.CalendarEvent {
		t.Helper()
		var row sqlcgen.CalendarEvent
		err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			row, err = h.svc.CreateEventTx(ctx, q, userOrigin, wsID, calA.ID, "", calendar.Fields{
				Summary:   strPtr(summary),
				Start:     strPtr("2027-05-03T10:00:00"),
				End:       strPtr("2027-05-03T11:00:00"),
				Timezone:  strPtr("UTC"),
				Attendees: attendees,
				Recurrence: &calendar.RecurrenceRule{
					Frequency: "DAILY",
					Count:     5,
				},
			})
			return err
		})
		if err != nil {
			t.Fatalf("createSeries %s: %v", summary, err)
		}
		return row
	}

	// 1. Quiet OriginRestore: deleting an occurrence of a guest event can email,
	//    but restoring it from Trash MUST NEVER silently email guests!
	guestSeries := createSeries("Guest Sync", []string{"guest@example.test"})
	delGuest, err := h.svc.DeleteEventWithResult(ctx, h.principal, notifyOrigin, guestSeries.ID, calendar.CollectionETag(guestSeries.ID, guestSeries.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-05-04T10:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete guest occurrence: %v", err)
	}
	h.mailer.mu.Lock()
	emailsAfterDelete := len(h.mailer.orgMsgs)
	h.mailer.mu.Unlock()
	if emailsAfterDelete == 0 {
		t.Fatal("expected organizer email queued on notify delete")
	}
	restoredGuest, err := h.svc.RestoreTrashEvent(ctx, h.principal, delGuest.TrashID)
	if err != nil {
		t.Fatalf("restore guest occurrence: %v", err)
	}
	if restoredGuest.Row.ID != guestSeries.ID {
		t.Fatalf("expected guest occurrence re-attach into parent %s, got %s", guestSeries.ID, restoredGuest.Row.ID)
	}
	h.mailer.mu.Lock()
	emailsAfterRestore := len(h.mailer.orgMsgs)
	h.mailer.mu.Unlock()
	if emailsAfterRestore != emailsAfterDelete {
		t.Fatalf("OriginRestore must never silently email guests: queued before=%d after=%d", emailsAfterDelete, emailsAfterRestore)
	}

	// 2. Parent edited -> occurrence restore falls back to standalone Event with fresh UID
	//    AND preserves the parent's private linked email onto the fallback event.
	editedSeries := createSeries("Edited Parent", nil)
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.UpsertCalendarEventEmailLink(ctx, sqlcgen.UpsertCalendarEventEmailLinkParams{
			EventID:         editedSeries.ID,
			WorkspaceID:     wsID,
			MessageID:       id.MustNew(id.PrefixMessage),
			MailAccountID:   id.MustNew(id.PrefixMailAccount),
			MessageIDHeader: "<fallback-link@example.test>",
			Subject:         "Parent Linked Email",
			Sender:          "lead@example.test",
			SentAt:          "2027-05-01T09:00:00Z",
			CreatedAt:       "2027-05-01T09:00:00Z",
			UpdatedAt:       "2027-05-01T09:00:00Z",
		})
	}); err != nil {
		t.Fatalf("seed linked email on editedSeries: %v", err)
	}
	delEditedOcc, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, editedSeries.ID, calendar.CollectionETag(editedSeries.ID, editedSeries.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-05-04T10:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete occurrence before edit: %v", err)
	}
	cur, _ := h.svc.GetEvent(ctx, wsID, editedSeries.ID, "")
	if _, err := h.svc.EditEvent(ctx, h.principal, userOrigin, editedSeries.ID, calendar.CollectionETag(cur.Row.ID, cur.Row.Version), calendar.EventScope{
		Scope: "series",
	}, calendar.Fields{Summary: strPtr("Renamed Parent")}, nil); err != nil {
		t.Fatalf("edit parent series: %v", err)
	}
	fbEdited, err := h.svc.RestoreTrashEvent(ctx, h.principal, delEditedOcc.TrashID)
	if err != nil {
		t.Fatalf("restore after parent edit: %v", err)
	}
	if fbEdited.Row.ID == editedSeries.ID || fbEdited.Row.Uid == editedSeries.Uid || fbEdited.Row.Recurring || fbEdited.Row.Summary != "Edited Parent" {
		t.Fatalf("expected standalone fallback event with fresh UID, got %+v", fbEdited.Row)
	}
	if fbEdited.LinkedEmail == nil || fbEdited.LinkedEmail.Subject != "Parent Linked Email" {
		t.Fatalf("expected parent linked email preserved on fallback restore, got %+v", fbEdited.LinkedEmail)
	}

	// 3. Parent moved to Cal B -> occurrence restore falls back cleanly into Cal A as standalone Event.
	movedSeries := createSeries("Moved Parent", nil)
	delMovedOcc, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, movedSeries.ID, calendar.CollectionETag(movedSeries.ID, movedSeries.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-05-04T10:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete occurrence before move: %v", err)
	}
	cur, _ = h.svc.GetEvent(ctx, wsID, movedSeries.ID, "")
	if _, err := h.svc.EditEvent(ctx, h.principal, userOrigin, movedSeries.ID, calendar.CollectionETag(cur.Row.ID, cur.Row.Version), calendar.EventScope{
		Scope: "series",
	}, calendar.Fields{}, &calB.ID); err != nil {
		t.Fatalf("move parent series: %v", err)
	}
	fbMoved, err := h.svc.RestoreTrashEvent(ctx, h.principal, delMovedOcc.TrashID)
	if err != nil {
		t.Fatalf("restore after parent move: %v", err)
	}
	if fbMoved.Row.ID == movedSeries.ID || fbMoved.Row.Uid == movedSeries.Uid || fbMoved.Row.CalendarID != calA.ID {
		t.Fatalf("expected standalone fallback in Cal A with fresh UID, got %+v", fbMoved.Row)
	}

	// 4. Parent deleted -> following restore falls back to independent tail series with fresh UID.
	deletedSeries := createSeries("Deleted Parent", nil)
	delDeletedFollow, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, deletedSeries.ID, calendar.CollectionETag(deletedSeries.ID, deletedSeries.Version), calendar.EventScope{
		Scope:        "following",
		RecurrenceID: "2027-05-05T10:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete following before parent delete: %v", err)
	}
	cur, _ = h.svc.GetEvent(ctx, wsID, deletedSeries.ID, "")
	if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, deletedSeries.ID, calendar.CollectionETag(cur.Row.ID, cur.Row.Version), calendar.EventScope{Scope: "series"}); err != nil {
		t.Fatalf("delete parent series: %v", err)
	}
	fbDeleted, err := h.svc.RestoreTrashEvent(ctx, h.principal, delDeletedFollow.TrashID)
	if err != nil {
		t.Fatalf("restore following after parent delete: %v", err)
	}
	if fbDeleted.Row.ID == deletedSeries.ID || fbDeleted.Row.Uid == deletedSeries.Uid || !fbDeleted.Row.Recurring {
		t.Fatalf("expected independent recurring tail series with fresh UID, got %+v", fbDeleted.Row)
	}
	if occs := expandOccurrenceKeys(t, ctx, fbDeleted.Row.Ical, "2027-05-01", "2027-05-10"); len(occs) != 3 {
		t.Fatalf("expected 3 tail occurrences (May 5..7), got %d", len(occs))
	}

	// 5. Target Calendar became read-only -> restore refuses with 403 calendar_read_only and keeps Trash row intact.
	roSeries := createSeries("ReadOnly Check", nil)
	delRO, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, roSeries.ID, calendar.CollectionETag(roSeries.ID, roSeries.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-05-04T10:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete occurrence before read-only: %v", err)
	}
	if _, err := h.store.Writer().ExecContext(ctx, `UPDATE calendars SET read_only = 1 WHERE id = ?`, calA.ID); err != nil {
		t.Fatalf("mark calA read-only: %v", err)
	}
	_, err = h.svc.RestoreTrashEvent(ctx, h.principal, delRO.TrashID)
	var prob *httpx.Problem
	if !errors.As(err, &prob) || prob.Status != 403 || prob.Code != "calendar_read_only" {
		t.Fatalf("expected 403 calendar_read_only on read-only restore, got %v", err)
	}
	// Trash row stays intact after refusal.
	trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil {
		t.Fatalf("ListTrash after read-only refusal: %v", err)
	}
	stillTrashed := false
	for _, item := range trash.Items {
		if item.ID == delRO.TrashID {
			stillTrashed = true
		}
	}
	if !stillTrashed {
		t.Fatalf("expected Trash item %s to remain after read-only refusal, got %+v", delRO.TrashID, trash.Items)
	}
}

func TestCalendarPartialTrashMigrationUpgradePreservesRowsAndTriggers(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()

	// 1. Migrate strictly BEFORE calendar_partial_trash (referenced by migration name).
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir:      dataDir,
		MigrationsFS: testutil.MigrationsBefore(t, "calendar_partial_trash"),
	})
	if err != nil {
		t.Fatalf("open before calendar_partial_trash: %v", err)
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		t.Fatalf("migrate before calendar_partial_trash: %v", err)
	}

	now := db.FormatTime(time.Date(2027, 3, 15, 10, 0, 0, 0, time.UTC))
	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_01965f00-0000-7000-8000-000000000138"
	calID := id.MustNew(id.PrefixCalendar)
	preEvtID := id.MustNew(id.PrefixEvent)
	sampleIcal := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Test//EN\r\nBEGIN:VEVENT\r\nUID:pre-partial@example.test\r\nDTSTART:20270316T090000Z\r\nDTEND:20270316T100000Z\r\nSUMMARY:Pre Partial Event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

	for _, stmt := range []struct {
		q    string
		args []any
	}{
		{`INSERT INTO users (id, email, username, display_name, password_hash, is_admin, status, storage_slug, created_at, updated_at) VALUES (?, 'partialmig@example.test', 'partialmig', 'Partial Mig', 'hash', 0, 'active', 'partialmig', ?, ?)`, []any{userID, now, now}},
		{`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, []any{wsID, userID, now}},
		{`INSERT INTO calendars (id, workspace_id, slug, name, color) VALUES (?, ?, 'work', 'Work', '#2563eb')`, []any{calID, wsID}},
		{`INSERT INTO calendar_event_trash (id, workspace_id, calendar_id, original_calendar_id, calendar_name, calendar_color, calendar_trash_id, uid, ical, summary, starts_at, ends_at, deleted_at) VALUES (?, ?, ?, ?, 'Work', '#2563eb', NULL, 'pre-partial@example.test', ?, 'Pre Partial Event', '2027-03-16T09:00:00Z', '2027-03-16T10:00:00Z', ?)`, []any{preEvtID, wsID, calID, calID, sampleIcal, now}},
	} {
		if _, err := store.Writer().ExecContext(ctx, stmt.q, stmt.args...); err != nil {
			_ = store.Close()
			t.Fatalf("seed pre-migration row: %v", err)
		}
	}
	_ = store.Close()

	// 2. Upgrade through calendar_partial_trash to HEAD.
	store, err = db.Open(ctx, db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatalf("open upgraded store: %v", err)
	}
	defer func() { _ = store.Close() }()
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("migrate to HEAD: %v", err)
	}

	var trashKind, parentID, recID, metaJSON string
	if err := store.Reader().QueryRowContext(ctx,
		`SELECT trash_kind, parent_event_id, recurrence_id, recurrence_meta_json FROM calendar_event_trash WHERE id = ?`,
		preEvtID,
	).Scan(&trashKind, &parentID, &recID, &metaJSON); err != nil {
		t.Fatalf("read upgraded row: %v", err)
	}
	if trashKind != calendar.TrashKindEvent || parentID != "" || recID != "" || metaJSON != "" {
		t.Fatalf("unexpected upgraded defaults: kind=%q parent=%q rec=%q meta=%q", trashKind, parentID, recID, metaJSON)
	}

	// Inserting and deleting a partial row fires FTS triggers cleanly.
	partialID := id.MustNew(id.PrefixEvent)
	partialIcal := strings.ReplaceAll(sampleIcal, "Pre Partial Event", "PartialTriggerToken")
	if _, err := store.Writer().ExecContext(ctx,
		`INSERT INTO calendar_event_trash (id, workspace_id, calendar_id, original_calendar_id, calendar_name, calendar_color, calendar_trash_id, trash_kind, parent_event_id, recurrence_id, recurrence_meta_json, uid, ical, summary, starts_at, ends_at, deleted_at)
		 VALUES (?, ?, ?, ?, 'Work', '#2563eb', NULL, 'occurrence', ?, '2027-03-16T09:00:00Z', '{}', 'pre-partial@example.test', ?, 'PartialTriggerToken', '2027-03-16T09:00:00Z', '2027-03-16T10:00:00Z', ?)`,
		partialID, wsID, calID, calID, preEvtID, partialIcal, now,
	); err != nil {
		t.Fatalf("insert partial trash row: %v", err)
	}
	var hits int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM calendar_trash_fts WHERE calendar_trash_fts MATCH 'PartialTriggerToken'`).Scan(&hits); err != nil || hits != 1 {
		t.Fatalf("expected FTS hit=1 on partial row insert, got %d err=%v", hits, err)
	}
	if _, err := store.Writer().ExecContext(ctx, `DELETE FROM calendar_event_trash WHERE id = ?`, partialID); err != nil {
		t.Fatalf("delete partial row: %v", err)
	}
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM calendar_trash_fts WHERE calendar_trash_fts MATCH 'PartialTriggerToken'`).Scan(&hits); err != nil || hits != 0 {
		t.Fatalf("expected FTS hit=0 on partial row delete, got %d err=%v", hits, err)
	}
	var ignored sql.NullString
	_ = ignored
}

package calendar_test

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func (h *testHarness) createSyncedCalendarWithAccount(t *testing.T, name, provider, accountLabel string) sqlcgen.Calendar {
	t.Helper()
	cal := h.createCalendar(t, name, true, false)
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.CreateDAVConnection(ctx, sqlcgen.CreateDAVConnectionParams{
			ConnectionID:     cal.SyncConnectionID.String,
			Provider:         provider,
			AccountLabel:     accountLabel,
			ServerUrl:        "https://cal.example.test/",
			Origin:           "https://cal.example.test",
			AuthKind:         "oauth",
			CredentialCipher: "sealed",
			CalendarHomeUrl:  "",
			GrantReadOnly:    false,
		})
	}); err != nil {
		t.Fatalf("seed dav_connection: %v", err)
	}
	return cal
}

func TestServiceSelfMatchingPromotionReversionAndMailerExcludesSelf(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	localCal := h.createCalendar(t, "Local", false, false)
	syncedCal := h.createSyncedCalendarWithAccount(t, "Google Primary", "google", "alice.sync@gmail.com")
	userNoMail := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})
	userWithMail := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{SendFrom: h.mailer.sender.IdentityID})

	// 1. Solo synced event whose only attendee is the synced account email (mixed case).
	rawSoloSynced := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\n" +
		"UID:solo-synced-1@example.test\r\nDTSTAMP:20270410T090000Z\r\n" +
		"DTSTART:20270510T100000Z\r\nDTEND:20270510T110000Z\r\nSUMMARY:Solo Synced\r\n" +
		"ORGANIZER:mailto:alice.sync@gmail.com\r\n" +
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:Alice.Sync@Gmail.COM\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"
	var syncedEvent sqlcgen.CalendarEvent
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		detail, err := h.svc.CreateEventWithLinkTx(ctx, q, userNoMail, wsID, syncedCal.ID, rawSoloSynced, calendar.Fields{}, "")
		if err != nil {
			return err
		}
		if detail.HasGuests {
			t.Fatalf("CreateEventWithLinkTx(solo synced): HasGuests = true, want false")
		}
		if len(detail.AttendeeStatuses) != 1 || !detail.AttendeeStatuses[0].IsSelf {
			t.Fatalf("CreateEventWithLinkTx(solo synced): AttendeeStatuses = %+v, want 1 self entry", detail.AttendeeStatuses)
		}
		syncedEvent = detail.Row
		return nil
	}); err != nil {
		t.Fatalf("create solo synced event: %v", err)
	}

	gotSynced, err := h.svc.GetEvent(ctx, wsID, syncedEvent.ID, "")
	if err != nil {
		t.Fatalf("GetEvent(solo synced): %v", err)
	}
	if gotSynced.HasGuests {
		t.Fatalf("GetEvent(solo synced): HasGuests = true, want false")
	}
	if len(gotSynced.AttendeeStatuses) != 1 || !gotSynced.AttendeeStatuses[0].IsSelf || gotSynced.AttendeeStatuses[0].Email != "Alice.Sync@Gmail.COM" {
		t.Fatalf("GetEvent(solo synced): AttendeeStatuses = %+v", gotSynced.AttendeeStatuses)
	}

	// Verify ListEvents, ListOccurrences, and GetOccurrence report HasGuests = false.
	listed, err := h.svc.ListEvents(ctx, wsID, "", 50)
	if err != nil || len(listed.Items) != 1 || listed.Items[0].HasGuests {
		t.Fatalf("ListEvents(solo synced) = %+v, err=%v; want 1 item with HasGuests=false", listed.Items, err)
	}
	occPage, err := h.svc.ListOccurrences(ctx, wsID, "2027-05-01", "2027-05-20", "UTC", "", 50)
	if err != nil || len(occPage.Items) != 1 || occPage.Items[0].HasGuests {
		t.Fatalf("ListOccurrences(solo synced) = %+v, err=%v; want 1 item with HasGuests=false", occPage.Items, err)
	}

	// 2. Solo local event with mixed-case Sending Identity + synced account email as attendees.
	h.mailer.reset()
	var localEvent sqlcgen.CalendarEvent
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		detail, err := h.svc.CreateEventWithLinkTx(ctx, q, userWithMail, wsID, localCal.ID, "", calendar.Fields{
			Summary:   strPtr("Deep Work"),
			Start:     strPtr("2027-05-12T10:00:00"),
			End:       strPtr("2027-05-12T11:00:00"),
			Timezone:  strPtr("UTC"),
			Attendees: []string{"ALICE@example.com", "Alice.Sync@Gmail.COM"},
		}, "")
		if err != nil {
			return err
		}
		if detail.HasGuests {
			t.Fatalf("CreateEventWithLinkTx(solo local): HasGuests = true, want false")
		}
		if len(detail.AttendeeStatuses) != 2 || !detail.AttendeeStatuses[0].IsSelf || !detail.AttendeeStatuses[1].IsSelf {
			t.Fatalf("CreateEventWithLinkTx(solo local): AttendeeStatuses = %+v", detail.AttendeeStatuses)
		}
		localEvent = detail.Row
		return nil
	}); err != nil {
		t.Fatalf("create solo local event: %v", err)
	}
	if msgs := h.mailer.organizerMessages(); len(msgs) != 0 {
		t.Fatalf("solo local event with SendFrom queued %+v, want 0 emails (never email self)", msgs)
	}

	// 3. Promote solo local Event -> Sent Invitation by adding Bob (keeping self attendees).
	h.mailer.reset()
	promoted, err := h.svc.EditEventWithLink(ctx, h.principal, userWithMail, localEvent.ID,
		calendar.CollectionETag(localEvent.ID, localEvent.Version), calendar.EventScope{},
		calendar.Fields{
			Attendees: []string{"ALICE@example.com", "Alice.Sync@Gmail.COM", "bob@example.org"},
		}, nil, calendar.LinkedEmailPatch{})
	if err != nil {
		t.Fatalf("promote solo -> sent invitation: %v", err)
	}
	if !promoted.HasGuests {
		t.Fatalf("promoted.HasGuests = false, want true")
	}
	if len(promoted.AttendeeStatuses) != 3 || !promoted.AttendeeStatuses[0].IsSelf || !promoted.AttendeeStatuses[1].IsSelf || promoted.AttendeeStatuses[2].IsSelf {
		t.Fatalf("promoted.AttendeeStatuses = %+v", promoted.AttendeeStatuses)
	}
	msgs := h.mailer.organizerMessages()
	if len(msgs) != 1 || msgs[0].Method != "REQUEST" || !slices.Equal(msgs[0].To, []string{"bob@example.org"}) {
		t.Fatalf("promote organizer messages = %+v, want single REQUEST only to bob@example.org", msgs)
	}

	// 4. Update Sent Invitation time -> update email goes only to Bob, never self.
	h.mailer.reset()
	updated, err := h.svc.EditEventWithLink(ctx, h.principal, userWithMail, promoted.Row.ID,
		calendar.CollectionETag(promoted.Row.ID, promoted.Row.Version), calendar.EventScope{},
		calendar.Fields{
			Start: strPtr("2027-05-12T14:00:00"),
			End:   strPtr("2027-05-12T15:00:00"),
		}, nil, calendar.LinkedEmailPatch{})
	if err != nil {
		t.Fatalf("update sent invitation: %v", err)
	}
	msgs = h.mailer.organizerMessages()
	if len(msgs) != 1 || msgs[0].Method != "REQUEST" || !slices.Equal(msgs[0].To, []string{"bob@example.org"}) {
		t.Fatalf("update organizer messages = %+v, want single REQUEST only to bob@example.org", msgs)
	}

	// 5. Revert Sent Invitation -> solo Event (removing Bob while preserving self) -> cancel only Bob, HasGuests reverts to false.
	h.mailer.reset()
	reverted, err := h.svc.EditEventWithLink(ctx, h.principal, userWithMail, updated.Row.ID,
		calendar.CollectionETag(updated.Row.ID, updated.Row.Version), calendar.EventScope{},
		calendar.Fields{
			Attendees: []string{"ALICE@example.com", "Alice.Sync@Gmail.COM"},
		}, nil, calendar.LinkedEmailPatch{})
	if err != nil {
		t.Fatalf("revert sent invitation -> solo event: %v", err)
	}
	if reverted.HasGuests {
		t.Fatalf("reverted.HasGuests = true, want false")
	}
	if len(reverted.AttendeeStatuses) != 2 || !reverted.AttendeeStatuses[0].IsSelf || !reverted.AttendeeStatuses[1].IsSelf {
		t.Fatalf("reverted.AttendeeStatuses = %+v", reverted.AttendeeStatuses)
	}
	if !strings.Contains(reverted.Row.Ical, "ALICE@example.com") {
		t.Fatalf("self attendee was stripped on revert:\n%s", reverted.Row.Ical)
	}
	msgs = h.mailer.organizerMessages()
	if len(msgs) != 1 || msgs[0].Method != "CANCEL" || !slices.Equal(msgs[0].To, []string{"bob@example.org"}) {
		t.Fatalf("revert organizer messages = %+v, want single CANCEL only to bob@example.org", msgs)
	}

	// 6. Delete reverted solo Event with SendFrom -> 0 emails (never cancel self).
	h.mailer.reset()
	if err := h.svc.DeleteEvent(ctx, h.principal, userWithMail, reverted.Row.ID,
		calendar.CollectionETag(reverted.Row.ID, reverted.Row.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("delete reverted solo event: %v", err)
	}
	if msgs := h.mailer.organizerMessages(); len(msgs) != 0 {
		t.Fatalf("delete solo event queued %+v, want 0 emails", msgs)
	}

	// 7. Stranger's event on a shared synced calendar or subscribed feed never marks stranger as self.
	subCal := h.createCalendar(t, "Subscribed Feed", false, true)
	rawStranger := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\n" +
		"UID:stranger-shared@example.test\r\nDTSTAMP:20270410T090000Z\r\n" +
		"DTSTART:20270515T100000Z\r\nDTEND:20270515T110000Z\r\nSUMMARY:Bob Solo On Feed\r\n" +
		"ORGANIZER:mailto:bob@team.test\r\n" +
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@team.test\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"
	var feedEv sqlcgen.CalendarEvent
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		detail, err := h.svc.CreateEventWithLinkTx(ctx, q, calendar.OriginSubscription(), wsID, subCal.ID, rawStranger, calendar.Fields{}, "")
		if err != nil {
			return err
		}
		if !detail.HasGuests || len(detail.AttendeeStatuses) != 1 || detail.AttendeeStatuses[0].IsSelf {
			t.Fatalf("subscribed feed stranger event: hasGuests=%v statuses=%+v", detail.HasGuests, detail.AttendeeStatuses)
		}
		feedEv = detail.Row
		return nil
	}); err != nil {
		t.Fatalf("create subscribed feed event: %v", err)
	}
	if got, err := h.svc.GetEvent(ctx, wsID, feedEv.ID, ""); err != nil || !got.HasGuests || got.AttendeeStatuses[0].IsSelf {
		t.Fatalf("GetEvent(feed stranger): got=%+v err=%v", got, err)
	}

	// 8. Invitation record on a synced calendar whose attendee_address is an alias
	// not in mail_identities: GetEvent, ListEvents, ListOccurrences, and GetOccurrence
	// must all compute the exact same has_guests.
	rawSyncedAliasInvite := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\n" +
		"UID:synced-alias-invite@example.test\r\nDTSTAMP:20270410T090000Z\r\n" +
		"DTSTART:20270518T100000Z\r\nDTEND:20270518T110000Z\r\nRRULE:FREQ=WEEKLY;COUNT=2\r\nSUMMARY:Alias Invite\r\n" +
		"ORGANIZER:mailto:eve@external.org\r\n" +
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice+alias@example.com\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"
	var aliasEv sqlcgen.CalendarEvent
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		aliasEv, err = h.svc.CreateEventTx(ctx, q, userNoMail, wsID, syncedCal.ID, rawSyncedAliasInvite, calendar.Fields{})
		if err != nil {
			return err
		}
		return q.UpsertCalendarEventInvitation(ctx, sqlcgen.UpsertCalendarEventInvitationParams{
			EventID:         aliasEv.ID,
			WorkspaceID:     wsID,
			MailAccountID:   h.mailer.sender.AccountID,
			AttendeeAddress: "alice+alias@example.com",
			MessageIDHeader: "<alias@example.org>",
			ReferencesJson:  "[]",
			Now:             "2027-04-10T09:00:00Z",
		})
	}); err != nil {
		t.Fatalf("seed synced alias invitation: %v", err)
	}
	gotAlias, err := h.svc.GetEvent(ctx, wsID, aliasEv.ID, "")
	if err != nil {
		t.Fatalf("GetEvent(alias invite): %v", err)
	}
	if gotAlias.HasGuests || len(gotAlias.AttendeeStatuses) != 1 || !gotAlias.AttendeeStatuses[0].IsSelf {
		t.Fatalf("GetEvent(alias invite): hasGuests=%v statuses=%+v, want hasGuests=false is_self=true", gotAlias.HasGuests, gotAlias.AttendeeStatuses)
	}
	occAlias, err := h.svc.ListOccurrences(ctx, wsID, "2027-05-17", "2027-05-20", "UTC", "", 50)
	if err != nil || len(occAlias.Items) != 1 || occAlias.Items[0].HasGuests != gotAlias.HasGuests {
		t.Fatalf("ListOccurrences(alias invite) = %+v (err=%v), want HasGuests=%v matching GetEvent", occAlias.Items, err, gotAlias.HasGuests)
	}
	singleAlias, err := h.svc.GetOccurrence(ctx, wsID, aliasEv.ID, "2027-05-18", occAlias.Items[0].RecurrenceID)
	if err != nil || singleAlias.HasGuests != gotAlias.HasGuests {
		t.Fatalf("GetOccurrence(alias invite) = %+v (err=%v), want HasGuests=%v matching GetEvent", singleAlias, err, gotAlias.HasGuests)
	}
}

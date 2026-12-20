package app_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-message"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// waitSends reads the stream until n more send jobs succeed.
func waitSends(t *testing.T, stream *mailSSEStream, n int) {
	t.Helper()
	for n > 0 {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for %d more sends: %v", n, t.Context().Err())
		case err := <-stream.errCh:
			t.Fatalf("SSE stream error waiting for sends: %v", err)
		case frame, ok := <-stream.events:
			if !ok {
				t.Fatalf("SSE stream closed waiting for %d more sends", n)
			}
			if frame.Event != sse.EventJobUpdated {
				continue
			}
			var ev sse.JobUpdatedEvent
			if json.Unmarshal([]byte(frame.Data), &ev) != nil || ev.Kind != mail.KindSendMessage {
				continue
			}
			switch ev.Status {
			case "succeeded":
				n--
			case "failed", "cancelled":
				t.Fatalf("send job %s finished with status %q (err=%s)", ev.JobID, ev.Status, jobError(ev.LastError))
			}
		}
	}
}

func eventWithInvitations(path, identityID string) string {
	if identityID == "" {
		return path
	}
	return path + "?send_invitations_from=" + url.QueryEscape(identityID)
}

// sentTo finds the one sent message whose calendar part has the method and
// whose envelope goes to exactly the given addresses.
func sentTo(t *testing.T, sent []fakemail.SMTPMessage, method string, to ...string) (fakemail.SMTPMessage, string) {
	t.Helper()
	for _, m := range sent {
		part, ct := sentCalendarPart(t, m.Data)
		got := slices.Clone(m.To)
		slices.Sort(got)
		want := slices.Clone(to)
		slices.Sort(want)
		if strings.Contains(ct, "method="+method) && slices.Equal(got, want) {
			return m, part
		}
	}
	t.Fatalf("no %s to %v among %d sent messages", method, to, len(sent))
	return fakemail.SMTPMessage{}, ""
}

var uidLine = regexp.MustCompile(`(?m)^UID:(.+)\r$`)

// TestCalendarInvitationsByEmailHTTP organizes an event on a local
// Calendar: new attendees get an invitation, a change that matters bumps
// SEQUENCE and updates the others, removed attendees and a deleted event get
// a cancellation, all from the Sending Identity the User picked. Saving
// without that pick emails nobody, and a retried create sends nothing twice.
func TestCalendarInvitationsByEmailHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	// An Undo Send delay holds drafts, never Calendar's messages.
	f.setUndoDelay(t, 30)
	cal := createCalendarHTTP(t, f.isolationFixture)
	events := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": f.account.ID, "email": "events@example.test", "display_name": "Alice's Events",
	}, http.StatusCreated, "")

	// A sending address from no account of the Workspace saves nothing.
	summary, start, end, zone, room := "Planning", "2026-12-10T10:00:00", "2026-12-10T11:00:00", "Europe/Oslo", "Room 4"
	fields := map[string]any{"calendar_id": cal.ID, "summary": summary, "start": start, "end": end, "timezone": zone,
		"location": room, "attendees": []string{"bob@example.org", "cy@example.org"}}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, "sid_00000000000000000000000000"), fields, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_sender")

	// Create and invite, from the chosen identity. A retry with the same
	// Idempotency-Key replays the answer and queues nothing more.
	key := "6f1d8f40-3c55-4a43-9d32-1f9a2b7c0e11"
	created := createCalendarEventHTTP(t, f.isolationFixture, fields, key)
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = key
	resp, body = doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, events.ID), fields, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	if n := countOutbox(t, f.isolationFixture); n != 0 {
		t.Fatalf("a replayed create queued %d messages, want 0: the first create had no send", n)
	}
	getCalendarEventDoc(t, f.isolationFixture, created.ID, http.StatusOK)

	key = "6f1d8f40-3c55-4a43-9d32-1f9a2b7c0e12"
	headers["Idempotency-Key"] = key
	resp, body = doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, events.ID), fields, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	event := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, events.ID), fields, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	// The send's Sent-copy sync settles before the replies arrive.
	waitSendAndFollowupSync(t, f.stream)
	if n := countOutbox(t, f.isolationFixture); n != 1 {
		t.Fatalf("Outbox holds %d entries after a retried create, want 1", n)
	}
	sent := f.fake.SMTPMessages()
	if len(sent) != 1 || sent[0].From != "events@example.test" {
		t.Fatalf("SMTP got %+v, want one invitation from events@example.test", sent)
	}
	_, invite := sentTo(t, sent, "REQUEST", "bob@example.org", "cy@example.org")
	if !strings.Contains(string(sent[0].Data), "Subject: Invitation: Planning") || !strings.Contains(string(sent[0].Data), `From: "Alice's Events" <events@example.test>`) {
		t.Fatalf("the invitation's headers:\n%s", sent[0].Data)
	}
	assertICal(t, "the invitation", invite, "METHOD:REQUEST", "SUMMARY:Planning", "LOCATION:Room 4",
		"ORGANIZER;CN=Alice's Events:mailto:events@example.test",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example.org")
	if strings.Contains(invite, "X-OUTPOST") {
		t.Fatalf("Outpost's private marks were mailed:\n%s", invite)
	}
	uid := uidLine.FindStringSubmatch(invite)
	if uid == nil {
		t.Fatalf("the invitation has no UID:\n%s", invite)
	}

	// Bob's answer reaches the identity's address and applies to the event.
	// An older answer at the same SEQUENCE can't undo it.
	reply := func(stamp, partstat string) string {
		return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nMETHOD:REPLY\r\nBEGIN:VEVENT\r\nUID:" + uid[1] +
			"\r\nDTSTAMP:" + stamp + "\r\nSEQUENCE:0\r\nDTSTART:20261210T090000Z\r\nORGANIZER:mailto:events@example.test\r\n" +
			"ATTENDEE;PARTSTAT=" + partstat + ";CN=Bob:mailto:bob@example.org\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	}
	acceptID := f.deliverInvitation(t, "Bob <bob@example.org>", "Accepted: Planning", "accept-1@example.org", "REPLY", reply("20301201T090000Z", "ACCEPTED"))
	declineID := f.deliverInvitation(t, "Bob <bob@example.org>", "Declined: Planning", "decline-1@example.org", "REPLY", reply("20301130T090000Z", "DECLINED"))
	if v := getMailInvitation(t, f.isolationFixture, acceptID); !v.CanApply || v.Saved == nil || v.Saved.EventID != event.ID {
		t.Fatalf("Bob's acceptance = %+v", v)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(acceptID)+"/apply", nil, http.StatusOK, "")
	if v := getMailInvitation(t, f.isolationFixture, declineID); v.CanApply {
		t.Fatalf("an older decline would undo Bob's acceptance: %+v", v)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(declineID)+"/apply", nil, http.StatusConflict, "nothing_to_apply")
	event = getCalendarEventDoc(t, f.isolationFixture, event.ID, http.StatusOK)

	// A new note is no news to attendees: saved, nothing sent.
	edit := func(event httpapi.CalendarEventDocument, identityID string, patch map[string]any, status int, code string) httpapi.CalendarEventDocument {
		t.Helper()
		h := sameOriginHeaders(f.ti)
		h["If-Match"] = event.ETag
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, eventWithInvitations(calendarEventsPath+"/"+event.ID, identityID), patch, f.aliceCookie, h)
		assertAccountStatus(t, resp, body, status, code)
		if status != http.StatusOK {
			return event
		}
		return decodeIsolation[httpapi.CalendarEventDocument](t, body)
	}
	event = edit(event, events.ID, map[string]any{"description": "Bring the slides"}, http.StatusOK, "")
	if n := countOutbox(t, f.isolationFixture); n != 1 {
		t.Fatalf("a note queued %d more messages", n-1)
	}

	// Move the room, swap Cy for Dan: Dan is invited, Bob is updated at
	// SEQUENCE 1 and keeps his answer, Cy's invitation is cancelled.
	event = edit(event, events.ID, map[string]any{"location": "Room 9", "attendees": []string{"bob@example.org", "dan@example.org"}}, http.StatusOK, "")
	waitSends(t, f.stream, 3)
	sent = f.fake.SMTPMessages()[1:]
	_, invited := sentTo(t, sent, "REQUEST", "dan@example.org")
	assertICal(t, "Dan's invitation", invited, "SEQUENCE:1", "LOCATION:Room 9", "ORGANIZER;CN=Alice's Events:mailto:events@example.test")
	updated, update := sentTo(t, sent, "REQUEST", "bob@example.org")
	assertICal(t, "Bob's update", update, "SEQUENCE:1", "LOCATION:Room 9", "ATTENDEE;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:bob@example.org")
	if !strings.Contains(string(updated.Data), "Subject: Updated invitation: Planning") || strings.Contains(update, "X-OUTPOST") {
		t.Fatalf("Bob's update:\n%s", updated.Data)
	}
	cancelled, cancel := sentTo(t, sent, "CANCEL", "cy@example.org")
	assertICal(t, "Cy's cancellation", cancel, "METHOD:CANCEL", "SEQUENCE:1", "ATTENDEE:mailto:cy@example.org")
	// Taking Cy off the list doesn't call the event off for everyone.
	if cancelled.From != "events@example.test" || strings.Contains(cancel, "bob@example.org") || strings.Contains(cancel, "STATUS:CANCELLED") {
		t.Fatalf("Cy's cancellation:\n%s", cancelled.Data)
	}

	// Don't send: the change is saved and versioned, nobody is emailed.
	later, laterEnd := "2026-12-10T14:00:00", "2026-12-10T15:00:00"
	event = edit(event, "", map[string]any{"start": later, "end": laterEnd}, http.StatusOK, "")
	if n := countOutbox(t, f.isolationFixture); n != 4 {
		t.Fatalf("a save without sending queued %d more messages", n-4)
	}
	if !strings.Contains(event.ICalendar, "SEQUENCE:2") {
		t.Fatalf("the unsent change was not versioned:\n%s", event.ICalendar)
	}

	// Calendar's messages can't go back to a draft.
	outbox := calendarOutbox(t, f)
	for _, o := range outbox {
		if !o.Calendar {
			t.Fatalf("a Calendar message is not marked as one: %+v", o)
		}
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+outbox[0].ID+"/undo", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "calendar_message")

	// Delete: everyone still invited gets a cancellation at a new SEQUENCE.
	h := sameOriginHeaders(f.ti)
	h["If-Match"] = event.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, eventWithInvitations(calendarEventsPath+"/"+event.ID, events.ID), nil, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	waitSends(t, f.stream, 1)
	_, gone := sentTo(t, f.fake.SMTPMessages()[4:], "CANCEL", "bob@example.org", "dan@example.org")
	assertICal(t, "the cancellation", gone, "METHOD:CANCEL", "SEQUENCE:3", "STATUS:CANCELLED")
	getCalendarEventDoc(t, f.isolationFixture, event.ID, http.StatusNotFound)
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, eventWithInvitations(calendarEventsPath+"/"+event.ID, events.ID), nil, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "")
	if n := len(f.fake.SMTPMessages()); n != 5 {
		t.Fatalf("SMTP got %d messages, want 5", n)
	}

	// Someone else's event can't be sent from here.
	foreign := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:theirs@example.org\r\nDTSTAMP:20261101T000000Z\r\n" +
		"DTSTART:20261211T090000Z\r\nSUMMARY:Theirs\r\nORGANIZER:mailto:eve@example.org\r\nATTENDEE:mailto:alice@example.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	theirs := createCalendarEventHTTP(t, f.isolationFixture, map[string]any{"calendar_id": cal.ID, "icalendar": foreign}, "")
	edit(theirs, events.ID, map[string]any{"location": "Here"}, http.StatusConflict, "cannot_send_invitations")
}

// calendarOutbox reads every Outbox entry, sent ones included, through the
// API.
func calendarOutbox(t *testing.T, f composeFixture) []mail.MailOutboxResource {
	t.Helper()
	rows, err := f.ti.DB.Reader().QueryContext(t.Context(), `SELECT id FROM mail_outbox ORDER BY created_at, id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []mail.MailOutboxResource
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		out = append(out, f.outbox(t, id))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

// TestCalendarInvitationsOnSyncedCalendarHTTP keeps a synced Calendar's
// attendees to its provider, and saves events with attendees quietly when
// no Mail Account can send.
func TestCalendarInvitationsOnSyncedCalendarHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVConnectFixture(t)
	tw := connectTwoWay(t, f)
	local := createCalendarHTTP(t, f.isolationFixture)
	fields := func(calendarID string) map[string]any {
		return map[string]any{"calendar_id": calendarID, "summary": "Review", "start": "2027-03-15T10:00:00", "end": "2027-03-15T11:00:00",
			"timezone": "Europe/Oslo", "attendees": []string{"bob@example.org"}}
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, "sid_00000000000000000000000000"), fields(tw.cal.ID), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "cannot_send_invitations")
	synced := createCalendarEventHTTP(t, f.isolationFixture, fields(tw.cal.ID), "")
	// Editing, moving to a local Calendar or deleting it can't email them
	// either.
	h := sameOriginHeaders(f.ti)
	h["If-Match"] = synced.ETag
	syncedPath := eventWithInvitations(calendarEventsPath+"/"+synced.ID, "sid_00000000000000000000000000")
	for _, patch := range []map[string]any{{"location": "Room 2"}, {"calendar_id": local.ID, "location": "Room 2"}} {
		resp, body = doJSONReq(t, f.ti, http.MethodPatch, syncedPath, patch, f.aliceCookie, h)
		assertAccountStatus(t, resp, body, http.StatusConflict, "cannot_send_invitations")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, syncedPath, nil, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusConflict, "cannot_send_invitations")
	// No Mail Account: the event saves and nobody is emailed.
	saved := createCalendarEventHTTP(t, f.isolationFixture, fields(local.ID), "")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, "sid_00000000000000000000000000"), fields(local.ID), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_sender")
	tw.awaitIdle(t)
	if n := countOutbox(t, f.isolationFixture); n != 0 {
		t.Fatalf("Outbox holds %d entries, want none", n)
	}
	if !strings.Contains(saved.ICalendar, "ATTENDEE") {
		t.Fatalf("the attendee was not saved:\n%s", saved.ICalendar)
	}
}

// TestCalendarInvitationsGoOnlyToWhoTheUserSawHTTP emails only the
// attendees the User was shown, though a series update concerns everyone on
// any occurrence, and only from the address that first invited them.
func TestCalendarInvitationsGoOnlyToWhoTheUserSawHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)
	events := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": f.account.ID, "email": "events@example.test", "display_name": "Alice's Events",
	}, http.StatusCreated, "")
	other := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": f.account.ID, "email": "other@example.test", "display_name": "Alice",
	}, http.StatusCreated, "")
	resp, body := doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, events.ID), map[string]any{
		"calendar_id": cal.ID, "summary": "Standup", "start": "2027-03-01T09:00", "end": "2027-03-01T09:15",
		"timezone": "America/New_York", "recurrence": map[string]any{"frequency": "daily", "count": 3},
		"attendees": []string{"bob@example.org"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	event := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	waitSends(t, f.stream, 1)

	// Cy joins one morning only, saved without emailing anyone.
	h := sameOriginHeaders(f.ti)
	h["If-Match"] = event.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, scopedEventPath(event.ID, "occurrence", "2027-03-02T14:00:00Z"),
		map[string]any{"attendees": []string{"bob@example.org", "cy@example.org"}}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	event = readScopedEvent(t, f.isolationFixture, event.ID)

	// A new title for the series concerns Cy too, but the User was shown
	// only Bob, so only Bob is emailed.
	series := func(identityID string) string {
		query := url.Values{"scope": {"series"}, "send_invitations_from": {identityID}, "send_invitations_to": {"bob@example.org"}}
		return calendarEventsPath + "/" + event.ID + "?" + query.Encode()
	}
	h["If-Match"] = event.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, series(other.ID), map[string]any{"summary": "Daily standup"}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "organizer_mismatch")
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, series(events.ID), map[string]any{"summary": "Daily standup"}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitSends(t, f.stream, 1)
	sent := f.fake.SMTPMessages()
	if len(sent) != 2 {
		t.Fatalf("SMTP got %d messages, want an invitation and one update", len(sent))
	}
	_, update := sentTo(t, sent[1:], "REQUEST", "bob@example.org")
	assertICal(t, "Bob's update", update, "SUMMARY:Daily standup", "ORGANIZER;CN=Alice's Events:mailto:events@example.test")
}

// TestCalendarInvitationsSingleOccurrenceRSVPHTTP answers one date of a
// recurring local email invitation, checks per-occurrence participation and
// attendee_statuses across GET /events/{id}, GET /occurrences, and the queued
// RFC 5546 single-occurrence METHOD:REPLY, then confirms a subsequent whole-
// series answer updates both the master and the overridden date.
func TestCalendarInvitationsSingleOccurrenceRSVPHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)

	recurringInvite := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VTIMEZONE",
		"TZID:America/New_York",
		"BEGIN:STANDARD",
		"DTSTART:20261101T020000",
		"TZOFFSETFROM:-0400",
		"TZOFFSETTO:-0500",
		"END:STANDARD",
		"BEGIN:DAYLIGHT",
		"DTSTART:20270314T020000",
		"TZOFFSETFROM:-0500",
		"TZOFFSETTO:-0400",
		"END:DAYLIGHT",
		"END:VTIMEZONE",
		"BEGIN:VEVENT",
		"UID:weekly-sync-occ@example.org",
		"DTSTAMP:20261120T120000Z",
		"SEQUENCE:0",
		"DTSTART;TZID=America/New_York:20270301T090000",
		"DTEND;TZID=America/New_York:20270301T093000",
		"RRULE:FREQ=DAILY;COUNT=4",
		"SUMMARY:Morning sync",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.org",
		"ATTENDEE;CN=Ada Organizer;ROLE=CHAIR;PARTSTAT=ACCEPTED:mailto:ada@example.org",
		"ATTENDEE;CN=Alice;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"ATTENDEE;CN=Bob;ROLE=OPT-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:bob@example.org",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")

	msgID := f.deliverInvitation(t, "Ada Organizer <ada@example.org>", "Invitation: Morning sync", "weekly-sync-occ@example.org", "REQUEST", recurringInvite)
	answered := postMailInvitation(t, f.isolationFixture, mailInvitationPath(msgID)+"/response", map[string]any{
		"status": "accepted", "calendar_id": cal.ID,
	}, http.StatusOK, "")
	if answered == nil || answered.Saved == nil || answered.Status != "accepted" {
		t.Fatalf("series accept = %+v", answered)
	}
	waitSendAndFollowupSync(t, f.stream)
	eventID := answered.Saved.EventID

	listOccurrences := func() []httpapi.CalendarEventResource {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodGet,
			"/api/v1/calendar/occurrences?start=2027-03-01&end=2027-03-06&timezone=America/New_York",
			nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[httpapi.CalendarOccurrencePage](t, body).Items
	}

	// All four occurrences start accepted.
	items := listOccurrences()
	if len(items) != 4 {
		t.Fatalf("occurrences = %d, want 4", len(items))
	}
	for _, item := range items {
		if item.Participation != "accepted" {
			t.Fatalf("occurrence %s participation = %q, want accepted", item.RecurrenceID, item.Participation)
		}
	}

	// Decline only the March 3 occurrence.
	doc := readScopedEvent(t, f.isolationFixture, eventID)
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = doc.ETag
	mar3 := "2027-03-03T14:00:00Z"
	resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+eventID+"/response", map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": mar3,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	declinedDoc := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if declinedDoc.Participation != "declined" {
		t.Fatalf("response participation = %q, want declined", declinedDoc.Participation)
	}
	if len(declinedDoc.AttendeeStatuses) != 3 || declinedDoc.AttendeeStatuses[1].Status != "declined" {
		t.Fatalf("response attendee_statuses = %+v", declinedDoc.AttendeeStatuses)
	}
	waitSendAndFollowupSync(t, f.stream)

	// Verify the emailed single-occurrence METHOD:REPLY preserves TZID and VTIMEZONE.
	sent := f.fake.SMTPMessages()
	if len(sent) != 2 {
		t.Fatalf("SMTP got %d messages, want 2 (series accept + occurrence decline)", len(sent))
	}
	_, occReply := sentTo(t, sent[1:], "REPLY", "ada@example.org")
	assertICal(t, "occurrence reply", occReply,
		"METHOD:REPLY",
		"BEGIN:VTIMEZONE",
		"TZID:America/New_York",
		"RECURRENCE-ID;TZID=America/New_York:20270303T090000",
		"DTSTART;TZID=America/New_York:20270303T090000",
		"DTEND;TZID=America/New_York:20270303T093000",
		"ATTENDEE;CN=Alice;PARTSTAT=DECLINED:mailto:alice@example.test",
	)
	if strings.Contains(occReply, "X-OUTPOST") {
		t.Fatalf("occurrence reply leaked private params:\n%s", occReply)
	}

	// GET /events/{id} without recurrence_id stays accepted; with ?recurrence_id=mar3 is declined.
	masterDoc := readScopedEvent(t, f.isolationFixture, eventID)
	if masterDoc.Participation != "accepted" || len(masterDoc.AttendeeStatuses) != 3 || masterDoc.AttendeeStatuses[1].Status != "accepted" {
		t.Fatalf("master doc after occurrence decline = participation:%q statuses:%+v", masterDoc.Participation, masterDoc.AttendeeStatuses)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet,
		calendarEventsPath+"/"+eventID+"?recurrence_id="+url.QueryEscape(mar3),
		nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	occDoc := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if occDoc.Participation != "declined" || len(occDoc.AttendeeStatuses) != 3 || occDoc.AttendeeStatuses[1].Status != "declined" {
		t.Fatalf("occurrence doc = participation:%q statuses:%+v", occDoc.Participation, occDoc.AttendeeStatuses)
	}

	// GET /occurrences shows declined only on Mar 3 and accepted on the other three dates.
	for _, item := range listOccurrences() {
		want := "accepted"
		if item.RecurrenceID == mar3 {
			want = "declined"
		}
		if item.Participation != want {
			t.Fatalf("occurrence %s participation = %q, want %q", item.RecurrenceID, item.Participation, want)
		}
	}

	// Repeating the same single-occurrence decline is a no-op (no duplicate email).
	headers["If-Match"] = masterDoc.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+eventID+"/response", map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": mar3,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if n := countOutbox(t, f.isolationFixture); n != 2 {
		t.Fatalf("redundant occurrence decline queued extra email: outbox=%d", n)
	}

	// Answering a non-existent occurrence returns 404 occurrence_not_found.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+eventID+"/response", map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": "2027-03-10T14:00:00Z",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "occurrence_not_found")

	// Accepting the whole series afterwards must NOT short-circuit because Mar 3
	// was declined; it resets Mar 3 back to accepted and emails a series REPLY.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+eventID+"/response", map[string]any{
		"status": "accepted", "scope": "series",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)
	sent = f.fake.SMTPMessages()
	if len(sent) != 3 {
		t.Fatalf("series accept after occurrence decline sent %d total messages, want 3", len(sent))
	}
	_, seriesReply := sentTo(t, sent[2:], "REPLY", "ada@example.org")
	if strings.Contains(seriesReply, "RECURRENCE-ID") {
		t.Fatalf("series reply unexpectedly carried RECURRENCE-ID:\n%s", seriesReply)
	}
	for _, item := range listOccurrences() {
		if item.Participation != "accepted" {
			t.Fatalf("after series accept, occurrence %s participation = %q, want accepted", item.RecurrenceID, item.Participation)
		}
	}
}

// inspectMIMEParts collects all leaf MIME parts from a raw RFC 5322 message.
type rawMIMELeaf struct {
	contentType string
	params      map[string]string
	disposition string
	filename    string
	data        string
}

func collectMIMELeaves(t *testing.T, raw []byte) (string, []rawMIMELeaf) {
	t.Helper()
	entity, err := message.Read(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("message.Read: %v", err)
	}
	var leaves []rawMIMELeaf
	var walk func(e *message.Entity) string
	walk = func(e *message.Entity) string {
		ct, params, err := e.Header.ContentType()
		if err != nil {
			t.Fatalf("ContentType: %v", err)
		}
		mr := e.MultipartReader()
		if mr == nil {
			b, err := io.ReadAll(e.Body)
			if err != nil {
				t.Fatalf("ReadAll: %v", err)
			}
			disp, dparams, _ := e.Header.ContentDisposition()
			leaves = append(leaves, rawMIMELeaf{
				contentType: ct,
				params:      params,
				disposition: disp,
				filename:    dparams["filename"],
				data:        string(b),
			})
			return ct
		}
		var kids []string
		for {
			p, err := mr.NextPart()
			if err == io.EOF {
				break
			}
			if err != nil {
				t.Fatalf("NextPart: %v", err)
			}
			kids = append(kids, walk(p))
		}
		return ct + "(" + strings.Join(kids, ",") + ")"
	}
	tree := walk(entity)
	return tree, leaves
}

func listCalendarEventsHTTP(t *testing.T, f isolationFixture) []httpapi.CalendarEventResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[struct {
		Items []httpapi.CalendarEventResource `json:"items"`
	}](t, body).Items
}

// TestCalendarInvitationsMailFirstFlowHTTP exercises the complete Mail-first
// invite flow ("Outlook flow"): draft invite validation & persistence, To/Cc/Bcc
// mapping, Outpost signature stripped from DESCRIPTION while kept in the email,
// consistent text/calendar + invite.ics MIME alongside user attachments (for
// both Mail-first and Calendar-originated invites), identical canonical .ics
// between SMTP and Calendar, private linked_email resolution, and Bcc RSVP
// rejection.
func TestCalendarInvitationsMailFirstFlowHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)
	roCal := createCalendarHTTP(t, f.isolationFixture)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE calendars SET read_only = 1 WHERE id = ?`, roCal.ID); err != nil {
		t.Fatalf("mark read-only calendar: %v", err)
	}

	// Validation on save: read-only calendar, bad conference_url, invalid time range -> 422.
	for name, inv := range map[string]map[string]any{
		"read-only calendar": {
			"calendar_id": roCal.ID, "start": "2026-12-20T10:00:00", "end": "2026-12-20T11:00:00", "timezone": "UTC",
		},
		"conference_url with creds": {
			"calendar_id": cal.ID, "start": "2026-12-20T10:00:00", "end": "2026-12-20T11:00:00", "timezone": "UTC",
			"conference_url": "https://user:pass@meet.example.test/room",
		},
		"end before start": {
			"calendar_id": cal.ID, "start": "2026-12-20T11:00:00", "end": "2026-12-20T10:00:00", "timezone": "UTC",
		},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{
			"account_id":      f.account.ID,
			"to":              []map[string]string{{"address": "bob@example.org"}},
			"subject":         "Bad " + name,
			"calendar_invite": inv,
		}, f.aliceCookie, f.headers())
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	}

	// Validation on send: Bcc-only draft with invite -> 422.
	bccDraft := f.createDraft(t, map[string]any{
		"bcc":     []map[string]string{{"address": "secret@example.org"}},
		"subject": "Bcc Only",
		"calendar_invite": map[string]any{
			"calendar_id": cal.ID, "start": "2026-12-20T10:00:00", "end": "2026-12-20T11:00:00", "timezone": "UTC",
		},
	})
	f.send(t, bccDraft.ID, "", http.StatusUnprocessableEntity, "validation_failed")

	// Create draft with invite, attach a user file, save via PUT, then send.
	draft := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"name": "Bob", "address": "bob@example.org"}},
		"cc":        []map[string]string{{"name": "Carol", "address": "carol@example.org"}},
		"bcc":       []map[string]string{{"name": "Hidden", "address": "hidden@example.org"}},
		"subject":   "Q1 Planning",
		"body_html": `<p>Let's align on Q1 goals.</p><div data-signature=""><p>Best,<br>Alice</p></div>`,
		"calendar_invite": map[string]any{
			"calendar_id":    cal.ID,
			"start":          "2026-12-20T09:00:00",
			"end":            "2026-12-20T10:00:00",
			"timezone":       "America/New_York",
			"location":       "Room 5",
			"conference_url": "https://meet.example.test/q1-plan",
			"recurrence":     map[string]any{"frequency": "weekly", "count": 2},
		},
	})
	if draft.CalendarInvite == nil || draft.CalendarInvite.CalendarID != cal.ID || draft.CalendarInvite.ConferenceURL != "https://meet.example.test/q1-plan" {
		t.Fatalf("saved draft calendar_invite = %+v", draft.CalendarInvite)
	}
	// PUT omitting calendar_invite preserves the saved invite; explicit null clears it.
	resp, raw := doJSONReq(t, f.ti, http.MethodPut, mailDraftsPath+"/"+draft.ID, map[string]any{
		"account_id": f.account.ID,
		"to":         draft.To,
		"cc":         draft.Cc,
		"bcc":        draft.Bcc,
		"subject":    "Q1 Planning",
		"body_html":  draft.BodyHTML,
	}, f.aliceCookie, f.headers("If-Match", draft.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	draft = decodeIsolation[mail.MailDraftResource](t, raw)
	if draft.CalendarInvite == nil || draft.CalendarInvite.CalendarID != cal.ID {
		t.Fatalf("PUT without calendar_invite dropped invite: %+v", draft.CalendarInvite)
	}
	savedInvite := draft.CalendarInvite
	resp, raw = doJSONReq(t, f.ti, http.MethodPut, mailDraftsPath+"/"+draft.ID, map[string]any{
		"account_id":      f.account.ID,
		"to":              draft.To,
		"cc":              draft.Cc,
		"bcc":             draft.Bcc,
		"subject":         draft.Subject,
		"body_html":       draft.BodyHTML,
		"calendar_invite": nil,
	}, f.aliceCookie, f.headers("If-Match", draft.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	draft = decodeIsolation[mail.MailDraftResource](t, raw)
	if draft.CalendarInvite != nil {
		t.Fatalf("PUT with calendar_invite: null kept invite: %+v", draft.CalendarInvite)
	}

	attID := uploadDraftAttachmentHTTP(t, f.isolationFixture, f.aliceCookie, draft.ID, "agenda.txt", "Agenda notes")
	resp, raw = doJSONReq(t, f.ti, http.MethodPut, mailDraftsPath+"/"+draft.ID, map[string]any{
		"account_id":      f.account.ID,
		"to":              draft.To,
		"cc":              draft.Cc,
		"bcc":             draft.Bcc,
		"subject":         draft.Subject,
		"body_html":       draft.BodyHTML,
		"attachments":     []map[string]string{{"id": attID}},
		"calendar_invite": savedInvite,
	}, f.aliceCookie, f.headers("If-Match", draft.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	draft = decodeIsolation[mail.MailDraftResource](t, raw)

	outbox := f.send(t, draft.ID, "11111111-2222-4333-8444-555555555555", http.StatusAccepted, "")
	if outbox.CalendarEventState != mail.CalendarEventStatePending {
		t.Fatalf("queued outbox calendar_event_state = %q, want pending", outbox.CalendarEventState)
	}
	waitSendAndFollowupSync(t, f.stream)

	sentOutbox := f.outbox(t, outbox.ID)
	if sentOutbox.Status != mail.OutboxSent || sentOutbox.CalendarEventState != mail.CalendarEventStateCreated {
		t.Fatalf("final outbox = %+v, want sent + created", sentOutbox)
	}

	// Verify exactly one SMTP email went out (no organizer re-mail) to To, Cc, and Bcc.
	smtpMsgs := f.fake.SMTPMessages()
	if len(smtpMsgs) != 1 {
		t.Fatalf("SMTP received %d messages, want 1", len(smtpMsgs))
	}
	gotRcpts := slices.Clone(smtpMsgs[0].To)
	slices.Sort(gotRcpts)
	wantRcpts := []string{"bob@example.org", "carol@example.org", "hidden@example.org"}
	if !slices.Equal(gotRcpts, wantRcpts) {
		t.Fatalf("SMTP recipients = %v, want %v", gotRcpts, wantRcpts)
	}

	// Verify consistent MIME: multipart/mixed(multipart/alternative(text/plain, text/html, text/calendar), invite.ics, agenda.txt).
	tree, leaves := collectMIMELeaves(t, smtpMsgs[0].Data)
	wantTree := "multipart/mixed(multipart/alternative(text/plain,text/html,text/calendar),application/ics,text/plain)"
	if tree != wantTree {
		t.Fatalf("MIME structure = %s, want %s", tree, wantTree)
	}
	var htmlBody, calPart, icsAttachment, userFile string
	for _, leaf := range leaves {
		switch {
		case leaf.contentType == "text/html":
			htmlBody = leaf.data
		case leaf.contentType == "text/calendar":
			if leaf.params["method"] != "REQUEST" {
				t.Fatalf("text/calendar method = %q, want REQUEST", leaf.params["method"])
			}
			calPart = leaf.data
		case leaf.contentType == "application/ics":
			if leaf.disposition != "attachment" || leaf.filename != "invite.ics" || leaf.params["name"] != "invite.ics" {
				t.Fatalf("invite.ics leaf = %+v", leaf)
			}
			icsAttachment = leaf.data
		case leaf.filename == "agenda.txt":
			userFile = leaf.data
		}
	}
	if !strings.Contains(htmlBody, "Best,") {
		t.Fatalf("sent email HTML lost signature:\n%s", htmlBody)
	}
	if calPart == "" || calPart != icsAttachment {
		t.Fatalf("text/calendar and invite.ics payloads differ or empty")
	}
	if userFile != "Agenda notes" {
		t.Fatalf("user attachment = %q, want Agenda notes", userFile)
	}

	unfoldedIMIP := strings.ReplaceAll(calPart, "\r\n ", "")
	assertICal(t, "mail-first iMIP", unfoldedIMIP,
		"METHOD:REQUEST",
		"SEQUENCE:0",
		"SUMMARY:Q1 Planning",
		"LOCATION:Room 5",
		"DESCRIPTION:Let's align on Q1 goals.",
		"CONFERENCE;FEATURE=VIDEO;VALUE=URI:https://meet.example.test/q1-plan",
		"ORGANIZER;CN=" + f.alice.DisplayName + ":mailto:alice@example.test",
		"ATTENDEE;CN=Bob;PARTSTAT=NEEDS-ACTION;ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:bob@example.org",
		"ATTENDEE;CN=Carol;PARTSTAT=NEEDS-ACTION;ROLE=OPT-PARTICIPANT;RSVP=TRUE:mailto:carol@example.org",
		"RRULE:FREQ=WEEKLY;COUNT=2",
	)
	if strings.Contains(unfoldedIMIP, "hidden@example.org") {
		t.Fatalf("Bcc address leaked into iMIP:\n%s", unfoldedIMIP)
	}
	if strings.Contains(unfoldedIMIP, "Best,") {
		t.Fatalf("signature leaked into iMIP DESCRIPTION:\n%s", unfoldedIMIP)
	}

	// Verify local Calendar event was created with matching UID, ORGANIZER, SEQUENCE:0, and resolved linked_email.
	events := listCalendarEventsHTTP(t, f.isolationFixture)
	if len(events) != 1 || events[0].CalendarID != cal.ID {
		t.Fatalf("calendar events = %+v, want 1 event on %s", events, cal.ID)
	}
	// If an earlier sync was already running during send, the dirty-flag
	// follow-up sync pulls the Sent copy right after it finishes.
	var evDoc httpapi.CalendarEventDocument
	waitUntilApp(t, func() bool {
		evDoc = getCalendarEventDoc(t, f.isolationFixture, events[0].ID, http.StatusOK)
		return evDoc.LinkedEmail != nil && evDoc.LinkedEmail.Status == calendar.LinkedEmailStatusLive
	}, "sent invitation email synced into local Mail DB")
	imipInv, err := calendar.ParseInvitation([]byte(calPart))
	if err != nil {
		t.Fatalf("ParseInvitation: %v", err)
	}
	evPayload, err := calendar.Inspect(evDoc.ICalendar)
	if err != nil {
		t.Fatalf("Inspect event: %v", err)
	}
	if evPayload.UID != imipInv.UID || evPayload.Organizer != "alice@example.test" || evDoc.ConferenceURL != "https://meet.example.test/q1-plan" {
		t.Fatalf("calendar event mismatch: uid=%q (want %q), org=%q, conf=%q", evPayload.UID, imipInv.UID, evPayload.Organizer, evDoc.ConferenceURL)
	}
	if !strings.Contains(evDoc.ICalendar, "SEQUENCE:0") {
		t.Fatalf("stored event missing SEQUENCE:0:\n%s", evDoc.ICalendar)
	}
	if strings.Contains(evDoc.ICalendar, "hidden@example.org") || strings.Contains(evDoc.ICalendar, "Best,") {
		t.Fatalf("stored event leaked Bcc or signature:\n%s", evDoc.ICalendar)
	}
	if evDoc.LinkedEmail == nil || evDoc.LinkedEmail.Status != calendar.LinkedEmailStatusLive ||
		evDoc.LinkedEmail.MessageIDHeader == nil || *evDoc.LinkedEmail.MessageIDHeader != sentOutbox.MessageID {
		t.Fatalf("linked_email = %+v, want live link for Message-ID %q", evDoc.LinkedEmail, sentOutbox.MessageID)
	}

	// Bcc recipient trying to RSVP is treated as uninvited (cannot apply).
	bccReply := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nMETHOD:REPLY\r\nBEGIN:VEVENT\r\nUID:" + imipInv.UID +
		"\r\nDTSTAMP:20301201T090000Z\r\nSEQUENCE:0\r\nDTSTART:20261220T140000Z\r\nORGANIZER:mailto:alice@example.test\r\n" +
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:hidden@example.org\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	bccMsgID := f.deliverInvitation(t, "Hidden <hidden@example.org>", "Accepted: Q1 Planning", "bcc-reply@example.org", "REPLY", bccReply)
	if v := getMailInvitation(t, f.isolationFixture, bccMsgID); v.CanApply {
		t.Fatalf("Bcc recipient RSVP should not be applicable: %+v", v)
	}

	// Calendar-originated invites also emit the consistent text/calendar + invite.ics MIME shape.
	idResp, idBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/identities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, idResp, idBody, http.StatusOK, "")
	identities := decodeIsolation[struct {
		Items []mail.MailIdentityResource `json:"items"`
	}](t, idBody).Items
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, identities[0].ID), map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Calendar Originated",
		"start":       "2026-12-21T10:00:00",
		"end":         "2026-12-21T11:00:00",
		"timezone":    "UTC",
		"attendees":   []string{"bob@example.org"},
	}, f.aliceCookie, f.headers("Idempotency-Key", "22222222-3333-4444-8555-666666666666"))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	waitSends(t, f.stream, 1)
	calSent := f.fake.SMTPMessages()[1]
	calTree, calLeaves := collectMIMELeaves(t, calSent.Data)
	wantCalTree := "multipart/mixed(multipart/alternative(text/plain,text/html,text/calendar),application/ics)"
	if calTree != wantCalTree {
		t.Fatalf("Calendar-originated MIME = %s, want %s", calTree, wantCalTree)
	}
	var hasICS bool
	for _, l := range calLeaves {
		if l.contentType == "application/ics" && l.filename == "invite.ics" {
			hasICS = true
		}
	}
	if !hasICS {
		t.Fatalf("Calendar-originated invite missing companion invite.ics: %+v", calLeaves)
	}
}

// TestCalendarInvitationsMailFirstUndoAndScheduleHTTP verifies Undo Send and
// Schedule Send cancel leave zero orphan Calendar events, while scheduled
// delivery creates the event with the exact canonical UID.
func TestCalendarInvitationsMailFirstUndoAndScheduleHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)
	f.setUndoDelay(t, 30)

	// 1. Undo Send restores full calendar_invite and creates zero Calendar events.
	draft := f.createDraft(t, map[string]any{
		"to":      []map[string]string{{"address": "bob@example.org"}},
		"subject": "Undoable Invite",
		"calendar_invite": map[string]any{
			"calendar_id":    cal.ID,
			"start":          "2026-12-22T15:00:00",
			"end":            "2026-12-22T16:00:00",
			"timezone":       "UTC",
			"location":       "Cafe",
			"conference_url": "https://meet.example.test/undo",
		},
	})
	outbox := f.send(t, draft.ID, "", http.StatusAccepted, "")
	if len(listCalendarEventsHTTP(t, f.isolationFixture)) != 0 {
		t.Fatal("Calendar event was created before SMTP delivery during Undo delay")
	}
	restored := f.undo(t, outbox.ID, http.StatusOK, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "cancelled")
	if restored.CalendarInvite == nil || restored.CalendarInvite.Location != "Cafe" ||
		restored.CalendarInvite.ConferenceURL != "https://meet.example.test/undo" {
		t.Fatalf("UndoSend did not restore calendar_invite: %+v", restored.CalendarInvite)
	}
	if len(listCalendarEventsHTTP(t, f.isolationFixture)) != 0 || len(f.fake.SMTPMessages()) != 0 {
		t.Fatal("UndoSend left orphan Calendar event or sent email")
	}

	// 2. Schedule Send cancel (discard) leaves zero orphan Calendar events.
	deliverAt := f.ti.Clock.Now().UTC().Add(2 * time.Hour)
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+restored.ID+"/send", map[string]any{
		"deliver_at": deliverAt.Format(time.RFC3339),
	}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusAccepted, "")
	schedOutbox := decodeIsolation[mail.MailOutboxResource](t, raw)
	if !schedOutbox.Scheduled || schedOutbox.CalendarEventState != mail.CalendarEventStatePending {
		t.Fatalf("scheduled outbox = %+v", schedOutbox)
	}
	f.discardOutbox(t, schedOutbox.ID, http.StatusNoContent, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "cancelled")
	if len(listCalendarEventsHTTP(t, f.isolationFixture)) != 0 {
		t.Fatal("cancelled scheduled invite left an orphan Calendar event")
	}

	// 3. Schedule Send delivery creates the local Calendar event once deliver_at arrives.
	draft2 := f.createDraft(t, map[string]any{
		"to":      []map[string]string{{"address": "bob@example.org"}},
		"subject": "Scheduled Invite",
		"calendar_invite": map[string]any{
			"calendar_id": cal.ID,
			"start":       "2026-12-23T15:00:00",
			"end":         "2026-12-23T16:00:00",
			"timezone":    "UTC",
		},
	})
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+draft2.ID+"/send", map[string]any{
		"deliver_at": deliverAt.Format(time.RFC3339),
	}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusAccepted, "")
	sched2 := decodeIsolation[mail.MailOutboxResource](t, raw)
	if len(listCalendarEventsHTTP(t, f.isolationFixture)) != 0 {
		t.Fatal("scheduled invite created event prematurely")
	}
	f.ti.Clock.Advance(3 * time.Hour)
	waitSendAndFollowupSync(t, f.stream)

	done2 := f.outbox(t, sched2.ID)
	if done2.Status != mail.OutboxSent || done2.CalendarEventState != mail.CalendarEventStateCreated {
		t.Fatalf("delivered scheduled outbox = %+v", done2)
	}
	events := listCalendarEventsHTTP(t, f.isolationFixture)
	if len(events) != 1 {
		t.Fatalf("expected 1 calendar event after scheduled delivery, got %d", len(events))
	}
	smtpMsgs := f.fake.SMTPMessages()
	if len(smtpMsgs) != 1 {
		t.Fatalf("expected 1 SMTP message, got %d", len(smtpMsgs))
	}
	sentPart, _ := sentCalendarPart(t, smtpMsgs[0].Data)
	sentUID := uidLine.FindStringSubmatch(sentPart)
	evDoc := getCalendarEventDoc(t, f.isolationFixture, events[0].ID, http.StatusOK)
	evPayload, err := calendar.Inspect(evDoc.ICalendar)
	if err != nil {
		t.Fatal(err)
	}
	if sentUID == nil || evPayload.UID != sentUID[1] {
		t.Fatalf("scheduled invite UID mismatch: event=%q smtp=%v", evPayload.UID, sentUID)
	}
}

// TestCalendarInvitationsMailFirstFallbackAndSkippedHTTP verifies fallback to
// the default/first local writable Calendar if the target Calendar is deleted
// before dispatch, and calendar_event_state="skipped" if none remain.
func TestCalendarInvitationsMailFirstFallbackAndSkippedHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	targetCal := createCalendarHTTP(t, f.isolationFixture)
	defaultCal := createCalendarHTTP(t, f.isolationFixture)

	// Set calendar_default_id = defaultCal.ID and hold sends behind Undo delay.
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	prefs := decodeIsolation[settings.Preferences](t, raw)
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"calendar_default_id":    defaultCal.ID,
		"mail_undo_send_seconds": 30,
	}, f.aliceCookie, f.headers("If-Match", prefs.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	// 1. Queue targeting targetCal, delete targetCal before dispatch -> falls back to defaultCal.
	draft1 := f.createDraft(t, map[string]any{
		"to":      []map[string]string{{"address": "bob@example.org"}},
		"subject": "Fallback Invite",
		"calendar_invite": map[string]any{
			"calendar_id": targetCal.ID,
			"start":       "2026-12-24T10:00:00",
			"end":         "2026-12-24T11:00:00",
			"timezone":    "UTC",
		},
	})
	o1 := f.send(t, draft1.ID, "", http.StatusAccepted, "")
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM calendars WHERE id = ?`, targetCal.ID); err != nil {
		t.Fatalf("delete target calendar: %v", err)
	}
	f.sendNow(t, o1.ID, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)

	got1 := f.outbox(t, o1.ID)
	if got1.Status != mail.OutboxSent || got1.CalendarEventState != mail.CalendarEventStateCreated {
		t.Fatalf("fallback outbox = %+v, want sent + created", got1)
	}
	events := listCalendarEventsHTTP(t, f.isolationFixture)
	if len(events) != 1 || events[0].CalendarID != defaultCal.ID {
		t.Fatalf("fallback created event on %+v, want %s", events, defaultCal.ID)
	}

	// 2. Queue targeting defaultCal, mark every remaining calendar in Alice's Workspace
	// read-only before dispatch -> email sends, calendar_event_state="skipped".
	draft2 := f.createDraft(t, map[string]any{
		"to":      []map[string]string{{"address": "bob@example.org"}},
		"subject": "Skipped Invite",
		"calendar_invite": map[string]any{
			"calendar_id": defaultCal.ID,
			"start":       "2026-12-25T10:00:00",
			"end":         "2026-12-25T11:00:00",
			"timezone":    "UTC",
		},
	})
	o2 := f.send(t, draft2.ID, "", http.StatusAccepted, "")
	wsID, _ := lookupWorkspaceForMailAccount(t, f.isolationFixture, f.account.ID)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE calendars SET read_only = 1 WHERE workspace_id = ?`, wsID); err != nil {
		t.Fatalf("make calendars read-only: %v", err)
	}
	f.sendNow(t, o2.ID, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)

	got2 := f.outbox(t, o2.ID)
	if got2.Status != mail.OutboxSent || got2.CalendarEventState != mail.CalendarEventStateSkipped {
		t.Fatalf("skipped outbox = %+v, want sent + skipped", got2)
	}
	if len(listCalendarEventsHTTP(t, f.isolationFixture)) != 1 {
		t.Fatalf("expected still 1 calendar event after skipped invite")
	}
}

// TestCalendarInvitationsCounterSingleOccurrenceRoundTripHTTP exercises
// single-occurrence counter-proposals on both attendee and organizer sides:
//   - Attendee proposes a new time for one occurrence of a recurring invite
//     from Mail and Calendar (materializing a local RECURRENCE-ID override with
//     PARTSTAT=TENTATIVE at the original time and queuing METHOD:COUNTER with
//     RECURRENCE-ID).
//   - Organizer receives a single-occurrence METHOD:COUNTER, accepts it
//     (materializing the RECURRENCE-ID override at the proposed time, bumping
//     SEQUENCE, setting proposer ACCEPTED and other attendees NEEDS-ACTION on
//     that override only while keeping master statuses intact, and sending an
//     updated series METHOD:REQUEST carrying the override), and declines
//     another single-occurrence counter (queuing METHOD:DECLINECOUNTER with
//     RECURRENCE-ID).
func TestCalendarInvitationsCounterSingleOccurrenceRoundTripHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)

	// --- Part 1: Attendee sends single-occurrence counter from Mail and Calendar ---
	recurringInviteICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:occ-counter-attendee@example.com",
		"DTSTAMP:20261201T090000Z",
		"SEQUENCE:0",
		"DTSTART:20261207T160000Z",
		"DTEND:20261207T163000Z",
		"RRULE:FREQ=WEEKLY;COUNT=3",
		"SUMMARY:Weekly check-in",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	attMsgID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Weekly check-in", "occ-counter-att-req@example.com", "REQUEST", recurringInviteICS)

	beforeAtt := len(f.fake.SMTPMessages())
	attCounterView := postMailInvitation(t, f.isolationFixture, mailInvitationPath(attMsgID)+"/counter", map[string]any{
		"start":         "2026-12-14T18:00:00Z",
		"end":           "2026-12-14T18:30:00Z",
		"status":        "tentative",
		"comment":       "Can we shift Dec 14 by 2 hours?",
		"calendar_id":   cal.ID,
		"recurrence_id": "2026-12-14T16:00:00Z",
	}, http.StatusOK, "")
	if attCounterView == nil || attCounterView.Saved == nil {
		t.Fatalf("attendee occurrence counter view = %+v", attCounterView)
	}
	waitSendAndFollowupSync(t, f.stream)

	// Master stays needs_action; Dec 14 occurrence is tentative at original time.
	masterDoc := getCalendarEventDoc(t, f.isolationFixture, attCounterView.Saved.EventID, http.StatusOK)
	if masterDoc.Participation != "needs_action" {
		t.Fatalf("master participation = %q, want needs_action", masterDoc.Participation)
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+masterDoc.ID+"?recurrence_id=2026-12-14T16:00:00Z", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	occDoc := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if occDoc.Participation != "tentative" || !occDoc.CanCounter {
		t.Fatalf("Dec 14 occurrence doc = %+v, want tentative + can_counter", occDoc)
	}

	attSent := f.fake.SMTPMessages()[beforeAtt:]
	_, attCounterPart := sentTo(t, attSent, "COUNTER", "ada@example.com")
	parsedAttCounter, err := calendar.ParseInvitation([]byte(attCounterPart))
	if err != nil {
		t.Fatalf("ParseInvitation(att occ COUNTER): %v", err)
	}
	if parsedAttCounter.RecurrenceID != "2026-12-14T16:00:00Z" ||
		parsedAttCounter.Event.Start != "2026-12-14T18:00:00Z" ||
		parsedAttCounter.Event.End != "2026-12-14T18:30:00Z" {
		t.Fatalf("sent occ COUNTER = %+v", parsedAttCounter)
	}

	// Also counter Dec 21 directly from Calendar endpoint with If-Match.
	calHeaders := sameOriginHeaders(f.ti)
	calHeaders["If-Match"] = masterDoc.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+masterDoc.ID+"/counter", map[string]any{
		"start":         "2026-12-21T19:00:00Z",
		"end":           "2026-12-21T19:30:00Z",
		"status":        "declined",
		"recurrence_id": "2026-12-21T16:00:00Z",
	}, f.aliceCookie, calHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	dec21Doc := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if dec21Doc.Participation != "declined" {
		t.Fatalf("Dec 21 participation = %q, want declined", dec21Doc.Participation)
	}
	waitSendAndFollowupSync(t, f.stream)

	// --- Part 2: Organizer receives, accepts & declines single-occurrence counters ---
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/identities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceIdentityID := decodeIsolation[struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
	}](t, body).Items[0].ID

	resp, body = doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, aliceIdentityID), map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Team standup",
		"start":       "2026-12-07T16:00:00",
		"end":         "2026-12-07T16:30:00",
		"timezone":    "UTC",
		"recurrence":  map[string]any{"frequency": "weekly", "count": 3},
		"attendees":   []string{"bob@example.org", "carol@example.org"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	orgSeries := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	waitSendAndFollowupSync(t, f.stream)

	orgPayload, err := calendar.Inspect(orgSeries.ICalendar)
	if err != nil {
		t.Fatal(err)
	}

	// Carol accepts the whole series first.
	carolSeriesReply := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REPLY",
		"BEGIN:VEVENT",
		"UID:" + orgPayload.UID,
		"DTSTAMP:20261202T100000Z",
		"SEQUENCE:0",
		"DTSTART:20261207T160000Z",
		"DTEND:20261207T163000Z",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;CN=Carol;PARTSTAT=ACCEPTED:mailto:carol@example.org",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	carolReplyID := f.deliverInvitation(t, "Carol <carol@example.org>", "Accepted: Team standup", "carol-series-reply@example.org", "REPLY", carolSeriesReply)
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(carolReplyID)+"/apply", nil, http.StatusOK, "")

	// Bob sends a single-occurrence counter for Dec 14 proposing 17:00..17:30 UTC.
	bobOccCounterICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:COUNTER",
		"BEGIN:VEVENT",
		"UID:" + orgPayload.UID,
		"DTSTAMP:20261202T120000Z",
		"SEQUENCE:0",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTART:20261214T170000Z",
		"DTEND:20261214T173000Z",
		"SUMMARY:Team standup",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;CN=Bob;PARTSTAT=TENTATIVE:mailto:bob@example.org",
		"COMMENT:Doctor appointment at 4pm on Dec 14.",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	bobOccMsg := f.deliverInvitation(t, "Bob <bob@example.org>", "New time proposed: Team standup Dec 14", "bob-occ-counter-1@example.org", "COUNTER", bobOccCounterICS)

	bobOccView := getMailInvitation(t, f.isolationFixture, bobOccMsg)
	if bobOccView == nil ||
		bobOccView.Method != calendar.MethodCounter ||
		!bobOccView.Occurrence ||
		bobOccView.RecurrenceID != "2026-12-14T16:00:00Z" ||
		bobOccView.Start != "2026-12-14T16:00:00Z" ||
		bobOccView.ProposedStart != "2026-12-14T17:00:00Z" ||
		!bobOccView.CanAcceptCounter || !bobOccView.CanDeclineCounter {
		t.Fatalf("bob occ counter view = %+v", bobOccView)
	}

	// Organizer accepts Bob's single-occurrence counter.
	beforeAccept := len(f.fake.SMTPMessages())
	acceptedOcc := postMailInvitation(t, f.isolationFixture, mailInvitationPath(bobOccMsg)+"/counter/accept", nil, http.StatusOK, "")
	if acceptedOcc == nil || acceptedOcc.CounterDecision != "accepted" {
		t.Fatalf("accepted occ view = %+v", acceptedOcc)
	}
	waitSendAndFollowupSync(t, f.stream)

	// Master keeps Carol ACCEPTED; Dec 14 override has Bob ACCEPTED and Carol NEEDS-ACTION.
	seriesMasterAfter := getCalendarEventDoc(t, f.isolationFixture, orgSeries.ID, http.StatusOK)
	masterStatuses := map[string]string{}
	for _, a := range seriesMasterAfter.AttendeeStatuses {
		masterStatuses[a.Email] = a.Status
	}
	if masterStatuses["carol@example.org"] != "accepted" {
		t.Fatalf("series master lost Carol accepted: %+v", masterStatuses)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+orgSeries.ID+"?recurrence_id=2026-12-14T16:00:00Z", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	dec14OrgDoc := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	dec14Statuses := map[string]string{}
	for _, a := range dec14OrgDoc.AttendeeStatuses {
		dec14Statuses[a.Email] = a.Status
	}
	if dec14Statuses["bob@example.org"] != "accepted" || dec14Statuses["carol@example.org"] != "needs_action" {
		t.Fatalf("Dec 14 override statuses = %+v, want bob=accepted carol=needs_action", dec14Statuses)
	}

	// Updated series METHOD:REQUEST sent to Bob & Carol carries the RECURRENCE-ID override and bumped SEQUENCE.
	acceptSent := f.fake.SMTPMessages()[beforeAccept:]
	_, updatedSeriesPart := sentTo(t, acceptSent, "REQUEST", "bob@example.org", "carol@example.org")
	if !strings.Contains(updatedSeriesPart, "RECURRENCE-ID:20261214T160000Z") ||
		!strings.Contains(updatedSeriesPart, "DTSTART:20261214T170000Z") ||
		!strings.Contains(updatedSeriesPart, "SEQUENCE:1") {
		t.Fatalf("updated series REQUEST missing override or bumped SEQUENCE:\n%s", updatedSeriesPart)
	}

	// Organizer declines Bob's counter for Dec 21.
	bobDec21ICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:COUNTER",
		"BEGIN:VEVENT",
		"UID:" + orgPayload.UID,
		"DTSTAMP:20261202T140000Z",
		"SEQUENCE:1",
		"RECURRENCE-ID:20261221T160000Z",
		"DTSTART:20261221T180000Z",
		"DTEND:20261221T183000Z",
		"SUMMARY:Team standup",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;CN=Bob;PARTSTAT=DECLINED:mailto:bob@example.org",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	bobDec21Msg := f.deliverInvitation(t, "Bob <bob@example.org>", "New time proposed: Dec 21", "bob-occ-counter-2@example.org", "COUNTER", bobDec21ICS)

	beforeDec21Decline := len(f.fake.SMTPMessages())
	declinedDec21 := postMailInvitation(t, f.isolationFixture, mailInvitationPath(bobDec21Msg)+"/counter/decline", map[string]any{
		"comment": "Holiday week, keeping Dec 21 at 4pm.",
	}, http.StatusOK, "")
	if declinedDec21 == nil || declinedDec21.CounterDecision != "declined" {
		t.Fatalf("declined Dec 21 view = %+v", declinedDec21)
	}
	waitSendAndFollowupSync(t, f.stream)

	dec21Sent := f.fake.SMTPMessages()[beforeDec21Decline:]
	_, dec21Part := sentTo(t, dec21Sent, "DECLINECOUNTER", "bob@example.org")
	parsedDec21, err := calendar.ParseInvitation([]byte(dec21Part))
	if err != nil {
		t.Fatalf("ParseInvitation(occ DECLINECOUNTER): %v", err)
	}
	if parsedDec21.RecurrenceID != "2026-12-21T16:00:00Z" || parsedDec21.Comment != "Holiday week, keeping Dec 21 at 4pm." {
		t.Fatalf("sent occ DECLINECOUNTER = %+v", parsedDec21)
	}
}

// TestCalendarInvitationsAutoApplyRepliesAndSynced verifies that verified guest
// replies (including single-occurrence replies) and headers-only arrivals
// outside the local-copy prefetch window auto-apply to local organizer events,
// while synced external calendars are never mutated.
func TestCalendarInvitationsAutoApplyRepliesAndSynced(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	f := newComposeFixtureWith(t, fakemail.Options{DisableIdle: true}, nil, testutil.WithStartTime(now))
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+f.account.ID,
		map[string]any{"local_copy_window": mail.LocalCopyWindow30Days}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	f.stream.collectUntilJob(t, mail.KindSyncAccount, "succeeded")
	if err := f.box.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")

	cal := createCalendarHTTP(t, f.isolationFixture)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/identities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	identID := decodeIsolation[struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
	}](t, body).Items[0].ID
	setAutoApplyPreferenceHTTP(t, f.isolationFixture, true)

	// Organizer creates a recurring local event inviting Bob.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, identID), map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Weekly sync",
		"start":       "2026-12-07T16:00:00",
		"end":         "2026-12-07T16:30:00",
		"timezone":    "UTC",
		"recurrence":  map[string]any{"frequency": "weekly", "interval": 1, "count": 4},
		"attendees":   []string{"bob@example.org"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	orgSeries := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	waitSendAndFollowupSync(t, f.stream)

	orgPayload, err := calendar.Inspect(orgSeries.ICalendar)
	if err != nil {
		t.Fatalf("Inspect(orgSeries): %v", err)
	}

	// 1. Headers-only arrival outside the 30-day local-copy window: sync stores
	//    headers only (body_fetched=0), and the background job fetches the body
	//    on demand via MessageInvitation and auto-applies Bob's series REPLY.
	seriesReplyICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REPLY",
		"BEGIN:VEVENT",
		"UID:" + orgPayload.UID,
		"DTSTAMP:20261202T100000Z",
		"SEQUENCE:0",
		"DTSTART:20261207T160000Z",
		"DTEND:20261207T163000Z",
		"SUMMARY:Weekly sync",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;CN=Bob;PARTSTAT=ACCEPTED:mailto:bob@example.org",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	outsideWindow := now.AddDate(0, 0, -40)
	if _, err := f.box.Deliver("INBOX", invitationMessageWithHeaders(
		"Bob <bob@example.org>", "Accepted: Weekly sync", "bob-series-reply-auto@example.org", "REPLY", seriesReplyICS,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.org",
	), fakemail.WithInternalDate(outsideWindow)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitAutoApply(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID)

	seriesAfter := getCalendarEventDoc(t, f.isolationFixture, orgSeries.ID, http.StatusOK)
	masterStatuses := map[string]string{}
	for _, a := range seriesAfter.AttendeeStatuses {
		masterStatuses[a.Email] = a.Status
	}
	if masterStatuses["bob@example.org"] != "accepted" {
		t.Fatalf("series master after auto-reply = %+v, want bob=accepted", masterStatuses)
	}
	seriesReplyMsgID := findMessageInFolderBySubject(t, f.isolationFixture, f.account.ID, "INBOX", "Accepted: Weekly sync")
	if v := getMailInvitation(t, f.isolationFixture, seriesReplyMsgID); v == nil || !v.AutoApplied || v.CanApply {
		t.Fatalf("series reply view = %+v, want auto_applied=true can_apply=false", v)
	}

	// 2. Single-occurrence REPLY from Bob auto-applies only to Dec 14 occurrence.
	occReplyICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REPLY",
		"BEGIN:VEVENT",
		"UID:" + orgPayload.UID,
		"DTSTAMP:20261202T120000Z",
		"SEQUENCE:0",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTART:20261214T160000Z",
		"DTEND:20261214T163000Z",
		"SUMMARY:Weekly sync",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;CN=Bob;PARTSTAT=DECLINED:mailto:bob@example.org",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	if _, err := f.box.Deliver("INBOX", invitationMessageWithHeaders(
		"Bob <bob@example.org>", "Declined: Weekly sync (Dec 14)", "bob-occ-reply-auto@example.org", "REPLY", occReplyICS,
		"Authentication-Results: mx.example.test; dmarc=none; dkim=pass header.d=mail.example.org",
	), fakemail.WithInternalDate(now)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitAutoApply(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID)

	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+orgSeries.ID+"?recurrence_id=2026-12-14T16:00:00Z", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	dec14Doc := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	dec14Statuses := map[string]string{}
	for _, a := range dec14Doc.AttendeeStatuses {
		dec14Statuses[a.Email] = a.Status
	}
	if dec14Statuses["bob@example.org"] != "declined" {
		t.Fatalf("Dec 14 occurrence after auto-reply = %+v, want bob=declined", dec14Statuses)
	}
	occReplyMsgID := findMessageInFolderBySubject(t, f.isolationFixture, f.account.ID, "INBOX", "Declined: Weekly sync (Dec 14)")
	if v := getMailInvitation(t, f.isolationFixture, occReplyMsgID); v == nil || !v.AutoApplied || v.CanApply {
		t.Fatalf("single-occurrence reply view = %+v, want auto_applied=true can_apply=false", v)
	}

	// Move-proof check for reply in Archive.
	if _, err := f.box.Deliver("Archive", invitationMessageWithHeaders(
		"Bob <bob@example.org>", "Declined: Weekly sync (Dec 14) archived", "bob-occ-reply-auto@example.org", "REPLY", occReplyICS,
		"Authentication-Results: mx.example.test; dmarc=none; dkim=pass header.d=mail.example.org",
	), fakemail.WithInternalDate(now.Add(time.Minute))); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	archivedReplyID := findMessageInFolderBySubject(t, f.isolationFixture, f.account.ID, "Archive", "Declined: Weekly sync (Dec 14) archived")
	if v := getMailInvitation(t, f.isolationFixture, archivedReplyID); v == nil || !v.AutoApplied {
		t.Fatalf("archived reply lost auto_applied: %+v", v)
	}

	// 3. Synced external calendar events are never mutated by auto-apply.
	davFix := newDAVConnectFixture(t)
	tw := connectTwoWay(t, davFix)
	setAutoApplyPreferenceHTTP(t, davFix.isolationFixture, true)

	syncedReq0 := strings.NewReplacer(
		"UID:design-review-1@example.com\r\n",
		"UID:synced-no-auto@example.com\r\nATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@provider.test\r\n",
		":20261203T", ":20270315T",
	).Replace(imipFixture(t, "request-timezone.ics"))
	davFix.provider.put("home", "synced-no-auto.ics", strings.Replace(syncedReq0, "METHOD:REQUEST\r\n", "", 1))
	davFix.syncNow(t, "succeeded")

	syncedReq1 := strings.NewReplacer(
		"UID:design-review-1@example.com", "UID:synced-no-auto@example.com",
		":20261203T", ":20270315T",
	).Replace(imipFixture(t, "request-update.ics"))
	parsedSyncedReq1, err := calendar.ParseInvitation([]byte(syncedReq1))
	if err != nil {
		t.Fatalf("ParseInvitation(syncedReq1): %v", err)
	}
	applied, err := davFix.ti.Instance.Calendar().AutoApplyEmailInvitation(t.Context(), davFix.alice.WorkspaceID, calendar.EmailInvitationMessage{
		AccountID: "mac_test", AccountEmail: "alice@provider.test", AccountCanSend: true,
		From: "ada@example.com", MessageIDHeader: "synced-update@example.com",
	}, parsedSyncedReq1)
	if err != nil || applied {
		t.Fatalf("AutoApplyEmailInvitation on synced calendar = (%v, %v), want (false, nil)", applied, err)
	}
	if obj, ok := davFix.provider.object("home", "synced-no-auto.ics"); !ok || !strings.Contains(obj.data, "SEQUENCE:0") || strings.Contains(obj.data, "SEQUENCE:1") {
		t.Fatalf("synced external calendar event was mutated (ok=%v):\n%s", ok, obj.data)
	}
	_ = tw
}

func TestCalendarEventResponseIdempotencyHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)

	inviteID := f.deliverInvitation(
		t,
		"Ada Organizer <ada@example.com>",
		"Invitation: Calendar response idempotency",
		"cal-resp-idem-1@example.com",
		"REQUEST",
		imipFixture(t, "request-timezone.ics"),
	)
	// First save the emailed invitation onto the local Calendar by answering tentative via Mail.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailInvitationPath(inviteID)+"/response", map[string]any{
		"status":      "tentative",
		"calendar_id": cal.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	saved := decodeIsolation[struct {
		Invitation *httpapi.MailInvitation `json:"invitation"`
	}](t, body).Invitation
	if saved == nil || saved.Saved == nil || saved.Saved.EventID == "" {
		t.Fatalf("expected saved invitation event, got %+v", saved)
	}
	waitSendAndFollowupSync(t, f.stream)
	eventID := saved.Saved.EventID
	respPath := calendarEventsPath + "/" + eventID + "/response"

	getEvent := func() httpapi.CalendarEventDocument {
		t.Helper()
		r, b := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+eventID, nil, f.aliceCookie, nil)
		assertAccountStatus(t, r, b, http.StatusOK, "")
		return decodeIsolation[httpapi.CalendarEventDocument](t, b)
	}
	initialEvent := getEvent()
	initialETag := initialEvent.ETag
	if initialETag == "" {
		t.Fatal("expected initial event ETag")
	}

	const key1 = "3f2504e0-4f89-41d3-9a0c-0305e82c4401"
	const key2 = "6ba7b810-9dad-41d1-80b4-00c04fd44408"
	acceptBody := map[string]any{"status": "accepted"}
	declineBody := map[string]any{"status": "declined"}
	tentativeBody := map[string]any{"status": "tentative"}

	postResp := func(payload any, ifMatch, key string, wantStatus int, wantCode string) (*http.Response, *httpapi.CalendarEventDocument) {
		t.Helper()
		headers := sameOriginHeaders(f.ti)
		if ifMatch != "" {
			headers["If-Match"] = ifMatch
		}
		if key != "" {
			headers["Idempotency-Key"] = key
		}
		r, b := doJSONReq(t, f.ti, http.MethodPost, respPath, payload, f.aliceCookie, headers)
		assertAccountStatus(t, r, b, wantStatus, wantCode)
		if wantStatus != http.StatusOK {
			return r, nil
		}
		doc := decodeIsolation[httpapi.CalendarEventDocument](t, b)
		return r, &doc
	}

	// 1. Malformed Idempotency-Key is rejected before modifying anything.
	postResp(acceptBody, initialETag, "not-a-uuid", http.StatusUnprocessableEntity, "invalid_idempotency_key")
	if got := countOutbox(t, f.isolationFixture); got != 1 {
		t.Fatalf("outbox count after invalid key = %d, want 1", got)
	}

	// 2. Duplicate Idempotency-Key headers are rejected with 422 invalid_idempotency_key.
	rawAccept, err := json.Marshal(acceptBody)
	if err != nil {
		t.Fatal(err)
	}
	dupReq, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.ti.URL+respPath, bytes.NewReader(rawAccept))
	if err != nil {
		t.Fatal(err)
	}
	dupReq.AddCookie(f.aliceCookie)
	for k, v := range sameOriginHeaders(f.ti) {
		dupReq.Header.Set(k, v)
	}
	dupReq.Header.Set("Content-Type", "application/json")
	dupReq.Header.Set("If-Match", initialETag)
	dupReq.Header.Add("Idempotency-Key", key1)
	dupReq.Header.Add("Idempotency-Key", key1)
	dupResp, err := f.ti.Client.Do(dupReq)
	if err != nil {
		t.Fatal(err)
	}
	var dupBuf bytes.Buffer
	_, _ = dupBuf.ReadFrom(dupResp.Body)
	_ = dupResp.Body.Close()
	assertAccountStatus(t, dupResp, dupBuf.Bytes(), http.StatusUnprocessableEntity, "invalid_idempotency_key")
	if got := countOutbox(t, f.isolationFixture); got != 1 {
		t.Fatalf("outbox count after duplicate header = %d, want 1", got)
	}

	// 3. First response with key1 + initialETag updates participation, bumps ETag, and sends one organizer email.
	firstHTTP, firstDoc := postResp(acceptBody, initialETag, key1, http.StatusOK, "")
	if firstDoc.Participation != "accepted" || firstDoc.ETag == "" || firstDoc.ETag == initialETag {
		t.Fatalf("first response = %+v (initial ETag %q)", firstDoc, initialETag)
	}
	if firstHTTP.Header.Get("ETag") != firstDoc.ETag {
		t.Fatalf("first ETag header = %q, want %q", firstHTTP.Header.Get("ETag"), firstDoc.ETag)
	}
	waitSendAndFollowupSync(t, f.stream)
	if got := countOutbox(t, f.isolationFixture); got != 2 {
		t.Fatalf("outbox count after first response = %d, want 2", got)
	}
	if got := len(f.fake.SMTPMessages()); got != 2 {
		t.Fatalf("SMTP count after first response = %d, want 2", got)
	}

	// 4. Retrying with the SAME key1 and the STALE initialETag (after version bumped!)
	// MUST replay the saved 200 (not 412!) with identical ETag/body and zero second organizer email.
	f.ti.Clock.Advance(1 * time.Hour)
	replayHTTP, replayDoc := postResp(acceptBody, initialETag, key1, http.StatusOK, "")
	if replayDoc.Participation != firstDoc.Participation || replayDoc.ETag != firstDoc.ETag || replayDoc.ID != firstDoc.ID {
		t.Fatalf("replayed doc = %+v, want %+v", replayDoc, firstDoc)
	}
	if replayHTTP.Header.Get("ETag") != firstDoc.ETag {
		t.Fatalf("replayed ETag header = %q, want %q", replayHTTP.Header.Get("ETag"), firstDoc.ETag)
	}
	if got := countOutbox(t, f.isolationFixture); got != 2 {
		t.Fatalf("outbox count after stale-ETag replay = %d, want 2", got)
	}
	if got := len(f.fake.SMTPMessages()); got != 2 {
		t.Fatalf("SMTP count after stale-ETag replay = %d, want 2", got)
	}

	// 5. Reusing key1 with a mismatched payload returns 422 idempotency_key_reused (even with stale If-Match).
	postResp(declineBody, initialETag, key1, http.StatusUnprocessableEntity, "idempotency_key_reused")
	if got := countOutbox(t, f.isolationFixture); got != 2 {
		t.Fatalf("outbox count after mismatched payload = %d, want 2", got)
	}

	// 6. Answering with a fresh key2 + current ETag updates the event and sends one new email.
	_, declinedDoc := postResp(declineBody, firstDoc.ETag, key2, http.StatusOK, "")
	if declinedDoc.Participation != "declined" || declinedDoc.ETag == firstDoc.ETag {
		t.Fatalf("declined doc = %+v", declinedDoc)
	}
	waitSendAndFollowupSync(t, f.stream)
	if got := countOutbox(t, f.isolationFixture); got != 3 {
		t.Fatalf("outbox count after key2 decline = %d, want 3", got)
	}
	if got := len(f.fake.SMTPMessages()); got != 3 {
		t.Fatalf("SMTP count after key2 decline = %d, want 3", got)
	}

	// Stale retry of key1 within 24h still returns key1's saved 200 without reverting live state or emailing.
	f.ti.Clock.Advance(22*time.Hour + 59*time.Minute)
	_, staleReplay := postResp(acceptBody, initialETag, key1, http.StatusOK, "")
	if staleReplay.Participation != "accepted" || staleReplay.ETag != firstDoc.ETag {
		t.Fatalf("stale key1 replay = %+v, want saved accepted/%q", staleReplay, firstDoc.ETag)
	}
	if live := getEvent(); live.Participation != "declined" {
		t.Fatalf("live participation after stale key1 replay = %q, want declined", live.Participation)
	}
	if got := countOutbox(t, f.isolationFixture); got != 3 {
		t.Fatalf("outbox count after stale key1 replay = %d, want 3", got)
	}

	// 7. Past 24h from key1 creation, key1 expires cleanly: stale If-Match now fails with 412,
	// and a current If-Match applies the new response and sends a fresh email.
	f.ti.Clock.Advance(2 * time.Minute)
	postResp(tentativeBody, initialETag, key1, http.StatusPreconditionFailed, "precondition_failed")
	_, afterExpiry := postResp(tentativeBody, declinedDoc.ETag, key1, http.StatusOK, "")
	if afterExpiry.Participation != "tentative" {
		t.Fatalf("post-expiry response = %+v, want tentative", afterExpiry)
	}
	waitSendAndFollowupSync(t, f.stream)
	if got := countOutbox(t, f.isolationFixture); got != 4 {
		t.Fatalf("outbox count after post-expiry response = %d, want 4", got)
	}
	if got := len(f.fake.SMTPMessages()); got != 4 {
		t.Fatalf("SMTP count after post-expiry response = %d, want 4", got)
	}
}

func TestCalendarEventResponseIdempotencyWorkspaceIsolationHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeIsolationFixture(t, nil)
	aliceCal := createCalendarHTTP(t, f.isolationFixture)

	inviteID := f.deliverInvitation(
		t,
		"Ada Organizer <ada@example.com>",
		"Invitation: Calendar response workspace isolation",
		"cal-resp-idem-iso@example.com",
		"REQUEST",
		imipFixture(t, "request-timezone.ics"),
	)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailInvitationPath(inviteID)+"/response", map[string]any{
		"status":      "tentative",
		"calendar_id": aliceCal.ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceEventID := decodeIsolation[struct {
		Invitation *httpapi.MailInvitation `json:"invitation"`
	}](t, body).Invitation.Saved.EventID
	waitSendAndFollowupSync(t, f.stream)

	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+aliceEventID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceETag := decodeIsolation[httpapi.CalendarEventDocument](t, body).ETag

	const sharedKey = "550e8400-e29b-41d4-a716-446655440299"
	aliceRespPath := calendarEventsPath + "/" + aliceEventID + "/response"

	// 1. Alice answers with sharedKey.
	aliceHeaders := sameOriginHeaders(f.ti)
	aliceHeaders["If-Match"] = aliceETag
	aliceHeaders["Idempotency-Key"] = sharedKey
	resp, body = doJSONReq(t, f.ti, http.MethodPost, aliceRespPath, map[string]any{
		"status": "accepted",
	}, f.aliceCookie, aliceHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceAcceptedETag := decodeIsolation[httpapi.CalendarEventDocument](t, body).ETag
	waitSendAndFollowupSync(t, f.stream)

	// 2. Bob in another Workspace cannot replay Alice's cached response using sharedKey
	// against Alice's event (must receive 404 not_found, not Alice's cached body).
	bobHeaders := sameOriginHeaders(f.ti)
	bobHeaders["Idempotency-Key"] = sharedKey
	resp, body = doJSONReq(t, f.ti, http.MethodPost, aliceRespPath, map[string]any{
		"status": "accepted",
	}, f.bobCookie, bobHeaders)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if bytes.Contains(body, []byte(aliceEventID)) || bytes.Contains(body, []byte(aliceCal.ID)) {
		t.Fatalf("cross-Workspace response leaked Alice's event: %s", body)
	}

	// 3. Bob sets up his own Workspace calendar invitation and reuses the EXACT SAME
	// sharedKey UUID without colliding with Alice's idempotency entry.
	bobFakeAcct, err := f.fake.AddAccount("bob@example.test", "secret")
	if err != nil {
		t.Fatalf("add bob fake mail account: %v", err)
	}
	if err := bobFakeAcct.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatalf("create bob Sent: %v", err)
	}
	bobMailAcct := createMailAccountHTTP(t, f.isolationFixture, f.bobCookie, map[string]any{
		"name": "Bob Mail", "email": "bob@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "bob@example.test", "imap_password": "secret",
		"smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "starttls",
	})
	bobStream := openMailSSE(t, f.isolationFixture, f.bobCookie)
	bobICS := strings.ReplaceAll(imipFixture(t, "request-timezone.ics"), "alice@example.test", "bob@example.test")
	bobICS = strings.ReplaceAll(bobICS, "design-review-1@example.com", "bob-design-review-1@example.com")
	if _, err := bobFakeAcct.Deliver("INBOX", invitationMessage("Ada Organizer <ada@example.com>", "Bob Invite", "bob-idem-iso@example.com", "REQUEST", bobICS)); err != nil {
		t.Fatalf("deliver bob invite: %v", err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, bobStream, f.bobCookie, bobMailAcct.ID, "succeeded")
	bobMsgsResp, bobMsgsBody := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"?account_id="+bobMailAcct.ID+"&limit=20", nil, f.bobCookie, nil)
	assertAccountStatus(t, bobMsgsResp, bobMsgsBody, http.StatusOK, "")
	bobMsgs := decodeIsolation[struct {
		Items []mail.MailMessageSummary `json:"items"`
	}](t, bobMsgsBody)
	var bobInviteMsgID string
	for _, m := range bobMsgs.Items {
		if m.Subject == "Bob Invite" {
			bobInviteMsgID = m.ID
			break
		}
	}
	if bobInviteMsgID == "" {
		t.Fatalf("missing Bob Invite message in %+v", bobMsgs.Items)
	}
	bobCalResp, bobCalBody := doJSONReq(t, f.ti, http.MethodPost, calendarsPath, map[string]any{"name": "Bob Personal"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, bobCalResp, bobCalBody, http.StatusCreated, "")
	bobCal := decodeIsolation[httpapi.CalendarResource](t, bobCalBody)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailInvitationPath(bobInviteMsgID)+"/response", map[string]any{
		"status":      "tentative",
		"calendar_id": bobCal.ID,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobEventID := decodeIsolation[struct {
		Invitation *httpapi.MailInvitation `json:"invitation"`
	}](t, body).Invitation.Saved.EventID
	waitSendAndFollowupSync(t, bobStream)

	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+bobEventID, nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobETag := decodeIsolation[httpapi.CalendarEventDocument](t, body).ETag

	bobOwnHeaders := sameOriginHeaders(f.ti)
	bobOwnHeaders["If-Match"] = bobETag
	bobOwnHeaders["Idempotency-Key"] = sharedKey
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+bobEventID+"/response", map[string]any{
		"status": "declined",
	}, f.bobCookie, bobOwnHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobDeclined := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if bobDeclined.Participation != "declined" || bobDeclined.ID != bobEventID {
		t.Fatalf("Bob response with sharedKey = %+v, want declined for %s", bobDeclined, bobEventID)
	}
	waitSendAndFollowupSync(t, bobStream)

	// 4. Concurrent duplicate retries with a fresh key and the SAME If-Match in Alice's
	// Workspace serialize inside the write transaction: all return 200 (zero 412s!)
	// and queue only one organizer email.
	const concurrentKey = "550e8400-e29b-41d4-a716-446655440300"
	const workers = 4
	type workerResult struct {
		status int
		err    error
	}
	results := make(chan workerResult, workers)
	for range workers {
		go func() {
			req, reqErr := http.NewRequestWithContext(t.Context(), http.MethodPost, f.ti.URL+aliceRespPath, strings.NewReader(`{"status":"declined"}`))
			if reqErr != nil {
				results <- workerResult{err: reqErr}
				return
			}
			req.AddCookie(f.aliceCookie)
			for k, v := range sameOriginHeaders(f.ti) {
				req.Header.Set(k, v)
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("If-Match", aliceAcceptedETag)
			req.Header.Set("Idempotency-Key", concurrentKey)
			r, doErr := f.ti.Client.Do(req)
			if doErr != nil {
				results <- workerResult{err: doErr}
				return
			}
			_, _ = io.Copy(io.Discard, r.Body)
			_ = r.Body.Close()
			results <- workerResult{status: r.StatusCode}
		}()
	}
	for range workers {
		res := <-results
		if res.err != nil {
			t.Fatalf("concurrent idempotent calendar response request error: %v", res.err)
		}
		if res.status != http.StatusOK {
			t.Fatalf("concurrent idempotent calendar response status = %d, want 200", res.status)
		}
	}
	waitSendAndFollowupSync(t, f.stream)
	// Alice has 3 total outbox rows (initial tentative + accepted + 1 concurrent declined),
	// and Bob has 2 (initial tentative + declined with sharedKey).
	if got := queryCount(t, f.ti.DB.Reader(), `SELECT COUNT(*) FROM mail_outbox WHERE workspace_id = ?`, f.alice.WorkspaceID); got != 3 {
		t.Fatalf("Alice outbox count after concurrent duplicate responses = %d, want 3", got)
	}
	if got := queryCount(t, f.ti.DB.Reader(), `SELECT COUNT(*) FROM mail_outbox WHERE workspace_id = ?`, f.bob.WorkspaceID); got != 2 {
		t.Fatalf("Bob outbox count = %d, want 2", got)
	}
}

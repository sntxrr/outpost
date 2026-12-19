package app_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	gomail "github.com/emersion/go-message/mail"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func mailInvitationPath(messageID string) string {
	return mailMessagesPath + "/" + messageID + "/invitation"
}

// imipFixture reads one message from the iMIP corpus.
func imipFixture(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile("../calendar/testdata/imip/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return strings.ReplaceAll(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n", "\r\n")
}

// invitationMessage is an email carrying an iMIP calendar part, the way
// calendar apps send one.
func invitationMessage(from, subject, messageID, method, ics string) []byte {
	return []byte(strings.Join([]string{
		"From: " + from,
		"To: Alice <alice@example.test>",
		"Subject: " + subject,
		"Date: Fri, 20 Nov 2026 12:00:00 +0000",
		"Message-ID: <" + messageID + ">",
		"MIME-Version: 1.0",
		`Content-Type: multipart/alternative; boundary="alt"`,
		"",
		"--alt",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"You have been invited.",
		"--alt",
		"Content-Type: text/calendar; charset=utf-8; method=" + method,
		"",
		ics,
		"--alt--",
		"",
	}, "\r\n"))
}

// deliverInvitation puts an invitation in Alice's INBOX on the fake server,
// syncs, and returns the message's ID in Outpost.
func (f composeFixture) deliverInvitation(t *testing.T, from, subject, messageID, method, ics string) string {
	t.Helper()
	if _, err := f.box.Deliver("INBOX", invitationMessage(from, subject, messageID, method, ics)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	inbox := listMailFoldersHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID)["INBOX"]
	page := listMailMessagesHTTP(t, f.isolationFixture, f.aliceCookie, "folder_id="+inbox.ID)
	for _, m := range page.Items {
		if m.Subject == subject {
			return m.ID
		}
	}
	t.Fatalf("%q is not in the Inbox: %+v", subject, page.Items)
	return ""
}

func getMailInvitation(t *testing.T, f isolationFixture, messageID string) *httpapi.MailInvitation {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailInvitationPath(messageID), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[struct {
		Invitation *httpapi.MailInvitation `json:"invitation"`
	}](t, body).Invitation
}

func postMailInvitation(t *testing.T, f isolationFixture, path string, payload any, status int, code string) *httpapi.MailInvitation {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, path, payload, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, status, code)
	if status != http.StatusOK {
		return nil
	}
	return decodeIsolation[struct {
		Invitation *httpapi.MailInvitation `json:"invitation"`
	}](t, body).Invitation
}

func getCalendarEventDoc(t *testing.T, f isolationFixture, eventID string, status int) httpapi.CalendarEventDocument {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+eventID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, status, "")
	if status != http.StatusOK {
		return httpapi.CalendarEventDocument{}
	}
	return decodeIsolation[httpapi.CalendarEventDocument](t, body)
}

// sentCalendarPart returns the decoded text/calendar part of a sent message
// and its Content-Type.
func sentCalendarPart(t *testing.T, raw []byte) (string, string) {
	t.Helper()
	mr, err := gomail.CreateReader(strings.NewReader(string(raw)))
	if err != nil {
		t.Fatal(err)
	}
	for {
		p, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if ct := p.Header.Get("Content-Type"); strings.HasPrefix(ct, "text/calendar") {
			data, err := io.ReadAll(p.Body)
			if err != nil {
				t.Fatal(err)
			}
			return strings.ReplaceAll(string(data), "\r\n ", ""), ct
		}
	}
	t.Fatalf("the sent message has no text/calendar part:\n%s", raw)
	return "", ""
}

func countOutbox(t *testing.T, f isolationFixture) int {
	t.Helper()
	var n int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM mail_outbox`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// waitSendAndFollowupSync waits for both the send job and the Sent-copy sync
// job it enqueues, in either order, so a later deliverInvitation does not
// dedupe onto an already-running sync that started before delivery.
func waitSendAndFollowupSync(t *testing.T, stream *mailSSEStream) {
	t.Helper()
	var sent, synced bool
	for !sent || !synced {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for send/sync (sent=%v synced=%v): %v", sent, synced, t.Context().Err())
		case err := <-stream.errCh:
			t.Fatalf("SSE stream error waiting for send/sync: %v", err)
		case frame, ok := <-stream.events:
			if !ok {
				t.Fatalf("SSE stream closed waiting for send/sync (sent=%v synced=%v)", sent, synced)
			}
			if frame.Event != sse.EventJobUpdated {
				continue
			}
			var ev sse.JobUpdatedEvent
			if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil {
				continue
			}
			switch ev.Status {
			case "succeeded", "failed", "cancelled":
				if ev.Kind != mail.KindSendMessage && ev.Kind != mail.KindSyncAccount {
					continue
				}
				if ev.Status != "succeeded" {
					t.Fatalf("job %s (%s) finished with status %q, want succeeded (err=%s)", ev.JobID, ev.Kind, ev.Status, jobError(ev.LastError))
				}
				if ev.Kind == mail.KindSendMessage {
					sent = true
				} else {
					synced = true
				}
			}
		}
	}
}

// TestMailInvitationRSVPByEmailHTTP answers an emailed invitation that no
// synced Calendar has: the event is saved in the chosen local Calendar and
// the answer goes to the organizer as an iMIP REPLY from the account that
// received it. Later updates and the cancellation apply to the saved copy,
// and only when they come from the organizer and are newer.
func TestMailInvitationRSVPByEmailHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	// An Undo Send delay holds drafts, never iMIP replies.
	f.setUndoDelay(t, 30)
	cal := createCalendarHTTP(t, f.isolationFixture)

	inviteID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Invitation: Design review", "invite-1@example.com", "REQUEST", imipFixture(t, "request-timezone.ics"))
	inv := getMailInvitation(t, f.isolationFixture, inviteID)
	if inv == nil || inv.Method != "request" || inv.Summary != "Design review" || inv.Start != "2026-12-03T17:00:00Z" || inv.End != "2026-12-03T18:00:00Z" ||
		inv.Location != "Room 4" || inv.Organizer.Address != "ada@example.com" || !inv.Trusted || inv.Status != "needs_action" ||
		inv.State != "new" || inv.Saved != nil || !inv.CanReply || inv.ReplyBlocked != "" {
		t.Fatalf("invitation = %+v", inv)
	}

	// A plain message has no invitation.
	if _, err := f.box.Deliver("INBOX", localCopyRawWithAttachment(t, "Not an invite", f.ti.Clock.Now())); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	inbox := listMailFoldersHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID)["INBOX"]
	for _, m := range listMailMessagesHTTP(t, f.isolationFixture, f.aliceCookie, "folder_id="+inbox.ID).Items {
		if m.Subject == "Not an invite" {
			if got := getMailInvitation(t, f.isolationFixture, m.ID); got != nil {
				t.Fatalf("a plain message shows an invitation: %+v", got)
			}
		}
	}

	// Accept: saved in the chosen Calendar, the choice remembered, and the
	// REPLY queued to send at once.
	accepted := postMailInvitation(t, f.isolationFixture, mailInvitationPath(inviteID)+"/response",
		map[string]string{"status": "accepted", "calendar_id": cal.ID}, http.StatusOK, "")
	if accepted.Status != "accepted" || accepted.State != "current" || accepted.Saved == nil || accepted.Saved.Synced || accepted.Saved.CalendarID != cal.ID {
		t.Fatalf("after accepting = %+v", accepted)
	}
	waitSendAndFollowupSync(t, f.stream)
	sent := f.fake.SMTPMessages()
	if len(sent) != 1 || sent[0].From != "alice@example.test" || !slices.Equal(sent[0].To, []string{"ada@example.com"}) {
		t.Fatalf("SMTP got %+v, want one REPLY from alice@example.test to ada@example.com", sent)
	}
	if !strings.Contains(string(sent[0].Data), "In-Reply-To: <invite-1@example.com>") || !strings.Contains(string(sent[0].Data), "Subject: Accepted: Design review") {
		t.Fatalf("the REPLY is not threaded under the invitation:\n%s", sent[0].Data)
	}
	reply, ct := sentCalendarPart(t, sent[0].Data)
	if !strings.Contains(ct, "method=REPLY") {
		t.Fatalf("calendar part Content-Type = %q", ct)
	}
	assertICal(t, "the REPLY", reply, "METHOD:REPLY", "UID:design-review-1@example.com", "SEQUENCE:0",
		"ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:alice@example.test")
	if strings.Contains(reply, "bob@example.org") {
		t.Fatalf("the REPLY names other attendees:\n%s", reply)
	}
	var prefs string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT document FROM user_preferences`).Scan(&prefs); err != nil || !strings.Contains(prefs, `"mail_invite_calendar_id":"`+cal.ID+`"`) {
		t.Fatalf("the Calendar choice was not remembered: %q, %v", prefs, err)
	}

	// The same answer again sends nothing more.
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(inviteID)+"/response", map[string]string{"status": "accepted"}, http.StatusOK, "")
	if n := countOutbox(t, f.isolationFixture); n != 1 {
		t.Fatalf("Outbox holds %d entries after answering the same way twice, want 1", n)
	}

	// Calendar's event details answer the saved copy by email too.
	event := getCalendarEventDoc(t, f.isolationFixture, accepted.Saved.EventID, http.StatusOK)
	if event.Participation != "accepted" {
		t.Fatalf("event details participation = %q", event.Participation)
	}
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = event.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+event.ID+"/response", map[string]string{"status": "declined"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if doc := decodeIsolation[httpapi.CalendarEventDocument](t, body); doc.Participation != "declined" {
		t.Fatalf("event details after declining = %+v", doc)
	}
	waitSendAndFollowupSync(t, f.stream)
	sent = f.fake.SMTPMessages()
	if len(sent) != 2 || !slices.Equal(sent[1].To, []string{"ada@example.com"}) {
		t.Fatalf("SMTP got %d messages, want the decline as the second", len(sent))
	}
	reply, _ = sentCalendarPart(t, sent[1].Data)
	assertICal(t, "the decline", reply, "METHOD:REPLY", "ATTENDEE;CN=Alice;PARTSTAT=DECLINED:mailto:alice@example.test")
	if got := getMailInvitation(t, f.isolationFixture, inviteID); got.Status != "declined" {
		t.Fatalf("the invite card does not show the answer given in Calendar: %+v", got)
	}

	// A forged update, from someone other than the organizer, changes nothing.
	forged := strings.NewReplacer("LOCATION:Room 7", "LOCATION:Basement", "SEQUENCE:1", "SEQUENCE:5").Replace(imipFixture(t, "request-update.ics"))
	forgedID := f.deliverInvitation(t, "Mallory <mallory@example.net>", "Updated: Design review (forged)", "forged@example.net", "REQUEST", forged)
	if got := getMailInvitation(t, f.isolationFixture, forgedID); got.Trusted || got.CanApply || got.State != "newer" {
		t.Fatalf("forged update = %+v", got)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(forgedID)+"/apply", nil, http.StatusConflict, "untrusted_sender")

	// Someone else's invitation with the same UID can't be answered over the
	// saved copy.
	impostor := strings.ReplaceAll(imipFixture(t, "request-update.ics"), "ada@example.com", "eve@example.net")
	impostorID := f.deliverInvitation(t, "Eve <eve@example.net>", "Updated: Design review", "impostor@example.net", "REQUEST", impostor)
	if v := getMailInvitation(t, f.isolationFixture, impostorID); v.CanReply || v.CanApply || !strings.Contains(v.ReplyBlocked, "organizer doesn't match") {
		t.Fatalf("an invitation from another organizer = %+v", v)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(impostorID)+"/response", map[string]string{"status": "declined"}, http.StatusConflict, "cannot_reply")

	// The organizer's update shows what changed and applies to the copy.
	updateID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Updated: Design review", "invite-2@example.com", "REQUEST", imipFixture(t, "request-update.ics"))
	update := getMailInvitation(t, f.isolationFixture, updateID)
	if !update.Trusted || update.State != "newer" || !update.CanApply || len(update.Changes) == 0 {
		t.Fatalf("update = %+v", update)
	}
	var labels []string
	for _, c := range update.Changes {
		labels = append(labels, c.Field)
	}
	if !slices.Contains(labels, "location") {
		t.Fatalf("the update's changes do not include the new room: %+v", update.Changes)
	}
	applied := postMailInvitation(t, f.isolationFixture, mailInvitationPath(updateID)+"/apply", nil, http.StatusOK, "")
	if applied.State != "current" || applied.CanApply {
		t.Fatalf("after applying = %+v", applied)
	}
	if doc := getCalendarEventDoc(t, f.isolationFixture, accepted.Saved.EventID, http.StatusOK); doc.Location != "Room 7" || doc.Start != "2026-12-03T19:00:00Z" {
		t.Fatalf("the saved copy after the update = location %q, start %q", doc.Location, doc.Start)
	}
	// The first invitation is now older than the saved copy.
	if old := getMailInvitation(t, f.isolationFixture, inviteID); old.State != "outdated" || old.CanReply || old.CanApply {
		t.Fatalf("the older invitation = %+v", old)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(inviteID)+"/apply", nil, http.StatusConflict, "nothing_to_apply")

	// The organizer's cancellation removes the copy.
	cancelID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Canceled: Design review", "invite-3@example.com", "CANCEL", imipFixture(t, "cancel.ics"))
	if c := getMailInvitation(t, f.isolationFixture, cancelID); c.Method != "cancel" || !c.CanApply || c.CanReply {
		t.Fatalf("cancellation = %+v", c)
	}
	if after := postMailInvitation(t, f.isolationFixture, mailInvitationPath(cancelID)+"/apply", nil, http.StatusOK, ""); after.Saved != nil {
		t.Fatalf("after the cancellation = %+v", after)
	}
	getCalendarEventDoc(t, f.isolationFixture, accepted.Saved.EventID, http.StatusNotFound)
	// The first invitation can't bring the cancelled event back.
	if old := getMailInvitation(t, f.isolationFixture, inviteID); old.CanReply || old.Saved != nil || old.ReplyBlocked != "The organizer cancelled this event." {
		t.Fatalf("the first invitation after the cancellation = %+v", old)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(inviteID)+"/response", map[string]any{"status": "accepted", "calendar_id": cal.ID}, http.StatusConflict, "cannot_reply")

	// A fresh standalone single-occurrence invitation can be answered directly:
	// it saves as a standalone RECURRENCE-ID event and sends an occurrence REPLY.
	occurrence := strings.NewReplacer(
		"UID:design-review-1@example.com\r\n",
		"UID:design-review-occ@example.com\r\nRECURRENCE-ID;TZID=America/Los_Angeles:20261210T090000\r\n",
		"DTSTART;TZID=America/Los_Angeles:20261203T090000",
		"DTSTART;TZID=America/Los_Angeles:20261210T090000",
		"DTEND;TZID=America/Los_Angeles:20261203T100000",
		"DTEND;TZID=America/Los_Angeles:20261210T100000",
	).Replace(imipFixture(t, "request-timezone.ics"))
	occurrenceID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Moved: Design review", "invite-4@example.com", "REQUEST", occurrence)
	if v := getMailInvitation(t, f.isolationFixture, occurrenceID); !v.Occurrence || !v.CanReply || v.ReplyBlocked != "" {
		t.Fatalf("an occurrence invitation = %+v", v)
	}
	occAccepted := postMailInvitation(t, f.isolationFixture, mailInvitationPath(occurrenceID)+"/response",
		map[string]string{"status": "accepted"}, http.StatusOK, "")
	if occAccepted.Status != "accepted" || occAccepted.State != "current" || occAccepted.Saved == nil || occAccepted.Saved.CalendarID != cal.ID {
		t.Fatalf("after accepting standalone occurrence = %+v", occAccepted)
	}
	waitSendAndFollowupSync(t, f.stream)
	sent = f.fake.SMTPMessages()
	if len(sent) != 3 {
		t.Fatalf("SMTP got %d messages, want 3 (2 series answers + 1 occurrence answer)", len(sent))
	}
	occReply, _ := sentCalendarPart(t, sent[2].Data)
	assertICal(t, "the occurrence REPLY", occReply, "METHOD:REPLY", "UID:design-review-occ@example.com",
		"RECURRENCE-ID;TZID=America/Los_Angeles:20261210T090000",
		"ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:alice@example.test")
	// Answering the same occurrence with the same status sends nothing more.
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(occurrenceID)+"/response",
		map[string]string{"status": "accepted"}, http.StatusOK, "")
	if n := countOutbox(t, f.isolationFixture); n != 3 {
		t.Fatalf("Outbox holds %d entries after answering occurrence twice, want 3", n)
	}
}

// TestMailInvitationOccurrenceFlowsHTTP exercises standalone single-occurrence
// RSVP, full-series merge preserving standalone RSVP, local series override
// RSVP, and organizer single-occurrence guest reply application over HTTP.
func TestMailInvitationOccurrenceFlowsHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)

	// 1. Standalone single-occurrence REQUEST arrives before the series.
	standaloneICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:weekly-merge-http@example.com",
		"DTSTAMP:20261121T100000Z",
		"SEQUENCE:1",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTART:20261214T170000Z",
		"DTEND:20261214T173000Z",
		"SUMMARY:Weekly sync (shifted)",
		"LOCATION:Room 4",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	standaloneID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Shifted: Weekly sync", "occ-merge-1@example.com", "REQUEST", standaloneICS)
	standaloneAns := postMailInvitation(t, f.isolationFixture, mailInvitationPath(standaloneID)+"/response",
		map[string]string{"status": "accepted", "calendar_id": cal.ID}, http.StatusOK, "")
	if standaloneAns.Saved == nil || standaloneAns.Status != "accepted" || !standaloneAns.Occurrence {
		t.Fatalf("standalone answer = %+v", standaloneAns)
	}
	waitSendAndFollowupSync(t, f.stream)

	listOccs := func() []httpapi.CalendarEventResource {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodGet,
			"/api/v1/calendar/occurrences?start=2026-12-07&end=2026-12-22&timezone=UTC", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[struct {
			Items []httpapi.CalendarEventResource `json:"items"`
		}](t, body).Items
	}
	occs := listOccs()
	if len(occs) != 1 || occs[0].RecurrenceID != "2026-12-14T16:00:00Z" || occs[0].Start != "2026-12-14T17:00:00Z" || occs[0].Participation != "accepted" {
		t.Fatalf("standalone occurrences = %+v", occs)
	}

	// 2. Full-series REQUEST arrives later for the same UID; applying merges master
	// and preserves the standalone Dec 14 override + accepted status.
	fullSeriesICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:weekly-merge-http@example.com",
		"DTSTAMP:20261120T090000Z",
		"SEQUENCE:0",
		"DTSTART:20261207T160000Z",
		"DTEND:20261207T163000Z",
		"RRULE:FREQ=WEEKLY;COUNT=3",
		"SUMMARY:Weekly sync",
		"LOCATION:Room 4",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	seriesID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Invitation: Weekly sync", "occ-merge-2@example.com", "REQUEST", fullSeriesICS)
	seriesView := getMailInvitation(t, f.isolationFixture, seriesID)
	if seriesView.State != "newer" || !seriesView.CanApply || seriesView.Status != "needs_action" ||
		seriesView.Saved == nil || seriesView.Saved.EventID != standaloneAns.Saved.EventID {
		t.Fatalf("full series before apply = %+v", seriesView)
	}
	seriesApplied := postMailInvitation(t, f.isolationFixture, mailInvitationPath(seriesID)+"/apply", nil, http.StatusOK, "")
	if seriesApplied.State != "current" || seriesApplied.CanApply {
		t.Fatalf("full series after apply = %+v", seriesApplied)
	}
	occs = listOccs()
	if len(occs) != 3 ||
		occs[0].RecurrenceID != "2026-12-07T16:00:00Z" || occs[0].Participation != "needs_action" ||
		occs[1].RecurrenceID != "2026-12-14T16:00:00Z" || occs[1].Start != "2026-12-14T17:00:00Z" || occs[1].Participation != "accepted" ||
		occs[2].RecurrenceID != "2026-12-21T16:00:00Z" || occs[2].Participation != "needs_action" {
		t.Fatalf("merged occurrences = %+v", occs)
	}

	// 3. Single-occurrence REQUEST update for Dec 21 on the saved local series:
	// shows occurrence-scoped diff, saves override, and emails single-occurrence REPLY.
	dec21ICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:weekly-merge-http@example.com",
		"DTSTAMP:20261122T100000Z",
		"SEQUENCE:1",
		"RECURRENCE-ID:20261221T160000Z",
		"DTSTART:20261221T160000Z",
		"DTEND:20261221T163000Z",
		"SUMMARY:Weekly sync",
		"LOCATION:Room 8",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	dec21ID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Room change: Weekly sync", "occ-merge-3@example.com", "REQUEST", dec21ICS)
	dec21View := getMailInvitation(t, f.isolationFixture, dec21ID)
	if !dec21View.Occurrence || dec21View.State != "newer" || !dec21View.CanReply || !dec21View.CanApply {
		t.Fatalf("dec21 view = %+v", dec21View)
	}
	var diffFields []string
	for _, c := range dec21View.Changes {
		diffFields = append(diffFields, c.Field)
	}
	if !slices.Equal(diffFields, []string{"location"}) {
		t.Fatalf("dec21 occurrence diff = %+v, want only location", dec21View.Changes)
	}
	dec21Ans := postMailInvitation(t, f.isolationFixture, mailInvitationPath(dec21ID)+"/response",
		map[string]string{"status": "declined"}, http.StatusOK, "")
	if dec21Ans.Status != "declined" || dec21Ans.State != "current" {
		t.Fatalf("dec21 answered = %+v", dec21Ans)
	}
	waitSendAndFollowupSync(t, f.stream)
	sent := f.fake.SMTPMessages()
	if len(sent) != 2 {
		t.Fatalf("SMTP got %d messages, want 2", len(sent))
	}
	dec21Reply, _ := sentCalendarPart(t, sent[1].Data)
	assertICal(t, "dec21 REPLY", dec21Reply, "METHOD:REPLY", "RECURRENCE-ID:20261221T160000Z",
		"ATTENDEE;CN=Alice;PARTSTAT=DECLINED:mailto:alice@example.test")
	occs = listOccs()
	if len(occs) != 3 ||
		occs[0].Participation != "needs_action" ||
		occs[1].Participation != "accepted" ||
		occs[2].Participation != "declined" {
		t.Fatalf("occurrences after dec21 decline = %+v", occs)
	}

	// 4. Organizer receives a single-occurrence guest METHOD:REPLY and applies it.
	identities := listIdentitiesHTTP(t, f.isolationFixture, f.aliceCookie)
	var defaultIdentityID string
	for _, ident := range identities {
		if ident.Email == "alice@example.test" {
			defaultIdentityID = ident.ID
			break
		}
	}
	if defaultIdentityID == "" {
		t.Fatalf("alice identity not found: %+v", identities)
	}
	orgFields := map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Organizer weekly",
		"start":       "2026-12-07T16:00:00",
		"end":         "2026-12-07T16:30:00",
		"timezone":    "UTC",
		"recurrence":  map[string]any{"frequency": "weekly", "count": 3},
		"attendees":   []string{"bob@example.org"},
	}
	orgResp, orgBody := doJSONReq(t, f.ti, http.MethodPost,
		calendarEventsPath+"?send_invitations_from="+defaultIdentityID, orgFields, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, orgResp, orgBody, http.StatusCreated, "")
	orgEvent := decodeIsolation[httpapi.CalendarEventDocument](t, orgBody)
	waitSendAndFollowupSync(t, f.stream)
	sent = f.fake.SMTPMessages()
	orgInvite, _ := sentCalendarPart(t, sent[len(sent)-1].Data)
	orgUID := ""
	for _, line := range strings.Split(orgInvite, "\r\n") {
		if v, ok := strings.CutPrefix(line, "UID:"); ok {
			orgUID = v
			break
		}
	}
	if orgUID == "" {
		t.Fatalf("organizer invite missing UID:\n%s", orgInvite)
	}

	makeGuestReply := func(stamp, partstat string) string {
		return strings.Join([]string{
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REPLY",
			"BEGIN:VEVENT",
			"UID:" + orgUID,
			"DTSTAMP:" + stamp,
			"SEQUENCE:0",
			"RECURRENCE-ID:20261214T160000Z",
			"DTSTART:20261214T160000Z",
			"DTEND:20261214T163000Z",
			"SUMMARY:Organizer weekly",
			"ORGANIZER:mailto:alice@example.test",
			"ATTENDEE;CN=Bob;PARTSTAT=" + partstat + ":mailto:bob@example.org",
			"END:VEVENT", "END:VCALENDAR", "",
		}, "\r\n")
	}
	bobReplyID := f.deliverInvitation(t, "Bob <bob@example.org>", "Declined: Organizer weekly (Dec 14)", "bob-occ-1@example.org", "REPLY", makeGuestReply("20301201T100000Z", "DECLINED"))
	bobStaleID := f.deliverInvitation(t, "Bob <bob@example.org>", "Accepted: Organizer weekly (Dec 14 stale)", "bob-occ-0@example.org", "REPLY", makeGuestReply("20301130T100000Z", "ACCEPTED"))

	bobView := getMailInvitation(t, f.isolationFixture, bobReplyID)
	if bobView.Method != "reply" || !bobView.Occurrence || !bobView.Trusted || !bobView.CanApply ||
		bobView.Replier == nil || bobView.Replier.Status != "declined" || bobView.Saved == nil || bobView.Saved.EventID != orgEvent.ID {
		t.Fatalf("organizer single-occurrence reply view = %+v", bobView)
	}
	bobApplied := postMailInvitation(t, f.isolationFixture, mailInvitationPath(bobReplyID)+"/apply", nil, http.StatusOK, "")
	if bobApplied.CanApply {
		t.Fatalf("reply should no longer be applicable after apply: %+v", bobApplied)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(bobReplyID)+"/apply", nil, http.StatusConflict, "nothing_to_apply")
	if staleView := getMailInvitation(t, f.isolationFixture, bobStaleID); staleView.CanApply {
		t.Fatalf("stale single-occurrence reply must not be applicable: %+v", staleView)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(bobStaleID)+"/apply", nil, http.StatusConflict, "nothing_to_apply")

	// Verify master still shows Bob needs_action while Dec 14 shows Bob declined.
	masterDoc := getCalendarEventDoc(t, f.isolationFixture, orgEvent.ID, http.StatusOK)
	if len(masterDoc.AttendeeStatuses) != 1 || masterDoc.AttendeeStatuses[0].Status != "needs_action" {
		t.Fatalf("master attendee statuses = %+v, want Bob needs_action", masterDoc.AttendeeStatuses)
	}
	occResp, occBody := doJSONReq(t, f.ti, http.MethodGet,
		calendarEventsPath+"/"+orgEvent.ID+"?recurrence_id=2026-12-14T16:00:00Z", nil, f.aliceCookie, nil)
	assertAccountStatus(t, occResp, occBody, http.StatusOK, "")
	occDoc := decodeIsolation[httpapi.CalendarEventDocument](t, occBody)
	if len(occDoc.AttendeeStatuses) != 1 || occDoc.AttendeeStatuses[0].Status != "declined" {
		t.Fatalf("Dec 14 attendee statuses = %+v, want Bob declined", occDoc.AttendeeStatuses)
	}

	// 5. A multi-occurrence-only REQUEST (two RECURRENCE-ID VEVENTs, no master)
	// blocks replying from Mail rather than silently answering only the first date.
	multiOccICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:multi-occ-only@example.com",
		"DTSTAMP:20261121T100000Z",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTART:20261214T160000Z",
		"DTEND:20261214T163000Z",
		"SUMMARY:Two occurrences",
		"ORGANIZER:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:multi-occ-only@example.com",
		"DTSTAMP:20261121T100000Z",
		"RECURRENCE-ID:20261221T160000Z",
		"DTSTART:20261221T160000Z",
		"DTEND:20261221T163000Z",
		"SUMMARY:Two occurrences",
		"ORGANIZER:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	multiOccID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Two occurrences", "multi-occ-1@example.com", "REQUEST", multiOccICS)
	if mv := getMailInvitation(t, f.isolationFixture, multiOccID); !mv.Occurrence || mv.CanReply || !strings.Contains(mv.ReplyBlocked, "multiple occurrences") {
		t.Fatalf("multi-occurrence invite = %+v", mv)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(multiOccID)+"/response",
		map[string]string{"status": "accepted", "calendar_id": cal.ID}, http.StatusConflict, "cannot_reply")
}

// TestMailInvitationRSVPOnSyncedCalendarHTTP answers an invitation whose
// event is already on a synced Calendar: the answer goes to the provider,
// which tells the organizer, and nothing is emailed. A synced copy answers
// only for its own account: when the receiving address is another guest, an
// account that can't send can't answer.
func TestMailInvitationRSVPOnSyncedCalendarHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVConnectFixture(t)
	// Dated inside the window the provider sync reads. Both of Alice's
	// addresses are invited.
	both := strings.NewReplacer("UID:design-review-1@example.com\r\n",
		"UID:design-review-1@example.com\r\nATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@provider.test\r\n",
		":20261203T", ":20270315T").Replace(imipFixture(t, "request-timezone.ics"))
	// Only the provider address is invited: the message reached Alice's Mail
	// Account through an alias.
	alias := strings.Replace(both, "mailto:alice@example.test", "mailto:carol@example.org", 1)
	bothID := seedAliceRawMailMessage(t, f.isolationFixture, invitationMessage("Ada Organizer <ada@example.com>", "Invitation: Design review", "invite-1@example.com", "REQUEST", both), "Invitation: Design review", false)
	aliasID := seedAliceRawMailMessage(t, f.isolationFixture, invitationMessage("Ada Organizer <ada@example.com>", "Fwd: Design review", "invite-2@example.com", "REQUEST", alias), "Fwd: Design review", false)

	// The receiving account has no SMTP server, and no synced copy exists.
	before := getMailInvitation(t, f.isolationFixture, bothID)
	if before == nil || before.CanReply || !strings.Contains(before.ReplyBlocked, "Set up sending") {
		t.Fatalf("without SMTP or a synced copy = %+v", before)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(bothID)+"/response", map[string]string{"status": "accepted"}, http.StatusConflict, "cannot_reply")

	// The provider has the event, as calendar apps put invitations on it.
	tw := connectTwoWay(t, f)
	f.provider.put("home", "review.ics", strings.Replace(alias, "METHOD:REQUEST\r\n", "", 1))
	f.syncNow(t, "succeeded")
	synced := getMailInvitation(t, f.isolationFixture, aliasID)
	if synced.Saved == nil || !synced.Saved.Synced || synced.Saved.CalendarID != tw.cal.ID || !synced.CanReply || synced.Status != "needs_action" {
		t.Fatalf("with a synced copy = %+v", synced)
	}
	// alice@example.test is a guest of its own, so the provider account
	// doesn't answer for it.
	if other := getMailInvitation(t, f.isolationFixture, bothID); other.Saved != nil || other.CanReply {
		t.Fatalf("the message to the other guest = %+v", other)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(bothID)+"/response", map[string]string{"status": "declined"}, http.StatusConflict, "cannot_reply")

	answered := postMailInvitation(t, f.isolationFixture, mailInvitationPath(aliasID)+"/response", map[string]string{"status": "tentative"}, http.StatusOK, "")
	if answered.Status != "tentative" || !answered.Saved.Synced {
		t.Fatalf("after answering = %+v", answered)
	}
	tw.awaitIdle(t)
	obj, ok := f.provider.object("home", "review.ics")
	if !ok {
		t.Fatal("the provider lost the event")
	}
	assertICal(t, "the provider's copy", strings.ReplaceAll(obj.data, "\r\n ", ""), "ATTENDEE;RSVP=TRUE;PARTSTAT=TENTATIVE:mailto:alice@provider.test")
	if n := countOutbox(t, f.isolationFixture); n != 0 {
		t.Fatalf("answering a synced invitation queued %d emails, want none: the provider replies", n)
	}

	// Single-occurrence REQUEST matching a recurring series on the synced Calendar
	// updates ONLY that RECURRENCE-ID override on the provider and queues no email.
	syncedSeries := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:synced-series-occ@example.com",
		"DTSTAMP:20261120T090000Z",
		"DTSTART:20270315T170000Z",
		"DTEND:20270315T180000Z",
		"RRULE:FREQ=WEEKLY;COUNT=3",
		"SUMMARY:Synced weekly",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@provider.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	f.provider.put("home", "weekly.ics", syncedSeries)
	f.syncNow(t, "succeeded")

	occInvite := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:synced-series-occ@example.com",
		"DTSTAMP:20261121T090000Z",
		"SEQUENCE:0",
		"RECURRENCE-ID:20270322T170000Z",
		"DTSTART:20270322T170000Z",
		"DTEND:20270322T180000Z",
		"SUMMARY:Synced weekly",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@provider.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	occMsgID := seedAliceRawMailMessage(t, f.isolationFixture,
		invitationMessage("Ada Organizer <ada@example.com>", "Synced weekly (Mar 22)", "synced-occ-1@example.com", "REQUEST", occInvite),
		"Synced weekly (Mar 22)", false)
	occView := getMailInvitation(t, f.isolationFixture, occMsgID)
	if !occView.Occurrence || occView.Saved == nil || !occView.Saved.Synced || !occView.CanReply || occView.Status != "needs_action" {
		t.Fatalf("synced single-occurrence view = %+v", occView)
	}
	occAnswered := postMailInvitation(t, f.isolationFixture, mailInvitationPath(occMsgID)+"/response",
		map[string]string{"status": "declined"}, http.StatusOK, "")
	if occAnswered.Status != "declined" || !occAnswered.Saved.Synced {
		t.Fatalf("synced single-occurrence answered = %+v", occAnswered)
	}
	tw.awaitIdle(t)
	weeklyObj, ok := f.provider.object("home", "weekly.ics")
	if !ok {
		t.Fatal("the provider lost weekly.ics")
	}
	unfolded := strings.ReplaceAll(weeklyObj.data, "\r\n ", "")
	assertICal(t, "provider weekly series", unfolded,
		"RECURRENCE-ID:20270322T170000Z",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@provider.test",
		"ATTENDEE;RSVP=TRUE;PARTSTAT=DECLINED:mailto:alice@provider.test")
	if n := countOutbox(t, f.isolationFixture); n != 0 {
		t.Fatalf("answering a synced single-occurrence invite queued %d emails, want 0", n)
	}

	// A synced standalone occurrence for Date A still deduplicates by UID when
	// a Mail invite arrives for Date B of the same UID (never creates a duplicate local copy).
	syncedStandalone := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:synced-standalone-dedup@example.com",
		"DTSTAMP:20261120T090000Z",
		"RECURRENCE-ID:20270315T170000Z",
		"DTSTART:20270315T170000Z",
		"DTEND:20270315T180000Z",
		"SUMMARY:Synced standalone",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:alice@provider.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	f.provider.put("home", "standalone.ics", syncedStandalone)
	f.syncNow(t, "succeeded")

	otherDateInvite := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:synced-standalone-dedup@example.com",
		"DTSTAMP:20261121T090000Z",
		"RECURRENCE-ID:20270322T170000Z",
		"DTSTART:20270322T170000Z",
		"DTEND:20270322T180000Z",
		"SUMMARY:Synced standalone",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@provider.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	otherDateMsgID := seedAliceRawMailMessage(t, f.isolationFixture,
		invitationMessage("Ada Organizer <ada@example.com>", "Synced standalone (Mar 22)", "synced-dedup-2@example.com", "REQUEST", otherDateInvite),
		"Synced standalone (Mar 22)", false)
	otherDateView := getMailInvitation(t, f.isolationFixture, otherDateMsgID)
	if otherDateView.Saved == nil || !otherDateView.Saved.Synced || otherDateView.CanReply {
		t.Fatalf("same-UID synced standalone must deduplicate and block unknown date: %+v", otherDateView)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(otherDateMsgID)+"/response",
		map[string]string{"status": "accepted"}, http.StatusConflict, "cannot_reply")
}

func TestMailInvitationConferenceAndLinksHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)

	ics := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:invite-conf-1@example.com",
		"DTSTAMP:20261201T120000Z",
		"DTSTART:20261203T170000Z",
		"DTEND:20261203T180000Z",
		"SUMMARY:Kickoff",
		"LOCATION:Room 2 https://maps.example.test/r2",
		"DESCRIPTION:See https://docs.example.test/kickoff",
		"URL:https://example.test/kickoff-page",
		"CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://video.example.test/kickoff",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	msgID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Invitation: Kickoff", "invite-conf-1@example.com", "REQUEST", ics)
	inv := getMailInvitation(t, f.isolationFixture, msgID)
	if inv == nil ||
		inv.Location != "Room 2 https://maps.example.test/r2" ||
		inv.Description != "See https://docs.example.test/kickoff" ||
		inv.URL != "https://example.test/kickoff-page" ||
		inv.ConferenceURL != "https://video.example.test/kickoff" {
		t.Fatalf("invitation conference/link fields = %+v", inv)
	}

	unsafeICS := strings.NewReplacer(
		"UID:invite-conf-1@example.com", "UID:invite-conf-2@example.com",
		"CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://video.example.test/kickoff", "CONFERENCE;VALUE=URI;FEATURE=VIDEO:javascript:alert(1)\r\nX-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij",
	).Replace(ics)
	msg2ID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Invitation: Kickoff 2", "invite-conf-2@example.com", "REQUEST", unsafeICS)
	inv2 := getMailInvitation(t, f.isolationFixture, msg2ID)
	if inv2 == nil || inv2.ConferenceURL != "https://meet.google.com/abc-defg-hij" {
		t.Fatalf("fallback X-GOOGLE-CONFERENCE = %+v", inv2)
	}
}

// TestMailInvitationsDefaultCalendarHTTP verifies Story 70: omitted calendar_id
// prefers calendar_default_id when it is writable and local, falls back quietly
// to mail_invite_calendar_id when default is synced, read-only, or deleted, and
// picking another calendar explicitly never mutates calendar_default_id.
func TestMailInvitationsDefaultCalendarHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)

	createCal := func(name string) httpapi.CalendarResource {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarsPath, map[string]any{"name": name}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusCreated, "")
		return decodeIsolation[httpapi.CalendarResource](t, body)
	}
	getPrefs := func() settings.Preferences {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[settings.Preferences](t, body)
	}
	patchPrefs := func(payload map[string]any) {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", payload, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}
	deliver := func(uid, subject string) string {
		t.Helper()
		ics := strings.Join([]string{
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
			"BEGIN:VEVENT",
			"UID:" + uid + "@example.com",
			"DTSTAMP:20261201T120000Z",
			"DTSTART:20261205T170000Z",
			"DTEND:20261205T180000Z",
			"SUMMARY:" + subject,
			"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
			"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
			"END:VEVENT", "END:VCALENDAR", "",
		}, "\r\n")
		return f.deliverInvitation(t, "Ada Organizer <ada@example.com>", subject, uid+"@example.com", "REQUEST", ics)
	}

	defaultCal := createCal("Default Local")
	lastPickedCal := createCal("Last Picked")
	otherCal := createCal("One-Off Pick")
	syncedCal := createCal("Synced External")
	tempCal := createCal("Temporary Default")

	// Mark syncedCal as belonging to a sync connection (writable, but non-local).
	var workspaceID string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT workspace_id FROM calendars WHERE id = ?`, syncedCal.ID).Scan(&workspaceID); err != nil {
		t.Fatalf("read calendar workspace_id: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO sync_connections (id, workspace_id, kind) VALUES ('scn_default_cal_test', ?, 'caldav')`, workspaceID); err != nil {
		t.Fatalf("insert sync connection: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE calendars SET sync_connection_id = 'scn_default_cal_test' WHERE id = ?`, syncedCal.ID); err != nil {
		t.Fatalf("attach sync connection to calendar: %v", err)
	}

	// 1. Omitted calendar_id with neither preference set returns 422 calendar_required.
	msg1 := deliver("default-cal-1", "Invite 1")
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(msg1)+"/response",
		map[string]string{"status": "accepted"}, http.StatusUnprocessableEntity, "calendar_required")

	// 2. Answering explicitly with lastPickedCal saves there and records mail_invite_calendar_id.
	ans1 := postMailInvitation(t, f.isolationFixture, mailInvitationPath(msg1)+"/response",
		map[string]string{"status": "accepted", "calendar_id": lastPickedCal.ID}, http.StatusOK, "")
	if ans1.Saved == nil || ans1.Saved.CalendarID != lastPickedCal.ID {
		t.Fatalf("ans1 saved = %+v, want calendar %s", ans1.Saved, lastPickedCal.ID)
	}
	waitSendAndFollowupSync(t, f.stream)
	if prefs := getPrefs(); prefs.MailInviteCalendarID != lastPickedCal.ID || prefs.CalendarDefaultID != "" {
		t.Fatalf("after explicit pick: prefs = %+v", prefs)
	}

	// 3. Setting calendar_default_id to a writable local calendar takes precedence over mail_invite_calendar_id when calendar_id is omitted.
	patchPrefs(map[string]any{"calendar_default_id": defaultCal.ID})
	msg2 := deliver("default-cal-2", "Invite 2")
	ans2 := postMailInvitation(t, f.isolationFixture, mailInvitationPath(msg2)+"/response",
		map[string]string{"status": "accepted"}, http.StatusOK, "")
	if ans2.Saved == nil || ans2.Saved.CalendarID != defaultCal.ID {
		t.Fatalf("omitted calendar_id with local default = %+v, want %s", ans2.Saved, defaultCal.ID)
	}
	waitSendAndFollowupSync(t, f.stream)
	if prefs := getPrefs(); prefs.CalendarDefaultID != defaultCal.ID || prefs.MailInviteCalendarID != lastPickedCal.ID {
		t.Fatalf("omitted calendar_id altered preferences: %+v", prefs)
	}

	// 4. Picking another calendar for one invite updates mail_invite_calendar_id and NEVER changes calendar_default_id.
	msg3 := deliver("default-cal-3", "Invite 3")
	ans3 := postMailInvitation(t, f.isolationFixture, mailInvitationPath(msg3)+"/response",
		map[string]string{"status": "tentative", "calendar_id": otherCal.ID}, http.StatusOK, "")
	if ans3.Saved == nil || ans3.Saved.CalendarID != otherCal.ID {
		t.Fatalf("explicit other calendar = %+v, want %s", ans3.Saved, otherCal.ID)
	}
	waitSendAndFollowupSync(t, f.stream)
	if prefs := getPrefs(); prefs.CalendarDefaultID != defaultCal.ID || prefs.MailInviteCalendarID != otherCal.ID {
		t.Fatalf("explicit other pick must keep calendar_default_id=%s and update mail_invite_calendar_id=%s, got %+v",
			defaultCal.ID, otherCal.ID, prefs)
	}

	// 4b. Answering into the pre-selected Default Calendar (explicit calendar_id == calendar_default_id)
	// saves to defaultCal without overwriting mail_invite_calendar_id ("last picked").
	msg3b := deliver("default-cal-3b", "Invite 3b")
	ans3b := postMailInvitation(t, f.isolationFixture, mailInvitationPath(msg3b)+"/response",
		map[string]string{"status": "accepted", "calendar_id": defaultCal.ID}, http.StatusOK, "")
	if ans3b.Saved == nil || ans3b.Saved.CalendarID != defaultCal.ID {
		t.Fatalf("explicit default calendar = %+v, want %s", ans3b.Saved, defaultCal.ID)
	}
	waitSendAndFollowupSync(t, f.stream)
	if prefs := getPrefs(); prefs.CalendarDefaultID != defaultCal.ID || prefs.MailInviteCalendarID != otherCal.ID {
		t.Fatalf("answering with default calendar must preserve mail_invite_calendar_id=%s, got %+v", otherCal.ID, prefs)
	}

	// 5. When calendar_default_id is a writable synced (non-local) calendar, omitted calendar_id falls back quietly to mail_invite_calendar_id.
	patchPrefs(map[string]any{"calendar_default_id": syncedCal.ID})
	msg4 := deliver("default-cal-4", "Invite 4")
	ans4 := postMailInvitation(t, f.isolationFixture, mailInvitationPath(msg4)+"/response",
		map[string]string{"status": "accepted"}, http.StatusOK, "")
	if ans4.Saved == nil || ans4.Saved.CalendarID != otherCal.ID {
		t.Fatalf("synced default fallback = %+v, want last-picked %s", ans4.Saved, otherCal.ID)
	}
	waitSendAndFollowupSync(t, f.stream)

	// 6. When calendar_default_id becomes read-only after being saved, omitted calendar_id falls back quietly to mail_invite_calendar_id.
	patchPrefs(map[string]any{"calendar_default_id": defaultCal.ID})
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE calendars SET read_only = 1 WHERE id = ?`, defaultCal.ID); err != nil {
		t.Fatalf("mark defaultCal read_only: %v", err)
	}
	msg5 := deliver("default-cal-5", "Invite 5")
	ans5 := postMailInvitation(t, f.isolationFixture, mailInvitationPath(msg5)+"/response",
		map[string]string{"status": "declined"}, http.StatusOK, "")
	if ans5.Saved == nil || ans5.Saved.CalendarID != otherCal.ID {
		t.Fatalf("read-only default fallback = %+v, want last-picked %s", ans5.Saved, otherCal.ID)
	}
	waitSendAndFollowupSync(t, f.stream)

	// 7. When calendar_default_id is removed, omitted calendar_id falls back quietly to mail_invite_calendar_id.
	patchPrefs(map[string]any{"calendar_default_id": tempCal.ID})
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM calendars WHERE id = ?`, tempCal.ID); err != nil {
		t.Fatalf("delete tempCal: %v", err)
	}
	msg6 := deliver("default-cal-6", "Invite 6")
	ans6 := postMailInvitation(t, f.isolationFixture, mailInvitationPath(msg6)+"/response",
		map[string]string{"status": "accepted"}, http.StatusOK, "")
	if ans6.Saved == nil || ans6.Saved.CalendarID != otherCal.ID {
		t.Fatalf("deleted default fallback = %+v, want last-picked %s", ans6.Saved, otherCal.ID)
	}
	waitSendAndFollowupSync(t, f.stream)
}

// TestMailInvitationCounterSendAndDeclineCounterHTTP exercises attendee-side
// counter-proposal availability (local SMTP, no-SMTP, synced calendar),
// sending METHOD:COUNTER from both Mail (unsaved -> saves at original time)
// and Calendar (If-Match), and receiving trusted vs untrusted
// METHOD:DECLINECOUNTER responses.
func TestMailInvitationCounterSendAndDeclineCounterHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	f.setUndoDelay(t, 30) // Counter-proposals send immediately, bypassing Undo Send.
	cal := createCalendarHTTP(t, f.isolationFixture)

	inviteICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:counter-attendee-flow@example.com",
		"DTSTAMP:20261201T090000Z",
		"SEQUENCE:1",
		"DTSTART;TZID=Europe/Oslo:20261210T100000",
		"DTEND;TZID=Europe/Oslo:20261210T110000",
		"SUMMARY:Architecture sync",
		"LOCATION:Room 4",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	msgID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Architecture sync", "counter-req-1@example.com", "REQUEST", inviteICS)

	// 1. Local emailed invite with SMTP configured has can_counter=true.
	view := getMailInvitation(t, f.isolationFixture, msgID)
	if view == nil || !view.CanCounter || view.CounterBlocked != "" {
		t.Fatalf("initial invite view = %+v, want can_counter=true", view)
	}

	// 2. Propose a new time from Mail while unsaved: saves event at ORIGINAL time,
	// records local PARTSTAT=tentative (default), and queues METHOD:COUNTER immediately.
	countered := postMailInvitation(t, f.isolationFixture, mailInvitationPath(msgID)+"/counter", map[string]any{
		"start":       "2026-12-10T14:00:00",
		"end":         "2026-12-10T15:00:00",
		"timezone":    "Europe/Oslo",
		"comment":     "Could we do 2pm Oslo instead?",
		"calendar_id": cal.ID,
	}, http.StatusOK, "")
	if countered == nil || countered.Saved == nil || countered.Status != "tentative" {
		t.Fatalf("after mail counter: view = %+v", countered)
	}
	waitSendAndFollowupSync(t, f.stream)

	// Verify a duplicate retry of the exact same counter proposal from Mail
	// does not queue a second Outbox entry or SMTP message.
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(msgID)+"/counter", map[string]any{
		"start":       "2026-12-10T14:00:00",
		"end":         "2026-12-10T15:00:00",
		"timezone":    "Europe/Oslo",
		"comment":     "Could we do 2pm Oslo instead?",
		"calendar_id": cal.ID,
	}, http.StatusOK, "")
	if n := countOutbox(t, f.isolationFixture); n != 1 {
		t.Fatalf("expected 1 outbox entry after duplicate mail counter, got %d", n)
	}

	// Saved event must stay at the ORIGINAL time (09:00..10:00 UTC = 10:00..11:00 Oslo).
	savedDoc := getCalendarEventDoc(t, f.isolationFixture, countered.Saved.EventID, http.StatusOK)
	if savedDoc.Start != "2026-12-10T09:00:00Z" || savedDoc.End != "2026-12-10T10:00:00Z" {
		t.Fatalf("saved event moved on attendee counter: start=%q end=%q", savedDoc.Start, savedDoc.End)
	}
	if savedDoc.Participation != "tentative" || !savedDoc.CanCounter || savedDoc.CounterBlockedReason != "" {
		t.Fatalf("saved event doc = %+v, want participation=tentative can_counter=true", savedDoc)
	}

	// Verify the sent METHOD:COUNTER email.
	sent := f.fake.SMTPMessages()
	if len(sent) != 1 {
		t.Fatalf("expected 1 sent SMTP message after duplicate mail counter, got %d", len(sent))
	}
	part, ct := sentCalendarPart(t, sent[0].Data)
	if !strings.Contains(ct, "method=COUNTER") {
		t.Fatalf("sent Content-Type = %q, want method=COUNTER", ct)
	}
	parsedCounter, err := calendar.ParseInvitation([]byte(part))
	if err != nil {
		t.Fatalf("ParseInvitation(sent COUNTER): %v", err)
	}
	if parsedCounter.Method != calendar.MethodCounter ||
		parsedCounter.UID != "counter-attendee-flow@example.com" ||
		parsedCounter.Event.Start != "2026-12-10T13:00:00Z" ||
		parsedCounter.Event.End != "2026-12-10T14:00:00Z" ||
		parsedCounter.Comment != "Could we do 2pm Oslo instead?" ||
		len(parsedCounter.Attendees) != 1 || parsedCounter.Attendees[0].Status != calendar.ParticipationTentative {
		t.Fatalf("sent COUNTER parsed = %+v", parsedCounter)
	}

	// 3. Propose another time from Calendar with If-Match and status=declined.
	staleHeaders := sameOriginHeaders(f.ti)
	staleHeaders["If-Match"] = `"evt_stale-0"`
	resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+savedDoc.ID+"/counter", map[string]any{
		"start":    "2026-12-11T10:00:00",
		"end":      "2026-12-11T11:00:00",
		"timezone": "Europe/Oslo",
		"status":   "declined",
	}, f.aliceCookie, staleHeaders)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "precondition_failed")

	calHeaders := sameOriginHeaders(f.ti)
	calHeaders["If-Match"] = savedDoc.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+savedDoc.ID+"/counter", map[string]any{
		"start":    "2026-12-11T10:00:00",
		"end":      "2026-12-11T11:00:00",
		"timezone": "Europe/Oslo",
		"status":   "declined",
		"comment":  "Cannot make Thursday at all, how about Friday?",
	}, f.aliceCookie, calHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterCalCounter := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if afterCalCounter.Start != "2026-12-10T09:00:00Z" || afterCalCounter.Participation != "declined" {
		t.Fatalf("after calendar counter doc = %+v, want original start and declined", afterCalCounter)
	}
	waitSendAndFollowupSync(t, f.stream)

	sent = f.fake.SMTPMessages()
	if len(sent) != 2 {
		t.Fatalf("expected 2 sent SMTP messages, got %d", len(sent))
	}
	part2, _ := sentCalendarPart(t, sent[1].Data)
	parsedCounter2, err := calendar.ParseInvitation([]byte(part2))
	if err != nil {
		t.Fatalf("ParseInvitation(second COUNTER): %v", err)
	}
	if parsedCounter2.Event.Start != "2026-12-11T09:00:00Z" ||
		len(parsedCounter2.Attendees) != 1 || parsedCounter2.Attendees[0].Status != calendar.ParticipationDeclined {
		t.Fatalf("second sent COUNTER = %+v", parsedCounter2)
	}

	// 4. Attendee receives METHOD:DECLINECOUNTER (trusted from organizer, then spoofed).
	declineICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:DECLINECOUNTER",
		"BEGIN:VEVENT",
		"UID:counter-attendee-flow@example.com",
		"DTSTAMP:20261201T120000Z",
		"SEQUENCE:1",
		"ORGANIZER;CN=Ada Organizer:mailto:ada@example.com",
		"ATTENDEE;CN=Alice:mailto:alice@example.test",
		"COMMENT:Sorry, Thursday morning is the only open slot.",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	declineMsgID := f.deliverInvitation(t, "Ada Organizer <ada@example.com>", "Declined: Architecture sync", "decline-counter-1@example.com", "DECLINECOUNTER", declineICS)
	declineView := getMailInvitation(t, f.isolationFixture, declineMsgID)
	if declineView == nil ||
		declineView.Method != calendar.MethodDeclineCounter ||
		!declineView.Trusted ||
		declineView.Comment != "Sorry, Thursday morning is the only open slot." ||
		declineView.Summary != "Architecture sync" ||
		declineView.Start != "2026-12-10T09:00:00Z" ||
		declineView.End != "2026-12-10T10:00:00Z" ||
		declineView.CanReply || declineView.CanApply || declineView.CanCounter ||
		declineView.CanAcceptCounter || declineView.CanDeclineCounter {
		t.Fatalf("trusted declinecounter view = %+v", declineView)
	}

	spoofedDeclineID := f.deliverInvitation(t, "Eve <eve@example.net>", "Spoofed Decline", "decline-counter-spoof@example.com", "DECLINECOUNTER", declineICS)
	spoofedView := getMailInvitation(t, f.isolationFixture, spoofedDeclineID)
	if spoofedView == nil || spoofedView.Method != calendar.MethodDeclineCounter || spoofedView.Trusted {
		t.Fatalf("spoofed declinecounter view = %+v, want trusted=false", spoofedView)
	}

	// 5. Removing SMTP disables can_counter with a clear blocked reason on both Mail and Calendar.
	var origSMTPHost string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT smtp_host FROM mail_accounts WHERE id = ?`, f.account.ID).Scan(&origSMTPHost); err != nil {
		t.Fatalf("read smtp_host: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE mail_accounts SET smtp_host = '' WHERE id = ?`, f.account.ID); err != nil {
		t.Fatalf("clear smtp_host: %v", err)
	}
	noSMTPMail := getMailInvitation(t, f.isolationFixture, msgID)
	if noSMTPMail == nil || noSMTPMail.CanCounter || !strings.Contains(noSMTPMail.CounterBlocked, "Set up sending") {
		t.Fatalf("no-SMTP mail view = %+v", noSMTPMail)
	}
	noSMTPCal := getCalendarEventDoc(t, f.isolationFixture, savedDoc.ID, http.StatusOK)
	if noSMTPCal.CanCounter || !strings.Contains(noSMTPCal.CounterBlockedReason, "Set up sending") {
		t.Fatalf("no-SMTP calendar doc = %+v", noSMTPCal)
	}

	// 6. Synced calendar copy disables can_counter with a synced-calendar blocked reason on both Mail and Calendar.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE mail_accounts SET smtp_host = ? WHERE id = ?`, origSMTPHost, f.account.ID); err != nil {
		t.Fatalf("restore smtp_host: %v", err)
	}
	var workspaceID string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT workspace_id FROM calendars WHERE id = ?`, cal.ID).Scan(&workspaceID); err != nil {
		t.Fatalf("read workspace_id: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES ('syc_counter_synced', ?, 'google', 'ready')`, workspaceID); err != nil {
		t.Fatalf("insert sync connection: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO dav_connections (connection_id, provider, account_label, server_url, origin, auth_kind, credential_cipher) VALUES ('syc_counter_synced', 'google', 'alice@example.test', 'https://cal.example.test/', 'https://cal.example.test', 'oauth', '')`); err != nil {
		t.Fatalf("insert dav connection: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE calendars SET sync_connection_id = 'syc_counter_synced' WHERE id = ?`, cal.ID); err != nil {
		t.Fatalf("mark calendar synced: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_writable, read_only, calendar_id) VALUES ('dco_counter_synced', 'syc_counter_synced', ?, 'calendar', 'https://cal.example.test/primary/', 'Primary', 1, 0, ?)`, workspaceID, cal.ID); err != nil {
		t.Fatalf("insert dav collection: %v", err)
	}
	syncedMail := getMailInvitation(t, f.isolationFixture, msgID)
	if syncedMail == nil || syncedMail.CanCounter || !strings.Contains(syncedMail.CounterBlocked, "synced") {
		t.Fatalf("synced mail view = %+v", syncedMail)
	}
	syncedCal := getCalendarEventDoc(t, f.isolationFixture, savedDoc.ID, http.StatusOK)
	if syncedCal.CanCounter || !strings.Contains(syncedCal.CounterBlockedReason, "synced") {
		t.Fatalf("synced calendar doc = %+v", syncedCal)
	}
	syncHeaders := sameOriginHeaders(f.ti)
	syncHeaders["If-Match"] = syncedCal.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath+"/"+syncedCal.ID+"/counter", map[string]any{
		"start":  "2026-12-12T10:00:00Z",
		"end":    "2026-12-12T11:00:00Z",
		"status": "tentative",
	}, f.aliceCookie, syncHeaders)
	assertAccountStatus(t, resp, body, http.StatusConflict, "cannot_counter")
}

// TestMailInvitationCounterOrganizerAcceptDeclineAndMoveProofHTTP exercises the
// organizer side of METHOD:COUNTER: reading proposed times, clashes against the
// proposed window, time diff (changes), untrusted sender rejection, accepting
// (moving event, bumping SEQUENCE, setting proposer ACCEPTED and others
// NEEDS-ACTION, sending updated METHOD:REQUEST), declining (leaving event
// unchanged and queuing METHOD:DECLINECOUNTER), and move-proof decision
// persistence across folder moves.
func TestMailInvitationCounterOrganizerAcceptDeclineAndMoveProofHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)

	// Identify Alice's primary Sending Identity so we can send the initial invite.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/identities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	identities := decodeIsolation[struct {
		Items []struct {
			ID    string `json:"id"`
			Email string `json:"email"`
		} `json:"items"`
	}](t, body).Items
	if len(identities) == 0 {
		t.Fatal("expected primary sending identity for Alice")
	}
	aliceIdentityID := identities[0].ID

	// 1. Alice organizes a local meeting with Bob and Carol at 10:00..11:00 UTC.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, eventWithInvitations(calendarEventsPath, aliceIdentityID), map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Quarterly roadmap",
		"start":       "2026-12-15T10:00:00",
		"end":         "2026-12-15T11:00:00",
		"timezone":    "UTC",
		"location":    "Boardroom",
		"attendees":   []string{"bob@example.org", "carol@example.org"},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	orgEvent := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	waitSendAndFollowupSync(t, f.stream)

	orgPayload, err := calendar.Inspect(orgEvent.ICalendar)
	if err != nil {
		t.Fatal(err)
	}

	// Mark Carol as ACCEPTED already, so we can verify accepting Bob's counter resets Carol to NEEDS-ACTION.
	carolReplyICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REPLY",
		"BEGIN:VEVENT",
		"UID:" + orgPayload.UID,
		"DTSTAMP:20261202T100000Z",
		"SEQUENCE:0",
		"DTSTART:20261215T100000Z",
		"DTEND:20261215T110000Z",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;CN=Carol;PARTSTAT=ACCEPTED:mailto:carol@example.org",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	carolReplyMsg := f.deliverInvitation(t, "Carol <carol@example.org>", "Accepted: Quarterly roadmap", "carol-reply-1@example.org", "REPLY", carolReplyICS)
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(carolReplyMsg)+"/apply", nil, http.StatusOK, "")

	// Seed an unrelated busy event at Bob's PROPOSED time (14:00..15:00 UTC) so clashes fire against the proposed slot.
	createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Dentist appointment",
		"start":       "2026-12-15T14:30:00",
		"end":         "2026-12-15T15:30:00",
		"timezone":    "UTC",
	}, "")

	// 2. Deliver Bob's METHOD:COUNTER proposing 14:00..15:00 UTC.
	bobCounterICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:COUNTER",
		"BEGIN:VEVENT",
		"UID:" + orgPayload.UID,
		"DTSTAMP:20261202T110000Z",
		"SEQUENCE:0",
		"DTSTART:20261215T140000Z",
		"DTEND:20261215T150000Z",
		"SUMMARY:Quarterly roadmap",
		"LOCATION:Boardroom",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;CN=Bob;PARTSTAT=TENTATIVE:mailto:bob@example.org",
		"COMMENT:Morning flight lands at noon, 2pm works much better.",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	bobCounterMsg := f.deliverInvitation(t, "Bob <bob@example.org>", "New time proposed: Quarterly roadmap", "bob-counter-1@example.org", "COUNTER", bobCounterICS)

	view := getMailInvitation(t, f.isolationFixture, bobCounterMsg)
	if view == nil ||
		view.Method != calendar.MethodCounter ||
		!view.Trusted ||
		view.Replier == nil || view.Replier.Address != "bob@example.org" || view.Replier.Status != "tentative" ||
		view.Start != "2026-12-15T10:00:00Z" || view.End != "2026-12-15T11:00:00Z" ||
		view.ProposedStart != "2026-12-15T14:00:00Z" || view.ProposedEnd != "2026-12-15T15:00:00Z" || view.ProposedAllDay ||
		view.Comment != "Morning flight lands at noon, 2pm works much better." ||
		view.CounterDecision != "" ||
		!view.CanAcceptCounter || !view.CanDeclineCounter || view.CanApply {
		t.Fatalf("organizer counter view = %+v", view)
	}
	if len(view.Clashes) != 1 || view.Clashes[0].Summary != "Dentist appointment" {
		t.Fatalf("expected Dentist appointment clash at proposed window, got %+v", view.Clashes)
	}
	if len(view.Changes) < 2 {
		t.Fatalf("expected start/end changes diff, got %+v", view.Changes)
	}

	// 3. Spoofed counter (From != proposing attendee) is untrusted and rejected with 409.
	spoofMsg := f.deliverInvitation(t, "Eve <eve@example.net>", "Spoofed counter", "spoof-counter-1@example.net", "COUNTER", bobCounterICS)
	spoofView := getMailInvitation(t, f.isolationFixture, spoofMsg)
	if spoofView == nil || spoofView.Trusted || spoofView.CanAcceptCounter || spoofView.CanDeclineCounter {
		t.Fatalf("spoofed counter view = %+v, want untrusted and non-actionable", spoofView)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(spoofMsg)+"/counter/accept", nil, http.StatusConflict, "untrusted_sender")
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(spoofMsg)+"/counter/decline", map[string]any{"comment": "no"}, http.StatusConflict, "untrusted_sender")

	// Also deliver a competing SEQUENCE:0 counter from Carol before accepting Bob's.
	carolStaleICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:COUNTER",
		"BEGIN:VEVENT",
		"UID:" + orgPayload.UID,
		"DTSTAMP:20261202T113000Z",
		"SEQUENCE:0",
		"DTSTART:20261215T160000Z",
		"DTEND:20261215T170000Z",
		"SUMMARY:Quarterly roadmap",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;CN=Carol;PARTSTAT=TENTATIVE:mailto:carol@example.org",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	carolStaleMsg := f.deliverInvitation(t, "Carol <carol@example.org>", "New time proposed: 4pm", "carol-stale-counter@example.org", "COUNTER", carolStaleICS)

	// 4. Organizer accepts Bob's counter-proposal.
	beforeCount := len(f.fake.SMTPMessages())
	acceptedView := postMailInvitation(t, f.isolationFixture, mailInvitationPath(bobCounterMsg)+"/counter/accept", nil, http.StatusOK, "")
	if acceptedView == nil || acceptedView.CounterDecision != "accepted" || acceptedView.CanAcceptCounter || acceptedView.CanDeclineCounter {
		t.Fatalf("after accept view = %+v", acceptedView)
	}
	waitSendAndFollowupSync(t, f.stream)

	// Carol's competing SEQUENCE:0 counter is now outdated and cannot be accepted or declined.
	staleView := getMailInvitation(t, f.isolationFixture, carolStaleMsg)
	if staleView == nil || staleView.CanAcceptCounter || staleView.CanDeclineCounter {
		t.Fatalf("stale competing counter view = %+v, want non-actionable", staleView)
	}
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(carolStaleMsg)+"/counter/accept", nil, http.StatusConflict, "counter_outdated")
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(carolStaleMsg)+"/counter/decline", map[string]any{}, http.StatusConflict, "counter_outdated")

	// Double-handling is rejected with 409 counter_already_handled.
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(bobCounterMsg)+"/counter/accept", nil, http.StatusConflict, "counter_already_handled")
	postMailInvitation(t, f.isolationFixture, mailInvitationPath(bobCounterMsg)+"/counter/decline", map[string]any{}, http.StatusConflict, "counter_already_handled")

	// Verify event moved to 14:00..15:00 UTC, SEQUENCE bumped to 1, Bob ACCEPTED, Carol NEEDS-ACTION.
	movedDoc := getCalendarEventDoc(t, f.isolationFixture, orgEvent.ID, http.StatusOK)
	if movedDoc.Start != "2026-12-15T14:00:00Z" || movedDoc.End != "2026-12-15T15:00:00Z" {
		t.Fatalf("event not moved to proposed time: start=%q end=%q", movedDoc.Start, movedDoc.End)
	}
	if !strings.Contains(movedDoc.ICalendar, "SEQUENCE:1") {
		t.Fatalf("expected SEQUENCE:1 after accept:\n%s", movedDoc.ICalendar)
	}
	statusByEmail := map[string]string{}
	for _, a := range movedDoc.AttendeeStatuses {
		statusByEmail[a.Email] = a.Status
	}
	if statusByEmail["bob@example.org"] != "accepted" || statusByEmail["carol@example.org"] != "needs_action" {
		t.Fatalf("attendee statuses after accept = %+v, want bob=accepted carol=needs_action", statusByEmail)
	}

	// Verify updated METHOD:REQUEST emailed to BOTH Bob and Carol.
	sent := f.fake.SMTPMessages()[beforeCount:]
	_, reqPart := sentTo(t, sent, "REQUEST", "bob@example.org", "carol@example.org")
	parsedReq, err := calendar.ParseInvitation([]byte(reqPart))
	if err != nil {
		t.Fatalf("ParseInvitation(updated REQUEST): %v", err)
	}
	if parsedReq.Sequence != 1 || parsedReq.Event.Start != "2026-12-15T14:00:00Z" || parsedReq.Event.End != "2026-12-15T15:00:00Z" {
		t.Fatalf("updated REQUEST = %+v", parsedReq)
	}

	// 5. Move-proof check: deliver a copy of Bob's counter email into Archive (new mail_messages.id).
	if err := f.box.CreateMailbox("Archive"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.box.Deliver("Archive", invitationMessage("Bob <bob@example.org>", "New time proposed: Quarterly roadmap", "bob-counter-1@example.org", "COUNTER", bobCounterICS)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	archiveFolder := listMailFoldersHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID)["Archive"]
	archivePage := listMailMessagesHTTP(t, f.isolationFixture, f.aliceCookie, "folder_id="+archiveFolder.ID)
	if len(archivePage.Items) == 0 {
		t.Fatal("expected moved counter copy in Archive")
	}
	movedView := getMailInvitation(t, f.isolationFixture, archivePage.Items[0].ID)
	if movedView == nil || movedView.CounterDecision != "accepted" || movedView.CanAcceptCounter || movedView.CanDeclineCounter {
		t.Fatalf("moved copy lost counter_decision: %+v", movedView)
	}

	// 6. Carol sends another counter-proposal and Alice declines it with a comment.
	carolCounterICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:COUNTER",
		"BEGIN:VEVENT",
		"UID:" + orgPayload.UID,
		"DTSTAMP:20261202T150000Z",
		"SEQUENCE:1",
		"DTSTART:20261216T160000Z",
		"DTEND:20261216T170000Z",
		"SUMMARY:Quarterly roadmap",
		"ORGANIZER:mailto:alice@example.test",
		"ATTENDEE;CN=Carol;PARTSTAT=DECLINED:mailto:carol@example.org",
		"COMMENT:Can we move to Wednesday?",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	carolCounterMsg := f.deliverInvitation(t, "Carol <carol@example.org>", "New time proposed: Wednesday", "carol-counter-1@example.org", "COUNTER", carolCounterICS)

	beforeDeclineCount := len(f.fake.SMTPMessages())
	declinedView := postMailInvitation(t, f.isolationFixture, mailInvitationPath(carolCounterMsg)+"/counter/decline", map[string]any{
		"comment": "We need to finalize before Wednesday.",
	}, http.StatusOK, "")
	if declinedView == nil || declinedView.CounterDecision != "declined" || declinedView.CanAcceptCounter || declinedView.CanDeclineCounter {
		t.Fatalf("after decline view = %+v", declinedView)
	}
	waitSendAndFollowupSync(t, f.stream)

	// Event stays unchanged at 14:00..15:00 UTC with the exact same ETag.
	afterDeclineDoc := getCalendarEventDoc(t, f.isolationFixture, orgEvent.ID, http.StatusOK)
	if afterDeclineDoc.ETag != movedDoc.ETag || afterDeclineDoc.Start != "2026-12-15T14:00:00Z" {
		t.Fatalf("decline mutated event: before=%q after=%q", movedDoc.ETag, afterDeclineDoc.ETag)
	}

	// Verify METHOD:DECLINECOUNTER sent to Carol with organizer's comment.
	declineSent := f.fake.SMTPMessages()[beforeDeclineCount:]
	_, decPart := sentTo(t, declineSent, "DECLINECOUNTER", "carol@example.org")
	parsedDec, err := calendar.ParseInvitation([]byte(decPart))
	if err != nil {
		t.Fatalf("ParseInvitation(sent DECLINECOUNTER): %v", err)
	}
	if parsedDec.Method != calendar.MethodDeclineCounter ||
		parsedDec.UID != orgPayload.UID ||
		parsedDec.Sequence != 1 ||
		parsedDec.Comment != "We need to finalize before Wednesday." {
		t.Fatalf("sent DECLINECOUNTER = %+v", parsedDec)
	}
}

func invitationMessageWithHeaders(from, subject, messageID, method, ics string, extraHeaders ...string) []byte {
	lines := append([]string{}, extraHeaders...)
	lines = append(lines,
		"From: "+from,
		"To: Alice <alice@example.test>",
		"Subject: "+subject,
		"Date: Fri, 20 Nov 2026 12:00:00 +0000",
		"Message-ID: <"+messageID+">",
		"MIME-Version: 1.0",
		`Content-Type: multipart/alternative; boundary="alt"`,
		"",
		"--alt",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"You have been invited.",
		"--alt",
		"Content-Type: text/calendar; charset=utf-8; method="+method,
		"",
		ics,
		"--alt--",
		"",
	)
	return []byte(strings.Join(lines, "\r\n"))
}

func countAutoApplyJobs(t *testing.T, f isolationFixture) int {
	t.Helper()
	var n int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE kind = ?`, mail.KindAutoApplyCalendarInvite,
	).Scan(&n); err != nil {
		t.Fatalf("count auto-apply jobs: %v", err)
	}
	return n
}

func triggerMailSyncAndWaitAutoApply(t *testing.T, f isolationFixture, stream *mailSSEStream, cookie *http.Cookie, accountID string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+accountID+"/sync", nil, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	var synced, applied bool
	for !synced || !applied {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for sync+auto-apply (synced=%v applied=%v): %v", synced, applied, t.Context().Err())
		case err := <-stream.errCh:
			t.Fatalf("SSE stream error waiting for sync+auto-apply: %v", err)
		case frame, ok := <-stream.events:
			if !ok {
				t.Fatalf("SSE stream closed waiting for sync+auto-apply (synced=%v applied=%v)", synced, applied)
			}
			if frame.Event != sse.EventJobUpdated {
				continue
			}
			var ev sse.JobUpdatedEvent
			if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil {
				continue
			}
			switch ev.Status {
			case "succeeded", "failed", "cancelled":
				if ev.Kind != mail.KindSyncAccount && ev.Kind != mail.KindAutoApplyCalendarInvite {
					continue
				}
				if ev.Status != "succeeded" {
					t.Fatalf("job %s (%s) finished with status %q, want succeeded (err=%s)", ev.JobID, ev.Kind, ev.Status, jobError(ev.LastError))
				}
				if ev.Kind == mail.KindSyncAccount {
					synced = true
				} else {
					applied = true
				}
			}
		}
	}
}

func findMessageInFolderBySubject(t *testing.T, f isolationFixture, accountID, folderName, subject string) string {
	t.Helper()
	folder := listMailFoldersHTTP(t, f, f.aliceCookie, accountID)[folderName]
	page := listMailMessagesHTTP(t, f, f.aliceCookie, "folder_id="+folder.ID)
	for _, m := range page.Items {
		if m.Subject == subject {
			return m.ID
		}
	}
	t.Fatalf("%q not found in %s: %+v", subject, folderName, page.Items)
	return ""
}

func setAutoApplyPreferenceHTTP(t *testing.T, f isolationFixture, enabled bool) settings.Preferences {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"calendar_auto_apply_trusted_mail_updates": enabled,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[settings.Preferences](t, body)
}

func TestMailInvitationAutoApplyEndToEnd(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	f := newComposeFixtureWith(t, fakemail.Options{DisableIdle: true}, nil, testutil.WithStartTime(now))
	cal := createCalendarHTTP(t, f.isolationFixture)

	// Ensure Junk, Trash, and Archive mailboxes exist and are synced before incremental tests.
	for _, mb := range []struct {
		name string
		attr imap.MailboxAttr
	}{
		{"Junk", imap.MailboxAttrJunk},
		{"Trash", imap.MailboxAttrTrash},
		{"Archive", imap.MailboxAttrArchive},
	} {
		if err := f.box.CreateMailbox(mb.name, mb.attr); err != nil {
			t.Fatal(err)
		}
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")

	// Default preference is false.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if prefs := decodeIsolation[settings.Preferences](t, body); prefs.CalendarAutoApplyTrustedMailUpdates {
		t.Fatalf("default calendar_auto_apply_trusted_mail_updates = true, want false")
	}

	// Seed an initial invitation and accept it so it is saved in Alice's local Calendar.
	req0 := imipFixture(t, "request-timezone.ics")
	if _, err := f.box.Deliver("INBOX", invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "Initial design review", "auto-init-0@example.com", "REQUEST", req0,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com",
	), fakemail.WithInternalDate(now)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	initMsgID := findMessageInFolderBySubject(t, f.isolationFixture, f.account.ID, "INBOX", "Initial design review")
	answered := postMailInvitation(t, f.isolationFixture, mailInvitationPath(initMsgID)+"/response", map[string]string{
		"status": "accepted", "calendar_id": cal.ID,
	}, http.StatusOK, "")
	if answered == nil || answered.Saved == nil {
		t.Fatalf("accepting initial invite = %+v", answered)
	}
	eventID := answered.Saved.EventID
	waitSendAndFollowupSync(t, f.stream)

	// 1. With setting OFF (default), a verified update does NOT enqueue a job and preserves manual Apply.
	req1 := imipFixture(t, "request-update.ics")
	if _, err := f.box.Deliver("INBOX", invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "Update while off", "auto-off-1@example.com", "REQUEST", req1,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com",
	), fakemail.WithInternalDate(now.Add(time.Minute))); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	if n := countAutoApplyJobs(t, f.isolationFixture); n != 0 {
		t.Fatalf("auto-apply jobs while Off = %d, want 0", n)
	}
	offMsgID := findMessageInFolderBySubject(t, f.isolationFixture, f.account.ID, "INBOX", "Update while off")
	offView := getMailInvitation(t, f.isolationFixture, offMsgID)
	if offView == nil || !offView.CanApply || offView.AutoApplied {
		t.Fatalf("view while Off = %+v, want can_apply=true auto_applied=false", offView)
	}

	// Enable calendar_auto_apply_trusted_mail_updates.
	if updated := setAutoApplyPreferenceHTTP(t, f.isolationFixture, true); !updated.CalendarAutoApplyTrustedMailUpdates {
		t.Fatalf("updated preference = %+v, want true", updated)
	}

	// 2. Unverified sender (SPF header.from only, untrusted authserv-id, dmarc=fail, misaligned DKIM)
	//    never enqueues a job and preserves manual Apply.
	for i, tc := range []struct {
		name   string
		header string
	}{
		{"SPF header.from only", "Authentication-Results: mx.example.test; spf=pass header.from=example.com"},
		{"Untrusted authserv-id", "Authentication-Results: evil.example; dmarc=pass header.from=example.com"},
		{"DMARC fail", "Authentication-Results: mx.example.test; dmarc=fail header.from=example.com; dkim=pass header.d=example.com"},
		{"Misaligned DKIM", "Authentication-Results: mx.example.test; dkim=pass header.d=other.example"},
	} {
		if _, err := f.box.Deliver("INBOX", invitationMessageWithHeaders(
			"Ada Organizer <ada@example.com>", tc.name, "auto-unver-"+string(rune('a'+i))+"@example.com", "REQUEST", req1,
			tc.header,
		), fakemail.WithInternalDate(now.Add(time.Duration(i+2)*time.Minute))); err != nil {
			t.Fatal(err)
		}
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	if n := countAutoApplyJobs(t, f.isolationFixture); n != 0 {
		t.Fatalf("unverified messages enqueued %d auto-apply jobs, want 0", n)
	}
	unverMsgID := findMessageInFolderBySubject(t, f.isolationFixture, f.account.ID, "INBOX", "SPF header.from only")
	unverView := getMailInvitation(t, f.isolationFixture, unverMsgID)
	if unverView == nil || !unverView.CanApply || unverView.AutoApplied {
		t.Fatalf("unverified view = %+v, want can_apply=true auto_applied=false", unverView)
	}

	// 3. Spam, Trash, and older-than-arrival-floor (backfill) messages never enqueue jobs.
	if _, err := f.box.Deliver("Junk", invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "Verified in spam", "auto-spam-1@example.com", "REQUEST", req1,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com",
	), fakemail.WithInternalDate(now.Add(10*time.Minute))); err != nil {
		t.Fatal(err)
	}
	if _, err := f.box.Deliver("Trash", invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "Verified in trash", "auto-trash-1@example.com", "REQUEST", req1,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com",
	), fakemail.WithInternalDate(now.Add(10*time.Minute))); err != nil {
		t.Fatal(err)
	}
	if _, err := f.box.Deliver("INBOX", invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "Verified backfill old", "auto-old-1@example.com", "REQUEST", req1,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com",
	), fakemail.WithInternalDate(now.Add(-2*time.Hour))); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	if n := countAutoApplyJobs(t, f.isolationFixture); n != 0 {
		t.Fatalf("spam/trash/backfill enqueued %d auto-apply jobs, want 0", n)
	}
	// Event is still at SEQUENCE:0 (17:00 UTC).
	docBefore := getCalendarEventDoc(t, f.isolationFixture, eventID, http.StatusOK)
	if docBefore.Start != "2026-12-03T17:00:00Z" || !strings.Contains(docBefore.ICalendar, "SEQUENCE:0") {
		t.Fatalf("event unexpectedly changed before verified arrival: start=%q ical=\n%s", docBefore.Start, docBefore.ICalendar)
	}

	// 4. Verified update (relaxed-aligned DKIM without DMARC) arrives -> auto-applied!
	if _, err := f.box.Deliver("INBOX", invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "Verified DKIM update", "auto-apply-req1@example.com", "REQUEST", req1,
		"Authentication-Results: mx.example.test; dmarc=none; dkim=pass header.d=mail.example.com",
	), fakemail.WithInternalDate(now.Add(15*time.Minute))); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitAutoApply(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID)

	docAfter := getCalendarEventDoc(t, f.isolationFixture, eventID, http.StatusOK)
	if docAfter.Start != "2026-12-03T19:00:00Z" || !strings.Contains(docAfter.ICalendar, "SEQUENCE:1") {
		t.Fatalf("event not auto-updated: start=%q ical=\n%s", docAfter.Start, docAfter.ICalendar)
	}
	req1MsgID := findMessageInFolderBySubject(t, f.isolationFixture, f.account.ID, "INBOX", "Verified DKIM update")
	req1View := getMailInvitation(t, f.isolationFixture, req1MsgID)
	if req1View == nil || !req1View.AutoApplied || req1View.CanApply || req1View.State != "current" {
		t.Fatalf("after auto-apply view = %+v", req1View)
	}

	// 5. Move-proof check: copy into Archive (new mail_messages.id) keeps auto_applied=true
	//    and does not enqueue a stray auto-apply job.
	jobsBeforeArchive := countAutoApplyJobs(t, f.isolationFixture)
	if _, err := f.box.Deliver("Archive", invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "Verified DKIM update moved", "auto-apply-req1@example.com", "REQUEST", req1,
		"Authentication-Results: mx.example.test; dmarc=none; dkim=pass header.d=mail.example.com",
	), fakemail.WithInternalDate(now.Add(16*time.Minute))); err != nil {
		t.Fatal(err)
	}
	// Also verify that an old message moved into a previously empty non-Inbox folder
	// (older than Archive's last_synced_at) does not enqueue an auto-apply job (M2).
	if _, err := f.box.Deliver("Archive", invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "Old archived invite", "auto-old-archive@example.com", "REQUEST", req1,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com",
	), fakemail.WithInternalDate(now.Add(-2*time.Hour))); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	if n := countAutoApplyJobs(t, f.isolationFixture); n != jobsBeforeArchive {
		t.Fatalf("Archive copies enqueued stray auto-apply jobs: got %d, want %d", n, jobsBeforeArchive)
	}
	movedID := findMessageInFolderBySubject(t, f.isolationFixture, f.account.ID, "Archive", "Verified DKIM update moved")
	movedView := getMailInvitation(t, f.isolationFixture, movedID)
	if movedView == nil || !movedView.AutoApplied {
		t.Fatalf("moved copy lost auto_applied: %+v", movedView)
	}

	// 6. Unknown UID verified REQUEST never creates a new event.
	unknownICS := strings.Replace(req0, "UID:design-review-1@example.com", "UID:unknown-brand-new@example.com", 1)
	if _, err := f.box.Deliver("INBOX", invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "Unknown UID invite", "auto-unknown@example.com", "REQUEST", unknownICS,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com",
	), fakemail.WithInternalDate(now.Add(17*time.Minute))); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitAutoApply(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID)
	var unknownCount int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM calendar_events WHERE uid = ?`, "unknown-brand-new@example.com",
	).Scan(&unknownCount); err != nil || unknownCount != 0 {
		t.Fatalf("unknown UID created event(s): count=%d err=%v", unknownCount, err)
	}
	unknownMsgID := findMessageInFolderBySubject(t, f.isolationFixture, f.account.ID, "INBOX", "Unknown UID invite")
	unknownView := getMailInvitation(t, f.isolationFixture, unknownMsgID)
	if unknownView == nil || unknownView.AutoApplied || unknownView.Saved != nil || unknownView.State != "new" {
		t.Fatalf("unknown UID view = %+v", unknownView)
	}

	// 7. COUNTER and DECLINECOUNTER are never auto-applied.
	counterICS := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:COUNTER",
		"BEGIN:VEVENT",
		"UID:design-review-1@example.com",
		"DTSTAMP:20261202T120000Z",
		"SEQUENCE:1",
		"DTSTART:20261203T210000Z",
		"DTEND:20261203T220000Z",
		"SUMMARY:Design review",
		"ORGANIZER:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=TENTATIVE:mailto:alice@example.test",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	if _, err := f.box.Deliver("INBOX", invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "Verified counter", "auto-counter@example.com", "COUNTER", counterICS,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com",
	), fakemail.WithInternalDate(now.Add(18*time.Minute))); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitAutoApply(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID)
	docAfterCounter := getCalendarEventDoc(t, f.isolationFixture, eventID, http.StatusOK)
	if docAfterCounter.ETag != docAfter.ETag {
		t.Fatalf("COUNTER mutated event: etag %q -> %q", docAfter.ETag, docAfterCounter.ETag)
	}
	counterMsgID := findMessageInFolderBySubject(t, f.isolationFixture, f.account.ID, "INBOX", "Verified counter")
	if v := getMailInvitation(t, f.isolationFixture, counterMsgID); v == nil || v.AutoApplied {
		t.Fatalf("COUNTER view = %+v, want auto_applied=false", v)
	}

	// 8. Verified CANCEL (via SPF smtp.mailfrom) removes the event directly (skipping Trash) and sets auto_applied.
	cancelICS := imipFixture(t, "cancel.ics")
	if _, err := f.box.Deliver("INBOX", invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "Verified cancel", "auto-cancel-2@example.com", "CANCEL", cancelICS,
		"Authentication-Results: mx.example.test; spf=pass smtp.mailfrom=bounce@sub.example.com",
	), fakemail.WithInternalDate(now.Add(19*time.Minute))); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitAutoApply(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID)
	getCalendarEventDoc(t, f.isolationFixture, eventID, http.StatusNotFound)
	cancelMsgID := findMessageInFolderBySubject(t, f.isolationFixture, f.account.ID, "INBOX", "Verified cancel")
	cancelView := getMailInvitation(t, f.isolationFixture, cancelMsgID)
	if cancelView == nil || !cancelView.AutoApplied || cancelView.CanApply {
		t.Fatalf("after auto-cancel view = %+v", cancelView)
	}

	// 9. POP3 arrival: verified update arrives after initial sync and auto-applies!
	popFake, err := fakemail.Start(fakemail.Options{
		Hostnames:   []string{"pop.example.test"},
		DisableIdle: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start(pop3): %v", err)
	}
	t.Cleanup(func() { _ = popFake.Close() })
	popMailBox, err := popFake.AddAccount("alice-pop@example.test", "pop-pw")
	if err != nil {
		t.Fatal(err)
	}
	popFixture := newSingleUserFixture(t,
		testutil.WithStartTime(now),
		testutil.WithProviderNetwork(popFake.ProviderNetwork(true, "pop.example.test")),
	)
	popCal := createCalendarHTTP(t, popFixture)
	setAutoApplyPreferenceHTTP(t, popFixture, true)
	popStream := openMailSSE(t, popFixture, popFixture.aliceCookie)
	popAcct := createMailAccountHTTP(t, popFixture, popFixture.aliceCookie, map[string]any{
		"name":          "POP3",
		"email":         "alice-pop@example.test",
		"provider":      mail.ProviderPOP3,
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice-pop@example.test",
		"imap_password": "pop-pw",
	})
	// Initial POP3 sync completes backfill (sets inbox.last_synced_at).
	triggerMailSyncAndWaitSSE(t, popFixture, popStream, popFixture.aliceCookie, popAcct.ID, "succeeded")

	// Save initial local event for POP3 test.
	popReq0 := strings.Replace(req0, "UID:design-review-1@example.com", "UID:pop3-auto-uid@example.com", 1)
	popReq0 = strings.ReplaceAll(popReq0, "mailto:alice@example.test", "mailto:alice-pop@example.test")
	popReq1 := strings.Replace(req1, "UID:design-review-1@example.com", "UID:pop3-auto-uid@example.com", 1)
	popReq1 = strings.ReplaceAll(popReq1, "mailto:alice@example.test", "mailto:alice-pop@example.test")
	parsedPop0, err := calendar.ParseInvitation([]byte(popReq0))
	if err != nil {
		t.Fatalf("ParseInvitation(popReq0): %v", err)
	}
	popPayload, err := calendar.Inspect(parsedPop0.Stored)
	if err != nil {
		t.Fatalf("Inspect(popReq0): %v", err)
	}
	var popEventID string
	if err := popFixture.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := popFixture.ti.Instance.Calendar().InsertEventTx(ctx, q, calendar.OriginInvitation(), popFixture.alice.WorkspaceID, popCal.ID, id.MustNew(id.PrefixEvent), "", popPayload)
		if err != nil {
			return err
		}
		popEventID = row.ID
		return nil
	}); err != nil {
		t.Fatalf("seed pop3 event: %v", err)
	}

	// Deliver verified update to POP3 maildrop -> incremental POP3 sync enqueues & auto-applies!
	popMailBox.DeliverPOP3(invitationMessageWithHeaders(
		"Ada Organizer <ada@example.com>", "POP3 verified update", "pop3-update-1@example.com", "REQUEST", popReq1,
		"Authentication-Results: pop.example.test; dmarc=pass header.from=example.com",
	))
	triggerMailSyncAndWaitAutoApply(t, popFixture, popStream, popFixture.aliceCookie, popAcct.ID)
	popDoc := getCalendarEventDoc(t, popFixture, popEventID, http.StatusOK)
	if popDoc.Start != "2026-12-03T19:00:00Z" || !strings.Contains(popDoc.ICalendar, "SEQUENCE:1") {
		t.Fatalf("POP3 event not auto-updated: start=%q ical=\n%s", popDoc.Start, popDoc.ICalendar)
	}
	popMsgID := findMessageInFolderBySubject(t, popFixture, popAcct.ID, "INBOX", "POP3 verified update")
	if v := getMailInvitation(t, popFixture, popMsgID); v == nil || !v.AutoApplied || v.CanApply {
		t.Fatalf("POP3 auto-applied view = %+v", v)
	}
}

func TestMailInvitationResponseIdempotencyHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	cal := createCalendarHTTP(t, f.isolationFixture)

	inviteID := f.deliverInvitation(
		t,
		"Ada Organizer <ada@example.com>",
		"Invitation: Design review",
		"invite-idem-1@example.com",
		"REQUEST",
		imipFixture(t, "request-timezone.ics"),
	)
	respPath := mailInvitationPath(inviteID) + "/response"

	const key1 = "3f2504e0-4f89-41d3-9a0c-0305e82c3301"
	const key2 = "6ba7b810-9dad-41d1-80b4-00c04fd430c8"
	acceptBody := map[string]any{"status": "accepted", "calendar_id": cal.ID}
	declineBody := map[string]any{"status": "declined", "calendar_id": cal.ID}
	tentativeBody := map[string]any{"status": "tentative", "calendar_id": cal.ID}

	postWithKey := func(payload any, key string, wantStatus int, wantCode string) *httpapi.MailInvitation {
		t.Helper()
		headers := sameOriginHeaders(f.ti)
		if key != "" {
			headers["Idempotency-Key"] = key
		}
		resp, body := doJSONReq(t, f.ti, http.MethodPost, respPath, payload, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, wantStatus, wantCode)
		if wantStatus != http.StatusOK {
			return nil
		}
		return decodeIsolation[struct {
			Invitation *httpapi.MailInvitation `json:"invitation"`
		}](t, body).Invitation
	}

	// Malformed Idempotency-Key is rejected before modifying anything.
	postWithKey(acceptBody, "not-a-uuid", http.StatusUnprocessableEntity, "invalid_idempotency_key")
	if got := countOutbox(t, f.isolationFixture); got != 0 {
		t.Fatalf("outbox count after invalid key = %d, want 0", got)
	}

	// Duplicate Idempotency-Key headers are rejected with 422 invalid_idempotency_key.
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
	if got := countOutbox(t, f.isolationFixture); got != 0 {
		t.Fatalf("outbox count after duplicate header = %d, want 0", got)
	}

	// First response with key1 saves the event and queues one organizer email.
	first := postWithKey(acceptBody, key1, http.StatusOK, "")
	if first == nil || first.Status != "accepted" || first.Saved == nil || first.Saved.CalendarID != cal.ID {
		t.Fatalf("first response = %+v", first)
	}
	waitSendAndFollowupSync(t, f.stream)
	if got := countOutbox(t, f.isolationFixture); got != 1 {
		t.Fatalf("outbox count after first response = %d, want 1", got)
	}
	if got := len(f.fake.SMTPMessages()); got != 1 {
		t.Fatalf("SMTP count after first response = %d, want 1", got)
	}

	// Repeating the same request with key1 within 24h returns the same response
	// and queues zero duplicate organizer emails.
	f.ti.Clock.Advance(1 * time.Hour)
	replayed := postWithKey(acceptBody, key1, http.StatusOK, "")
	if replayed == nil || replayed.Status != first.Status || replayed.Saved == nil || replayed.Saved.EventID != first.Saved.EventID {
		t.Fatalf("replayed response = %+v, want %+v", replayed, first)
	}
	if got := countOutbox(t, f.isolationFixture); got != 1 {
		t.Fatalf("outbox count after replay = %d, want 1", got)
	}
	if got := len(f.fake.SMTPMessages()); got != 1 {
		t.Fatalf("SMTP count after replay = %d, want 1", got)
	}

	// Reusing key1 with a different payload returns 422 idempotency_key_reused
	// and queues zero additional emails.
	postWithKey(declineBody, key1, http.StatusUnprocessableEntity, "idempotency_key_reused")
	if got := countOutbox(t, f.isolationFixture); got != 1 {
		t.Fatalf("outbox count after conflict = %d, want 1", got)
	}

	// Changing answer with a new key2 updates the event and sends one new email.
	declined := postWithKey(declineBody, key2, http.StatusOK, "")
	if declined == nil || declined.Status != "declined" {
		t.Fatalf("declined response = %+v", declined)
	}
	waitSendAndFollowupSync(t, f.stream)
	if got := countOutbox(t, f.isolationFixture); got != 2 {
		t.Fatalf("outbox count after key2 decline = %d, want 2", got)
	}
	if got := len(f.fake.SMTPMessages()); got != 2 {
		t.Fatalf("SMTP count after key2 decline = %d, want 2", got)
	}

	// A stale mobile retry of key1 (still within 24h) replays the cached key1
	// response without reverting the event back to accepted or sending a 3rd email.
	f.ti.Clock.Advance(22*time.Hour + 59*time.Minute)
	staleReplay := postWithKey(acceptBody, key1, http.StatusOK, "")
	if staleReplay == nil || staleReplay.Status != "accepted" {
		t.Fatalf("stale replay = %+v, want cached accepted response", staleReplay)
	}
	if got := countOutbox(t, f.isolationFixture); got != 2 {
		t.Fatalf("outbox count after stale key1 replay = %d, want 2", got)
	}
	if got := len(f.fake.SMTPMessages()); got != 2 {
		t.Fatalf("SMTP count after stale key1 replay = %d, want 2", got)
	}
	if live := getMailInvitation(t, f.isolationFixture, inviteID); live == nil || live.Status != "declined" {
		t.Fatalf("live invitation after stale key1 replay = %+v, want declined", live)
	}

	// Past 24h from key1 creation, key1 expires cleanly and allows a new response.
	f.ti.Clock.Advance(2 * time.Minute)
	afterExpiry := postWithKey(tentativeBody, key1, http.StatusOK, "")
	if afterExpiry == nil || afterExpiry.Status != "tentative" {
		t.Fatalf("post-expiry response = %+v, want tentative", afterExpiry)
	}
	waitSendAndFollowupSync(t, f.stream)
	if got := countOutbox(t, f.isolationFixture); got != 3 {
		t.Fatalf("outbox count after post-expiry response = %d, want 3", got)
	}
	if got := len(f.fake.SMTPMessages()); got != 3 {
		t.Fatalf("SMTP count after post-expiry response = %d, want 3", got)
	}
}

func TestMailInvitationResponseIdempotencyWorkspaceIsolationHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeIsolationFixture(t, nil)
	aliceCal := createCalendarHTTP(t, f.isolationFixture)

	inviteID := f.deliverInvitation(
		t,
		"Ada Organizer <ada@example.com>",
		"Invitation: Workspace isolation check",
		"invite-idem-iso@example.com",
		"REQUEST",
		imipFixture(t, "request-timezone.ics"),
	)
	respPath := mailInvitationPath(inviteID) + "/response"
	const sharedKey = "550e8400-e29b-41d4-a716-446655440099"

	// Alice answers with sharedKey.
	aliceHeaders := sameOriginHeaders(f.ti)
	aliceHeaders["Idempotency-Key"] = sharedKey
	resp, body := doJSONReq(t, f.ti, http.MethodPost, respPath, map[string]any{
		"status":      "accepted",
		"calendar_id": aliceCal.ID,
	}, f.aliceCookie, aliceHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitSendAndFollowupSync(t, f.stream)

	// Bob in another Workspace cannot replay Alice's cached response using sharedKey
	// against Alice's message (must receive 404 not_found, not Alice's cached body).
	bobHeaders := sameOriginHeaders(f.ti)
	bobHeaders["Idempotency-Key"] = sharedKey
	resp, body = doJSONReq(t, f.ti, http.MethodPost, respPath, map[string]any{
		"status":      "accepted",
		"calendar_id": aliceCal.ID,
	}, f.bobCookie, bobHeaders)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if bytes.Contains(body, []byte("Design review")) || bytes.Contains(body, []byte(aliceCal.ID)) {
		t.Fatalf("cross-Workspace response leaked Alice's cached invitation body: %s", body)
	}

	// Concurrent duplicate requests with a fresh key in Alice's Workspace serialize
	// inside the single write transaction and send only one organizer email.
	const concurrentKey = "550e8400-e29b-41d4-a716-446655440100"
	const workers = 4
	results := make(chan int, workers)
	for range workers {
		go func() {
			hdrs := sameOriginHeaders(f.ti)
			hdrs["Idempotency-Key"] = concurrentKey
			r, _ := doJSONReq(t, f.ti, http.MethodPost, respPath, map[string]any{
				"status":      "declined",
				"calendar_id": aliceCal.ID,
			}, f.aliceCookie, hdrs)
			results <- r.StatusCode
		}()
	}
	for range workers {
		if code := <-results; code != http.StatusOK {
			t.Fatalf("concurrent idempotent response status = %d, want 200", code)
		}
	}
	waitSendAndFollowupSync(t, f.stream)
	if got := countOutbox(t, f.isolationFixture); got != 2 {
		t.Fatalf("outbox count after concurrent duplicate responses = %d, want 2", got)
	}
	if got := len(f.fake.SMTPMessages()); got != 2 {
		t.Fatalf("SMTP count after concurrent duplicate responses = %d, want 2", got)
	}
}

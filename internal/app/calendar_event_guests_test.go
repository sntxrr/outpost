package app_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// TestCalendarEventGuestsContractAndLifecycleHTTP verifies the additive wire
// contract (attendees + attendee_statuses preserved with self intact, additive
// is_self and has_guests), case-insensitive self matching across ORGANIZER,
// Workspace Sending Identities, and synced Calendar account emails,
// Event <-> Sent Invitation promotion/reversion without ever emailing self,
// and the OriginMCP gate on solo synced events vs received invitations.
func TestCalendarEventGuestsContractAndLifecycleHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	f.setUndoDelay(t, 30)

	cal := createCalendarHTTP(t, f.isolationFixture)
	eventsIdentity := createIdentityHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"account_id": f.account.ID, "email": "events@example.test", "display_name": "Alice Events",
	}, http.StatusCreated, "")

	// Seed a synced Google Calendar in Alice's workspace whose provider account
	// email is distinct from her Mail Sending Identities.
	syncedCal := createCalendarHTTP(t, f.isolationFixture)
	const syncedAccountEmail = "alice.google@gmail.test"
	if err := f.ti.Instance.Calendar().Store().WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		connID, err := id.New(id.PrefixSyncConnection)
		if err != nil {
			return err
		}
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID:          connID,
			WorkspaceID: f.alice.WorkspaceID,
			Kind:        "google",
		}); err != nil {
			return err
		}
		if err := q.CreateDAVConnection(ctx, sqlcgen.CreateDAVConnectionParams{
			ConnectionID:     connID,
			Provider:         "google",
			AccountLabel:     syncedAccountEmail,
			ServerUrl:        "https://www.googleapis.com/calendar/v3",
			Origin:           "https://www.googleapis.com",
			AuthKind:         "oauth",
			CredentialCipher: "sealed",
		}); err != nil {
			return err
		}
		if _, err := q.LinkDAVCalendar(ctx, sqlcgen.LinkDAVCalendarParams{
			WorkspaceID:  f.alice.WorkspaceID,
			ID:           syncedCal.ID,
			Color:        syncedCal.Color,
			ReadOnly:     false,
			ConnectionID: sql.NullString{String: connID, Valid: true},
		}); err != nil {
			return err
		}
		colID, err := id.New(id.PrefixSyncCollection)
		if err != nil {
			return err
		}
		if _, err := q.UpsertDAVCollection(ctx, sqlcgen.UpsertDAVCollectionParams{
			ID:             colID,
			ConnectionID:   connID,
			WorkspaceID:    f.alice.WorkspaceID,
			Pillar:         "calendar",
			Href:           "https://www.googleapis.com/calendar/v3/calendars/primary",
			RemoteName:     "Primary",
			RemoteWritable: true,
		}); err != nil {
			return err
		}
		_, err = q.FollowDAVCollection(ctx, sqlcgen.FollowDAVCollectionParams{
			WorkspaceID: f.alice.WorkspaceID,
			ID:          colID,
			CalendarID:  sql.NullString{String: syncedCal.ID, Valid: true},
		})
		return err
	}); err != nil {
		t.Fatalf("seed synced google calendar: %v", err)
	}

	// 1. Contract check on solo Google-synced event: self stays in `attendees`
	// and `attendee_statuses` on the wire with PARTSTAT preserved, while
	// `is_self: true` and `has_guests: false`.
	rawSoloSynced := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\n" +
		"UID:wire-solo-synced@example.test\r\nDTSTAMP:20261201T090000Z\r\n" +
		"DTSTART:20261215T100000Z\r\nDTEND:20261215T110000Z\r\nSUMMARY:Solo Synced Focus\r\n" +
		"ORGANIZER:mailto:alice.google@gmail.test\r\n" +
		"ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:Alice.Google@Gmail.TEST\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"
	soloSynced := createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": syncedCal.ID,
		"icalendar":   rawSoloSynced,
	}, "")

	// Inspect raw JSON wire contract directly to prove explicit boolean fields
	// and unchanged attendees/attendee_statuses keys.
	resp, rawBody := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+soloSynced.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, rawBody, http.StatusOK, "")
	var wire map[string]any
	if err := json.Unmarshal(rawBody, &wire); err != nil {
		t.Fatalf("decode raw event JSON: %v", err)
	}
	hasGuestsVal, hasGuestsPresent := wire["has_guests"].(bool)
	if !hasGuestsPresent || hasGuestsVal {
		t.Fatalf("wire has_guests = %v (present=%v), want explicit false: %s", wire["has_guests"], hasGuestsPresent, rawBody)
	}
	gotDoc := decodeIsolation[httpapi.CalendarEventDocument](t, rawBody)
	if !slices.Equal(gotDoc.Attendees, []string{"Alice.Google@Gmail.TEST"}) {
		t.Fatalf("wire attendees = %v, want self preserved [Alice.Google@Gmail.TEST]", gotDoc.Attendees)
	}
	if len(gotDoc.AttendeeStatuses) != 1 || !gotDoc.AttendeeStatuses[0].IsSelf || gotDoc.AttendeeStatuses[0].Status != calendar.ParticipationAccepted {
		t.Fatalf("wire attendee_statuses = %+v, want single accepted self entry", gotDoc.AttendeeStatuses)
	}

	// PATCH summary on solo synced event preserves self ATTENDEE/RSVP on the wire.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = gotDoc.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+gotDoc.ID, map[string]any{
		"summary": "Solo Synced Focus (Edited)",
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	editedSynced := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if editedSynced.HasGuests || !slices.Equal(editedSynced.Attendees, []string{"Alice.Google@Gmail.TEST"}) {
		t.Fatalf("PATCH dropped self or flipped has_guests: has_guests=%v attendees=%v", editedSynced.HasGuests, editedSynced.Attendees)
	}
	if len(editedSynced.AttendeeStatuses) != 1 || !editedSynced.AttendeeStatuses[0].IsSelf || editedSynced.AttendeeStatuses[0].Status != calendar.ParticipationAccepted {
		t.Fatalf("PATCH attendee_statuses = %+v, want preserved accepted self", editedSynced.AttendeeStatuses)
	}

	// Summaries on GET /events and GET /occurrences report has_guests: false.
	listed := listCalendarEventsHTTP(t, f.isolationFixture)
	if len(listed) != 1 || listed[0].HasGuests {
		t.Fatalf("GET /calendar/events = %+v, want 1 item with has_guests=false", listed)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/calendar/occurrences?start=2026-12-10&end=2026-12-20&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	occPage := decodeIsolation[httpapi.CalendarOccurrencePage](t, body)
	if len(occPage.Items) != 1 || occPage.Items[0].HasGuests {
		t.Fatalf("GET /calendar/occurrences = %+v, want 1 item with has_guests=false", occPage.Items)
	}

	// 2. OriginMCP allows editing solo synced event, blocks adding an external
	// guest, and blocks editing a received 1-on-1 invitation.
	mcpOrigin := calendar.OriginMCP(f.alice.ID)
	authReq := httptest.NewRequest(http.MethodGet, "/", nil)
	authReq.AddCookie(f.aliceCookie)
	sessionPrincipal, err := f.ti.Instance.Auth().Authenticate(t.Context(), authReq)
	if err != nil {
		t.Fatalf("authenticate alice session: %v", err)
	}
	mcpEdited, err := f.ti.Instance.Calendar().EditEvent(t.Context(), sessionPrincipal, mcpOrigin, editedSynced.ID, editedSynced.ETag, calendar.EventScope{}, calendar.Fields{
		Summary: strPtrApp("Solo Synced Via MCP"),
	}, nil)
	if err != nil {
		t.Fatalf("OriginMCP EditEvent on solo synced event failed: %v", err)
	}
	if _, err := f.ti.Instance.Calendar().EditEvent(t.Context(), sessionPrincipal, mcpOrigin, mcpEdited.ID, calendar.CollectionETag(mcpEdited.ID, mcpEdited.Version), calendar.EventScope{}, calendar.Fields{
		Attendees: []string{"Alice.Google@Gmail.TEST", "bob@example.org"},
	}, nil); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
		t.Fatalf("OriginMCP adding external guest: got %v, want ErrMCPAttendeesForbidden", err)
	}

	rawReceived := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\n" +
		"UID:received-1on1@example.test\r\nDTSTAMP:20261201T090000Z\r\n" +
		"DTSTART:20261216T100000Z\r\nDTEND:20261216T110000Z\r\nSUMMARY:Invite From Eve\r\n" +
		"ORGANIZER:mailto:eve@external.org\r\n" +
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice.google@gmail.test\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"
	receivedEvent := createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": syncedCal.ID,
		"icalendar":   rawReceived,
	}, "")
	// Contract check for 1-on-1 received invitation whose external organizer is not
	// listed as an attendee: has_guests is false while participation is non-empty
	// and self attendee has is_self: true.
	gotReceived := getCalendarEventDoc(t, f.isolationFixture, receivedEvent.ID, http.StatusOK)
	if gotReceived.HasGuests {
		t.Fatalf("1-on-1 received invite without organizer attendee: has_guests = true, want false")
	}
	if gotReceived.Participation != calendar.ParticipationNeedsAction {
		t.Fatalf("1-on-1 received invite participation = %q, want %q", gotReceived.Participation, calendar.ParticipationNeedsAction)
	}
	if len(gotReceived.AttendeeStatuses) != 1 || !gotReceived.AttendeeStatuses[0].IsSelf {
		t.Fatalf("1-on-1 received invite attendee_statuses = %+v, want single self attendee", gotReceived.AttendeeStatuses)
	}
	if gotReceived.Organizer != "eve@external.org" {
		t.Fatalf("1-on-1 received invite organizer = %q, want eve@external.org", gotReceived.Organizer)
	}
	if _, err := f.ti.Instance.Calendar().EditEvent(t.Context(), sessionPrincipal, mcpOrigin, receivedEvent.ID, receivedEvent.ETag, calendar.EventScope{}, calendar.Fields{
		Summary: strPtrApp("Tampered"),
	}, nil); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
		t.Fatalf("OriginMCP editing received 1-on-1 invite: got %v, want ErrMCPAttendeesForbidden", err)
	}

	// 3. Local Event <-> Sent Invitation lifecycle via HTTP + real fakemail SMTP:
	// self attendees (case-insensitive Sending Identities + synced account) remain
	// in `attendees` on the wire, have `is_self: true`, and are NEVER emailed on
	// invite, update, or cancel.
	soloLocal := createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Project Kickoff",
		"start":       "2026-12-18T10:00:00",
		"end":         "2026-12-18T11:00:00",
		"timezone":    "UTC",
		"attendees":   []string{"Events@Example.TEST", "Alice.Google@Gmail.TEST"},
	}, "")
	if soloLocal.HasGuests {
		t.Fatalf("soloLocal.HasGuests = true, want false")
	}
	if !slices.Equal(soloLocal.Attendees, []string{"Events@Example.TEST", "Alice.Google@Gmail.TEST"}) {
		t.Fatalf("soloLocal.Attendees = %v", soloLocal.Attendees)
	}
	if len(soloLocal.AttendeeStatuses) != 2 || !soloLocal.AttendeeStatuses[0].IsSelf || !soloLocal.AttendeeStatuses[1].IsSelf {
		t.Fatalf("soloLocal.AttendeeStatuses = %+v, want both is_self=true", soloLocal.AttendeeStatuses)
	}

	patchEvent := func(ev httpapi.CalendarEventDocument, identityID string, payload map[string]any) httpapi.CalendarEventDocument {
		t.Helper()
		h := sameOriginHeaders(f.ti)
		h["If-Match"] = ev.ETag
		path := calendarEventsPath + "/" + ev.ID
		if identityID != "" {
			path += "?send_invitations_from=" + url.QueryEscape(identityID)
		}
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, payload, f.aliceCookie, h)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[httpapi.CalendarEventDocument](t, body)
	}

	// Promote solo Event -> Sent Invitation by adding Bob while preserving self.
	promoted := patchEvent(soloLocal, eventsIdentity.ID, map[string]any{
		"attendees": []string{"Events@Example.TEST", "Alice.Google@Gmail.TEST", "bob@example.org"},
	})
	if !promoted.HasGuests {
		t.Fatalf("promoted.HasGuests = false, want true")
	}
	if len(promoted.AttendeeStatuses) != 3 || !promoted.AttendeeStatuses[0].IsSelf || !promoted.AttendeeStatuses[1].IsSelf || promoted.AttendeeStatuses[2].IsSelf {
		t.Fatalf("promoted.AttendeeStatuses = %+v", promoted.AttendeeStatuses)
	}
	waitSends(t, f.stream, 1)
	sent := f.fake.SMTPMessages()
	if len(sent) != 1 {
		t.Fatalf("promote sent %d emails, want 1", len(sent))
	}
	sentTo(t, sent, "REQUEST", "bob@example.org")

	// Update Sent Invitation time -> update email targets ONLY Bob, never self.
	updated := patchEvent(promoted, eventsIdentity.ID, map[string]any{
		"start": "2026-12-18T14:00:00",
		"end":   "2026-12-18T15:00:00",
	})
	waitSends(t, f.stream, 1)
	sent = f.fake.SMTPMessages()
	if len(sent) != 2 {
		t.Fatalf("update sent %d total emails, want 2", len(sent))
	}
	sentTo(t, sent[1:], "REQUEST", "bob@example.org")

	// Revert Sent Invitation -> solo Event (removing Bob while preserving self).
	reverted := patchEvent(updated, eventsIdentity.ID, map[string]any{
		"attendees": []string{"Events@Example.TEST", "Alice.Google@Gmail.TEST"},
	})
	if reverted.HasGuests {
		t.Fatalf("reverted.HasGuests = true, want false")
	}
	if !slices.Equal(reverted.Attendees, []string{"Events@Example.TEST", "Alice.Google@Gmail.TEST"}) {
		t.Fatalf("reverted.Attendees = %v, want self preserved", reverted.Attendees)
	}
	waitSends(t, f.stream, 1)
	sent = f.fake.SMTPMessages()
	if len(sent) != 3 {
		t.Fatalf("revert sent %d total emails, want 3", len(sent))
	}
	sentTo(t, sent[2:], "CANCEL", "bob@example.org")

	// Verify no sent email ever targeted any self address.
	for i, msg := range sent {
		for _, rcpt := range msg.To {
			lower := strings.ToLower(rcpt)
			if lower == "events@example.test" || lower == syncedAccountEmail || lower == strings.ToLower(f.account.Email) {
				t.Fatalf("SMTP message %d targeted self recipient %q: %+v", i, rcpt, msg.To)
			}
		}
	}

	// Deleting the reverted solo Event with send_invitations_from sends 0 emails.
	delHeaders := sameOriginHeaders(f.ti)
	delHeaders["If-Match"] = reverted.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, eventWithInvitations(calendarEventsPath+"/"+reverted.ID, eventsIdentity.ID), nil, f.aliceCookie, delHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	if n := countOutbox(t, f.isolationFixture); n != 3 {
		t.Fatalf("deleting solo Event with send_invitations_from queued extra outbox messages: total=%d, want 3", n)
	}

	// Verify /api/v1/calendar/events/{id}/occurrence also exposes has_guests accurately.
	series := createCalendarEventHTTP(t, f.isolationFixture, map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Weekly Solo",
		"start":       "2026-12-20T09:00:00",
		"end":         "2026-12-20T10:00:00",
		"timezone":    "UTC",
		"attendees":   []string{"Events@Example.TEST"},
		"recurrence":  map[string]any{"frequency": "weekly", "count": 2},
	}, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+series.ID+"/occurrence?date=2026-12-20&recurrence_id=2026-12-20T09:00:00Z", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	occ := decodeIsolation[httpapi.CalendarEventResource](t, body)
	if occ.HasGuests {
		t.Fatalf("GET /occurrence on solo series: has_guests = true, want false")
	}
}

func strPtrApp(s string) *string { return &s }

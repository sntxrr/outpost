package calendar

import (
	"errors"
	"strings"
	"testing"
)

const invite = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\n" +
	"BEGIN:VEVENT\r\nUID:series@example.test\r\nDTSTAMP:20270101T000000Z\r\nDTSTART:20270301T140000Z\r\n" +
	"DTEND:20270301T143000Z\r\nRRULE:FREQ=DAILY;COUNT=5\r\nSUMMARY:Standup\r\n" +
	"ORGANIZER:mailto:ann@example.test\r\n" +
	"ATTENDEE;CN=\"Me; myself\";PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@Example.test\r\n" +
	"ATTENDEE;PARTSTAT=ACCEPTED:mailto:ann@example.test\r\nEND:VEVENT\r\n" +
	"BEGIN:VEVENT\r\nUID:series@example.test\r\nDTSTAMP:20270101T000000Z\r\nRECURRENCE-ID:20270303T140000Z\r\n" +
	"DTSTART:20270303T160000Z\r\nDTEND:20270303T163000Z\r\nSUMMARY:Standup\r\n" +
	"ATTENDEE:mailto:me@example.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

func TestParticipationAndRespond(t *testing.T) {
	if got := Participation(invite, "me@example.test"); got != ParticipationNeedsAction {
		t.Fatalf("participation = %q", got)
	}
	if got := Participation(invite, "ann@example.test"); got != ParticipationAccepted {
		t.Fatalf("organizer participation = %q", got)
	}
	if got := Participation(invite, "bo@example.test"); got != "" {
		t.Fatalf("stranger participation = %q", got)
	}
	payload, err := Respond(invite, "me@example.test", ParticipationTentative)
	if err != nil {
		t.Fatal(err)
	}
	if got := Participation(payload.Raw, "me@example.test"); got != ParticipationTentative {
		t.Fatalf("after respond = %q\n%s", got, payload.Raw)
	}
	unfolded := strings.ReplaceAll(payload.Raw, "\r\n ", "")
	if !strings.Contains(unfolded, "ATTENDEE;CN=\"Me; myself\";RSVP=TRUE;PARTSTAT=TENTATIVE:mailto:me@Example.test\r\n") {
		t.Fatalf("master attendee line not kept:\n%s", payload.Raw)
	}
	if !strings.Contains(payload.Raw, "ATTENDEE;PARTSTAT=TENTATIVE:mailto:me@example.test\r\n") {
		t.Fatalf("the moved occurrence kept the old response:\n%s", payload.Raw)
	}
	if !strings.Contains(payload.Raw, "ATTENDEE;PARTSTAT=ACCEPTED:mailto:ann@example.test\r\n") {
		t.Fatalf("another attendee changed:\n%s", payload.Raw)
	}
	if _, err := Respond(invite, "bo@example.test", ParticipationDeclined); err != ErrNotInvited {
		t.Fatalf("stranger respond err = %v", err)
	}
	if _, err := Respond(invite, "me@example.test", "maybe"); err == nil {
		t.Fatal("an unknown status was accepted")
	}
}

func TestParticipationForOccurrenceAndAttendeeStatuses(t *testing.T) {
	t.Parallel()
	series := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\n" +
		"BEGIN:VEVENT\r\nUID:occ@example.test\r\nDTSTAMP:20270101T000000Z\r\n" +
		"DTSTART;TZID=America/New_York:20270301T090000\r\nDTEND;TZID=America/New_York:20270301T093000\r\n" +
		"RRULE:FREQ=DAILY;COUNT=5\r\nSUMMARY:Daily sync\r\n" +
		"ORGANIZER;CN=Ann:mailto:ann@example.test\r\n" +
		"ATTENDEE;CN=Ann;ROLE=CHAIR;PARTSTAT=ACCEPTED:mailto:ann@example.test\r\n" +
		"ATTENDEE;CN=Me;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:me@example.test\r\n" +
		"ATTENDEE;CN=Bob;ROLE=OPT-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:bob@example.test\r\n" +
		"ATTENDEE;ROLE=NON-PARTICIPANT:mailto:observer@example.test\r\n" +
		"END:VEVENT\r\n" +
		"BEGIN:VEVENT\r\nUID:occ@example.test\r\nDTSTAMP:20270101T000000Z\r\n" +
		"RECURRENCE-ID;TZID=America/New_York:20270303T090000\r\n" +
		"DTSTART;TZID=America/New_York:20270303T110000\r\nDTEND;TZID=America/New_York:20270303T113000\r\n" +
		"SUMMARY:Daily sync (moved)\r\n" +
		"ORGANIZER;CN=Ann:mailto:ann@example.test\r\n" +
		"ATTENDEE;CN=Ann;ROLE=CHAIR;PARTSTAT=ACCEPTED:mailto:ann@example.test\r\n" +
		"ATTENDEE;CN=Me;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:me@example.test\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"

	// Reads matching RECURRENCE-ID override first (both UTC and offset forms),
	// falls back to master for unmodified dates.
	if got := ParticipationForOccurrence(series, "me@example.test", "2027-03-03T14:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("override participation = %q, want declined", got)
	}
	if got := ParticipationForOccurrence(series, "me@example.test", "2027-03-03T09:00:00-05:00"); got != ParticipationDeclined {
		t.Fatalf("offset override participation = %q, want declined", got)
	}
	if got := ParticipationForOccurrence(series, "me@example.test", "2027-03-02T14:00:00Z"); got != ParticipationAccepted {
		t.Fatalf("fallback participation = %q, want accepted", got)
	}
	if got := ParticipationForOccurrence(series, "me@example.test", ""); got != ParticipationAccepted {
		t.Fatalf("empty recurrenceID participation = %q, want accepted", got)
	}
	if got := ParticipationForOccurrence(series, "bob@example.test", "2027-03-03T14:00:00Z"); got != "" {
		t.Fatalf("uninvited on override = %q, want empty", got)
	}

	masterStatuses := AttendeeStatusesForOccurrence(series, "2027-03-02T14:00:00Z")
	if len(masterStatuses) != 4 {
		t.Fatalf("master attendee statuses = %+v", masterStatuses)
	}
	if masterStatuses[0] != (AttendeeStatus{Email: "ann@example.test", Name: "Ann", Role: "chair", Status: "accepted"}) ||
		masterStatuses[1] != (AttendeeStatus{Email: "me@example.test", Name: "Me", Role: "required", Status: "accepted"}) ||
		masterStatuses[2] != (AttendeeStatus{Email: "bob@example.test", Name: "Bob", Role: "optional", Status: "tentative"}) ||
		masterStatuses[3] != (AttendeeStatus{Email: "observer@example.test", Name: "", Role: "non_participant", Status: "needs_action"}) {
		t.Fatalf("unexpected master statuses: %+v", masterStatuses)
	}

	overrideStatuses := AttendeeStatusesForOccurrence(series, "2027-03-03T14:00:00Z")
	if len(overrideStatuses) != 2 ||
		overrideStatuses[1] != (AttendeeStatus{Email: "me@example.test", Name: "Me", Role: "required", Status: "declined"}) {
		t.Fatalf("unexpected override statuses: %+v", overrideStatuses)
	}
}

func TestAttendeeStatusesWithSelfAndHasGuests(t *testing.T) {
	t.Parallel()

	mkEvent := func(lines ...string) string {
		return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\n" +
			"UID:self-test@example.test\r\nDTSTAMP:20270101T000000Z\r\n" +
			"DTSTART:20270301T140000Z\r\nDTEND:20270301T150000Z\r\nSUMMARY:Check\r\n" +
			strings.Join(lines, "\r\n") + "\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	}

	self := NormalizeSelfAddresses([]string{"alice@outpost.test", "alice.sync@gmail.com"})

	t.Run("solo local event in zero-identity workspace matches organizer case-insensitively", func(t *testing.T) {
		raw := mkEvent(
			"ORGANIZER:mailto:alias@custom.test",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:Alias@Custom.TEST",
		)
		opts := SelfMatchOptions{AllowOrganizerFallback: true}
		statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", nil, opts)
		if len(statuses) != 1 || !statuses[0].IsSelf || statuses[0].Email != "Alias@Custom.TEST" {
			t.Fatalf("statuses = %+v, want single self attendee", statuses)
		}
		if HasGuestsWithSelf(raw, nil, opts) {
			t.Fatal("HasGuestsWithSelf = true, want false for solo local event matching ORGANIZER")
		}
	})

	t.Run("stranger organizer on shared, subscribed, or username-labeled calendar is never marked self", func(t *testing.T) {
		raw := mkEvent(
			"ORGANIZER:mailto:bob@team.test",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@team.test",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:carol@team.test",
		)
		// Even with known workspace self addresses or empty workspace self (e.g. non-email CalDAV username),
		// when AllowOrganizerFallback is false (or workspaceSelf is non-empty), Bob is never marked self.
		for _, tc := range []struct {
			name string
			ws   map[string]bool
			opts SelfMatchOptions
		}{
			{"with workspace self", self, SelfMatchOptions{AllowOrganizerFallback: true}},
			{"shared or subscribed without workspace self", nil, SelfMatchOptions{AllowOrganizerFallback: false}},
		} {
			statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", tc.ws, tc.opts)
			if len(statuses) != 2 || statuses[0].IsSelf || statuses[1].IsSelf {
				t.Fatalf("%s: statuses = %+v, want neither stranger marked is_self", tc.name, statuses)
			}
			if !HasGuestsWithSelf(raw, tc.ws, tc.opts) {
				t.Fatalf("%s: HasGuestsWithSelf = false, want true", tc.name)
			}
		}

		// Single-attendee event organized by a stranger on a shared calendar stays has_guests=true and blocked for MCP.
		rawBobOnly := mkEvent(
			"ORGANIZER:mailto:bob@team.test",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@team.test",
		)
		if !HasGuestsWithSelf(rawBobOnly, self, SelfMatchOptions{AllowOrganizerFallback: false}) {
			t.Fatal("shared calendar stranger-only event: HasGuestsWithSelf = false, want true")
		}
		if ext, err := CalendarHasExternalParticipants(rawBobOnly, self, false); err != nil || !ext {
			t.Fatalf("MCP gate on stranger organizer event = (%v, %v), want (true, nil)", ext, err)
		}
		if ext, err := CalendarHasExternalParticipants(rawBobOnly, nil, false); err != nil || !ext {
			t.Fatalf("MCP gate with empty workspaceSelf = (%v, %v), want (true, nil)", ext, err)
		}
	})

	t.Run("solo event matching workspace sending identity case-insensitively without organizer", func(t *testing.T) {
		raw := mkEvent("ATTENDEE;PARTSTAT=ACCEPTED:mailto:ALICE@OUTPOST.TEST")
		statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", self, SelfMatchOptions{})
		if len(statuses) != 1 || !statuses[0].IsSelf {
			t.Fatalf("statuses = %+v, want is_self=true", statuses)
		}
		if HasGuestsWithSelf(raw, self, SelfMatchOptions{}) {
			t.Fatal("HasGuestsWithSelf = true, want false for solo event matching sending identity")
		}
	})

	t.Run("solo synced event matching synced calendar account email case-insensitively", func(t *testing.T) {
		raw := mkEvent(
			"ORGANIZER:mailto:alice.sync@gmail.com",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:Alice.Sync@Gmail.COM",
		)
		statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", self, SelfMatchOptions{})
		if len(statuses) != 1 || !statuses[0].IsSelf {
			t.Fatalf("statuses = %+v, want is_self=true", statuses)
		}
		if HasGuestsWithSelf(raw, self, SelfMatchOptions{}) {
			t.Fatal("HasGuestsWithSelf = true, want false for solo synced event")
		}
	})

	t.Run("sent invitation with self and external guest", func(t *testing.T) {
		raw := mkEvent(
			"ORGANIZER:mailto:alice@outpost.test",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:Alice@Outpost.Test",
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:bob@example.org",
		)
		statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", self, SelfMatchOptions{})
		if len(statuses) != 2 || !statuses[0].IsSelf || statuses[1].IsSelf {
			t.Fatalf("statuses = %+v, want [self=true, bob=false]", statuses)
		}
		if !HasGuestsWithSelf(raw, self, SelfMatchOptions{}) {
			t.Fatal("HasGuestsWithSelf = false, want true when external guest is present")
		}
	})

	t.Run("received invitation from external organizer never marks external organizer as self", func(t *testing.T) {
		raw := mkEvent(
			"ORGANIZER:mailto:eve@external.org",
			"ATTENDEE;PARTSTAT=ACCEPTED:mailto:eve@external.org",
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:Alice@Outpost.Test",
		)
		statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", self, SelfMatchOptions{})
		if len(statuses) != 2 || statuses[0].IsSelf || !statuses[1].IsSelf {
			t.Fatalf("statuses = %+v, want [eve=false, alice=true]", statuses)
		}
		if !HasGuestsWithSelf(raw, self, SelfMatchOptions{}) {
			t.Fatal("HasGuestsWithSelf = false, want true when external organizer is an attendee")
		}
	})

	t.Run("received 1-on-1 invitation with external organizer not listed as attendee marks self and flags external participant", func(t *testing.T) {
		raw := mkEvent(
			"ORGANIZER:mailto:eve@external.org",
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:Alice@Outpost.Test",
		)
		statuses := AttendeeStatusesWithSelfForOccurrence(raw, "", self, SelfMatchOptions{ReceivedInvitation: true})
		if len(statuses) != 1 || !statuses[0].IsSelf {
			t.Fatalf("statuses = %+v, want [alice=true]", statuses)
		}
		if HasGuestsWithSelf(raw, self, SelfMatchOptions{ReceivedInvitation: true}) {
			t.Fatal("HasGuestsWithSelf = true, want false when no non-self attendee exists")
		}
		ext, err := CalendarHasExternalParticipants(raw, self, true)
		if err != nil || !ext {
			t.Fatalf("CalendarHasExternalParticipants = (%v, %v), want (true, nil)", ext, err)
		}
		ext2, err := CalendarHasExternalParticipants(raw, self, false)
		if err != nil || !ext2 {
			t.Fatalf("CalendarHasExternalParticipants(inferred) = (%v, %v), want (true, nil)", ext2, err)
		}
	})
}

func TestRespondOccurrence(t *testing.T) {
	t.Parallel()
	// 1. Materializing a detached override for an unmodified occurrence sets
	// PARTSTAT only on that occurrence and leaves master + other overrides untouched.
	declined, err := RespondOccurrence(invite, "me@example.test", "2027-03-02T14:00:00Z", ParticipationDeclined)
	if err != nil {
		t.Fatalf("RespondOccurrence(new): %v", err)
	}
	if got := Participation(declined.Raw, "me@example.test"); got != ParticipationNeedsAction {
		t.Fatalf("master participation changed to %q", got)
	}
	if got := ParticipationForOccurrence(declined.Raw, "me@example.test", "2027-03-02T14:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("Mar 2 participation = %q, want declined", got)
	}
	if got := ParticipationForOccurrence(declined.Raw, "me@example.test", "2027-03-04T14:00:00Z"); got != ParticipationNeedsAction {
		t.Fatalf("Mar 4 participation = %q, want needs_action", got)
	}
	if got := ParticipationForOccurrence(declined.Raw, "ann@example.test", "2027-03-02T14:00:00Z"); got != ParticipationAccepted {
		t.Fatalf("ann on Mar 2 = %q, want accepted", got)
	}
	if !strings.Contains(declined.Raw, "RECURRENCE-ID:20270302T140000Z\r\n") ||
		!strings.Contains(declined.Raw, "DTSTART:20270302T140000Z\r\n") ||
		!strings.Contains(declined.Raw, "DTEND:20270302T143000Z\r\n") {
		t.Fatalf("materialized override missing expected date lines:\n%s", declined.Raw)
	}

	// 2. Updating an existing moved override keeps its moved time and updates PARTSTAT in place.
	updated, err := RespondOccurrence(declined.Raw, "me@example.test", "2027-03-03T14:00:00Z", ParticipationTentative)
	if err != nil {
		t.Fatalf("RespondOccurrence(existing moved): %v", err)
	}
	if got := ParticipationForOccurrence(updated.Raw, "me@example.test", "2027-03-03T14:00:00Z"); got != ParticipationTentative {
		t.Fatalf("Mar 3 participation = %q, want tentative", got)
	}
	if got := ParticipationForOccurrence(updated.Raw, "me@example.test", "2027-03-02T14:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("Mar 2 override lost after Mar 3 update: %q", got)
	}
	if strings.Count(updated.Raw, "RECURRENCE-ID:20270303T140000Z\r\n") != 1 ||
		!strings.Contains(updated.Raw, "DTSTART:20270303T160000Z\r\n") {
		t.Fatalf("moved override duplicated or lost moved DTSTART:\n%s", updated.Raw)
	}

	// 3. Updating the same newly materialized override again replaces it in place.
	changed, err := RespondOccurrence(updated.Raw, "me@example.test", "2027-03-02T14:00:00Z", ParticipationAccepted)
	if err != nil {
		t.Fatalf("RespondOccurrence(update existing): %v", err)
	}
	if strings.Count(changed.Raw, "RECURRENCE-ID:20270302T140000Z\r\n") != 1 ||
		ParticipationForOccurrence(changed.Raw, "me@example.test", "2027-03-02T14:00:00Z") != ParticipationAccepted {
		t.Fatalf("re-answering Mar 2 failed:\n%s", changed.Raw)
	}

	// 4. All-day recurring series preserves VALUE=DATE on RECURRENCE-ID/DTSTART/DTEND.
	allDay := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\n" +
		"BEGIN:VEVENT\r\nUID:allday@example.test\r\nDTSTAMP:20270101T000000Z\r\n" +
		"DTSTART;VALUE=DATE:20270301\r\nDTEND;VALUE=DATE:20270302\r\nRRULE:FREQ=DAILY;COUNT=4\r\n" +
		"SUMMARY:Offsite\r\nORGANIZER:mailto:ann@example.test\r\n" +
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	allDayDeclined, err := RespondOccurrence(allDay, "me@example.test", "2027-03-03", ParticipationDeclined)
	if err != nil {
		t.Fatalf("RespondOccurrence(all-day): %v", err)
	}
	if !strings.Contains(allDayDeclined.Raw, "RECURRENCE-ID;VALUE=DATE:20270303\r\n") ||
		!strings.Contains(allDayDeclined.Raw, "DTSTART;VALUE=DATE:20270303\r\n") ||
		!strings.Contains(allDayDeclined.Raw, "DTEND;VALUE=DATE:20270304\r\n") {
		t.Fatalf("all-day override lost DATE value type:\n%s", allDayDeclined.Raw)
	}
	if ParticipationForOccurrence(allDayDeclined.Raw, "me@example.test", "2027-03-03") != ParticipationDeclined ||
		ParticipationForOccurrence(allDayDeclined.Raw, "me@example.test", "2027-03-02") != ParticipationAccepted {
		t.Fatalf("all-day occurrence participation mismatch")
	}

	// 5. Validation errors: uninvited, invalid status, unknown occurrence, non-recurring.
	if _, err := RespondOccurrence(invite, "stranger@example.test", "2027-03-02T14:00:00Z", ParticipationAccepted); !errors.Is(err, ErrNotInvited) {
		t.Fatalf("uninvited err = %v, want ErrNotInvited", err)
	}
	if _, err := RespondOccurrence(invite, "me@example.test", "2027-03-02T14:00:00Z", ParticipationNeedsAction); err == nil {
		t.Fatal("needs_action should be rejected")
	}
	if _, err := RespondOccurrence(invite, "me@example.test", "2027-03-10T14:00:00Z", ParticipationDeclined); !errors.Is(err, ErrOccurrenceNotFound) {
		t.Fatalf("missing occurrence err = %v, want ErrOccurrenceNotFound", err)
	}
	single := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:single@example.test\r\n" +
		"DTSTAMP:20270101T000000Z\r\nDTSTART:20270301T140000Z\r\nSUMMARY:Once\r\nATTENDEE:mailto:me@example.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	if _, err := RespondOccurrence(single, "me@example.test", "2027-03-01T14:00:00Z", ParticipationDeclined); !errors.Is(err, ErrOccurrenceNotFound) {
		t.Fatalf("non-recurring err = %v, want ErrOccurrenceNotFound", err)
	}
}

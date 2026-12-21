package calendar

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestInspectStandaloneRecurrenceID(t *testing.T) {
	t.Parallel()

	singleUTC := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:standalone-1@example.test",
		"DTSTAMP:20261201T100000Z",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTART:20261215T170000Z",
		"DTEND:20261215T180000Z",
		"SUMMARY:Moved weekly sync",
		"LOCATION:Room 7",
		"ORGANIZER:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@example.test",
		"END:VEVENT",
		"END:VCALENDAR", "",
	}, "\r\n")

	p, err := Inspect(singleUTC)
	if err != nil {
		t.Fatalf("Inspect(standalone UTC): %v", err)
	}
	if p.UID != "standalone-1@example.test" || p.Summary != "Moved weekly sync" ||
		p.Start != "2026-12-15T17:00:00Z" || p.End != "2026-12-15T18:00:00Z" ||
		p.Location != "Room 7" || !p.Recurring || p.EditableStart || p.Recurrence != nil {
		t.Fatalf("standalone payload = %+v", p)
	}
	if _, err := Patch(singleUTC, Fields{Summary: new("Renamed")}, true); err == nil {
		t.Fatal("Patch(series=true) on standalone occurrence should fail")
	}

	// Multiple standalone RECURRENCE-ID events pick the earliest active event as primary.
	multi := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:standalone-multi@example.test",
		"DTSTAMP:20261201T100000Z",
		"RECURRENCE-ID:20261207T160000Z",
		"DTSTART:20261207T160000Z",
		"DTEND:20261207T163000Z",
		"STATUS:CANCELLED",
		"SUMMARY:Cancelled Dec 7",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:standalone-multi@example.test",
		"DTSTAMP:20261201T100000Z",
		"RECURRENCE-ID:20261221T160000Z",
		"DTSTART:20261221T160000Z",
		"DTEND:20261221T163000Z",
		"SUMMARY:Dec 21",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:standalone-multi@example.test",
		"DTSTAMP:20261201T100000Z",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTART:20261214T160000Z",
		"DTEND:20261214T163000Z",
		"SUMMARY:Dec 14",
		"END:VEVENT",
		"END:VCALENDAR", "",
	}, "\r\n")
	pm, err := Inspect(multi)
	if err != nil {
		t.Fatalf("Inspect(multi standalone): %v", err)
	}
	if pm.Summary != "Dec 14" || pm.Start != "2026-12-14T16:00:00Z" || !pm.Recurring {
		t.Fatalf("multi standalone primary = %+v", pm)
	}

	// All-day standalone RECURRENCE-ID works cleanly.
	allDay := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:standalone-date@example.test",
		"DTSTAMP:20261201T100000Z",
		"RECURRENCE-ID;VALUE=DATE:20261214",
		"DTSTART;VALUE=DATE:20261215",
		"DTEND;VALUE=DATE:20261216",
		"SUMMARY:Moved offsite",
		"END:VEVENT",
		"END:VCALENDAR", "",
	}, "\r\n")
	pd, err := Inspect(allDay)
	if err != nil || pd.Start != "2026-12-15" || pd.End != "2026-12-16" || !pd.Recurring {
		t.Fatalf("all-day standalone = %+v, err = %v", pd, err)
	}

	// Cancelled standalone VEVENT omitting DTSTART falls back to RECURRENCE-ID.
	cancelledNoStart := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:standalone-cancelled@example.test",
		"DTSTAMP:20261201T100000Z",
		"RECURRENCE-ID:20261214T160000Z",
		"STATUS:CANCELLED",
		"SUMMARY:Cancelled only",
		"END:VEVENT",
		"END:VCALENDAR", "",
	}, "\r\n")
	pc, err := Inspect(cancelledNoStart)
	if err != nil || pc.Start != "2026-12-14T16:00:00Z" || !pc.Recurring {
		t.Fatalf("cancelled standalone without DTSTART = %+v, err = %v", pc, err)
	}

	// Rejections: empty VCALENDAR, mismatched UIDs, bad RECURRENCE-ID, missing DTSTART on active standalone.
	badCases := map[string]string{
		"empty": "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n",
		"mismatched-uid": strings.Replace(multi, "UID:standalone-multi@example.test\r\nDTSTAMP:20261201T100000Z\r\nRECURRENCE-ID:20261221T160000Z",
			"UID:other@example.test\r\nDTSTAMP:20261201T100000Z\r\nRECURRENCE-ID:20261221T160000Z", 1),
		"invalid-rid":            strings.Replace(singleUTC, "RECURRENCE-ID:20261214T160000Z", "RECURRENCE-ID:not-a-date", 1),
		"missing-dtstart-active": strings.Replace(singleUTC, "DTSTART:20261215T170000Z\r\n", "", 1),
	}
	for name, raw := range badCases {
		if _, err := Inspect(raw); err == nil {
			t.Errorf("%s: expected error, got nil", name)
		}
	}
}

func TestStandaloneRecurrenceIDExpansionSearchAndReminders(t *testing.T) {
	t.Parallel()

	raw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:standalone-exp@example.test",
		"DTSTAMP:20261201T100000Z",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTART:20261215T170000Z",
		"DTEND:20261215T180000Z",
		"SUMMARY:Moved standup",
		"ORGANIZER:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@example.test",
		"BEGIN:VALARM",
		"ACTION:DISPLAY",
		"TRIGGER:-PT15M",
		"DESCRIPTION:Standup soon",
		"END:VALARM",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:standalone-exp@example.test",
		"DTSTAMP:20261201T100000Z",
		"RECURRENCE-ID:20261221T160000Z",
		"DTSTART:20261221T160000Z",
		"DTEND:20261221T163000Z",
		"STATUS:CANCELLED",
		"SUMMARY:Cancelled standup",
		"ORGANIZER:mailto:ada@example.com",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test",
		"END:VEVENT",
		"END:VCALENDAR", "",
	}, "\r\n")

	window, err := NewOccurrenceWindow("2026-12-07", "2026-12-25", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	exp, err := ExpandOccurrences(t.Context(), raw, window)
	if err != nil {
		t.Fatalf("ExpandOccurrences: %v", err)
	}
	if len(exp.Occurrences) != 1 {
		t.Fatalf("got %d occurrences, want 1: %+v", len(exp.Occurrences), exp.Occurrences)
	}
	occ := exp.Occurrences[0]
	if occ.RecurrenceID != "2026-12-14T16:00:00Z" || occ.Start != "2026-12-15T17:00:00Z" ||
		occ.End != "2026-12-15T18:00:00Z" || occ.SearchSource != "2026-12-14T16:00:00Z" {
		t.Fatalf("expanded occurrence = %+v", occ)
	}

	found, ok, err := FindOccurrence(t.Context(), raw, time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC), "2026-12-14T16:00:00Z")
	if err != nil || !ok || found.Start != "2026-12-15T17:00:00Z" {
		t.Fatalf("FindOccurrence = %+v, %v, %v", found, ok, err)
	}

	upcoming, err := HasUpcomingOccurrence(t.Context(), raw, time.Date(2026, 12, 15, 17, 30, 0, 0, time.UTC))
	if err != nil || !upcoming {
		t.Fatalf("HasUpcomingOccurrence(during) = %v, %v", upcoming, err)
	}
	past, err := HasUpcomingOccurrence(t.Context(), raw, time.Date(2026, 12, 15, 18, 1, 0, 0, time.UTC))
	if err != nil || past {
		t.Fatalf("HasUpcomingOccurrence(after active, before cancelled) = %v, %v", past, err)
	}

	docs := SearchDocuments(raw)
	if len(docs) != 1 || docs[0].Source != "2026-12-14T16:00:00Z" || docs[0].Start != "2026-12-15T17:00:00Z" || docs[0].Summary != "Moved standup" {
		t.Fatalf("SearchDocuments = %+v", docs)
	}

	reminders, err := DueReminders(t.Context(), raw, ReminderWindow{
		From:    time.Date(2026, 12, 15, 16, 40, 0, 0, time.UTC),
		Through: time.Date(2026, 12, 15, 16, 50, 0, 0, time.UTC),
		Zone:    time.UTC,
	})
	if err != nil || len(reminders) != 1 || reminders[0].RecurrenceID != "2026-12-14T16:00:00Z" || reminders[0].Date != "2026-12-15" {
		t.Fatalf("DueReminders = %+v, err = %v", reminders, err)
	}

	summary, date, ok := ReminderDetailForOccurrence(raw, "2026-12-14T16:00:00Z", time.UTC)
	if !ok || summary != "Moved standup" || date != "2026-12-15" {
		t.Fatalf("ReminderDetailForOccurrence = %q, %q, %v", summary, date, ok)
	}

	// Participation lookup must not bleed across unrelated standalone overrides.
	if got := ParticipationForOccurrence(raw, "alice@example.test", "2026-12-14T16:00:00Z"); got != ParticipationAccepted {
		t.Fatalf("Dec 14 participation = %q", got)
	}
	if got := ParticipationForOccurrence(raw, "alice@example.test", "2026-12-28T16:00:00Z"); got != "" {
		t.Fatalf("unrelated occurrence participation = %q, want empty", got)
	}

	// RespondOccurrence updates a standalone override cleanly without a master.
	declined, err := RespondOccurrence(raw, "alice@example.test", "2026-12-14T16:00:00Z", ParticipationDeclined)
	if err != nil {
		t.Fatalf("RespondOccurrence(standalone): %v", err)
	}
	if got := ParticipationForOccurrence(declined.Raw, "alice@example.test", "2026-12-14T16:00:00Z"); got != ParticipationDeclined {
		t.Fatalf("after RespondOccurrence = %q", got)
	}

	// Deleting the only occurrence of a standalone single-occurrence event returns
	// ErrDeleteStandaloneEvent so callers can delete the whole event cleanly.
	singleOnly := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:standalone-del@example.test",
		"DTSTAMP:20261201T100000Z",
		"RECURRENCE-ID:20261214T160000Z",
		"DTSTART:20261214T160000Z",
		"DTEND:20261214T163000Z",
		"SUMMARY:Only occurrence",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	if _, err := ChangeOccurrence(t.Context(), singleOnly, "2026-12-14T16:00:00Z", nil); !errors.Is(err, ErrDeleteStandaloneEvent) {
		t.Fatalf("ChangeOccurrence(delete only standalone) err = %v, want ErrDeleteStandaloneEvent", err)
	}
}

package mail

import (
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestComposeDescriptionStripsSignature(t *testing.T) {
	t.Parallel()

	t.Run("HTML signature block is removed while body stays intact", func(t *testing.T) {
		raw := `<p>Hi team,</p><p>Let's review the launch checklist.</p><div data-signature=""><p>Best,<br>Alice</p><p><a href="https://alice.example.test">alice.example.test</a></p></div>`
		got := composeDescriptionWithoutSignature(raw)
		want := "Hi team,\n\nLet's review the launch checklist."
		if got != want {
			t.Fatalf("composeDescriptionWithoutSignature:\n got: %q\nwant: %q", got, want)
		}
	})

	t.Run("HTML body with only signature yields empty description", func(t *testing.T) {
		raw := `<p></p><div data-signature=""><p>Cheers,<br>Alice</p></div>`
		if got := composeDescriptionWithoutSignature(raw); got != "" {
			t.Fatalf("got %q, want empty", got)
		}
	})

	t.Run("plain-text signature and quoted reply after -- separator are removed", func(t *testing.T) {
		raw := "Agenda:\n- Metrics\n\n-- \nAlice\nEngineering\n\n> On Monday Bob wrote:\n> Old thread"
		got := stripPlainTextSignature(raw)
		want := "Agenda:\n- Metrics"
		if got != want {
			t.Fatalf("stripPlainTextSignature:\n got: %q\nwant: %q", got, want)
		}
	})

	t.Run("plain-text without signature is unchanged", func(t *testing.T) {
		raw := "Notes:\n-- not a separator\nDone"
		got := stripPlainTextSignature(raw)
		if got != raw {
			t.Fatalf("stripPlainTextSignature:\n got: %q\nwant: %q", got, raw)
		}
	})
}

func TestBuildDraftCalendarInviteMapping(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 5, 16, 0, 0, 0, time.UTC)

	draft := sqlcgen.MailDraft{
		Subject:  "Sprint Kickoff",
		BodyHtml: `<p>Please read the brief.</p><div data-signature=""><p>Best,<br>Alice</p></div>`,
	}
	draftRes := MailDraftResource{
		To:      []MailAddress{{Name: "Bob", Address: "bob@example.org"}},
		Cc:      []MailAddress{{Name: "Carol", Address: "carol@example.org"}},
		Bcc:     []MailAddress{{Name: "Secret", Address: "secret@example.org"}},
		Subject: draft.Subject,
		CalendarInvite: &MailDraftCalendarInvite{
			CalendarID:    "cal_0123456789abcdef0123456789",
			Start:         "2026-12-16T09:00:00",
			End:           "2026-12-16T10:00:00",
			Timezone:      "America/Los_Angeles",
			Location:      "Conf Room A",
			ConferenceURL: "https://meet.example.test/sprint",
			Recurrence:    &calendar.RecurrenceRule{Frequency: "weekly", Count: 4},
		},
	}

	canonical, imip, err := buildDraftCalendarInvite(draft, draftRes, MailAddress{Name: "Alice", Address: "alice@example.test"}, "UTC", now)
	if err != nil {
		t.Fatalf("buildDraftCalendarInvite: %v", err)
	}
	unfoldedCanonical := strings.ReplaceAll(canonical, "\r\n ", "")
	unfoldedIMIP := strings.ReplaceAll(string(imip), "\r\n ", "")

	for _, want := range []string{
		"SEQUENCE:0",
		"SUMMARY:Sprint Kickoff",
		"LOCATION:Conf Room A",
		"DESCRIPTION:Please read the brief.",
		"CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://meet.example.test/sprint",
		"ORGANIZER;CN=Alice:mailto:alice@example.test",
		"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=Bob:mailto:bob@example.org",
		"ATTENDEE;ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=Carol:mailto:carol@example.org",
		"RRULE:FREQ=WEEKLY;COUNT=4",
	} {
		if !strings.Contains(unfoldedCanonical, want) {
			t.Errorf("canonical .ics missing %q:\n%s", want, unfoldedCanonical)
		}
	}
	for _, want := range []string{
		"METHOD:REQUEST",
		"SEQUENCE:0",
		"SUMMARY:Sprint Kickoff",
		"LOCATION:Conf Room A",
		"DESCRIPTION:Please read the brief.",
		"CONFERENCE;FEATURE=VIDEO;VALUE=URI:https://meet.example.test/sprint",
		"ORGANIZER;CN=Alice:mailto:alice@example.test",
		"ATTENDEE;CN=Bob;PARTSTAT=NEEDS-ACTION;ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:bob@example.org",
		"ATTENDEE;CN=Carol;PARTSTAT=NEEDS-ACTION;ROLE=OPT-PARTICIPANT;RSVP=TRUE:mailto:carol@example.org",
		"RRULE:FREQ=WEEKLY;COUNT=4",
	} {
		if !strings.Contains(unfoldedIMIP, want) {
			t.Errorf("iMIP request missing %q:\n%s", want, unfoldedIMIP)
		}
	}
	if !strings.Contains(unfoldedIMIP, "METHOD:REQUEST") {
		t.Fatalf("iMIP missing METHOD:REQUEST:\n%s", unfoldedIMIP)
	}
	if strings.Contains(unfoldedCanonical, "secret@example.org") || strings.Contains(unfoldedIMIP, "secret@example.org") {
		t.Fatalf("Bcc recipient leaked into .ics:\ncanonical=%s\nimip=%s", unfoldedCanonical, unfoldedIMIP)
	}
	if strings.Contains(unfoldedCanonical, "Best,") || strings.Contains(unfoldedIMIP, "Best,") {
		t.Fatalf("signature leaked into DESCRIPTION:\ncanonical=%s", unfoldedCanonical)
	}

	// Both canonical and emailed iMIP share the exact same UID.
	parsedCanonical, err := calendar.Inspect(canonical)
	if err != nil {
		t.Fatalf("calendar.Inspect(canonical): %v", err)
	}
	parsedIMIP, err := calendar.ParseInvitation(imip)
	if err != nil {
		t.Fatalf("calendar.ParseInvitation(imip): %v", err)
	}
	if parsedCanonical.UID == "" || parsedCanonical.UID != parsedIMIP.UID {
		t.Fatalf("UID mismatch: canonical=%q imip=%q", parsedCanonical.UID, parsedIMIP.UID)
	}

	// Bcc-only recipients must be rejected on send.
	bccOnly := draftRes
	bccOnly.To = nil
	bccOnly.Cc = nil
	if _, _, err := buildDraftCalendarInvite(draft, bccOnly, MailAddress{Address: "alice@example.test"}, "UTC", now); !errors.Is(err, ErrInvalidCompose) {
		t.Fatalf("bcc-only err = %v, want ErrInvalidCompose", err)
	}

	// Timed invite with empty timezone falls back to Workspace default timezone (never floating).
	noTZ := draftRes
	invNoTZ := *draftRes.CalendarInvite
	invNoTZ.Timezone = ""
	invNoTZ.Recurrence = nil
	noTZ.CalendarInvite = &invNoTZ
	canonicalTZ, _, err := buildDraftCalendarInvite(draft, noTZ, MailAddress{Address: "alice@example.test"}, "Europe/Oslo", now)
	if err != nil {
		t.Fatalf("buildDraftCalendarInvite(default tz): %v", err)
	}
	if !strings.Contains(canonicalTZ, "TZID=Europe/Oslo:") {
		t.Fatalf("expected fallback TZID=Europe/Oslo, got:\n%s", canonicalTZ)
	}
}

func TestNormalizeCalendarInviteValidation(t *testing.T) {
	t.Parallel()
	badCases := map[string]*MailDraftCalendarInvite{
		"credentials in conference_url": {
			Start: "2026-12-16T09:00", End: "2026-12-16T10:00",
			ConferenceURL: "https://user:secret@meet.example.test/room",
		},
		"non-http conference_url": {
			Start: "2026-12-16T09:00", End: "2026-12-16T10:00",
			ConferenceURL: "ftp://meet.example.test/room",
		},
		"end before start": {
			Start: "2026-12-16T10:00", End: "2026-12-16T09:00",
		},
		"invalid timezone": {
			Start: "2026-12-16T09:00", End: "2026-12-16T10:00",
			Timezone: "Not/AZone",
		},
		"all-day with time value": {
			Start: "2026-12-16T09:00", End: "2026-12-17", AllDay: true,
		},
		"invalid recurrence frequency": {
			Start: "2026-12-16T09:00", End: "2026-12-16T10:00",
			Recurrence: &calendar.RecurrenceRule{Frequency: "hourly"},
		},
		"invalid recurrence weekday": {
			Start: "2026-12-16T09:00", End: "2026-12-16T10:00",
			Recurrence: &calendar.RecurrenceRule{Frequency: "weekly", Weekdays: []string{"XX"}},
		},
		"invalid recurrence count and until": {
			Start: "2026-12-16T09:00", End: "2026-12-16T10:00",
			Recurrence: &calendar.RecurrenceRule{Frequency: "daily", Count: 2, Until: "2026-12-30"},
		},
		"invalid recurrence until format": {
			Start: "2026-12-16T09:00", End: "2026-12-16T10:00",
			Recurrence: &calendar.RecurrenceRule{Frequency: "daily", Until: "not-a-date"},
		},
	}
	for name, inv := range badCases {
		t.Run(name, func(t *testing.T) {
			if _, err := normalizeCalendarInvite(inv, ErrInvalidDraft, false); !errors.Is(err, ErrInvalidDraft) {
				t.Fatalf("%s: err = %v, want ErrInvalidDraft", name, err)
			}
		})
	}
}

func TestCreateDraftIdempotency(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC)
	h := newFollowUpTestHarness(t, now)
	if _, err := h.fake.AddAccount("alice@example.test", "secret"); err != nil {
		t.Fatal(err)
	}
	acct, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
		Name:         "Alice",
		Email:        "alice@example.test",
		IMAPHost:     "imap.example.test",
		IMAPPort:     993,
		IMAPSecurity: "tls",
		IMAPUsername: "alice@example.test",
		IMAPPassword: "secret",
		SMTPHost:     "smtp.example.test",
		SMTPPort:     587,
		SMTPSecurity: "starttls",
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}

	const key = "11111111-2222-4333-8444-555555555555"
	params := DraftParams{
		AccountID: acct.ID,
		To:        []MailAddress{{Address: "bob@example.test"}},
		Subject:   "Draft retry",
		BodyHTML:  "<p>Hello world</p>",
	}

	// Invalid UUID is rejected.
	if _, err := h.svc.createDraftWithIdempotency(t.Context(), h.wsID, h.userID, params, http.MethodPost, mailDraftsPath, "not-a-uuid"); !errors.Is(err, ErrInvalidIdempotencyKey) {
		t.Fatalf("invalid key err = %v, want ErrInvalidIdempotencyKey", err)
	}

	// First create succeeds and stores a sealed request hash.
	d1, err := h.svc.createDraftWithIdempotency(t.Context(), h.wsID, h.userID, params, http.MethodPost, mailDraftsPath, key)
	if err != nil {
		t.Fatalf("first createDraftWithIdempotency: %v", err)
	}
	stored, err := h.store.Queries().GetIdempotencyKey(t.Context(), sqlcgen.GetIdempotencyKeyParams{
		WorkspaceID: h.wsID,
		Method:      http.MethodPost,
		Path:        mailDraftsPath,
		Key:         key,
	})
	if err != nil {
		t.Fatalf("GetIdempotencyKey: %v", err)
	}
	if !strings.HasPrefix(stored.RequestHash, sealedRequestHashPrefix) {
		t.Fatalf("stored RequestHash = %q, want sealed prefix %q", stored.RequestHash, sealedRequestHashPrefix)
	}

	// Replay within 24h returns the exact same draft without creating a duplicate.
	h.clk.Advance(23*time.Hour + 59*time.Minute)
	dReplay, err := h.svc.createDraftWithIdempotency(t.Context(), h.wsID, h.userID, params, http.MethodPost, mailDraftsPath, key)
	if err != nil {
		t.Fatalf("replay createDraftWithIdempotency: %v", err)
	}
	if dReplay.ID != d1.ID || dReplay.ETag != d1.ETag || dReplay.Subject != d1.Subject {
		t.Fatalf("replay = %+v, want %+v", dReplay, d1)
	}

	// Different payload with the same live key returns ErrIdempotencyConflict.
	different := params
	different.Subject = "Changed subject"
	if _, err := h.svc.createDraftWithIdempotency(t.Context(), h.wsID, h.userID, different, http.MethodPost, mailDraftsPath, key); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("conflict err = %v, want ErrIdempotencyConflict", err)
	}

	// Past 24h TTL, the key expires cleanly and allows creating a new draft.
	h.clk.Advance(2 * time.Minute)
	d2, err := h.svc.createDraftWithIdempotency(t.Context(), h.wsID, h.userID, different, http.MethodPost, mailDraftsPath, key)
	if err != nil {
		t.Fatalf("post-expiry createDraftWithIdempotency: %v", err)
	}
	if d2.ID == d1.ID || d2.Subject != different.Subject {
		t.Fatalf("post-expiry draft = %+v, want new draft distinct from %s", d2, d1.ID)
	}
	drafts, err := h.svc.ListDrafts(t.Context(), h.wsID, 50)
	if err != nil {
		t.Fatalf("ListDrafts: %v", err)
	}
	if len(drafts) != 2 {
		t.Fatalf("ListDrafts len = %d, want 2", len(drafts))
	}
}

package mail

import (
	"slices"
	"strings"
	"testing"

	"github.com/emersion/go-imap/v2"
)

func TestComputeViewOverrideKey(t *testing.T) {
	t.Parallel()

	t.Run("non-blank message_id_header is normalized without altering case", func(t *testing.T) {
		got := ComputeViewOverrideKey(
			"  <AbC-123@Example.TEST>\r\n ",
			"sender@example.test",
			[]MailAddress{{Address: "alice@example.test"}},
			"2026-12-15T12:00:00Z",
			"Weekly update",
			"",
		)
		want := "AbC-123@Example.TEST"
		if got != want {
			t.Fatalf("ComputeViewOverrideKey = %q, want %q", got, want)
		}
	})

	t.Run("blank message_id_header produces deterministic synthetic key excluding byte size", func(t *testing.T) {
		rawHeaderOnly := strings.Join([]string{
			"From: Sender Name <Sender@Example.TEST>",
			"To: Bob <bob@example.test>, Alice <ALICE@example.test>",
			"Date: Tue, 15 Dec 2026 12:34:56 +0000",
			"Subject: Monthly   Report",
			"In-Reply-To: <Parent-1@Example.TEST>",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"",
		}, "\r\n")
		rawFullSmall := rawHeaderOnly + "Short body."
		rawFullLarge := rawHeaderOnly + strings.Repeat("Much longer body with many bytes. ", 200)

		pHeader, err := ParseMIME([]byte(rawHeaderOnly))
		if err != nil {
			t.Fatalf("ParseMIME(header): %v", err)
		}
		pSmall, err := ParseMIME([]byte(rawFullSmall))
		if err != nil {
			t.Fatalf("ParseMIME(small): %v", err)
		}
		pLarge, err := ParseMIME([]byte(rawFullLarge))
		if err != nil {
			t.Fatalf("ParseMIME(large): %v", err)
		}

		if pHeader.MessageID != "" || pSmall.MessageID != "" || pLarge.MessageID != "" {
			t.Fatalf("expected Message-ID header to stay blank: header=%q small=%q large=%q",
				pHeader.MessageID, pSmall.MessageID, pLarge.MessageID)
		}

		keyHeader := ComputeViewOverrideKey(
			pHeader.MessageID,
			pHeader.From[0].Address,
			pHeader.To,
			pHeader.Date.UTC().Format("2006-01-02T15:04:05Z07:00"),
			pHeader.Subject,
			pHeader.InReplyTo,
		)
		keySmall := ComputeViewOverrideKey(
			pSmall.MessageID,
			pSmall.From[0].Address,
			pSmall.To,
			pSmall.Date.UTC().Format("2006-01-02T15:04:05Z07:00"),
			pSmall.Subject,
			pSmall.InReplyTo,
		)
		keyLarge := ComputeViewOverrideKey(
			pLarge.MessageID,
			pLarge.From[0].Address,
			pLarge.To,
			pLarge.Date.UTC().Format("2006-01-02T15:04:05.000Z"),
			pLarge.Subject,
			pLarge.InReplyTo,
		)
		// Also verify recipient order and timestamp offset normalization produce the identical key.
		keyReordered := ComputeViewOverrideKey(
			"",
			"sender@example.test",
			[]MailAddress{{Address: "alice@example.test"}, {Address: "bob@example.test"}},
			"2026-12-15T07:34:56-05:00",
			"Monthly Report",
			"Parent-1@Example.TEST",
		)

		if !strings.HasPrefix(keyHeader, "outpost-local-") || !strings.HasSuffix(keyHeader, "@local.invalid") {
			t.Fatalf("synthetic key format = %q, want outpost-local-<32-hex>@local.invalid", keyHeader)
		}
		hexPart := strings.TrimSuffix(strings.TrimPrefix(keyHeader, "outpost-local-"), "@local.invalid")
		if len(hexPart) != 32 {
			t.Fatalf("synthetic key hex length = %d (%q), want 32", len(hexPart), hexPart)
		}
		if keyHeader != keySmall || keySmall != keyLarge || keyLarge != keyReordered {
			t.Fatalf("synthetic keys diverged across ingest paths:\n header=%s\n  small=%s\n  large=%s\nreorder=%s",
				keyHeader, keySmall, keyLarge, keyReordered)
		}

		// Changing an immutable envelope field yields a distinct key.
		keyDifferentSubject := ComputeViewOverrideKey(
			"",
			"sender@example.test",
			[]MailAddress{{Address: "alice@example.test"}, {Address: "bob@example.test"}},
			"2026-12-15T12:34:56Z",
			"Different Report",
			"Parent-1@Example.TEST",
		)
		if keyDifferentSubject == keyHeader {
			t.Fatalf("different subject produced colliding key %q", keyDifferentSubject)
		}
	})
}

func TestParseMIMEAndBodyStructureCalendarInviteDetection(t *testing.T) {
	t.Parallel()

	t.Run("inline text/calendar multipart/alternative", func(t *testing.T) {
		raw := strings.Join([]string{
			"From: Organizer <org@example.test>",
			"To: Alice <alice@example.test>",
			"Subject: Team Sync",
			"MIME-Version: 1.0",
			`Content-Type: multipart/alternative; boundary="b1"`,
			"",
			"--b1",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"Join us at 10am.",
			"--b1",
			"Content-Type: text/calendar; method=REQUEST; charset=utf-8",
			"",
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"METHOD:REQUEST",
			"BEGIN:VEVENT",
			"UID:evt-1@example.test",
			"SUMMARY:Team Sync",
			"END:VEVENT",
			"END:VCALENDAR",
			"--b1--",
			"",
		}, "\r\n")
		parsed, err := ParseMIME([]byte(raw))
		if err != nil {
			t.Fatalf("ParseMIME: %v", err)
		}
		if !parsed.HasCalendarInvite {
			t.Fatal("HasCalendarInvite = false for inline text/calendar part, want true")
		}
	})

	t.Run("attachment application/ics and .ics filename", func(t *testing.T) {
		raw := strings.Join([]string{
			"From: Organizer <org@example.test>",
			"To: Alice <alice@example.test>",
			"Subject: Workshop",
			"MIME-Version: 1.0",
			`Content-Type: multipart/mixed; boundary="b2"`,
			"",
			"--b2",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"See attached invite.",
			"--b2",
			`Content-Type: application/ics; name="invite.ics"`,
			`Content-Disposition: attachment; filename="invite.ics"`,
			"",
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"END:VCALENDAR",
			"--b2--",
			"",
		}, "\r\n")
		parsed, err := ParseMIME([]byte(raw))
		if err != nil {
			t.Fatalf("ParseMIME: %v", err)
		}
		if !parsed.HasCalendarInvite {
			t.Fatal("HasCalendarInvite = false for application/ics attachment, want true")
		}
	})

	t.Run("ordinary multipart email without calendar part", func(t *testing.T) {
		raw := strings.Join([]string{
			"From: Friend <friend@example.test>",
			"To: Alice <alice@example.test>",
			"Subject: Photos",
			"MIME-Version: 1.0",
			`Content-Type: multipart/mixed; boundary="b3"`,
			"",
			"--b3",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"Hello!",
			"--b3",
			`Content-Type: application/pdf; name="doc.pdf"`,
			`Content-Disposition: attachment; filename="doc.pdf"`,
			"",
			"%PDF-1.4",
			"--b3--",
			"",
		}, "\r\n")
		parsed, err := ParseMIME([]byte(raw))
		if err != nil {
			t.Fatalf("ParseMIME: %v", err)
		}
		if parsed.HasCalendarInvite {
			t.Fatal("HasCalendarInvite = true for plain PDF attachment, want false")
		}
	})

	t.Run("BODYSTRUCTURE calendar detection on headers-only ingest", func(t *testing.T) {
		bsWithCalendar := &imap.BodyStructureMultiPart{
			Subtype: "alternative",
			Children: []imap.BodyStructure{
				&imap.BodyStructureSinglePart{Type: "text", Subtype: "plain"},
				&imap.BodyStructureSinglePart{Type: "text", Subtype: "calendar"},
			},
		}
		if !bodyStructureHasCalendarPart(bsWithCalendar) {
			t.Fatal("bodyStructureHasCalendarPart = false for text/calendar leaf")
		}

		bsWithICSFilename := &imap.BodyStructureMultiPart{
			Subtype: "mixed",
			Children: []imap.BodyStructure{
				&imap.BodyStructureSinglePart{Type: "text", Subtype: "plain"},
				&imap.BodyStructureSinglePart{
					Type:    "application",
					Subtype: "octet-stream",
					Extended: &imap.BodyStructureSinglePartExt{
						Disposition: &imap.BodyStructureDisposition{
							Value:  "attachment",
							Params: map[string]string{"filename": "meeting.ics"},
						},
					},
				},
			},
		}
		if !bodyStructureHasCalendarPart(bsWithICSFilename) {
			t.Fatal("bodyStructureHasCalendarPart = false for .ics filename")
		}

		bsPlain := &imap.BodyStructureSinglePart{Type: "text", Subtype: "plain"}
		if bodyStructureHasCalendarPart(bsPlain) {
			t.Fatal("bodyStructureHasCalendarPart = true for text/plain")
		}
	})
}

func TestClassifyBuiltInViews(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		in   BuiltInViewClassificationInput
		want []string
	}{
		{
			name: "plain human email matches nothing",
			in: BuiltInViewClassificationInput{
				FromAddress: "alice@example.test",
			},
			want: []string{},
		},
		{
			name: "calendar invite matches Invites only",
			in: BuiltInViewClassificationInput{
				HasCalendarInvite: true,
				FromAddress:       "organizer@example.test",
			},
			want: []string{MailViewInvites},
		},
		{
			name: "automated calendar invite matches Invites and is excluded from Notifications",
			in: BuiltInViewClassificationInput{
				HasCalendarInvite: true,
				FromAddress:       "no-reply@calendar.example.test",
				AutoSubmittedKind: AutoSubmittedGenerated,
			},
			want: []string{MailViewInvites},
		},
		{
			name: "human calendar invite with List-Id overlaps Invites and Newsletters",
			in: BuiltInViewClassificationInput{
				HasCalendarInvite: true,
				FromAddress:       "chair@community.example.test",
				ListID:            "<events.community.example.test>",
			},
			want: []string{MailViewInvites, MailViewNewsletters},
		},
		{
			name: "newsletter with List-Unsubscribe and Precedence bulk matches Newsletters only",
			in: BuiltInViewClassificationInput{
				FromAddress:       "editor@digest.example.test",
				ListUnsubscribe:   "<https://digest.example.test/unsub>",
				AutoSubmittedKind: AutoSubmittedBulk,
			},
			want: []string{MailViewNewsletters},
		},
		{
			name: "newsletter with List-Id only matches Newsletters",
			in: BuiltInViewClassificationInput{
				FromAddress: "weekly@journal.example.test",
				ListID:      "Journal Weekly <weekly.journal.example.test>",
			},
			want: []string{MailViewNewsletters},
		},
		{
			name: "GitHub notifications with List-Id matches Notifications and not Newsletters",
			in: BuiltInViewClassificationInput{
				FromAddress:     "notifications+repo@github.example.test",
				ListID:          "outpost <outpost.tumbleweedlabs.github.example.test>",
				ListUnsubscribe: "<https://github.example.test/unsub>",
			},
			want: []string{MailViewNotifications},
		},
		{
			name: "auto_generated with List-Unsubscribe matches Notifications and not Newsletters",
			in: BuiltInViewClassificationInput{
				FromAddress:       "service@app.example.test",
				ListUnsubscribe:   "<https://app.example.test/unsub>",
				AutoSubmittedKind: AutoSubmittedGenerated,
			},
			want: []string{MailViewNotifications},
		},
		{
			name: "auto_replied OOO with List-Id matches neither Newsletters nor Notifications",
			in: BuiltInViewClassificationInput{
				FromAddress:       "colleague@example.test",
				ListID:            "<team.example.test>",
				AutoSubmittedKind: AutoSubmittedReplied,
			},
			want: []string{},
		},
		{
			name: "Precedence bulk without List headers matches Notifications",
			in: BuiltInViewClassificationInput{
				FromAddress:       "updates@bank.example.test",
				AutoSubmittedKind: AutoSubmittedBulk,
			},
			want: []string{MailViewNotifications},
		},
		{
			name: "auto-matched Purchase is excluded from Notifications",
			in: BuiltInViewClassificationInput{
				FromAddress:          "no-reply@shop.example.test",
				AutoSubmittedKind:    AutoSubmittedGenerated,
				AutoMatchedPurchases: true,
			},
			want: []string{MailViewPurchases},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ClassifyBuiltInViews(tc.in)
			if !slices.Equal(got, tc.want) {
				t.Fatalf("ClassifyBuiltInViews(%+v) = %v, want %v", tc.in, got, tc.want)
			}
		})
	}

	// Verify every automated local-part in the specification (including case and +subaddress).
	for _, local := range []string{
		"no-reply", "noreply", "donotreply", "do-not-reply",
		"notifications", "notify", "alerts", "mailer-daemon", "postmaster", "automated",
	} {
		for _, addr := range []string{
			local + "@service.example.test",
			strings.ToUpper(local) + "+tag123@service.example.test",
		} {
			got := ClassifyBuiltInViews(BuiltInViewClassificationInput{
				FromAddress:     addr,
				ListUnsubscribe: "<https://service.example.test/unsub>",
			})
			if !slices.Equal(got, []string{MailViewNotifications}) {
				t.Fatalf("automated local-part %q classified as %v, want [notifications]", addr, got)
			}
		}
	}
}

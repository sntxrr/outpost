package mail

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func mustLoadZone(t *testing.T, name string) *time.Location {
	t.Helper()
	loc, err := time.LoadLocation(name)
	if err != nil {
		t.Fatalf("LoadLocation(%q): %v", name, err)
	}
	return loc
}

func TestCalendarSuggestionDateTimeExtraction(t *testing.T) {
	t.Parallel()

	// Anchor: Wednesday, Dec 9, 2026 at 15:00 UTC (10:00 AM America/New_York, 7:00 AM America/Los_Angeles).
	anchor := time.Date(2026, time.December, 9, 15, 0, 0, 0, time.UTC)
	ny := mustLoadZone(t, "America/New_York")
	la := mustLoadZone(t, "America/Los_Angeles")
	berlin := mustLoadZone(t, "Europe/Berlin")

	tests := []struct {
		name         string
		subject      string
		body         string
		zoneName     string
		zone         *time.Location
		dateFormat   string
		anchor       time.Time
		wantStart    string
		wantEnd      string
		wantAllDay   bool
		wantTimezone string
		wantLocation string
		wantInferred bool
	}{
		{
			name:         "ISO date with en-dash meridiem range",
			subject:      "Design review",
			body:         "Let's meet on 2026-12-15 from 2:00–3:30 PM to review mocks.",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2026-12-15T14:00:00",
			wantEnd:      "2026-12-15T15:30:00",
			wantTimezone: "America/New_York",
			wantInferred: true,
		},
		{
			name:         "Named month short with EST range converted to Los Angeles",
			subject:      "Sync",
			body:         "We are booked for Dec 15, 10am - 11:30am EST.",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantStart:    "2026-12-15T07:00:00",
			wantEnd:      "2026-12-15T08:30:00",
			wantTimezone: "America/Los_Angeles",
			wantInferred: true,
		},
		{
			name:         "Full named month with year and 24-hour range",
			subject:      "Kickoff",
			body:         "Scheduled for December 15, 2026, 14:00-15:00.",
			zoneName:     "Europe/Berlin",
			zone:         berlin,
			wantStart:    "2026-12-15T14:00:00",
			wantEnd:      "2026-12-15T15:00:00",
			wantTimezone: "Europe/Berlin",
			wantInferred: true,
		},
		{
			name:         "Day-first named month date-only produces all-day",
			subject:      "Offsite",
			body:         "Company offsite is set for 15 Dec.",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2026-12-15",
			wantEnd:      "2026-12-16",
			wantAllDay:   true,
			wantTimezone: "",
			wantInferred: true,
		},
		{
			name:         "Named month rolls over year when December email mentions January",
			subject:      "New year planning",
			body:         "Let's reconvene on Jan 5 at 9:30 AM.",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2027-01-05T09:30:00",
			wantEnd:      "2027-01-05T10:30:00",
			wantTimezone: "America/New_York",
			wantInferred: true,
		},
		{
			name:         "Relative today with single start time defaults to 1 hour",
			subject:      "Quick chat",
			body:         "Are you free today at 3pm?",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2026-12-09T15:00:00",
			wantEnd:      "2026-12-09T16:00:00",
			wantTimezone: "America/New_York",
			wantInferred: true,
		},
		{
			name:         "Relative tomorrow with @ time and PT converted to New York",
			subject:      "1:1",
			body:         "Let's catch up tomorrow @ 9:30 AM PT.",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2026-12-10T12:30:00",
			wantEnd:      "2026-12-10T13:30:00",
			wantTimezone: "America/New_York",
			wantInferred: true,
		},
		{
			name:         "Relative this Thursday date-only from Wednesday anchor",
			subject:      "Release freeze",
			body:         "Reminder: code freeze is this Thursday.",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2026-12-10",
			wantEnd:      "2026-12-11",
			wantAllDay:   true,
			wantInferred: true,
		},
		{
			name:         "Relative next Monday from Wednesday anchor",
			subject:      "Sprint review",
			body:         "Sprint review is next Monday at 10:00 AM.",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2026-12-14T10:00:00",
			wantEnd:      "2026-12-14T11:00:00",
			wantTimezone: "America/New_York",
			wantInferred: true,
		},
		{
			name:         "Explicit date+time beats casual today mention",
			subject:      "Follow up",
			body:         "Thanks for sending the deck today! Let's review it on December 18, 2026 from 11:00–1:00 PM.",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2026-12-18T11:00:00",
			wantEnd:      "2026-12-18T13:00:00",
			wantTimezone: "America/New_York",
			wantInferred: true,
		},
		{
			name:         "Explicit numeric UTC offset converted to viewer timezone",
			subject:      "Global call",
			body:         "2026-12-15 16:00-17:30 +02:00",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2026-12-15T09:00:00",
			wantEnd:      "2026-12-15T10:30:00",
			wantTimezone: "America/New_York",
			wantInferred: true,
		},
		{
			name:         "Full ISO 8601 Z timestamp converted to viewer timezone",
			subject:      "Deploy window",
			body:         "Starts at 2026-12-15T18:00:00Z.",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2026-12-15T13:00:00",
			wantEnd:      "2026-12-15T14:00:00",
			wantTimezone: "America/New_York",
			wantInferred: true,
		},
		{
			name:         "Adjacent Date and Time lines pair together",
			subject:      "Board update",
			body:         "Date: December 20, 2026\nTime: 3:00 p.m. - 4:30 p.m.\n",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2026-12-20T15:00:00",
			wantEnd:      "2026-12-20T16:30:00",
			wantTimezone: "America/New_York",
			wantInferred: true,
		},
		{
			name:         "Time before today does not swallow today into timezone",
			subject:      "Standup",
			body:         "Meet at 3pm today please.",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2026-12-09T15:00:00",
			wantEnd:      "2026-12-09T16:00:00",
			wantTimezone: "America/New_York",
			wantInferred: true,
		},
		{
			name:         "Quoted reply attribution header is ignored",
			subject:      "Re: Status",
			body:         "Sounds good, thanks!\n\nOn Mon, Dec 1, 2026 at 9:00 AM Alice wrote:\n> Can we meet on Dec 2 at 10am?\n",
			zoneName:     "America/New_York",
			zone:         ny,
			wantInferred: false,
		},
		{
			name:         "URL date path segments do not trigger false date",
			subject:      "Article",
			body:         "Read https://blog.example.com/2026-12-15/release-notes for details.",
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "",
			wantEnd:      "",
			wantInferred: true, // URL is inferred, not date
		},
		{
			name:         "Summer DST-aware PT abbreviation converts cleanly to New York",
			subject:      "Summer summit",
			body:         "Join us on July 15, 2026 at 10:00 AM PT.",
			anchor:       time.Date(2026, time.July, 1, 12, 0, 0, 0, time.UTC),
			zoneName:     "America/New_York",
			zone:         ny,
			wantStart:    "2026-07-15T13:00:00",
			wantEnd:      "2026-07-15T14:00:00",
			wantTimezone: "America/New_York",
			wantInferred: true,
		},
		{
			name:         "Wrapped Gmail reply attribution does not override proposed date",
			subject:      "Re: Coffee",
			body:         "Sure, let's do tomorrow at 3pm.\n\nOn Mon, Dec 7, 2026 at 9:00 AM Alice Smith <alice.smith@example.com>\nwrote:\n> Can we meet?\n",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantStart:    "2026-12-10T15:00:00",
			wantEnd:      "2026-12-10T16:00:00",
			wantTimezone: "America/Los_Angeles",
			wantInferred: true,
		},
		{
			name:         "Forwarded email keeps forwarded body date and skips forwarded Date header",
			subject:      "Fwd: Party",
			body:         "FYI\n\n---------- Forwarded message ---------\nFrom: Host <host@example.com>\nDate: Mon, Dec 7, 2026 at 8:00 AM\nSubject: Party\nTo: alice@example.com\n\nJoin us Dec 18 from 6-9pm PT\nLocation: Pier 39\nhttps://zoom.us/j/123456\n",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantStart:    "2026-12-18T18:00:00",
			wantEnd:      "2026-12-18T21:00:00",
			wantTimezone: "America/Los_Angeles",
			wantInferred: true,
		},
		{
			name:         "Signature support hours after -- delimiter are ignored",
			subject:      "Invoice check",
			body:         "Hi, can you check the invoice?\n\n-- \nJane\nSupport hours: Monday 9am-5pm ET\n",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantInferred: false,
		},
		{
			name:         "24-hour range without minutes on start keeps start hour",
			subject:      "Workshop",
			body:         "Dec 15 9-10:30",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantStart:    "2026-12-15T09:00:00",
			wantEnd:      "2026-12-15T10:30:00",
			wantTimezone: "America/Los_Angeles",
			wantInferred: true,
		},
		{
			name:         "Room number before dash does not become start hour of range",
			subject:      "Sync",
			body:         "Room 3 - 4pm Dec 15",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantStart:    "2026-12-15T16:00:00",
			wantEnd:      "2026-12-15T17:00:00",
			wantTimezone: "America/Los_Angeles",
			wantInferred: true,
		},
		{
			name:         "Lowercase modal verb may is not parsed as month May",
			subject:      "Tickets",
			body:         "You may 2 tickets get. Reply at 4pm",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantStart:    "2026-12-09T16:00:00",
			wantEnd:      "2026-12-09T17:00:00",
			wantTimezone: "America/Los_Angeles",
			wantInferred: true,
		},
		{
			name:         "Multi-day conference date range produces exclusive end date",
			subject:      "Annual conference",
			body:         "Conference Dec 15-17, 2026",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantStart:    "2026-12-15",
			wantEnd:      "2026-12-18",
			wantAllDay:   true,
			wantInferred: true,
		},
		{
			name:    "Labeled numeric MM/DD/YYYY date with adjacent Time and Location lines",
			subject: "Appointment Confirmation",
			body: "Dear Andrew,\n\n" +
				"Cowboy's appointment has been scheduled.\n\n" +
				"Appointment Details:\n" +
				"Date: 12/22/2026\n" +
				"Time: 02:45 PM\n" +
				"Location: Mountainside Animal Hospital, 22035 SE Wax Rd, Suite 3 Maple Valley, WA 98038\n\n" +
				"If you have any questions, contact us at info@example.com - 4255847749.\n",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantStart:    "2026-12-22T14:45:00",
			wantEnd:      "2026-12-22T15:45:00",
			wantTimezone: "America/Los_Angeles",
			wantLocation: "Mountainside Animal Hospital, 22035 SE Wax Rd, Suite 3 Maple Valley, WA 98038",
			wantInferred: true,
		},
		{
			name:         "Unambiguous DD/MM/YYYY slash date with time",
			subject:      "Clinic visit",
			body:         "Your visit is booked for 22/12/2026 at 14:45.",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantStart:    "2026-12-22T14:45:00",
			wantEnd:      "2026-12-22T15:45:00",
			wantTimezone: "America/Los_Angeles",
			wantInferred: true,
		},
		{
			name:         "2-digit year slash date MM/DD/YY with sentence period",
			subject:      "Dentist",
			body:         "Reminder: cleaning on 12/22/26 at 9:00 AM.",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantStart:    "2026-12-22T09:00:00",
			wantEnd:      "2026-12-22T10:00:00",
			wantTimezone: "America/Los_Angeles",
			wantInferred: true,
		},
		{
			name:         "Year-first slash date YYYY/MM/DD with trailing period",
			subject:      "Release",
			body:         "Deploy scheduled for 2026/12/22.",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantStart:    "2026-12-22",
			wantEnd:      "2026-12-23",
			wantAllDay:   true,
			wantInferred: true,
		},
		{
			name:         "Dot-separated DD.MM.YYYY European date",
			subject:      "Termin",
			body:         "Termin am 22.12.2026 um 10:30-11:15.",
			zoneName:     "Europe/Berlin",
			zone:         berlin,
			wantStart:    "2026-12-22T10:30:00",
			wantEnd:      "2026-12-22T11:15:00",
			wantTimezone: "Europe/Berlin",
			wantInferred: true,
		},
		{
			name:         "Dash-separated MM-DD-YYYY date",
			subject:      "Service",
			body:         "Date: 12-22-2026\nTime: 8:00 AM",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantStart:    "2026-12-22T08:00:00",
			wantEnd:      "2026-12-22T09:00:00",
			wantTimezone: "America/Los_Angeles",
			wantInferred: true,
		},
		{
			name:         "Ambiguous slash date respects explicit dmy Workspace preference",
			subject:      "Check-in",
			body:         "Date: 04/05/2026\nTime: 10:00 AM",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			dateFormat:   "dmy",
			wantStart:    "2026-05-04T10:00:00",
			wantEnd:      "2026-05-04T11:00:00",
			wantTimezone: "America/Los_Angeles",
			wantInferred: true,
		},
		{
			name:         "Ambiguous slash date respects explicit mdy Workspace preference in Europe",
			subject:      "Check-in",
			body:         "Date: 04/05/2026\nTime: 10:00",
			zoneName:     "Europe/Berlin",
			zone:         berlin,
			dateFormat:   "mdy",
			wantStart:    "2026-04-05T10:00:00",
			wantEnd:      "2026-04-05T11:00:00",
			wantTimezone: "Europe/Berlin",
			wantInferred: true,
		},
		{
			name:         "Ambiguous slash date defaults to DMY in Europe/Berlin when auto",
			subject:      "Check-in",
			body:         "Date: 04/05/2026",
			zoneName:     "Europe/Berlin",
			zone:         berlin,
			dateFormat:   "auto",
			wantStart:    "2026-05-04",
			wantEnd:      "2026-05-05",
			wantAllDay:   true,
			wantInferred: true,
		},
		{
			name:         "Ambiguous dot date defaults to DMY even in US zone when auto",
			subject:      "Check-in",
			body:         "Date: 04.05.2026",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			dateFormat:   "auto",
			wantStart:    "2026-05-04",
			wantEnd:      "2026-05-05",
			wantAllDay:   true,
			wantInferred: true,
		},
		{
			name:         "Version numbers, IP-like strings, phone numbers, and mixed separators are not parsed as dates",
			subject:      "Release notes",
			body:         "Shipped v1.2.26 on host 10.12.2026.1, mixed 12/22-2026, call 425-584-7749.",
			zoneName:     "America/Los_Angeles",
			zone:         la,
			wantInferred: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			anc := tc.anchor
			if anc.IsZero() {
				anc = anchor
			}
			got := extractCalendarSuggestion(calendarSuggestionInput{
				Subject:    tc.subject,
				TextBody:   tc.body,
				Anchor:     anc,
				ZoneName:   tc.zoneName,
				Zone:       tc.zone,
				DateFormat: tc.dateFormat,
			})
			if got.Start != tc.wantStart || got.End != tc.wantEnd || got.AllDay != tc.wantAllDay || got.Timezone != tc.wantTimezone || got.Inferred != tc.wantInferred {
				t.Fatalf("got %+v, want start=%q end=%q allDay=%v tz=%q inferred=%v",
					got, tc.wantStart, tc.wantEnd, tc.wantAllDay, tc.wantTimezone, tc.wantInferred)
			}
			if tc.wantLocation != "" && got.Location != tc.wantLocation {
				t.Fatalf("location = %q, want %q", got.Location, tc.wantLocation)
			}
		})
	}
}

func TestCalendarSuggestionURLExtraction(t *testing.T) {
	t.Parallel()

	anchor := time.Date(2026, time.December, 9, 15, 0, 0, 0, time.UTC)

	tests := []struct {
		name     string
		textBody string
		htmlBody string
		wantURL  string
		wantKind string
	}{
		{
			name:     "Zoom beats earlier clean body link",
			textBody: "Agenda: https://docs.example.com/q4-plan\nJoin: https://us02web.zoom.us/j/81234567890?pwd=abc.",
			wantURL:  "https://us02web.zoom.us/j/81234567890?pwd=abc",
			wantKind: URLKindConferencing,
		},
		{
			name:     "Google Meet extracted from HTML anchor when absent from text",
			textBody: "Click the link in the email to join.",
			htmlBody: `<p><a href="https://example.com/agenda">Agenda</a></p><p><a href="https://meet.google.com/abc-defg-hij">Join Google Meet</a></p>`,
			wantURL:  "https://meet.google.com/abc-defg-hij",
			wantKind: URLKindConferencing,
		},
		{
			name:     "Microsoft Teams link recognized",
			textBody: "Join on Teams: https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0",
			wantURL:  "https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0",
			wantKind: URLKindConferencing,
		},
		{
			name:     "Webex link recognized",
			textBody: "Webex room: https://acme.webex.com/meet/alice",
			wantURL:  "https://acme.webex.com/meet/alice",
			wantKind: URLKindConferencing,
		},
		{
			name:     "Jitsi link recognized",
			textBody: "Call: https://meet.jit.si/OutpostDesignSync",
			wantURL:  "https://meet.jit.si/OutpostDesignSync",
			wantKind: URLKindConferencing,
		},
		{
			name:     "Whereby room recognized",
			textBody: "Room: https://whereby.com/outpost-standup",
			wantURL:  "https://whereby.com/outpost-standup",
			wantKind: URLKindConferencing,
		},
		{
			name:     "Discord invite recognized",
			textBody: "Voice channel: https://discord.gg/outpost-dev",
			wantURL:  "https://discord.gg/outpost-dev",
			wantKind: URLKindConferencing,
		},
		{
			name:     "Fallback picks first clean non-footer body link and skips noise",
			textBody: "Contact mailto:team@example.com or tel:+15551234567",
			htmlBody: `
				<p><a href="javascript:void(0)">Click</a></p>
				<p><a href="https://track.example.com/wf/open?id=1">pixel</a></p>
				<p><a href="https://cdn.example.com/logo.png"><img src="https://cdn.example.com/logo.png"/></a></p>
				<p><a href="https://x.com/outpostapp">Follow us</a></p>
				<p><a href="https://example.com/privacy-policy">Privacy Policy</a></p>
				<p><a href="https://example.com/events/2026-summit">Event page</a></p>
				<footer><a href="https://example.com/unsubscribe?id=9">Unsubscribe</a></footer>
			`,
			wantURL:  "https://example.com/events/2026-summit",
			wantKind: URLKindLink,
		},
		{
			name:     "Footer signature and unsubscribe links are ignored when no clean body link exists",
			textBody: "See you soon!\n-- \nSent from Example\nManage preferences: https://example.com/preferences\nhttps://example.com/footer-site",
			htmlBody: `<p>See you soon!</p><footer><a href="https://example.com/terms">Terms of Service</a><a href="https://linkedin.com/company/example"><img src="icon.png"/></a></footer>`,
			wantURL:  "",
			wantKind: "",
		},
		{
			name:     "Embedded credentials URL rejected",
			textBody: "Do not use https://user:pass@example.com/secret",
			wantURL:  "",
			wantKind: "",
		},
		{
			name:     "Personal auth and tokenized magic sign-in links are rejected",
			textBody: "Sign in: https://app.example.com/auth/magic?token=abcdef123\nReset: https://app.example.com/reset-password?code=999\nVerify: https://app.example.com/verify?sig=xyz",
			wantURL:  "",
			wantKind: "",
		},
		{
			name:     "Forwarded email preserves Zoom link from forwarded body",
			textBody: "FYI\n\n---------- Forwarded message ---------\nFrom: Host <host@example.com>\nDate: Mon, Dec 7, 2026 at 8:00 AM\n\nJoin us: https://zoom.us/j/123456\n",
			wantURL:  "https://zoom.us/j/123456",
			wantKind: URLKindConferencing,
		},
		{
			name:     "HTML-only reply ignores quoted blockquote and gmail_quote links",
			textBody: "",
			htmlBody: `<div>Can we do tomorrow at 3pm instead?</div><div class="gmail_quote"><div class="gmail_attr">On Mon, Dec 7, 2026 Alice wrote:</div><blockquote>Meeting Dec 15, 2-3pm. Join <a href="https://zoom.us/j/999">Zoom</a></blockquote></div>`,
			wantURL:  "",
			wantKind: "",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := extractCalendarSuggestion(calendarSuggestionInput{
				Subject:  "Meeting",
				TextBody: tc.textBody,
				HTMLBody: tc.htmlBody,
				Anchor:   anchor,
				ZoneName: "UTC",
				Zone:     time.UTC,
			})
			if got.URL != tc.wantURL || got.URLKind != tc.wantKind {
				t.Fatalf("got url=%q kind=%q, want url=%q kind=%q", got.URL, got.URLKind, tc.wantURL, tc.wantKind)
			}
		})
	}
}

func TestCalendarSuggestionLocationAndPrivacy(t *testing.T) {
	t.Parallel()

	anchor := time.Date(2026, time.December, 9, 15, 0, 0, 0, time.UTC)

	t.Run("extracts Location, Where, Venue and trims to single line", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			body string
			want string
		}{
			{"Location:   Room 4B,\tBuilding 2  \nAgenda details follow.", "Room 4B, Building 2"},
			{"- **Where:** Blue Bottle Coffee, 66 Mint St", "Blue Bottle Coffee, 66 Mint St"},
			{"Venue: Grand Ballroom, 100 Market St", "Grand Ballroom, 100 Market St"},
		} {
			got := extractCalendarSuggestion(calendarSuggestionInput{
				Subject:  "Invite",
				TextBody: tc.body,
				Anchor:   anchor,
				ZoneName: "UTC",
				Zone:     time.UTC,
			})
			if got.Location != tc.want {
				t.Fatalf("body=%q: got location=%q, want %q", tc.body, got.Location, tc.want)
			}
		}
	})

	t.Run("skips Location that only repeats extracted URL", func(t *testing.T) {
		t.Parallel()
		got := extractCalendarSuggestion(calendarSuggestionInput{
			Subject:  "Zoom call",
			TextBody: "Location: https://zoom.us/j/123456789\nPlease bring notes.",
			Anchor:   anchor,
			ZoneName: "UTC",
			Zone:     time.UTC,
		})
		if got.URL != "https://zoom.us/j/123456789" || got.URLKind != URLKindConferencing {
			t.Fatalf("unexpected url: %+v", got)
		}
		if got.Location != "" {
			t.Fatalf("expected empty location when Location only repeats URL, got %q", got.Location)
		}
	})

	t.Run("skips URL-only Location and keeps subsequent Venue", func(t *testing.T) {
		t.Parallel()
		got := extractCalendarSuggestion(calendarSuggestionInput{
			Subject:  "Hybrid town hall",
			TextBody: "Where: <https://meet.google.com/abc-defg-hij>\nVenue: Main Auditorium, Floor 3",
			Anchor:   anchor,
			ZoneName: "UTC",
			Zone:     time.UTC,
		})
		if got.URL != "https://meet.google.com/abc-defg-hij" {
			t.Fatalf("got url=%q", got.URL)
		}
		if got.Location != "Main Auditorium, Floor 3" {
			t.Fatalf("got location=%q, want Main Auditorium, Floor 3", got.Location)
		}
	})

	t.Run("HTML-only email extracts date, link, and labeled location without leaking body", func(t *testing.T) {
		t.Parallel()
		secretBody := "CONFIDENTIAL-SECRET-PARAGRAPH-999"
		got := extractCalendarSuggestion(calendarSuggestionInput{
			Subject:  "HTML Invite",
			TextBody: "",
			HTMLBody: `<html><body><p>` + secretBody + `</p><table><tr><td><strong>Location:</strong></td><td>Studio 5</td></tr></table><p>Meet on 2026-12-22 at 10:00 AM.</p><p><a href="https://whereby.com/team-room">Join call</a></p></body></html>`,
			Anchor:   anchor,
			ZoneName: "America/New_York",
			Zone:     mustLoadZone(t, "America/New_York"),
		})
		if !got.Inferred || got.Start != "2026-12-22T10:00:00" || got.End != "2026-12-22T11:00:00" || got.URL != "https://whereby.com/team-room" || got.Location != "Studio 5" {
			t.Fatalf("unexpected HTML suggestion: %+v", got)
		}
		rawJSON, err := json.Marshal(got)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if strings.Contains(string(rawJSON), secretBody) || strings.Contains(string(rawJSON), `"description"`) {
			t.Fatalf("privacy violation in JSON output: %s", string(rawJSON))
		}
	})

	t.Run("HTML-only reply ignores quoted blockquote date and footer hours", func(t *testing.T) {
		t.Parallel()
		la := mustLoadZone(t, "America/Los_Angeles")
		got := extractCalendarSuggestion(calendarSuggestionInput{
			Subject:  "Re: Meeting",
			TextBody: "",
			HTMLBody: `<div>Can we do tomorrow at 3pm instead?</div><div class="gmail_quote"><div class="gmail_attr">On Mon, Dec 7, 2026 Alice wrote:</div><blockquote>Meeting Dec 15, 2-3pm. Location: Old Room. Join <a href="https://zoom.us/j/999">Zoom</a></blockquote></div><footer>Support hours: Monday 9am-5pm ET. Location: Footer HQ</footer>`,
			Anchor:   anchor,
			ZoneName: "America/Los_Angeles",
			Zone:     la,
		})
		if got.Start != "2026-12-10T15:00:00" || got.End != "2026-12-10T16:00:00" || got.URL != "" || got.Location != "" {
			t.Fatalf("quoted HTML or footer leaked into suggestion: %+v", got)
		}
	})

	t.Run("Forwarded email extracts location and link alongside date", func(t *testing.T) {
		t.Parallel()
		la := mustLoadZone(t, "America/Los_Angeles")
		got := extractCalendarSuggestion(calendarSuggestionInput{
			Subject:  "Fwd: Holiday party",
			TextBody: "FYI\n\n---------- Forwarded message ---------\nFrom: Host <host@example.com>\nDate: Mon, Dec 7, 2026 at 8:00 AM\nSubject: Party\nTo: alice@example.com\n\nJoin us Dec 18 from 6-9pm PT\nLocation: Pier 39\nhttps://zoom.us/j/123456\n",
			Anchor:   anchor,
			ZoneName: "America/Los_Angeles",
			Zone:     la,
		})
		if !got.Inferred || got.Start != "2026-12-18T18:00:00" || got.End != "2026-12-18T21:00:00" || got.Location != "Pier 39" || got.URL != "https://zoom.us/j/123456" {
			t.Fatalf("unexpected forwarded suggestion: %+v", got)
		}
	})

	t.Run("empty and non-matching email returns inferred=false and no body leak", func(t *testing.T) {
		t.Parallel()
		got := extractCalendarSuggestion(calendarSuggestionInput{
			Subject:  "Hello",
			TextBody: "CONFIDENTIAL-NOTE-42 Just checking in, hope all is well!",
			Anchor:   anchor,
			ZoneName: "UTC",
			Zone:     time.UTC,
		})
		if got.Inferred || got.Start != "" || got.End != "" || got.URL != "" || got.Location != "" {
			t.Fatalf("expected empty non-inferred suggestion, got %+v", got)
		}
	})
}

func TestCalendarSuggestionServiceTimezoneAndScoping(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	dataDir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir})

	fixedNow := time.Date(2026, time.December, 9, 15, 0, 0, 0, time.UTC)
	svc, err := NewService(Options{
		Config: func() *config.Config { return &config.Config{DataDir: dataDir} },
		Store:  store,
		Clock:  clock.NewFake(fixedNow),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer func() { _ = svc.Close() }()

	userA := id.MustNew(id.PrefixUser)
	wsA := "wks_" + strings.TrimPrefix(userA, "usr_")
	wsB := "wks_" + strings.TrimPrefix(id.MustNew(id.PrefixUser), "usr_")
	acctA := id.MustNew(id.PrefixMailAccount)
	folderA := id.MustNew(id.PrefixMailFolder)
	msgA := id.MustNew(id.PrefixMessage)
	nowStr := db.FormatTime(fixedNow)

	rawMsg := []byte("From: Sam <sam@example.test>\r\n" +
		"To: alice@example.test\r\n" +
		"Subject: Quarterly sync\r\n" +
		"Date: Wed, 09 Dec 2026 15:00:00 +0000\r\n" +
		"Message-ID: <cal-sug@example.test>\r\n" +
		"Content-Type: text/plain; charset=utf-8\r\n\r\n" +
		"Meet on Dec 15, 2026 from 10:00am - 11:30am EST.\r\n" +
		"Location: Room 204\r\n" +
		"https://meet.google.com/abc-defg-hij\r\n")

	bs, err := svc.BlobStore()
	if err != nil {
		t.Fatalf("BlobStore: %v", err)
	}
	blobMeta, err := bs.Put(wsA, rawMsg)
	if err != nil {
		t.Fatalf("BlobStore.Put: %v", err)
	}

	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID:          userA,
			Email:       "alice@example.test",
			Username:    "alice",
			DisplayName: "Alice",
			Status:      "active",
			CreatedAt:   nowStr,
			UpdatedAt:   nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID:        wsA,
			UserID:    userA,
			CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		if err := q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: wsA,
			Document:    `{"calendar_timezone":"America/Los_Angeles"}`,
			Revision:    1,
			UpdatedAt:   nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID:               acctA,
			WorkspaceID:      wsA,
			Name:             "Alice",
			Email:            "alice@example.test",
			Color:            "#3b82f6",
			Provider:         "generic",
			Protocol:         "imap",
			AuthKind:         "password",
			ImapHost:         "imap.example.test",
			ImapPort:         993,
			ImapSecurity:     "tls",
			ImapUsername:     "alice@example.test",
			CredentialCipher: "enc",
			State:            "ready",
			CreatedAt:        nowStr,
			UpdatedAt:        nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID:            folderA,
			WorkspaceID:   wsA,
			MailAccountID: acctA,
			ImapName:      "INBOX",
			DisplayName:   "Inbox",
			Delimiter:     "/",
			Role:          "inbox",
			Uidvalidity:   1,
			LastSyncedUid: 1,
			TotalCount:    1,
			LastSyncedAt:  nowStr,
			CreatedAt:     nowStr,
			UpdatedAt:     nowStr,
		}); err != nil {
			return err
		}
		if err := q.UpsertMailBlob(ctx, sqlcgen.UpsertMailBlobParams{
			WorkspaceID:     wsA,
			Sha256:          blobMeta.SHA256,
			RawBytes:        blobMeta.RawBytes,
			CompressedBytes: blobMeta.CompressedBytes,
			LastAccessedAt:  nowStr,
			CreatedAt:       nowStr,
		}); err != nil {
			return err
		}
		_, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID:                msgA,
			WorkspaceID:       wsA,
			MailAccountID:     acctA,
			FolderID:          folderA,
			Uidvalidity:       1,
			Uid:               1,
			MessageIDHeader:   "cal-sug@example.test",
			ReferencesJson:    "[]",
			Subject:           "Quarterly sync",
			FromName:          "Sam",
			FromAddress:       "sam@example.test",
			FromJson:          `[{"name":"Sam","address":"sam@example.test"}]`,
			ToJson:            `[{"address":"alice@example.test"}]`,
			CcJson:            "[]",
			BccJson:           "[]",
			ReplyToJson:       "[]",
			SentAt:            "2026-12-09T15:00:00Z",
			ReceivedAt:        nowStr,
			SizeBytes:         int64(len(rawMsg)),
			FlagsJson:         "[]",
			BodyStructureJson: "{}",
			AttachmentsJson:   "[]",
			TextBody:          "Meet on Dec 15, 2026 from 10:00am - 11:30am EST.\nLocation: Room 204\nhttps://meet.google.com/abc-defg-hij",
			RawBlobSha256:     blobMeta.SHA256,
			BodyFetched:       1,
			CreatedAt:         nowStr,
			UpdatedAt:         nowStr,
		})
		return err
	})
	if err != nil {
		t.Fatalf("seed db: %v", err)
	}

	// 1. Empty query timezone falls back to prefs.CalendarTimezone (America/Los_Angeles).
	gotPref, err := svc.GetCalendarSuggestion(ctx, wsA, msgA, "")
	if err != nil {
		t.Fatalf("GetCalendarSuggestion (pref fallback): %v", err)
	}
	if gotPref.Start != "2026-12-15T07:00:00" || gotPref.End != "2026-12-15T08:30:00" || gotPref.Timezone != "America/Los_Angeles" || gotPref.URL != "https://meet.google.com/abc-defg-hij" || gotPref.URLKind != URLKindConferencing || gotPref.Location != "Room 204" || !gotPref.Inferred {
		t.Fatalf("unexpected pref fallback result: %+v", gotPref)
	}

	// 2. Explicit query timezone overrides preference.
	gotExplicit, err := svc.GetCalendarSuggestion(ctx, wsA, msgA, "Europe/London")
	if err != nil {
		t.Fatalf("GetCalendarSuggestion (explicit tz): %v", err)
	}
	if gotExplicit.Start != "2026-12-15T15:00:00" || gotExplicit.End != "2026-12-15T16:30:00" || gotExplicit.Timezone != "Europe/London" {
		t.Fatalf("unexpected explicit tz result: %+v", gotExplicit)
	}

	// 3. Invalid timezone returns ErrInvalidMessage.
	if _, err := svc.GetCalendarSuggestion(ctx, wsA, msgA, "Mars/Olympus"); !errors.Is(err, ErrInvalidMessage) {
		t.Fatalf("invalid tz error = %v, want ErrInvalidMessage", err)
	}
	if _, err := svc.GetCalendarSuggestion(ctx, wsA, msgA, "Local"); !errors.Is(err, ErrInvalidMessage) {
		t.Fatalf("Local tz error = %v, want ErrInvalidMessage", err)
	}

	// 4. Another Workspace gets ErrMessageNotFound.
	if _, err := svc.GetCalendarSuggestion(ctx, wsB, msgA, "UTC"); !errors.Is(err, ErrMessageNotFound) {
		t.Fatalf("cross-workspace error = %v, want ErrMessageNotFound", err)
	}
}

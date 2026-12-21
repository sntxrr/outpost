package calendar

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

func organizedEvent(t *testing.T, attendees ...string) string {
	t.Helper()
	summary, start, end := "Planning", "2026-12-03T10:00:00", "2026-12-03T11:00:00"
	zone, location := "Europe/Oslo", "Room 4"
	created, err := Create("", "planning-1@outpost.test", Fields{
		Summary: &summary, Start: &start, End: &end, Timezone: &zone, Location: &location, Attendees: attendees,
	}, time.Date(2026, 11, 1, 9, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	return created.Raw
}

func patchedEvent(t *testing.T, raw string, fields Fields) string {
	t.Helper()
	patched, err := Patch(raw, fields, true)
	if err != nil {
		t.Fatal(err)
	}
	return patched.Raw
}

var organizerNow = time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)

var ada = Party{Name: "Ada Lovelace", Address: "ada@outpost.test"}

func TestOrganizeNewEventInvitesEveryAttendee(t *testing.T) {
	after := organizedEvent(t, "bob@example.test", "cy@example.test")
	got, err := Organize("", after, &ada, organizerNow)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got.Invite, []string{"bob@example.test", "cy@example.test"}) || len(got.Update) != 0 || len(got.Cancel) != 0 {
		t.Fatalf("got invite %v update %v cancel %v", got.Invite, got.Update, got.Cancel)
	}
	request, err := BuildRequest(got.Raw)
	if err != nil {
		t.Fatal(err)
	}
	inv, err := ParseInvitation(request)
	if err != nil {
		t.Fatalf("the REQUEST does not read back: %v\n%s", err, request)
	}
	if inv.Method != MethodRequest || inv.UID != "planning-1@outpost.test" || inv.Sequence != 0 {
		t.Fatalf("got method %q uid %q sequence %d", inv.Method, inv.UID, inv.Sequence)
	}
	if inv.Organizer.Address != "ada@outpost.test" || inv.Organizer.Name != "Ada Lovelace" {
		t.Fatalf("got organizer %+v", inv.Organizer)
	}
	bob, ok := inv.Attendee("bob@example.test")
	if !ok || bob.Status != ParticipationNeedsAction {
		t.Fatalf("got attendee %+v, %v", bob, ok)
	}
	if !strings.Contains(string(request), "RSVP=TRUE") {
		t.Fatalf("attendees are not asked to reply:\n%s", request)
	}
	if inv.Event.Start != "2026-12-03T09:00:00Z" || inv.Event.Summary != "Planning" {
		t.Fatalf("got event %q at %q", inv.Event.Summary, inv.Event.Start)
	}
}

func TestOrganizeChangeThatMattersBumpsSequenceAndUpdatesEveryone(t *testing.T) {
	first, err := Organize("", organizedEvent(t, "bob@example.test"), &ada, organizerNow)
	if err != nil {
		t.Fatal(err)
	}
	later, laterEnd := "2026-12-03T14:00:00", "2026-12-03T15:00:00"
	moved := patchedEvent(t, first.Raw, Fields{Start: &later, End: &laterEnd, Attendees: []string{"bob@example.test", "cy@example.test"}})
	got, err := Organize(first.Raw, moved, &ada, organizerNow.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if !got.Significant || !slices.Equal(got.Invite, []string{"cy@example.test"}) || !slices.Equal(got.Update, []string{"bob@example.test"}) {
		t.Fatalf("got significant %v invite %v update %v", got.Significant, got.Invite, got.Update)
	}
	request, err := BuildRequest(got.Raw)
	if err != nil {
		t.Fatal(err)
	}
	inv, err := ParseInvitation(request)
	if err != nil {
		t.Fatal(err)
	}
	if inv.Sequence != 1 || !inv.Stamp.Equal(organizerNow.Add(time.Hour)) {
		t.Fatalf("got sequence %d stamp %v", inv.Sequence, inv.Stamp)
	}
	if !strings.Contains(string(request), "\r\nSEQUENCE:1\r\n") {
		t.Fatalf("SEQUENCE is not a plain integer:\n%s", request)
	}
	if CompareInvitation(first.Raw, inv) != InvitationNewer {
		t.Fatal("an attendee holding the first version would not take the update")
	}
}

func TestOrganizeSmallChangeKeepsSequenceAndSendsNoUpdate(t *testing.T) {
	first, err := Organize("", organizedEvent(t, "bob@example.test"), &ada, organizerNow)
	if err != nil {
		t.Fatal(err)
	}
	note := "Bring the slides"
	described := patchedEvent(t, first.Raw, Fields{Description: &note})
	got, err := Organize(first.Raw, described, &ada, organizerNow.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if got.Significant || len(got.Invite)+len(got.Update)+len(got.Cancel) != 0 {
		t.Fatalf("got significant %v invite %v update %v cancel %v", got.Significant, got.Invite, got.Update, got.Cancel)
	}
	if sequence, _ := eventVersion(t, got.Raw); sequence != 0 {
		t.Fatalf("got sequence %d", sequence)
	}
}

func TestOrganizeRemovedAttendeeGetsACancellation(t *testing.T) {
	first, err := Organize("", organizedEvent(t, "bob@example.test", "cy@example.test"), &ada, organizerNow)
	if err != nil {
		t.Fatal(err)
	}
	fewer := patchedEvent(t, first.Raw, Fields{Attendees: []string{"bob@example.test"}})
	got, err := Organize(first.Raw, fewer, &ada, organizerNow.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got.Cancel, []string{"cy@example.test"}) || !slices.Equal(got.Update, []string{"bob@example.test"}) || len(got.Invite) != 0 {
		t.Fatalf("got invite %v update %v cancel %v", got.Invite, got.Update, got.Cancel)
	}
	cancel, err := BuildCancel(got.Raw, got.Cancel, false)
	if err != nil {
		t.Fatal(err)
	}
	inv, err := ParseInvitation(cancel)
	if err != nil {
		t.Fatalf("the CANCEL does not read back: %v\n%s", err, cancel)
	}
	if inv.Method != MethodCancel || inv.Sequence != 1 || len(inv.Attendees) != 1 || inv.Attendees[0].Address != "cy@example.test" {
		t.Fatalf("got method %q sequence %d attendees %+v", inv.Method, inv.Sequence, inv.Attendees)
	}
	// Taking one guest off the list doesn't call the event off (RFC 5546
	// section 3.2.5), and the time zone keeps Outpost's marks to itself.
	if strings.Contains(string(cancel), "STATUS:CANCELLED") || strings.Contains(strings.ToUpper(string(cancel)), "X-OUTPOST") {
		t.Fatalf("the cancellation for one guest is wrong:\n%s", cancel)
	}
	if _, deleted, err := ApplyInvitation(first.Raw, inv); err != nil || !deleted {
		t.Fatalf("the removed guest's copy is not removed: deleted %v, %v", deleted, err)
	}
}

func TestOrganizeDeletedEventCancelsForEveryone(t *testing.T) {
	first, err := Organize("", organizedEvent(t, "bob@example.test", "cy@example.test"), &ada, organizerNow)
	if err != nil {
		t.Fatal(err)
	}
	got, err := Organize(first.Raw, "", &ada, organizerNow.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got.Cancel, []string{"bob@example.test", "cy@example.test"}) || len(got.Invite)+len(got.Update) != 0 {
		t.Fatalf("got invite %v update %v cancel %v", got.Invite, got.Update, got.Cancel)
	}
	cancel, err := BuildCancel(got.Raw, got.Cancel, true)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(cancel), "\r\nSTATUS:CANCELLED\r\n") {
		t.Fatalf("the deleted event isn't marked cancelled:\n%s", cancel)
	}
	inv, err := ParseInvitation(cancel)
	if err != nil {
		t.Fatal(err)
	}
	if inv.Sequence != 1 || len(inv.Attendees) != 2 {
		t.Fatalf("got sequence %d attendees %+v", inv.Sequence, inv.Attendees)
	}
	if _, deleted, err := ApplyInvitation(first.Raw, inv); err != nil || !deleted {
		t.Fatalf("an attendee's copy is not removed: deleted %v, %v", deleted, err)
	}
}

func TestOrganizeNeverMailsTheOrganizer(t *testing.T) {
	got, err := Organize("", organizedEvent(t, "ada@outpost.test", "bob@example.test"), &ada, organizerNow)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got.Invite, []string{"bob@example.test"}) {
		t.Fatalf("got invite %v", got.Invite)
	}
}

func TestOrganizeWithSelfNeverTargetsSelfCaseInsensitiveOrAlternateIdentities(t *testing.T) {
	t.Parallel()
	self := NormalizeSelfAddresses([]string{"ada@outpost.test", "ada.alt@outpost.test", "ada.sync@gmail.com"})

	// Solo event with mixed-case self + alternate workspace identity + synced account -> no invites.
	solo := organizedEvent(t, "Ada@Outpost.Test", "ADA.ALT@outpost.test", "Ada.Sync@Gmail.COM")
	gotSolo, err := OrganizeWithSelf("", solo, &ada, self, organizerNow)
	if err != nil {
		t.Fatal(err)
	}
	if len(gotSolo.Invite) != 0 || len(gotSolo.Update) != 0 || len(gotSolo.Cancel) != 0 {
		t.Fatalf("solo event targeted recipients: invite=%v update=%v cancel=%v", gotSolo.Invite, gotSolo.Update, gotSolo.Cancel)
	}

	// Promote solo -> Sent Invitation by adding Bob: only Bob is invited, never self.
	promoted := patchedEvent(t, solo, Fields{Attendees: []string{"Ada@Outpost.Test", "ADA.ALT@outpost.test", "bob@example.test"}})
	gotPromote, err := OrganizeWithSelf(solo, promoted, &ada, self, organizerNow.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(gotPromote.Invite, []string{"bob@example.test"}) || len(gotPromote.Update) != 0 || len(gotPromote.Cancel) != 0 {
		t.Fatalf("promote: invite=%v update=%v cancel=%v", gotPromote.Invite, gotPromote.Update, gotPromote.Cancel)
	}

	// Update time: only Bob is updated, never self.
	later, laterEnd := "2026-12-03T14:00:00", "2026-12-03T15:00:00"
	moved := patchedEvent(t, gotPromote.Raw, Fields{Start: &later, End: &laterEnd})
	gotUpdate, err := OrganizeWithSelf(gotPromote.Raw, moved, &ada, self, organizerNow.Add(2*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(gotUpdate.Update, []string{"bob@example.test"}) || len(gotUpdate.Invite) != 0 || len(gotUpdate.Cancel) != 0 {
		t.Fatalf("update: invite=%v update=%v cancel=%v", gotUpdate.Invite, gotUpdate.Update, gotUpdate.Cancel)
	}

	// Revert Sent Invitation -> solo Event (removing Bob while keeping self): only Bob is cancelled, never self.
	reverted := patchedEvent(t, gotUpdate.Raw, Fields{Attendees: []string{"Ada@Outpost.Test", "ADA.ALT@outpost.test"}})
	gotRevert, err := OrganizeWithSelf(gotUpdate.Raw, reverted, &ada, self, organizerNow.Add(3*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(gotRevert.Cancel, []string{"bob@example.test"}) || len(gotRevert.Invite) != 0 || len(gotRevert.Update) != 0 {
		t.Fatalf("revert: invite=%v update=%v cancel=%v", gotRevert.Invite, gotRevert.Update, gotRevert.Cancel)
	}

	// Delete solo event with self attendees -> nobody cancelled.
	gotDelSolo, err := OrganizeWithSelf(reverted, "", &ada, self, organizerNow.Add(4*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if len(gotDelSolo.Cancel) != 0 || len(gotDelSolo.Invite) != 0 || len(gotDelSolo.Update) != 0 {
		t.Fatalf("delete solo: invite=%v update=%v cancel=%v", gotDelSolo.Invite, gotDelSolo.Update, gotDelSolo.Cancel)
	}

	// Delete sent invitation with self + Bob -> only Bob cancelled.
	gotDelSent, err := OrganizeWithSelf(gotUpdate.Raw, "", &ada, self, organizerNow.Add(5*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(gotDelSent.Cancel, []string{"bob@example.test"}) || len(gotDelSent.Invite) != 0 || len(gotDelSent.Update) != 0 {
		t.Fatalf("delete sent: invite=%v update=%v cancel=%v", gotDelSent.Invite, gotDelSent.Update, gotDelSent.Cancel)
	}
}

func TestOrganizeWithoutSendingStillVersionsTheChange(t *testing.T) {
	first, err := Organize("", organizedEvent(t, "bob@example.test"), &ada, organizerNow)
	if err != nil {
		t.Fatal(err)
	}
	place := "Room 9"
	moved := patchedEvent(t, first.Raw, Fields{Location: &place})
	got, err := Organize(first.Raw, moved, nil, organizerNow.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if sequence, _ := eventVersion(t, got.Raw); sequence != 1 {
		t.Fatalf("got sequence %d", sequence)
	}
	if !strings.Contains(got.Raw, "ORGANIZER;CN=Ada Lovelace:mailto:ada@outpost.test") {
		t.Fatalf("the organizer was lost:\n%s", got.Raw)
	}
}

func TestBuildRequestLeavesOutRemindersAndLocalMarks(t *testing.T) {
	minutes := 10
	created, err := Organize("", organizedEvent(t, "bob@example.test"), &ada, organizerNow)
	if err != nil {
		t.Fatal(err)
	}
	withAlarm := patchedEvent(t, created.Raw, Fields{AlarmOffsets: []AlarmOffset{{Position: 0, MinutesBefore: minutes}}})
	request, err := BuildRequest(withAlarm)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(request), "VALARM") {
		t.Fatalf("the organizer's reminder was sent:\n%s", request)
	}
}

func TestBuildRequestSendsOnlyTheEventFolded(t *testing.T) {
	long := strings.Repeat("Bring the trail maps and the radios. ", 6)
	raw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:series-1@outpost.test", "DTSTAMP:20261120T120000Z",
		"DTSTART:20261203T100000Z", "DTEND:20261203T110000Z", "RRULE:FREQ=WEEKLY;COUNT=4",
		"SUMMARY:Standup", "DESCRIPTION:" + long, "ORGANIZER:mailto:ada@outpost.test",
		"ATTENDEE:mailto:bob@example.test", "END:VEVENT",
		"BEGIN:VEVENT", "UID:series-1@outpost.test", "DTSTAMP:20261120T120000Z",
		"RECURRENCE-ID:20261210T100000Z", "DTSTART:20261210T100000Z", "DTEND:20261210T110000Z",
		"SUMMARY:Standup", "ORGANIZER:mailto:ada@outpost.test", "END:VEVENT",
		"BEGIN:VTODO", "UID:todo-1@outpost.test", "DTSTAMP:20261120T120000Z", "SUMMARY:Private task", "END:VTODO",
		"END:VCALENDAR", "",
	}, "\r\n")
	request, err := BuildRequest(raw)
	if err != nil {
		t.Fatal(err)
	}
	text := string(request)
	// Only the event goes out, and the occurrence nobody is invited to
	// leaves the series rather than going out with no guests.
	if strings.Contains(text, "VTODO") || strings.Contains(text, "Private task") ||
		strings.Count(text, "BEGIN:VEVENT") != 1 || !strings.Contains(text, "\r\nEXDATE:20261210T100000Z\r\n") {
		t.Fatalf("the invitation carries the wrong parts:\n%s", text)
	}
	for _, line := range strings.Split(text, "\r\n") {
		if len(line) > 75 {
			t.Fatalf("a line is longer than 75 octets: %q", line)
		}
	}
	if !strings.Contains(strings.ReplaceAll(text, "\r\n ", ""), "DESCRIPTION:"+long+"\r\n") {
		t.Fatalf("the description doesn't unfold to what was written:\n%s", text)
	}
	if inv, err := ParseInvitation(request); err != nil || inv.Method != MethodRequest {
		t.Fatalf("the invitation does not read back: %v\n%s", err, text)
	}
}

func eventVersion(t *testing.T, raw string) (int, time.Time) {
	t.Helper()
	cal, err := decodeCalendar(raw)
	if err != nil {
		t.Fatal(err)
	}
	return componentVersion(cal.Events()[0].Component)
}

func TestReplyOrderKeepsTheNewestAnswer(t *testing.T) {
	saved := strings.NewReplacer("METHOD:REPLY\r\n", "", "ATTENDEE;PARTSTAT=TENTATIVE;CN=Bob:mailto:bob@example.org",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION;CN=Bob:mailto:bob@example.org").Replace(string(readInvitation(t, "reply.ics")))
	reply := func(stamp, partstat string) Invitation {
		t.Helper()
		data := strings.NewReplacer("DTSTAMP:20261121T090000Z", "DTSTAMP:"+stamp, "PARTSTAT=TENTATIVE", "PARTSTAT="+partstat).
			Replace(string(readInvitation(t, "reply.ics")))
		inv, err := ParseInvitation([]byte(data))
		if err != nil {
			t.Fatal(err)
		}
		return inv
	}
	newer, older := reply("20261122T090000Z", "ACCEPTED"), reply("20261121T090000Z", "DECLINED")
	if !ReplyIsNewer(saved, newer) {
		t.Fatal("the first reply is refused")
	}
	applied, _, err := ApplyReply(saved, newer)
	if err != nil {
		t.Fatal(err)
	}
	if ReplyIsNewer(applied.Raw, older) {
		t.Fatal("an older reply at the same SEQUENCE would undo the newer answer")
	}
	if ReplyIsNewer(applied.Raw, newer) {
		t.Fatal("the same reply applies twice")
	}
	if !ReplyIsNewer(applied.Raw, reply("20261123T090000Z", "DECLINED")) {
		t.Fatal("a later reply is refused")
	}
	request, err := BuildRequest(applied.Raw)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToUpper(string(request)), "X-OUTPOST") {
		t.Fatalf("Outpost's reply mark was mailed:\n%s", request)
	}
}

func TestOrganizeKeepsUntouchedLinesAsTheyWere(t *testing.T) {
	raw := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:kept@example.test\r\n" +
		"DTSTAMP:20261101T000000Z\r\nDTSTART:20261203T090000Z\r\nSUMMARY:Planning\r\n" +
		"X-CUSTOM;X-PARAM=\"a:b\":folded\r\n content\r\nATTENDEE;CN=Bob:mailto:bob@example.test\r\n" +
		"ATTENDEE;CN=Cy;PARTSTAT=ACCEPTED:mailto:cy@example.test\r\n" +
		"BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	moved := strings.Replace(raw, "DTSTART:20261203T090000Z", "DTSTART:20261203T100000Z", 1)
	got, err := Organize(raw, moved, &ada, organizerNow)
	if err != nil {
		t.Fatal(err)
	}
	for _, kept := range []string{
		"X-CUSTOM;X-PARAM=\"a:b\":folded\r\n content\r\n", "ATTENDEE;CN=Cy;PARTSTAT=ACCEPTED:mailto:cy@example.test\r\n",
		"BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\n",
		"ATTENDEE;CN=Bob;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example.test\r\n",
		"SEQUENCE:1\r\n", "DTSTAMP:20261120T120000Z\r\n", "ORGANIZER;CN=Ada Lovelace:mailto:ada@outpost.test\r\n",
	} {
		if !strings.Contains(got.Raw, kept) {
			t.Fatalf("missing %q:\n%s", kept, got.Raw)
		}
	}
	if strings.Count(got.Raw, "DTSTAMP") != 1 || strings.Index(got.Raw, "SEQUENCE") > strings.Index(got.Raw, "BEGIN:VALARM") {
		t.Fatalf("versioned lines are duplicated or misplaced:\n%s", got.Raw)
	}
	unsent, err := Organize(moved, strings.Replace(moved, "SUMMARY:Planning", "SUMMARY:Plans", 1), nil, organizerNow)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(unsent.Raw, "ATTENDEE;CN=Bob:mailto:bob@example.test\r\n") || strings.Contains(unsent.Raw, "ORGANIZER") {
		t.Fatalf("a save that emails nobody changed more than its version:\n%s", unsent.Raw)
	}
}

func TestHasUpcomingOccurrence(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC().Truncate(time.Second)
	utc := func(at time.Time) string { return at.UTC().Format("20060102T150405Z") }
	day := func(days int) string { return now.AddDate(0, 0, days).Format("20060102") }
	vevent := func(lines ...string) string {
		return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:u@example.test\r\nDTSTAMP:" + utc(now) + "\r\nSUMMARY:Test\r\n" +
			strings.Join(lines, "\r\n") + "\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	}

	cases := []struct {
		name string
		raw  string
		want bool
	}{
		{
			name: "past event ended before now",
			raw:  vevent("DTSTART:"+utc(now.Add(-2*time.Hour)), "DTEND:"+utc(now.Add(-time.Second))),
			want: false,
		},
		{
			name: "event ending at exact now",
			raw:  vevent("DTSTART:"+utc(now.Add(-time.Hour)), "DTEND:"+utc(now)),
			want: true,
		},
		{
			name: "in-progress event ending later",
			raw:  vevent("DTSTART:"+utc(now.Add(-30*time.Minute)), "DTEND:"+utc(now.Add(30*time.Minute))),
			want: true,
		},
		{
			name: "future event",
			raw:  vevent("DTSTART:"+utc(now.Add(24*time.Hour)), "DTEND:"+utc(now.Add(25*time.Hour))),
			want: true,
		},
		{
			name: "cancelled future event",
			raw:  vevent("DTSTART:"+utc(now.Add(24*time.Hour)), "DTEND:"+utc(now.Add(25*time.Hour)), "STATUS:CANCELLED"),
			want: false,
		},
		{
			name: "all-day event ended before today",
			raw:  vevent("DTSTART;VALUE=DATE:"+day(-2), "DTEND;VALUE=DATE:"+day(-1)),
			want: false,
		},
		{
			name: "all-day event today",
			raw:  vevent("DTSTART;VALUE=DATE:"+day(0), "DTEND;VALUE=DATE:"+day(1)),
			want: true,
		},
		{
			name: "running recurring series started in the past",
			raw:  vevent("DTSTART:"+utc(now.AddDate(0, 0, -21)), "DTEND:"+utc(now.AddDate(0, 0, -21).Add(time.Hour)), "RRULE:FREQ=WEEKLY"),
			want: true,
		},
		{
			name: "finite recurring series already finished",
			raw:  vevent("DTSTART:"+utc(now.AddDate(0, 0, -10)), "DTEND:"+utc(now.AddDate(0, 0, -10).Add(time.Hour)), "RRULE:FREQ=DAILY;COUNT=3"),
			want: false,
		},
		{
			name: "until recurring series already finished",
			raw:  vevent("DTSTART:"+utc(now.AddDate(0, 0, -10)), "DTEND:"+utc(now.AddDate(0, 0, -10).Add(time.Hour)), "RRULE:FREQ=DAILY;UNTIL="+utc(now.AddDate(0, 0, -5))),
			want: false,
		},
		{
			name: "recurring series whose only future occurrence is excluded",
			raw:  vevent("DTSTART:"+utc(now.Add(-12*time.Hour)), "DTEND:"+utc(now.Add(-11*time.Hour)), "RRULE:FREQ=DAILY;INTERVAL=2;COUNT=2", "EXDATE:"+utc(now.Add(36*time.Hour))),
			want: false,
		},
		{
			name: "past series with a single exception moved into the future",
			raw: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n" +
				"BEGIN:VEVENT\r\nUID:moved@example.test\r\nDTSTAMP:" + utc(now) + "\r\nSUMMARY:Moved\r\n" +
				"DTSTART:" + utc(now.AddDate(0, 0, -10)) + "\r\nDTEND:" + utc(now.AddDate(0, 0, -10).Add(time.Hour)) + "\r\n" +
				"RRULE:FREQ=DAILY;COUNT=2\r\nEND:VEVENT\r\n" +
				"BEGIN:VEVENT\r\nUID:moved@example.test\r\nDTSTAMP:" + utc(now) + "\r\nSUMMARY:Moved\r\n" +
				"RECURRENCE-ID:" + utc(now.AddDate(0, 0, -9)) + "\r\n" +
				"DTSTART:" + utc(now.Add(24*time.Hour)) + "\r\nDTEND:" + utc(now.Add(25*time.Hour)) + "\r\n" +
				"END:VEVENT\r\nEND:VCALENDAR\r\n",
			want: true,
		},
		{
			name: "unparseable payload returns false",
			raw:  "not-icalendar",
			want: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := HasUpcomingOccurrence(t.Context(), tc.raw, now)
			if err != nil {
				t.Fatalf("HasUpcomingOccurrence: %v", err)
			}
			if got != tc.want {
				t.Fatalf("HasUpcomingOccurrence = %v, want %v", got, tc.want)
			}
		})
	}

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := HasUpcomingOccurrence(ctx, vevent("DTSTART:"+utc(now.AddDate(0, 0, -21)), "DTEND:"+utc(now.AddDate(0, 0, -21).Add(time.Hour)), "RRULE:FREQ=WEEKLY"), now); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled context err = %v, want context.Canceled", err)
	}
}

func TestBuildOrganizerInviteEvent(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)

	t.Run("timed recurring invite with required and optional attendees, conference, and VTIMEZONE", func(t *testing.T) {
		payload, err := BuildOrganizerInviteEvent(OrganizerInviteInput{
			UID:           "evt_mail_first_1",
			Summary:       "Roadmap Review",
			Start:         "2026-12-15T09:00:00",
			End:           "2026-12-15T10:00:00",
			Timezone:      "America/New_York",
			Location:      "Room 12",
			Description:   "Agenda:\n- Q1 milestones",
			ConferenceURL: "https://meet.example.test/roadmap",
			Recurrence:    &RecurrenceRule{Frequency: "weekly", Interval: 1, Count: 3},
			Organizer:     Party{Name: "Alice, Host", Address: "alice@example.test"},
			Attendees: []OrganizerInviteAttendee{
				{Name: "Alice Self", Address: "alice@EXAMPLE.TEST", Optional: false},
				{Name: "Bob", Address: "bob@example.org", Optional: false},
				{Name: "Carol, Ops", Address: "carol@example.org", Optional: true},
				// Duplicate of Bob in Cc must stay required (To wins over Cc).
				{Name: "Bob Duplicate", Address: "bob@EXAMPLE.ORG", Optional: true},
			},
			Now: now,
		})
		if err != nil {
			t.Fatalf("BuildOrganizerInviteEvent: %v", err)
		}
		if payload.UID != "evt_mail_first_1" || payload.Summary != "Roadmap Review" || !payload.Recurring {
			t.Fatalf("unexpected payload: %+v", payload)
		}
		if payload.ConferenceURL != "https://meet.example.test/roadmap" {
			t.Fatalf("ConferenceURL = %q", payload.ConferenceURL)
		}
		unfolded := strings.ReplaceAll(payload.Raw, "\r\n ", "")
		for _, want := range []string{
			"UID:evt_mail_first_1",
			"SEQUENCE:0",
			`ORGANIZER;CN="Alice, Host":mailto:alice@example.test`,
			"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=Bob:mailto:bob@example.org",
			`ATTENDEE;ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN="Carol, Ops":mailto:carol@example.org`,
			"CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://meet.example.test/roadmap",
			"LOCATION:Room 12",
			`DESCRIPTION:Agenda:\n- Q1 milestones`,
			"RRULE:FREQ=WEEKLY;COUNT=3",
			"BEGIN:VTIMEZONE",
			"TZID:America/New_York",
		} {
			if !strings.Contains(unfolded, want) {
				t.Errorf("canonical VEVENT missing %q:\n%s", want, unfolded)
			}
		}
		if strings.Count(unfolded, "bob@example.org") != 1 {
			t.Fatalf("duplicate attendee was not deduplicated:\n%s", unfolded)
		}
		if strings.Contains(unfolded, "ATTENDEE") && strings.Contains(unfolded, "mailto:alice@EXAMPLE.TEST") {
			t.Fatalf("organizer's own address should not be listed as ATTENDEE:\n%s", unfolded)
		}

		reqBytes, err := BuildRequest(payload.Raw)
		if err != nil {
			t.Fatalf("BuildRequest: %v", err)
		}
		inv, err := ParseInvitation(reqBytes)
		if err != nil {
			t.Fatalf("ParseInvitation: %v", err)
		}
		if inv.Method != MethodRequest || inv.UID != "evt_mail_first_1" || inv.Sequence != 0 ||
			inv.Organizer.Address != "alice@example.test" || inv.Event.ConferenceURL != "https://meet.example.test/roadmap" {
			t.Fatalf("parsed request = %+v", inv)
		}
	})

	t.Run("all-day invite uses VALUE=DATE and blank summary defaults", func(t *testing.T) {
		payload, err := BuildOrganizerInviteEvent(OrganizerInviteInput{
			UID:       "evt_mail_allday",
			Summary:   "   ",
			Start:     "2026-12-20",
			End:       "2026-12-21",
			AllDay:    true,
			Timezone:  "America/New_York",
			Organizer: Party{Address: "alice@example.test"},
			Attendees: []OrganizerInviteAttendee{{Address: "bob@example.org"}},
			Now:       now,
		})
		if err != nil {
			t.Fatalf("BuildOrganizerInviteEvent(all-day): %v", err)
		}
		if payload.Summary != "(No title)" {
			t.Fatalf("Summary = %q, want (No title)", payload.Summary)
		}
		unfolded := strings.ReplaceAll(payload.Raw, "\r\n ", "")
		if !strings.Contains(unfolded, "DTSTART;VALUE=DATE:20261220") || !strings.Contains(unfolded, "DTEND;VALUE=DATE:20261221") {
			t.Fatalf("expected DATE values:\n%s", unfolded)
		}
	})

	t.Run("rejects invalid inputs", func(t *testing.T) {
		base := OrganizerInviteInput{
			UID:       "evt_bad",
			Summary:   "Sync",
			Start:     "2026-12-15T10:00:00",
			End:       "2026-12-15T11:00:00",
			Timezone:  "UTC",
			Organizer: Party{Address: "alice@example.test"},
			Attendees: []OrganizerInviteAttendee{{Address: "bob@example.org"}},
			Now:       now,
		}
		cases := map[string]func(*OrganizerInviteInput){
			"no attendees": func(in *OrganizerInviteInput) { in.Attendees = nil },
			"self-only attendee": func(in *OrganizerInviteInput) {
				in.Attendees = []OrganizerInviteAttendee{{Address: "alice@example.test"}}
			},
			"end before start":      func(in *OrganizerInviteInput) { in.End = "2026-12-15T09:00:00" },
			"end equals start":      func(in *OrganizerInviteInput) { in.End = in.Start },
			"empty timezone timed":  func(in *OrganizerInviteInput) { in.Timezone = "" },
			"bad timezone":          func(in *OrganizerInviteInput) { in.Timezone = "Mars/Olympus" },
			"date-only when timed":  func(in *OrganizerInviteInput) { in.Start = "2026-12-15"; in.End = "2026-12-16" },
			"time when all-day":     func(in *OrganizerInviteInput) { in.AllDay = true },
			"conference with creds": func(in *OrganizerInviteInput) { in.ConferenceURL = "https://user:pass@meet.example.test/room" },
			"conference non-http":   func(in *OrganizerInviteInput) { in.ConferenceURL = "javascript:alert(1)" },
		}
		for name, mutate := range cases {
			t.Run(name, func(t *testing.T) {
				in := base
				mutate(&in)
				if _, err := BuildOrganizerInviteEvent(in); err == nil {
					t.Fatalf("expected error for %s", name)
				}
			})
		}
	})
}

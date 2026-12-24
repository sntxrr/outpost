package syncconn_test

import (
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

// googleWriteFixture is a Google account signed in with write access, its
// primary calendar mirrored into an editable Outpost Calendar.
type googleWriteFixture struct {
	googleFixture
	twoWay twoWayFixture
}

func newGoogleWriteFixture(t *testing.T) googleWriteFixture {
	t.Helper()
	f := newGoogleFixture(t)
	f.seed()
	f.connectGoogle(t, nil)
	connection := f.connection(t)
	personal, team := f.collection(t, "Personal"), f.collection(t, "Team")
	cal := f.calendar(t, personal.CalendarID)
	if connection.NeedsWriteAccess || connection.ReadOnly || !personal.Writable || cal.ReadOnly || cal.DAVExposed ||
		team.Writable || !f.calendar(t, team.CalendarID).ReadOnly {
		t.Fatalf("a full Calendar sign-in should make the owned calendar editable and keep the shared one read-only: %+v %+v", connection, cal)
	}
	return googleWriteFixture{googleFixture: f, twoWay: twoWayFixture{davConnectFixture: f.davConnectFixture, connectionID: connection.ID, cal: cal}}
}

// googleEventPath is the Calendar API path of a calendar's events, or of one
// event.
func googleEventPath(calendarID, eventID string) string {
	path := googleAPIPath + "calendars/" + url.PathEscape(calendarID) + "/events"
	if eventID != "" {
		path += "/" + url.PathEscape(eventID)
	}
	return path
}

func assertGoogleWrite(t *testing.T, got googleRequest, method, ifMatch string, sent []string, unsent []string) {
	t.Helper()
	if got.Method != method || got.IfMatch != ifMatch {
		t.Fatalf("Google got %s If-Match %q, want %s If-Match %q: %+v", got.Method, got.IfMatch, method, ifMatch, got)
	}
	if query, _ := url.ParseQuery(got.Query); method != http.MethodGet && query.Get("sendUpdates") != "all" {
		t.Fatalf("the write did not let Google send its usual updates: %s", got.Query)
	}
	for _, key := range sent {
		if _, ok := got.Body[key]; !ok {
			t.Errorf("the write is missing %s: %+v", key, got.Body)
		}
	}
	for _, key := range unsent {
		if _, ok := got.Body[key]; ok {
			t.Errorf("the write sent unchanged %s: %+v", key, got.Body)
		}
	}
}

func (f googleWriteFixture) respond(t *testing.T, event httpapi.CalendarEventResource, status string, code int, errCode string) []byte {
	t.Helper()
	return f.twoWay.change(t, http.MethodPost, calendarEventsPath+"/"+event.ID+"/response", event.ETag, map[string]string{"status": status}, code, errCode)
}

func (f googleWriteFixture) editSeries(t *testing.T, event httpapi.CalendarEventResource, fields any) httpapi.CalendarEventDocument {
	t.Helper()
	return apiclient.Decode[httpapi.CalendarEventDocument](t, f.twoWay.change(t, http.MethodPatch, calendarEventsPath+"/"+event.ID+"?scope=series", event.ETag, fields, 200, ""))
}

// attendee finds one attendee in a Google event resource.
func googleAttendee(event map[string]any, email string) map[string]any {
	list, _ := event["attendees"].([]any)
	for _, item := range list {
		if attendee, _ := item.(map[string]any); attendee != nil && attendee["email"] == email {
			return attendee
		}
	}
	return nil
}

// TestGoogleCalendarWritesHTTP sends local edits, new events, invitation
// answers, occurrence changes and deletions to Google Calendar. Each write
// carries only what changed, conditional on Google's version, and Google
// keeps the fields Outpost does not show.
func TestGoogleCalendarWritesHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWriteFixture(t)
	w := f.twoWay
	events := subscriptionEvents(t, f.syncFixture)
	standup, garden := events["Standup"], events["Garden day"]

	// An edit patches only the changed fields.
	gardenTag := f.google.get(googlePrimary, "garden")["etag"]
	edited := w.edit(t, garden, map[string]any{"summary": "Garden party", "attendees": []string{"carol@example.test"}})
	w.awaitIdle(t)
	write := f.lastWriteTo(t, googleEventPath(googlePrimary, "garden"))
	assertGoogleWrite(t, write, http.MethodPatch, gardenTag.(string), []string{"summary", "attendees"},
		[]string{"description", "location", "start", "end", "reminders", "transparency", "iCalUID"})
	stored := f.google.get(googlePrimary, "garden")
	if stored["summary"] != "Garden party" || stored["description"] != "Bring gloves" || stored["transparency"] != "transparent" ||
		googleAttendee(stored, "carol@example.test") == nil {
		t.Fatalf("Google lost what the edit did not touch: %+v", stored)
	}
	if doc := f.event(t, garden.ID); doc.SyncState != "" || doc.Summary != "Garden party" || doc.ETag != edited.ETag {
		t.Fatalf("the uploaded edit still shows as waiting: %+v", doc)
	}

	// A new event is inserted with its own UID.
	created := createCalendarEventHTTP(t, f.syncFixture, map[string]any{
		"calendar_id": w.cal.ID, "summary": "Picnic lunch", "start": "2027-04-01T12:00", "end": "2027-04-01T13:00", "timezone": "America/New_York",
		"attendees": []string{"dan@example.test"},
	}, "")
	w.awaitIdle(t)
	insert := f.lastWriteTo(t, googleEventPath(googlePrimary, ""))
	assertGoogleWrite(t, insert, http.MethodPost, "", []string{"iCalUID", "summary", "start", "end", "attendees"}, nil)
	uid := insert.Body["iCalUID"].(string)
	if !strings.Contains(created.ICalendar, "UID:"+uid+"\r\n") {
		t.Fatalf("the insert used another UID than the saved event: %s", uid)
	}
	if picnic := f.google.get(googlePrimary, "created1"); picnic["summary"] != "Picnic lunch" || googleAttendee(picnic, "dan@example.test") == nil {
		t.Fatalf("Google did not get the new event: %+v", picnic)
	}

	// The series edit keeps the meeting link and the exception.
	standupTag := f.google.get(googlePrimary, "standup")["etag"].(string)
	series := f.editSeries(t, standup, map[string]any{"summary": "Team standup"})
	w.awaitIdle(t)
	assertGoogleWrite(t, f.lastWriteTo(t, googleEventPath(googlePrimary, "standup")), http.MethodPatch, standupTag,
		[]string{"summary"}, []string{"recurrence", "attendees", "start", "hangoutLink"})
	if stored := f.google.get(googlePrimary, "standup"); stored["summary"] != "Team standup" || stored["hangoutLink"] != "https://meet.google.com/abc-defg-hij" {
		t.Fatalf("the series edit lost Google data: %+v", stored)
	}
	if moved := f.google.get(googlePrimary, "standup_20270308T140000Z"); moved["summary"] != "Standup (moved)" {
		t.Fatalf("the series edit changed the moved occurrence: %+v", moved)
	}

	// Answering the invitation patches the account's own attendee entry and
	// keeps the others.
	doc := f.event(t, standup.ID)
	if doc.Participation != "accepted" {
		t.Fatalf("participation = %q", doc.Participation)
	}
	f.respond(t, events["Neighbour party"], "accepted", http.StatusConflict, "not_invited")
	standupTag = f.google.get(googlePrimary, "standup")["etag"].(string)
	answered := apiclient.Decode[httpapi.CalendarEventDocument](t, f.respond(t, series.CalendarEventResource, "declined", 200, ""))
	if answered.Participation != "declined" || answered.SyncState != "pending" {
		t.Fatalf("the answer is not saved locally: %+v", answered)
	}
	assertICal(t, "the answered series", answered.ICalendar, "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:"+googlePrimary)
	w.awaitIdle(t)
	assertGoogleWrite(t, f.lastWriteTo(t, googleEventPath(googlePrimary, "standup")), http.MethodPatch, standupTag, []string{"attendees"}, []string{"summary"})
	stored = f.google.get(googlePrimary, "standup")
	if me, bob := googleAttendee(stored, googlePrimary), googleAttendee(stored, "bob@example.test"); me["responseStatus"] != "declined" ||
		bob["responseStatus"] != "tentative" || bob["displayName"] != "Bob" || bob["optional"] != true {
		t.Fatalf("the answer did not reach Google as expected: %+v", stored["attendees"])
	}
	if doc := f.event(t, standup.ID); doc.Participation != "declined" || doc.SyncState != "" {
		t.Fatalf("the sent answer: %+v", doc)
	}

	// One occurrence changes through the occurrence's own Google event.
	current := f.event(t, standup.ID)
	w.change(t, http.MethodPatch, scopedEventPath(standup.ID, "occurrence", "2027-03-22T13:00:00Z"), current.ETag, map[string]string{"summary": "Standup in the park"}, 200, "")
	w.awaitIdle(t)
	occurrence := f.lastWriteTo(t, googleEventPath(googlePrimary, "standup_20270322T130000Z"))
	assertGoogleWrite(t, occurrence, http.MethodPatch, f.seriesTag(), []string{"summary"}, []string{"recurrence"})
	if stored := f.google.get(googlePrimary, "standup_20270322T130000Z"); stored["summary"] != "Standup in the park" || stored["recurringEventId"] != "standup" {
		t.Fatalf("Google did not store the changed occurrence: %+v", stored)
	}
	current = f.event(t, standup.ID)
	w.change(t, http.MethodDelete, scopedEventPath(standup.ID, "occurrence", "2027-03-29T13:00:00Z"), current.ETag, nil, 204, "")
	w.awaitIdle(t)
	assertGoogleWrite(t, f.lastWriteTo(t, googleEventPath(googlePrimary, "standup_20270329T130000Z")), http.MethodDelete, f.seriesTag(), nil, nil)
	if stored := f.google.get(googlePrimary, "standup_20270329T130000Z"); stored["status"] != "cancelled" {
		t.Fatalf("Google did not cancel the occurrence: %+v", stored)
	}

	// Deleting an event deletes it on Google.
	gardenTag = f.google.get(googlePrimary, "garden")["etag"]
	f.twoWay.change(t, http.MethodDelete, calendarEventsPath+"/"+garden.ID, f.event(t, garden.ID).ETag, nil, 204, "")
	w.awaitIdle(t)
	assertGoogleWrite(t, f.lastWriteTo(t, googleEventPath(googlePrimary, "garden")), http.MethodDelete, gardenTag.(string), nil, nil)
	if stored := f.google.get(googlePrimary, "garden"); stored["status"] != "cancelled" {
		t.Fatalf("Google kept the deleted event: %+v", stored)
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 || connection.Conflicts != 0 || connection.Detail != "" {
		t.Fatalf("finished writes still counted: %+v", connection)
	}

	// Pulling again finds Outpost's own versions and changes nothing.
	writes := len(f.google.writes())
	before := subscriptionEvents(t, f.syncFixture)
	f.syncNow(t, "succeeded")
	after := subscriptionEvents(t, f.syncFixture)
	if len(f.google.writes()) != writes || len(after) != len(before) || after["Team standup"].ETag != before["Team standup"].ETag ||
		after["Picnic lunch"].ID != created.ID || after["Picnic lunch"].ETag != before["Picnic lunch"].ETag || after["Garden party"].ID != "" {
		t.Fatalf("the sync after writing changed or duplicated events:\nbefore %+v\nafter  %+v", before, after)
	}
	if doc := f.event(t, standup.ID); doc.Participation != "declined" ||
		!strings.Contains(doc.ICalendar, "SUMMARY:Standup in the park") || !strings.Contains(doc.ICalendar, "SUMMARY:Standup (moved)") {
		t.Fatalf("the series lost a change on the next sync:\n%s", doc.ICalendar)
	}
	calendarSearchHits(t, f.syncFixture, "picnic", 1)
	calendarSearchHits(t, f.syncFixture, "gloves", 0)
	if hit := calendarSearchHits(t, f.syncFixture, "park", 1)[0]; hit.ID != standup.ID {
		t.Fatalf("search lost the changed occurrence: %+v", hit)
	}

	// Importing the deleted event again brings Google's cancelled copy back,
	// since Google keeps its iCalUID.
	gardenTag = f.google.get(googlePrimary, "garden")["etag"]
	file := scopedCalendarFixture("UID:garden@google.com", "DTSTART;VALUE=DATE:20270321", "SUMMARY:Garden again")
	resp, body := f.post(t, calendarImportsPath, map[string]any{"calendar_id": w.cal.ID, "icalendar": file, "duplicate_policy": "update"})
	apiclient.AssertStatus(t, resp, body, 202, "")
	if got := awaitCalendarImport(t, f.syncFixture, resp.Header.Get("Location")); got.Created != 1 {
		t.Fatalf("import did not create the event again: %+v", got)
	}
	w.awaitIdle(t)
	restore := f.lastWriteTo(t, googleEventPath(googlePrimary, "garden"))
	assertGoogleWrite(t, restore, http.MethodPatch, gardenTag.(string), []string{"status", "summary", "start", "end"}, []string{"iCalUID"})
	if stored := f.google.get(googlePrimary, "garden"); stored["status"] != "confirmed" || stored["summary"] != "Garden again" {
		t.Fatalf("Google did not restore the event: %+v", stored)
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.Conflicts != 0 {
		t.Fatalf("the restored event did not finish: %+v", connection)
	}
	if again := subscriptionEvents(t, f.syncFixture)["Garden again"]; again.ID == "" || f.event(t, again.ID).SyncState != "" {
		t.Fatalf("the restored event is not live and sent: %+v", again)
	}
	calendarSearchHits(t, f.syncFixture, "garden again", 1)

	// The shared calendar stays read-only.
	team := subscriptionEvents(t, f.syncFixture)["Design review"]
	w.change(t, http.MethodPatch, calendarEventsPath+"/"+team.ID, team.ETag, map[string]string{"summary": "Mine now"}, 403, "read_only_calendar")
	for _, req := range f.google.writes() {
		if strings.Contains(req.Path, url.PathEscape(googleTeam)) {
			t.Fatalf("Outpost wrote to the read-only calendar: %+v", req)
		}
	}
}

// seriesTag is the standup series version. Google reports an unchanged
// occurrence with its series' version, so occurrence writes are conditional
// on it.
func (f googleWriteFixture) seriesTag() string {
	return f.google.get(googlePrimary, "standup")["etag"].(string)
}

// TestGoogleCalendarWriteConflictsHTTP covers what Google refuses: a version
// collision, a rejected write and an outage. The first two keep Google's copy
// live and the local edit as a conflict; the outage retries.
func TestGoogleCalendarWriteConflictsHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWriteFixture(t)
	w := f.twoWay
	events := subscriptionEvents(t, f.syncFixture)
	garden, standup, party := events["Garden day"], events["Standup"], events["Neighbour party"]

	// Google's copy changed after Outpost last read it.
	moved := f.google.get(googlePrimary, "garden")
	moved["summary"] = "Garden moved by phone"
	f.google.put(googlePrimary, moved)
	f.twoWay.edit(t, garden, map[string]string{"summary": "Local garden"})
	w.awaitIdle(t)
	live := subscriptionEvents(t, f.syncFixture)
	conflicts := w.conflicts(t)
	if live["Garden moved by phone"].ID != garden.ID || live["Local garden"].ID != "" || len(conflicts) != 1 ||
		conflicts[0].Reason != "changed_remotely" || conflicts[0].EventID != garden.ID {
		t.Fatalf("a version collision did not keep Google's copy: %+v %+v", live, conflicts)
	}
	if got := f.google.get(googlePrimary, "garden"); got["summary"] != "Garden moved by phone" {
		t.Fatalf("Outpost overwrote Google's newer copy: %+v", got)
	}
	doc := w.conflict(t, conflicts[0].ID)
	assertContains(t, doc.LocalICalendar, "SUMMARY:Local garden")
	assertContains(t, doc.RemoteICalendar, "SUMMARY:Garden moved by phone")
	calendarSearchHits(t, f.syncFixture, "phone", 1)
	calendarSearchHits(t, f.syncFixture, "local garden", 0)

	// Google refuses the write outright.
	f.google.fail(googleFailure{http.StatusForbidden, "forbiddenForNonOrganizer", "Shared properties can only be changed by the organizer of the event."})
	w.edit(t, party, map[string]string{"summary": "My party now"})
	w.awaitIdle(t)
	conflicts = w.conflicts(t)
	rejected := slices.IndexFunc(conflicts, func(c httpapi.SyncConflictResource) bool { return c.EventID == party.ID })
	if rejected < 0 || conflicts[rejected].Reason != "rejected" || !strings.Contains(w.conflict(t, conflicts[rejected].ID).Detail, "organizer") {
		t.Fatalf("a refused write was not kept for review: %+v", conflicts)
	}
	if live := subscriptionEvents(t, f.syncFixture); live["Neighbour party"].ID != party.ID {
		t.Fatalf("a refused write did not bring Google's copy back: %+v", live)
	}

	// An outage waits for a retry; Sync now sends it.
	f.google.fail(googleFailure{http.StatusServiceUnavailable, "backendError", "Backend Error"})
	f.editSeries(t, standup, map[string]any{"summary": "Standup, later"})
	w.awaitIdle(t)
	if connection := f.connection(t); connection.PendingChanges != 1 || connection.FailedChanges != 1 {
		t.Fatalf("the failed write is not waiting: %+v", connection)
	}
	if doc := f.event(t, standup.ID); doc.SyncState != "failed" || doc.Summary != "Standup, later" {
		t.Fatalf("the event does not show its failed write: %+v", doc)
	}
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	if stored := f.google.get(googlePrimary, "standup"); stored["summary"] != "Standup, later" {
		t.Fatalf("Sync now did not resend the change: %+v", stored)
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 || connection.Conflicts != 2 {
		t.Fatalf("the retried write is still counted: %+v", connection)
	}
	if hit := calendarSearchHits(t, f.syncFixture, "later", 1)[0]; hit.ID != standup.ID {
		t.Fatalf("search does not show the retried edit: %+v", hit)
	}
}

// TestGoogleCalendarWriteAccessHTTP signs in with read-only access, then
// reauthorizes with full access, which makes the owned calendars editable
// and lets Outpost create a new Google calendar.
func TestGoogleCalendarWriteAccessHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	f.seed()
	f.oauth.set(func(o *oauthFixture) { o.scope = providersync.GoogleReadOnlyScope })
	f.connectGoogle(t, nil)
	connection := f.connection(t)
	if !connection.NeedsWriteAccess || !connection.ReadOnly {
		t.Fatalf("a read-only sign-in should ask for write access: %+v", connection)
	}
	resp, body := f.post(t, connectionsPath+"/"+connection.ID+"/calendars", map[string]string{"name": "Trips"})
	apiclient.AssertStatus(t, resp, body, 409, "read_only_provider")
	if !strings.Contains(string(body), "Reauthorize") {
		t.Fatalf("the refusal does not say how to get write access: %s", body)
	}

	// Signing in again with access to events only allows edits but not new
	// calendars.
	f.oauth.set(func(o *oauthFixture) { o.scope = providersync.GoogleEventsScope })
	if got := f.signIn(t, connection.ID).Get("reauthorized"); got != connection.ID {
		t.Fatalf("reauthorization redirect named %q", got)
	}
	awaitSyncJob(t, f.syncFixture, f.connectionJob(t, connection.ID), "succeeded")
	connection = f.connection(t)
	personal := f.collection(t, "Personal")
	if connection.NeedsWriteAccess || connection.ReadOnly || !personal.Writable || f.calendar(t, personal.CalendarID).ReadOnly {
		t.Fatalf("reauthorizing with write access left the account read-only: %+v", connection)
	}
	resp, body = f.post(t, connectionsPath+"/"+connection.ID+"/calendars", map[string]string{"name": "Trips"})
	apiclient.AssertStatus(t, resp, body, 409, "read_only_provider")

	// Full access creates the calendar on Google and follows it.
	f.oauth.set(func(o *oauthFixture) { o.scope = providersync.GoogleCalendarScope })
	if got := f.signIn(t, connection.ID).Get("reauthorized"); got != connection.ID {
		t.Fatalf("reauthorization redirect named %q", got)
	}
	awaitSyncJob(t, f.syncFixture, f.connectionJob(t, connection.ID), "succeeded")
	resp, body = f.post(t, connectionsPath+"/"+connection.ID+"/calendars", map[string]string{"name": "Trips"})
	apiclient.AssertStatus(t, resp, body, 201, "")
	trips := apiclient.Decode[httpapi.SyncCollectionResource](t, body)
	if trips.Name != "Trips" || !trips.Followed || !trips.Writable || trips.CalendarID == "" {
		t.Fatalf("the new calendar is not followed and editable: %+v", trips)
	}
	if insert := f.lastWriteTo(t, googleAPIPath+"calendars"); insert.Body["summary"] != "Trips" {
		t.Fatalf("Google did not get the new calendar: %+v", insert)
	}
	awaitSyncJob(t, f.syncFixture, f.connectionJob(t, connection.ID), "succeeded")
	cal := f.calendar(t, trips.CalendarID)
	if cal.Name != "Trips" || cal.ReadOnly || cal.SyncConnectionID != connection.ID {
		t.Fatalf("the new Calendar is not linked: %+v", cal)
	}

	// An event on it reaches the new Google calendar.
	w := twoWayFixture{davConnectFixture: f.davConnectFixture, connectionID: connection.ID, cal: cal}
	createCalendarEventHTTP(t, f.syncFixture, map[string]any{
		"calendar_id": cal.ID, "summary": "Lisbon", "start": "2027-05-01", "end": "2027-05-04",
	}, "")
	w.awaitIdle(t)
	if insert := f.lastWriteTo(t, googleEventPath("created1@group.calendar.google.com", "")); insert.Body["summary"] != "Lisbon" {
		t.Fatalf("the event did not reach the new calendar: %+v", insert)
	}
	if hit := calendarSearchHits(t, f.syncFixture, "lisbon", 1)[0]; hit.CalendarID != cal.ID {
		t.Fatalf("search does not show the new event: %+v", hit)
	}

	// Another User cannot create calendars on Alice's account.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/"+connection.ID+"/calendars", map[string]string{"name": "Bob's"}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 404, "not_found")
}

// lastWriteTo is the latest write request Google received for one path.
func (f googleFixture) lastWriteTo(t *testing.T, path string) googleRequest {
	t.Helper()
	writes := slices.DeleteFunc(f.google.writes(), func(r googleRequest) bool { return r.Path != path })
	if len(writes) == 0 {
		t.Fatalf("Google received no write for %s: %+v", path, f.google.writes())
	}
	return writes[len(writes)-1]
}

// TestGoogleCalendarWriteImportAndDetachHTTP sends an import that updates
// an existing event to Google, then stops following the calendar while a
// change waits. The kept copies become local and stop reaching Google.
func TestGoogleCalendarWriteImportAndDetachHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWriteFixture(t)
	w := f.twoWay

	file := scopedCalendarFixture(
		"UID:garden@google.com", "DTSTART;VALUE=DATE:20270321", "SUMMARY:Imported garden",
		"END:VEVENT", "BEGIN:VEVENT", "UID:import@example.test", "DTSTAMP:20260101T000000Z",
		"DTSTART;VALUE=DATE:20270322", "SUMMARY:Imported walk",
	)
	resp, body := f.post(t, calendarImportsPath+"/preview", map[string]any{"calendar_id": w.cal.ID, "icalendar": file})
	apiclient.AssertStatus(t, resp, body, 200, "")
	expected := map[string]string{}
	for _, collision := range apiclient.Decode[importPreview](t, body).Collisions {
		expected[collision.UID] = collision.ETag
	}
	gardenTag := f.google.get(googlePrimary, "garden")["etag"].(string)
	resp, body = f.post(t, calendarImportsPath, map[string]any{
		"calendar_id": w.cal.ID, "icalendar": file, "duplicate_policy": "update", "expected_etags": expected,
	})
	apiclient.AssertStatus(t, resp, body, 202, "")
	if got := awaitCalendarImport(t, f.syncFixture, resp.Header.Get("Location")); got.Updated != 1 || got.Created != 1 {
		t.Fatalf("import did not update one event and create one: %+v", got)
	}
	w.awaitIdle(t)
	assertGoogleWrite(t, f.lastWriteTo(t, googleEventPath(googlePrimary, "garden")), http.MethodPatch, gardenTag, []string{"summary", "start", "end"}, nil)
	if stored := f.google.get(googlePrimary, "garden"); stored["summary"] != "Imported garden" {
		t.Fatalf("Google did not get the imported update: %+v", stored)
	}
	if insert := f.lastWriteTo(t, googleEventPath(googlePrimary, "")); insert.Body["iCalUID"] != "import@example.test" {
		t.Fatalf("Google did not get the imported event: %+v", insert)
	}
	calendarSearchHits(t, f.syncFixture, "imported", 2)

	// One change waits after an outage; then Alice stops following.
	f.google.fail(googleFailure{http.StatusServiceUnavailable, "backendError", "Backend Error"})
	walk := subscriptionEvents(t, f.syncFixture)["Imported walk"]
	w.edit(t, walk, map[string]string{"summary": "Walk while detaching"})
	w.awaitIdle(t)
	if connection := f.connection(t); connection.PendingChanges != 1 {
		t.Fatalf("expected one waiting change: %+v", connection)
	}
	personal := f.collection(t, "Personal")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, syncCollectionsPath+"/"+personal.ID+"/unfollow", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	count := apiclient.Decode[struct{ Events int }](t, body).Events
	resp, body = f.post(t, syncCollectionsPath+"/"+personal.ID+"/unfollow", map[string]any{"expected_events": count, "keep_copies": true})
	apiclient.AssertStatus(t, resp, body, 204, "")
	if n := w.count(t, "SELECT count(*) FROM dav_pushes WHERE connection_id = ?", w.connectionID); n != 0 {
		t.Fatalf("%d changes survived unfollowing", n)
	}
	kept := subscriptionEvents(t, f.syncFixture)["Walk while detaching"]
	if cal := f.calendar(t, kept.CalendarID); kept.ID != walk.ID || cal.ReadOnly || cal.SyncConnectionID != "" {
		t.Fatalf("the kept copy is not a local event: %+v %+v", kept, cal)
	}
	writes := len(f.google.writes())
	w.edit(t, kept, map[string]string{"summary": "Walk kept locally"})
	f.syncNow(t, "succeeded")
	if got := len(f.google.writes()); got != writes {
		t.Fatalf("a detached copy reached Google: %+v", f.google.writes()[writes:])
	}
	calendarSearchHits(t, f.syncFixture, "kept locally", 1)
	calendarSearchHits(t, f.syncFixture, "detaching", 0)
}

// TestGoogleCalendarSingleOccurrenceRSVPHTTP answers one date of a synced
// Google recurring invitation and verifies that Outpost sends ONLY attendees
// (no start/end or organizer-only fields) on the occurrence PATCH and reports
// occurrence-scoped participation across GET /events/{id} and GET /occurrences.
func TestGoogleCalendarSingleOccurrenceRSVPHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWriteFixture(t)
	w := f.twoWay
	standup := subscriptionEvents(t, f.syncFixture)["Standup"]
	mar22 := "2027-03-22T13:00:00Z"

	// Decline only the March 22 occurrence (after DST).
	body := w.change(t, http.MethodPost, calendarEventsPath+"/"+standup.ID+"/response", standup.ETag, map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": mar22,
	}, http.StatusOK, "")
	answered := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if answered.Participation != "declined" || answered.SyncState != "pending" {
		t.Fatalf("occurrence RSVP response = %+v", answered)
	}
	w.awaitIdle(t)

	// Google received a PATCH to that occurrence with ONLY attendees.
	patch := f.lastWriteTo(t, googleEventPath(googlePrimary, "standup_20270322T130000Z"))
	assertGoogleWrite(t, patch, http.MethodPatch, f.seriesTag(), []string{"attendees"},
		[]string{"start", "end", "summary", "description", "location", "reminders", "transparency", "status", "visibility"})
	if me := googleAttendee(f.google.get(googlePrimary, "standup_20270322T130000Z"), googlePrimary); me == nil || me["responseStatus"] != "declined" {
		t.Fatalf("Google occurrence attendee not declined: %+v", me)
	}

	// Series master remains accepted while March 22 is declined.
	master := f.event(t, standup.ID)
	if master.Participation != "accepted" || master.SyncState != "" {
		t.Fatalf("master after occurrence decline = %+v", master)
	}
	// Repeating the same single-occurrence decline is a no-op (no extra Google write).
	writesBefore := len(f.google.writes())
	repeatBody := w.change(t, http.MethodPost, calendarEventsPath+"/"+standup.ID+"/response", master.ETag, map[string]any{
		"status": "declined", "scope": "occurrence", "recurrence_id": mar22,
	}, http.StatusOK, "")
	repeatDoc := apiclient.Decode[httpapi.CalendarEventDocument](t, repeatBody)
	if repeatDoc.ETag != master.ETag || repeatDoc.Participation != "declined" || len(f.google.writes()) != writesBefore {
		t.Fatalf("repeated occurrence RSVP was not a no-op: etag=%q (want %q) writes=%d (want %d)", repeatDoc.ETag, master.ETag, len(f.google.writes()), writesBefore)
	}
	resp, rawBody := apiclient.DoJSON(t, f.TI, http.MethodGet,
		calendarEventsPath+"/"+standup.ID+"?recurrence_id="+url.QueryEscape(mar22), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, rawBody, http.StatusOK, "")
	occDoc := apiclient.Decode[httpapi.CalendarEventDocument](t, rawBody)
	if occDoc.Participation != "declined" {
		t.Fatalf("occurrence doc participation = %q, want declined", occDoc.Participation)
	}

	// GET /occurrences shows declined only for March 22.
	resp, rawBody = apiclient.DoJSON(t, f.TI, http.MethodGet,
		"/api/v1/calendar/occurrences?start=2027-03-01&end=2027-04-05&timezone=America/New_York", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, rawBody, http.StatusOK, "")
	page := apiclient.Decode[httpapi.CalendarOccurrencePage](t, rawBody)
	seenMar22, seenMar29 := false, false
	for _, item := range page.Items {
		if item.ID != standup.ID {
			continue
		}
		switch item.RecurrenceID {
		case mar22:
			seenMar22 = true
			if item.Participation != "declined" {
				t.Fatalf("Mar 22 occurrence participation = %q, want declined", item.Participation)
			}
		case "2027-03-29T13:00:00Z":
			seenMar29 = true
			if item.Participation != "accepted" {
				t.Fatalf("Mar 29 occurrence participation = %q, want accepted", item.Participation)
			}
		}
	}
	if !seenMar22 || !seenMar29 {
		t.Fatalf("expected both Mar 22 and Mar 29 occurrences in page: seenMar22=%v seenMar29=%v", seenMar22, seenMar29)
	}
}

// TestGoogleCalendarPartialTrashRestoreHTTP verifies both partial Trash restore
// paths on a Google Calendar recurring series:
//  1. Restoring a deleted single occurrence re-attaches cleanly by un-cancelling
//     Google's cancelled instance without mutating master.recurrence (preserving
//     sibling overrides).
//  2. Restoring a deleted "this and following" tail ALWAYS falls back to an
//     independent tail series with a fresh UID on Google Calendar so Outpost
//     never mutates master.recurrence on the original series (which would risk
//     dropping existing detached overrides on Google).
func TestGoogleCalendarPartialTrashRestoreHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWriteFixture(t)
	w := f.twoWay
	standup := subscriptionEvents(t, f.syncFixture)["Standup"]

	// 1. Delete single occurrence Mar 29 -> cancels instance on Google and enters Calendar Trash.
	delHeaders := apiclient.SameOriginHeaders(f.TI)
	delHeaders["If-Match"] = standup.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodDelete,
		scopedEventPath(standup.ID, "occurrence", "2027-03-29T13:00:00Z"), nil, f.AliceCookie, delHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	occTrashID := resp.Header.Get("X-Outpost-Trash-Id")
	if occTrashID == "" || occTrashID == standup.ID {
		t.Fatalf("expected unique occurrence X-Outpost-Trash-Id, got %q", occTrashID)
	}
	w.awaitIdle(t)
	if stored := f.google.get(googlePrimary, "standup_20270329T130000Z"); stored["status"] != "cancelled" {
		t.Fatalf("Google did not cancel Mar 29 occurrence: %+v", stored)
	}

	// Restore Mar 29 occurrence -> re-attaches into parent and PATCHes Google instance back to confirmed
	// WITHOUT touching master.recurrence (preserving the sibling moved override).
	masterWritesBefore := 0
	for _, req := range f.google.writes() {
		if req.Path == googleEventPath(googlePrimary, "standup") {
			masterWritesBefore++
		}
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost,
		"/api/v1/calendar/trash/"+occTrashID+"/restore", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	restoredOcc := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if restoredOcc.ID != standup.ID {
		t.Fatalf("expected Google single occurrence restore to re-attach into %s, got %s", standup.ID, restoredOcc.ID)
	}
	w.awaitIdle(t)
	if stored := f.google.get(googlePrimary, "standup_20270329T130000Z"); stored["status"] != "confirmed" {
		t.Fatalf("Google did not restore Mar 29 occurrence to confirmed: %+v", stored)
	}
	masterWritesAfter := 0
	for _, req := range f.google.writes() {
		if req.Path == googleEventPath(googlePrimary, "standup") {
			masterWritesAfter++
		}
	}
	if masterWritesAfter != masterWritesBefore {
		t.Fatalf("restoring a Google single occurrence must not patch master.recurrence: master writes before=%d after=%d", masterWritesBefore, masterWritesAfter)
	}

	// 2. Delete "this and following" starting Mar 29 -> truncates series on Google and enters Trash.
	current := f.event(t, standup.ID)
	delHeaders["If-Match"] = current.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete,
		scopedEventPath(standup.ID, "following", "2027-03-29T13:00:00Z"), nil, f.AliceCookie, delHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	followTrashID := resp.Header.Get("X-Outpost-Trash-Id")
	if followTrashID == "" || followTrashID == standup.ID {
		t.Fatalf("expected unique following X-Outpost-Trash-Id, got %q", followTrashID)
	}
	w.awaitIdle(t)

	// Restore "following" on Google Calendar -> MUST fall back to an independent tail series with a fresh UID
	// and insert it as a separate Google event without mutating master.recurrence on the original series!
	masterWritesBeforeFollowRestore := 0
	for _, req := range f.google.writes() {
		if req.Path == googleEventPath(googlePrimary, "standup") {
			masterWritesBeforeFollowRestore++
		}
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost,
		"/api/v1/calendar/trash/"+followTrashID+"/restore", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	restoredTail := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if restoredTail.ID == standup.ID || strings.Contains(restoredTail.ICalendar, "UID:standup@google.com") || !restoredTail.Recurring {
		t.Fatalf("expected Google following restore to fall back to independent recurring tail with fresh UID, got %+v", restoredTail)
	}
	w.awaitIdle(t)

	masterWritesAfterFollowRestore := 0
	for _, req := range f.google.writes() {
		if req.Path == googleEventPath(googlePrimary, "standup") {
			masterWritesAfterFollowRestore++
		}
	}
	if masterWritesAfterFollowRestore != masterWritesBeforeFollowRestore {
		t.Fatalf("restoring Google following tail must not mutate original master.recurrence: before=%d after=%d", masterWritesBeforeFollowRestore, masterWritesAfterFollowRestore)
	}
	if inserted := f.lastWriteTo(t, googleEventPath(googlePrimary, "")); inserted.Method != http.MethodPost {
		t.Fatalf("expected independent Google POST insert for fallback tail series, got %+v", inserted)
	}
	if conn := f.connection(t); conn.PendingChanges != 0 || conn.FailedChanges != 0 || conn.Conflicts != 0 {
		t.Fatalf("unexpected sync connection state after Google partial trash restores: %+v", conn)
	}
}

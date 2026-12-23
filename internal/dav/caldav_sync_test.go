package dav_test

import (
	"net/http"
	"strconv"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const seriesForDAV = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Outpost DAV Fixture//EN
BEGIN:VTIMEZONE
TZID:Custom/East
BEGIN:STANDARD
DTSTART:19700101T000000
TZOFFSETFROM:-0500
TZOFFSETTO:-0500
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
UID:dav-series@example.test
DTSTAMP:20270101T000000Z
DTSTART;TZID=Custom/East:20270313T090000
DTEND;TZID=Custom/East:20270313T100000
RRULE:FREQ=DAILY;COUNT=5
EXDATE;TZID=Custom/East:20270314T090000
SUMMARY:Recurring & local
BEGIN:VALARM
ACTION:DISPLAY
UID:alarm@example.test
X-WR-ALARMUID:alarm@example.test
TRIGGER:-PT15M
DESCRIPTION:Reminder
END:VALARM
END:VEVENT
BEGIN:VEVENT
UID:dav-series@example.test
DTSTAMP:20270101T000000Z
RECURRENCE-ID;TZID=Custom/East:20270315T090000
DTSTART;TZID=Custom/East:20270318T160000
DTEND;TZID=Custom/East:20270318T170000
SUMMARY:Moved occurrence
END:VEVENT
BEGIN:VEVENT
UID:dav-series@example.test
DTSTAMP:20270101T000000Z
RECURRENCE-ID;TZID=Custom/East:20270316T090000
DTSTART;TZID=Custom/East:20270316T090000
STATUS:CANCELLED
SUMMARY:Cancelled
END:VEVENT
END:VCALENDAR
`

func TestCalDAVNativeReportsHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserDAVFixture(t)
	cal := createCalendarHTTP(t, f)
	dav := newDAVFixtureClient(t, f, "")
	path := dav.home + cal.Slug + "/"
	href := path + "native%20series.ics"
	raw := strings.ReplaceAll(seriesForDAV, "\n", "\r\n")
	created, _ := dav.call(t, http.MethodPut, href, raw, map[string]string{"If-None-Match": "*"}, 201)
	etag := created.Header.Get("ETag")
	_, options := dav.call(t, "PROPFIND", path,
		`<D:propfind xmlns:D="DAV:"><D:prop><D:supported-report-set/></D:prop></D:propfind>`, map[string]string{"Depth": "0"}, 207)
	for _, name := range []string{"sync-collection", "calendar-query", "calendar-multiget"} {
		if !strings.Contains(options, name) {
			t.Fatalf("missing supported report %s: %s", name, options)
		}
	}

	// DAVx⁵-style time filtering. The query returns the source object whole.
	query := func(t *testing.T, attrs, timezone string) davFixtureMultistatus {
		t.Helper()
		request := `<C:calendar-query` + davFixtureNS + `>` + davReportProps +
			`<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range ` + attrs +
			`/></C:comp-filter></C:comp-filter></C:filter>` + timezone + `</C:calendar-query>`
		_, response := dav.call(t, "REPORT", path, request, map[string]string{"Depth": "1"}, 207)
		return readDAVMultistatus(t, response)
	}
	for _, interval := range []struct {
		start, end string
		present    bool
	}{
		{"20270317T143000Z", "20270317T143001Z", true},
		{"20270317T150000Z", "20270317T160000Z", false}, // exclusive event end
		{"20270317T130000Z", "20270317T140000Z", false}, // exclusive query end
		{"20270314T140000Z", "20270314T150000Z", false}, // EXDATE
		{"20270315T140000Z", "20270315T150000Z", false}, // moved
		{"20270316T140000Z", "20270316T150000Z", false}, // cancelled
		{"20270318T215959Z", "20270318T220001Z", true},  // changed wall time
		{"20270319T000000Z", "", false},                 // open ended after last occurrence
		{"", "20270313T140001Z", true},
	} {
		t.Run(interval.start+interval.end, func(t *testing.T) {
			attrs := ""
			if interval.start != "" {
				attrs += `start="` + interval.start + `" `
			}
			if interval.end != "" {
				attrs += `end="` + interval.end + `"`
			}
			got := query(t, attrs, "")
			if !interval.present {
				if len(got.Responses) != 0 {
					t.Fatalf("unexpected matches: %+v", got)
				}
				return
			}
			assertOneDAVChange(t, got, href, "", etag)
			if got.Responses[0].props(t).Raw != raw {
				t.Fatal("query changed the recurring object's raw timezone, exceptions, or alarms")
			}
		})
	}

	floating := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "summary": "Floating", "start": "2027-03-20T09:00"}, "")
	zoneStart := strings.Index(seriesForDAV, "BEGIN:VTIMEZONE")
	zoneEnd := strings.Index(seriesForDAV, "BEGIN:VEVENT")
	zone := "<C:timezone>BEGIN:VCALENDAR\nVERSION:2.0\n" + seriesForDAV[zoneStart:zoneEnd] + "END:VCALENDAR\n</C:timezone>"
	attrs := `start="20270320T135959Z" end="20270320T140001Z"`
	if got := query(t, attrs, ""); len(got.Responses) != 0 {
		t.Fatalf("floating time matched without supplied timezone: %+v", got)
	}
	assertOneDAVChange(t, query(t, attrs, zone), path+floating.ID+".ics", "", floating.ETag)

	// An open-ended native query needs the custom offset at its lower edge.
	// Three ongoing historic rules would exhaust the full-horizon zone budget.
	ongoing := strings.Repeat("BEGIN:STANDARD\nDTSTART:DT\nRRULE:FREQ=YEARLY\nTZOFFSETFROM:-0500\nTZOFFSETTO:-0500\nEND:STANDARD\n", 3)
	for _, start := range []string{"16010401T000000", "16010701T000000", "16011001T000000"} {
		ongoing = strings.Replace(ongoing, "DTSTART:DT", "DTSTART:"+start, 1)
	}
	openZone := strings.Replace(zone, "END:VTIMEZONE", ongoing+"END:VTIMEZONE", 1)
	assertOneDAVChange(t, query(t, `start="20270320T135959Z"`, openZone), path+floating.ID+".ics", "", floating.ETag)

	// An opaque native timezone must never hide otherwise valid results.
	unresolved := strings.Replace(raw, raw[strings.Index(raw, "BEGIN:VTIMEZONE"):strings.Index(raw, "BEGIN:VEVENT")], "", 1)
	unresolved = strings.ReplaceAll(unresolved, "dav-series@example.test", "opaque-zone@example.test")
	opaque := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": unresolved}, "")
	unresolvedHref := path + opaque.ID + ".ics"
	matches := query(t, attrs, zone)
	found := make(map[string]davFixtureProperties)
	for _, item := range matches.Responses {
		found[item.Href] = item.props(t)
	}
	if len(found) != 2 || found[path+floating.ID+".ics"].ETag != floating.ETag ||
		found[unresolvedHref].ETag != opaque.ETag || found[unresolvedHref].Raw != unresolved {
		t.Fatalf("an unresolved timezone hid a usable object or changed the stored bytes: %+v", found)
	}

	never := `<C:calendar-query` + davFixtureNS + `>` + davReportProps +
		`<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VTODO"/></C:comp-filter></C:filter></C:calendar-query>`
	dav.call(t, "REPORT", path+"missing.ics", never, map[string]string{"Depth": "0"}, 404)

	// Thunderbird-style multiget mixes a real absolute URI and a missing href.
	missing := path + "deleted.ics"
	otherCal := createCalendarHTTP(t, f)
	outside := dav.home + otherCal.Slug + "/outside.ics"
	dav.call(t, http.MethodPut, outside, gardenEvent, nil, 201)
	report := `<C:calendar-multiget` + davFixtureNS + `>` + davReportProps + `<D:href>` + f.TI.URL + href +
		`</D:href><D:href>` + missing + `</D:href><D:href>` + outside + `</D:href></C:calendar-multiget>`
	_, data := dav.call(t, "REPORT", path, report, nil, 207)
	got := readDAVMultistatus(t, data).Responses
	if len(got) != 3 || got[0].Href != href || got[0].props(t).ETag != etag || got[0].props(t).Raw != raw ||
		got[1].Href != missing || got[1].Status != "HTTP/1.1 404 Not Found" ||
		got[2].Href != outside || got[2].Status != "HTTP/1.1 404 Not Found" {
		t.Fatalf("unexpected multiget: %s", data)
	}

	// Apple Calendar sends the strong member validator in the WebDAV If header.
	next := strings.Replace(raw, "Recurring & local", "Native edit", 1)
	written, _ := dav.call(t, http.MethodPut, href, next, map[string]string{"If": "([" + etag + "])"}, 204)
	nextETag := written.Header.Get("ETag")
	if nextETag == "" || nextETag == etag {
		t.Fatal("Apple-shaped PUT did not change the ETag")
	}
	dav.call(t, http.MethodPut, href, raw, map[string]string{"If": "([" + etag + "])"}, 412)
	dav.call(t, http.MethodDelete, href, "", nil, 428) // Thunderbird's explicit unconditional path.
	dav.call(t, http.MethodDelete, href, "", map[string]string{"If": "(Not <urn:uuid:absent>)"}, 428)
	dav.call(t, http.MethodDelete, href, "", map[string]string{"If": "<" + f.TI.URL + href + "> ([" + nextETag + "])"}, 204)
}

func TestCalDAVCalendarQueryMetadataLimitHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserDAVFixture(t)
	cal := createCalendarHTTP(t, f)
	dav := newDAVFixtureClient(t, f, "")
	_, err := f.TI.DB.Writer().ExecContext(t.Context(), `
		WITH RECURSIVE items(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM items WHERE n < 520)
		INSERT INTO calendar_events
		    (id, workspace_id, calendar_id, uid, ical, summary, starts_at, unresolved_start_zone,
		     editable_start, recurring, dav_name, version)
		SELECT printf('evt_00000000-0000-7000-8000-%012d', n), ?, ?, printf('item-%d@example.test', n),
		    replace(?, 'fixture@example.test', printf('item-%d@example.test', n)),
		    'Fixture event', '2027-03-14', '', 0, 0, printf('item-%d.ics', n), 1
		FROM items`, f.Alice.WorkspaceID, cal.ID, gardenEvent)
	if err != nil {
		t.Fatal(err)
	}
	path := dav.home + cal.Slug + "/"
	const filter = `<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"/></C:comp-filter></C:filter>`
	report := func(props string) string {
		return `<C:calendar-query` + davFixtureNS + `>` + props + filter + `</C:calendar-query>`
	}
	_, body := dav.call(t, "REPORT", path, report(davSyncProps), map[string]string{"Depth": "1"}, 207)
	result := readDAVMultistatus(t, body)
	if len(result.Responses) != 520 || result.Responses[0].props(t).ETag == "" ||
		result.Responses[0].props(t).Raw != "" {
		t.Fatalf("expected all 520 metadata matches, got %d", len(result.Responses))
	}
	_, body = dav.call(t, "REPORT", path, report(davReportProps), map[string]string{"Depth": "1"}, 507)
	if !strings.Contains(body, "number-of-matches-within-limits") {
		t.Fatalf("calendar-data report omitted the limit condition: %s", body)
	}
}

func TestCalDAVIncrementalSyncHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	source, destination := createCalendarHTTP(t, f), createCalendarHTTP(t, f)
	dav := newDAVFixtureClient(t, f, "")
	a, b := dav.home+source.Slug+"/", dav.home+destination.Slug+"/"
	oldA, oldB := dav.sync(t, a, "", "").Token, dav.sync(t, b, "", "").Token
	initial := dav.collection(t, a)
	if initial.SyncToken != oldA || initial.CTag == "" || oldA == oldB {
		t.Fatalf("invalid initial sync state: %+v", initial)
	}

	const member = "native%20move.ics"
	dav.call(t, http.MethodPut, a+member, gardenEvent, map[string]string{
		"If": "<" + a + "> (<" + oldA + ">)", "If-None-Match": "*",
	}, 201)
	dav.call(t, http.MethodPut, a+"other.ics", gardenEvent, map[string]string{
		"If": "<" + a + "> (<" + oldA + ">)", "If-None-Match": "*",
	}, 412)
	view := dav.collection(t, a)
	if view.CTag == initial.CTag || view.SyncToken == oldA {
		t.Fatal("creating a member did not advance both collection validators")
	}

	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	event := apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource
	}](t, raw).Items[0]
	first := dav.sync(t, a, oldA, "")
	assertOneDAVChange(t, first, a+member, "", event.ETag)
	if first.Token != view.SyncToken {
		t.Fatal("sync report disagreed with the collection's token")
	}

	// A failed conditional update leaves both collection and event state intact.
	dav.call(t, http.MethodPut, a+member, gardenEvent, map[string]string{"If-Match": `"stale"`}, 412)
	assertOneDAVChange(t, dav.sync(t, a, oldA, ""), a+member, "", event.ETag)
	if got := dav.sync(t, a, first.Token, ""); len(got.Responses) != 0 || got.Token != first.Token {
		t.Fatalf("failed write or repeated sync changed revision: %+v", got)
	}

	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = event.ETag
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarEventsPath+"/"+event.ID,
		map[string]string{"calendar_id": destination.ID}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	moved := apiclient.Decode[httpapi.CalendarEventDocument](t, raw)
	from := dav.sync(t, a, first.Token, "")
	to := dav.sync(t, b, oldB, "")
	assertOneDAVChange(t, from, a+member, "HTTP/1.1 404 Not Found", "")
	assertOneDAVChange(t, to, b+member, "", moved.ETag)
	if moved.ETag == event.ETag || from.Token == first.Token || to.Token == oldB {
		t.Fatal("move did not change event and both collection validators")
	}
	if fresh := dav.sync(t, a, "", ""); len(fresh.Responses) != 0 || fresh.Token != from.Token {
		t.Fatalf("initial sync included a tombstone: %+v", fresh)
	}

	dav.call(t, http.MethodDelete, b+member, "", map[string]string{"If-Match": moved.ETag}, 204)
	removed := dav.sync(t, b, to.Token, "")
	assertOneDAVChange(t, removed, b+member, "HTTP/1.1 404 Not Found", "")
	created, _ := dav.call(t, http.MethodPut, b+member, gardenEvent, map[string]string{"If-None-Match": "*"}, 201)
	assertOneDAVChange(t, dav.sync(t, b, to.Token, ""), b+member, "", created.Header.Get("ETag"))

	// One result per page includes RFC 6578's collection-level 507 and a token
	// which resumes after the exact last returned revision.
	browser := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": destination.ID, "summary": "Browser event", "start": "2027-04-01",
	}, "")
	const limit = `<D:limit><D:nresults>1</D:nresults></D:limit>`
	page := dav.sync(t, b, "", limit)
	if len(page.Responses) != 2 || page.Responses[0].Href != b+member || page.Responses[1].Href != b ||
		page.Responses[1].Status != "HTTP/1.1 507 Insufficient Storage" {
		t.Fatalf("invalid truncated response: %+v", page)
	}
	continued := dav.sync(t, b, page.Token, limit)
	assertOneDAVChange(t, continued, b+browser.ID+".ics", "", browser.ETag)
	if done := dav.sync(t, b, continued.Token, ""); len(done.Responses) != 0 || done.Token != continued.Token {
		t.Fatalf("final token did not exhaust changes: %+v", done)
	}

	for _, bad := range []string{from.Token, "not-a-token", continued.Token + "9"} {
		_, raw := dav.call(t, "REPORT", b, syncDAVReport(bad, ""), nil, 403)
		if !strings.Contains(raw, `<valid-sync-token xmlns="DAV:">`) {
			t.Fatalf("invalid cursor omitted DAV precondition: %s", raw)
		}
	}

	oldCTag := dav.collection(t, b).CTag
	// Seed a collection removal directly in SQLite. Exercise recovery through
	// HTTP when the browser creates a new Calendar at the same URL.
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(), "DELETE FROM calendars WHERE id = ?", destination.ID); err != nil {
		t.Fatal(err)
	}
	dav.call(t, "REPORT", b, syncDAVReport(continued.Token, ""), nil, 404)
	recreated := createCalendarHTTP(t, f)
	if recreated.Slug != destination.Slug || recreated.ID == destination.ID {
		t.Fatalf("expected new collection at original URL: %+v", recreated)
	}
	_, invalid := dav.call(t, "REPORT", b, syncDAVReport(continued.Token, ""), nil, 403)
	if !strings.Contains(invalid, "valid-sync-token") || dav.collection(t, b).CTag == oldCTag {
		t.Fatalf("recreated collection did not have separate state: %s", invalid)
	}
	if got := dav.sync(t, b, "", ""); len(got.Responses) != 0 || got.Token == continued.Token {
		t.Fatalf("recreated collection inherited previous changes: %+v", got)
	}
}

func TestCalDAVCollectionPropertiesHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	cal := createCalendarHTTP(t, f)
	dav := newDAVFixtureClient(t, f, "")
	readonly := newDAVFixtureClient(t, f, "read_only")
	path := dav.home + cal.Slug + "/"
	patch := func(inner string) string {
		return `<D:propertyupdate xmlns:D="DAV:" xmlns:A="http://apple.com/ns/ical/">` + inner + `</D:propertyupdate>`
	}
	set := func(inner string) string { return `<D:set><D:prop>` + inner + `</D:prop></D:set>` }
	before := dav.collection(t, path)
	dav.call(t, "PROPFIND", path, "", map[string]string{"Depth": "0", "If": "(<" + before.SyncToken + ">)"}, 207)
	updates := patch(set(`<D:displayname>Shared &amp; blue</D:displayname><A:calendar-color>#113355E0</A:calendar-color><A:calendar-order>-3</A:calendar-order>`))
	readonly.call(t, "PROPPATCH", path, updates, nil, 403)
	dav.call(t, "PROPPATCH", path, updates, map[string]string{"If-Match": `"stale"`}, 412)
	dav.call(t, "PROPPATCH", "/dav/another-principal/calendars/"+cal.Slug+"/", updates, nil, 404)
	since := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	_, raw := dav.call(t, "PROPPATCH", path, updates, map[string]string{"If-Match": before.ETag}, 207)
	answer := readDAVMultistatus(t, raw)
	if len(answer.Responses) != 1 || len(answer.Responses[0].PropStats) != 3 {
		t.Fatalf("unexpected property statuses: %s", raw)
	}
	for _, prop := range answer.Responses[0].PropStats {
		if prop.Status != "HTTP/1.1 200 OK" {
			t.Fatalf("property update failed: %s", raw)
		}
	}
	after := dav.collection(t, path)
	dav.call(t, "PROPFIND", path, "", map[string]string{"Depth": "0", "If": "(<" + before.SyncToken + ">)"}, 412)
	if after.Name != "Shared & blue" || after.Color != "#113355E0" || after.Order != "-3" ||
		after.CTag == before.CTag || after.ETag == before.ETag || after.SyncToken == before.SyncToken {
		t.Fatalf("collection metadata or validators did not persist: %+v", after)
	}
	if got := dav.sync(t, path, before.SyncToken, ""); got.Token != after.SyncToken || len(got.Responses) != 0 {
		t.Fatalf("collection properties incorrectly emitted member changes: %+v", got)
	}

	deltaPath := "/api/v1/sync/changes?pillars=calendar&since=" + strconv.FormatInt(since, 10)
	resp, jsonBody := apiclient.DoJSON(t, f.TI, http.MethodGet, deltaPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, jsonBody, 200, "")
	delta := apiclient.Decode[httpapi.SyncChangesResponseBody](t, jsonBody)
	if len(delta.Items) != 1 || delta.Items[0].ResourceID != cal.ID || delta.Items[0].Op != "upsert" {
		t.Fatalf("DAV property patch did not notify the browser: %s", jsonBody)
	}
	resp, jsonBody = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarsPath+"/"+cal.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, jsonBody, 200, "")
	web := apiclient.Decode[httpapi.CalendarResource](t, jsonBody)
	if web.Name != after.Name || web.Color != "#113355" || web.Order != -3 || web.Slug != cal.Slug {
		t.Fatalf("browser state disagreed with DAV: %+v", web)
	}

	bad := patch(set(`<D:displayname>Would be lost</D:displayname><D:sync-token>forged</D:sync-token><A:calendar-color>invalid</A:calendar-color>`))
	_, raw = dav.call(t, "PROPPATCH", path, bad, nil, 207)
	for _, condition := range []string{"424 Failed Dependency", "403 Forbidden", "409 Conflict", "cannot-modify-protected-property"} {
		if !strings.Contains(raw, condition) {
			t.Fatalf("atomic failure missed %s: %s", condition, raw)
		}
	}
	if got := dav.collection(t, path); got != after {
		t.Fatalf("failed property patch changed the collection: %+v", got)
	}

	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = web.ETag
	resp, jsonBody = apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarsPath+"/"+cal.ID, map[string]bool{"hidden": true}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, jsonBody, 200, "")
	if got := dav.collection(t, path); got.CTag != after.CTag || got.SyncToken != after.SyncToken || got.ETag != after.ETag {
		t.Fatalf("browser-only visibility advanced DAV revision: %+v", got)
	}
	dav.call(t, "PROPPATCH", path, patch(set(`<A:calendar-color symbolic-color="green">#63DA38</A:calendar-color>`)), nil, 207)
	_, raw = dav.call(t, "PROPFIND", path, "", map[string]string{"Depth": "0"}, 207)
	if strings.Count(raw, "<calendar-color ") != 1 || !strings.Contains(raw, `symbolic-color="green">#63DA38</calendar-color>`) {
		t.Fatalf("Apple preset did not round-trip as one property: %s", raw)
	}

	resp, jsonBody = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarsPath+"/"+cal.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, jsonBody, 200, "")
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, jsonBody = apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarsPath+"/"+cal.ID, map[string]string{"color": "#abcdef"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, jsonBody, 200, "")
	if got := dav.collection(t, path); got.Color != "#ABCDEFFF" || got.CTag == after.CTag {
		t.Fatalf("browser color did not replace the Apple preset: %+v", got)
	}
	_, raw = dav.call(t, "PROPFIND", path, "", map[string]string{"Depth": "0"}, 207)
	if strings.Contains(raw, "symbolic-color") || strings.Contains(raw, "sync-token") {
		t.Fatalf("allprop retained a stale Apple preset or included sync-token: %s", raw)
	}

	dav.call(t, "PROPPATCH", path, patch(`<D:remove><D:prop><A:calendar-color/><A:calendar-order/></D:prop></D:remove>`), nil, 207)
	if got := dav.collection(t, path); got.Color != "#3B82F6FF" || got.Order != "0" || got.Name != after.Name {
		t.Fatalf("Apple property removal did not restore defaults: %+v", got)
	}
}

func TestCalDAVSyncIsolationHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	alice := newDAVFixtureClientFor(t, f, f.AliceCookie, "")
	bob := newDAVFixtureClientFor(t, f, f.BobCookie, "")
	aliceCal := createCalendarHTTP(t, f)
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarsPath, map[string]any{"name": "Personal"}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 201, "")
	bobCal := apiclient.Decode[httpapi.CalendarResource](t, body)
	if aliceCal.Slug != bobCal.Slug {
		t.Fatalf("expected matching slugs, got %q and %q", aliceCal.Slug, bobCal.Slug)
	}
	alicePath, bobPath := alice.home+aliceCal.Slug+"/", bob.home+bobCal.Slug+"/"
	member := alicePath + "private.ics"
	alice.call(t, http.MethodPut, member, gardenEvent, map[string]string{"If-None-Match": "*"}, 201)
	// Bob's collection reaches the same revision, so only the collection
	// identity in the token can tell the two apart.
	bob.call(t, http.MethodPut, bobPath+"own.ics", gardenEvent, map[string]string{"If-None-Match": "*"}, 201)
	aliceToken := alice.sync(t, alicePath, "", "").Token
	bobToken := bob.sync(t, bobPath, "", "").Token
	if aliceToken == bobToken {
		t.Fatalf("two Workspaces share a sync token: %s", aliceToken)
	}

	// Another user's collection is invisible to every report.
	bob.call(t, "REPORT", alicePath, syncDAVReport("", ""), nil, 404)
	bob.call(t, "REPORT", alicePath, syncDAVReport(aliceToken, ""), nil, 404)
	query := `<C:calendar-query` + davFixtureNS + `>` + davReportProps +
		`<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"/></C:comp-filter></C:filter></C:calendar-query>`
	bob.call(t, "REPORT", alicePath, query, map[string]string{"Depth": "1"}, 404)

	// A multiget in Bob's collection naming Alice's object reveals nothing.
	_, raw := bob.call(t, "REPORT", bobPath, `<C:calendar-multiget`+davFixtureNS+`>`+davReportProps+
		`<D:href>`+member+`</D:href></C:calendar-multiget>`, map[string]string{"Depth": "1"}, 207)
	got := readDAVMultistatus(t, raw)
	if len(got.Responses) != 1 || got.Responses[0].Status != "HTTP/1.1 404 Not Found" || strings.Contains(raw, "BEGIN:VCALENDAR") {
		t.Fatalf("multiget leaked another Workspace's event: %s", raw)
	}

	// Alice's token never continues a sync of Bob's same-slug collection.
	_, raw = bob.call(t, "REPORT", bobPath, syncDAVReport(aliceToken, ""), nil, 403)
	if !strings.Contains(raw, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("foreign sync token was not rejected as invalid: %s", raw)
	}
	// Virtual Birthdays and Tasks sync tokens are likewise rejected against a regular Calendar.
	aliceBirthdaysToken := alice.sync(t, alice.home+"_birthdays/", "", "").Token
	_, raw = alice.call(t, "REPORT", alicePath, syncDAVReport(aliceBirthdaysToken, ""), nil, 403)
	if !strings.Contains(raw, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("virtual Birthdays sync token was not rejected on a regular Calendar: %s", raw)
	}
	aliceTasksToken := alice.sync(t, alice.home+"_tasks/", "", "").Token
	_, raw = alice.call(t, "REPORT", alicePath, syncDAVReport(aliceTasksToken, ""), nil, 403)
	if !strings.Contains(raw, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("virtual Tasks sync token was not rejected on a regular Calendar: %s", raw)
	}
	_, raw = alice.call(t, "REPORT", alice.home+"_birthdays/", syncDAVReport(aliceTasksToken, ""), nil, 403)
	if !strings.Contains(raw, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("virtual Tasks sync token was not rejected on _birthdays: %s", raw)
	}
	if changes := bob.sync(t, bobPath, bobToken, ""); len(changes.Responses) != 0 {
		t.Fatalf("Alice's write appeared in Bob's changes: %+v", changes)
	}
}

func TestCalDAVLocalCalendarBundleTrashAndRestore(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarsPath, map[string]string{"name": "DAV Bundle"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	cal := apiclient.Decode[httpapi.CalendarResource](t, body)

	dav := newDAVFixtureClient(t, f, "")
	collection := dav.home + cal.Slug + "/"
	keepPath := collection + "keep.ics"
	soloPath := collection + "solo.ics"

	dav.call(t, http.MethodPut, keepPath, gardenEvent, map[string]string{"If-None-Match": "*"}, 201)
	soloEvent := strings.Replace(gardenEvent, "UID:fixture@example.test", "UID:solo-1@example.test", 1)
	soloEvent = strings.Replace(soloEvent, "Garden day", "Solo deleted event", 1)
	soloPut, _ := dav.call(t, http.MethodPut, soloPath, soloEvent, map[string]string{"If-None-Match": "*"}, 201)

	beforeSync := dav.sync(t, collection, "", "")
	beforeCTag := dav.collection(t, collection).CTag

	// Delete solo event individually via CalDAV DELETE -> moves it to independent Trash.
	dav.call(t, http.MethodDelete, soloPath, "", map[string]string{"If-Match": soloPut.Header.Get("ETag")}, 204)

	// Move the local Calendar to Trash via HTTP API.
	delHeaders := apiclient.SameOriginHeaders(f.TI)
	delHeaders["If-Match"] = cal.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, calendarsPath+"/"+cal.ID, nil, f.AliceCookie, delHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")

	// Collection and events return 404 over CalDAV while trashed.
	dav.call(t, http.MethodGet, keepPath, "", nil, 404)
	dav.call(t, "REPORT", collection, syncDAVReport(beforeSync.Token, ""), nil, 404)

	// Restore the Calendar bundle atomically -> collection & keep.ics return with fresh ID and invalidated sync token.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/calendar/trash/calendars/"+cal.ID+"/restore", nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	restored := apiclient.Decode[struct {
		Calendar       httpapi.CalendarResource `json:"calendar"`
		RestoredEvents int                      `json:"restored_events"`
	}](t, body)
	if restored.Calendar.ID == cal.ID || restored.Calendar.Slug != cal.Slug || restored.RestoredEvents != 1 {
		t.Fatalf("unexpected restore response: %s", body)
	}

	// Pre-delete CalDAV sync token must be rejected with 403 valid-sync-token and CTag must differ.
	_, invalidRaw := dav.call(t, "REPORT", collection, syncDAVReport(beforeSync.Token, ""), nil, 403)
	if !strings.Contains(invalidRaw, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("expected valid-sync-token error for pre-delete token, got: %s", invalidRaw)
	}
	if afterCTag := dav.collection(t, collection).CTag; afterCTag == beforeCTag {
		t.Fatalf("expected CTag to change after delete+restore, still %q", afterCTag)
	}

	// Fresh sync returns keep.ics and omits individually-deleted solo.ics.
	afterSync := dav.sync(t, collection, "", "")
	if len(afterSync.Responses) != 1 || afterSync.Responses[0].Href != keepPath {
		t.Fatalf("unexpected fresh CalDAV sync after restore: %+v", afterSync.Responses)
	}
	_, gotKeep := dav.call(t, http.MethodGet, keepPath, "", nil, 200)
	if !strings.Contains(gotKeep, "Garden day") {
		t.Fatalf("restored event missing over CalDAV: %s", gotKeep)
	}
	dav.call(t, http.MethodGet, soloPath, "", nil, 404)
}

package dav_test

import (
	"context"
	"encoding/base64"
	"encoding/xml"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestCalDAVDiscoveryHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	cal := createCalendarHTTP(t, f)
	setup := readDAVSetup(t, f.TI, f.AliceCookie)
	principal, err := url.Parse(setup.ServerURL)
	if err != nil || len(setup.Username) != len("alice-")+12 || !strings.HasPrefix(setup.Username, "alice-") ||
		principal.Path != "/dav/"+setup.Username+"/" {
		t.Fatalf("invalid DAV setup: %+v (%v)", setup, err)
	}
	if bob := readDAVSetup(t, f.TI, f.BobCookie); bob.Username == setup.Username || bob.ServerURL == setup.ServerURL {
		t.Fatal("setups share a principal")
	}
	password, _ := createAppPassword(t, f, f.AliceCookie, "Calendar client", "")
	request := func(path, query, depth string, status int) string {
		t.Helper()
		resp, body := davRequest(t, f.TI, "PROPFIND", path, query, setup.Username, password.Password, map[string]string{"Depth": depth})
		assertDAVStatus(t, resp, body, status)
		return body
	}
	resp, body := davRequest(t, f.TI, "PROPFIND", "/.well-known/caldav", "", "", "", nil)
	assertDAVStatus(t, resp, body, 307)
	if resp.Header.Get("Location") != "/dav/" {
		t.Fatalf("well-known Location = %q", resp.Header.Get("Location"))
	}
	const lookup = `<D:propfind xmlns:D="DAV:"><D:prop><D:current-user-principal/><D:unknown/></D:prop></D:propfind>`
	root := request("/dav/", lookup, "0", 207)
	var discovery struct {
		XMLName  xml.Name `xml:"DAV: multistatus"`
		Response struct {
			Href       string `xml:"DAV: href"`
			Properties []struct {
				Status string `xml:"DAV: status"`
				Prop   struct {
					Principal struct {
						Href string `xml:"DAV: href"`
					} `xml:"DAV: current-user-principal"`
					Unknown *struct{} `xml:"DAV: unknown"`
				} `xml:"DAV: prop"`
			} `xml:"DAV: propstat"`
		} `xml:"DAV: response"`
	}
	if err := xml.Unmarshal([]byte(root), &discovery); err != nil {
		t.Fatal(err)
	}
	props := discovery.Response.Properties
	if discovery.Response.Href != "/dav/" || len(props) != 2 ||
		props[0].Status != "HTTP/1.1 200 OK" || props[0].Prop.Principal.Href != principal.Path ||
		props[1].Status != "HTTP/1.1 404 Not Found" || props[1].Prop.Unknown == nil {
		t.Fatalf("unexpected discovery: %s", root)
	}
	home := principal.Path + "calendars/"
	if data := request(principal.Path, "", "0", 207); !strings.Contains(data, home) ||
		!strings.Contains(data, "principal-URL") || !strings.Contains(data, "displayname") {
		t.Fatalf("missing principal discovery properties: %s", data)
	}
	collection := home + cal.Slug + "/"
	resp, body = davRequest(t, f.TI, http.MethodOptions, "/dav/", "", "", "", nil)
	assertDAVStatus(t, resp, body, 401)
	if resp.Header.Get("DAV") != "1, calendar-access, addressbook, sync-collection" || resp.Header.Get("WWW-Authenticate") == "" {
		t.Fatalf("unauthenticated OPTIONS missed DAV or auth discovery: %v", resp.Header)
	}
	for _, path := range []string{"/dav/", principal.Path, home, collection} {
		resp, body := davRequest(t, f.TI, http.MethodOptions, path, "", setup.Username, password.Password, nil)
		assertDAVStatus(t, resp, body, 204)
		if got := resp.Header.Get("DAV"); got != "1, calendar-access, addressbook, sync-collection" {
			t.Fatalf("OPTIONS %s DAV = %q, want WebDAV and Calendar discovery", path, got)
		}
	}
	resp, body = davRequest(t, f.TI, "PROPFIND", "/dav/", lookup, setup.Username, password.Password,
		map[string]string{"Depth": "0", "Content-Type": ""})
	assertDAVStatus(t, resp, body, 207)
	resp, body = davRequest(t, f.TI, "PROPFIND", "/dav/", lookup, setup.Username, password.Password,
		map[string]string{"Depth": "0", "Content-Type": "text/plain"})
	assertDAVStatus(t, resp, body, 415)
	if data := request(home, "", "1", 207); !strings.Contains(data, collection) ||
		!strings.Contains(data, home+"_birthdays/") ||
		!strings.Contains(data, home+"_tasks/") ||
		!strings.Contains(data, "VEVENT") || strings.Contains(data, "VTODO") {
		t.Fatalf("missing event-only Calendar or virtual Birthdays/Tasks: %s", data)
	}
	reader := request(collection, `<D:propfind xmlns:D="DAV:"><D:propname/></D:propfind>`, "0", 207)
	if !strings.Contains(reader, "supported-calendar-component-set") || strings.Contains(reader, "VEVENT") {
		t.Fatalf("unexpected propname response: %s", reader)
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = cal.ETag
	resp, renamed := apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarsPath+"/"+cal.ID, map[string]string{"name": "Renamed & private"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, renamed, 200, "")
	if data := request(collection, "", "0", 207); !strings.Contains(data, "Renamed &amp; private") || !strings.Contains(data, collection) {
		t.Fatalf("rename broke DAV lookup: %s", data)
	}
	request(home, "", "infinity", 403)
	request("/dav/another-principal/", "", "0", 404)
	request(collection+"encoded%2Fsegment", "", "0", 404)
}

func TestCalDAVObjectRoundTripHTTP(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	f := newDAVFixture(t, testutil.WithDataDir(dir))
	cal := createCalendarHTTP(t, f)
	setup := readDAVSetup(t, f.TI, f.AliceCookie)
	principal, err := url.Parse(setup.ServerURL)
	if err != nil {
		t.Fatal(err)
	}
	collection := principal.Path + "calendars/" + cal.Slug + "/"
	credential, _ := createAppPassword(t, f, f.AliceCookie, "Calendar client", "")
	request := func(method, path, raw string, headers map[string]string, status int) (*http.Response, string) {
		t.Helper()
		resp, body := davRequest(t, f.TI, method, path, raw, setup.Username, credential.Password, headers)
		assertDAVStatus(t, resp, body, status)
		return resp, body
	}

	web := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID, "summary": "Created in Agenda", "start": "2027-03-14",
	}, "")
	webPath := collection + web.ID + ".ics"
	resp, raw := request(http.MethodGet, webPath, "", nil, 200)
	if raw != web.ICalendar || resp.Header.Get("ETag") != web.ETag || resp.Header.Get("Content-Type") != "text/calendar; charset=utf-8" {
		t.Fatalf("DAV GET lost browser-created event: %s (%v)", raw, resp.Header)
	}
	resp, raw = request(http.MethodHead, webPath, "", nil, 200)
	if raw != "" || resp.ContentLength != int64(len(web.ICalendar)) || resp.Header.Get("ETag") != web.ETag {
		t.Fatalf("DAV HEAD changed object metadata: %s (%v)", raw, resp.Header)
	}
	request(http.MethodGet, webPath, "", map[string]string{"If-None-Match": `"different", W/` + web.ETag}, 304)
	request(http.MethodHead, webPath, "", map[string]string{"If-None-Match": web.ETag}, 304)
	request(http.MethodGet, webPath, "", map[string]string{"If-Match": `"stale"`}, 412)
	request(http.MethodGet, webPath, "", map[string]string{"If-Match": web.ETag}, 200)

	eventWithEnd := strings.Replace(gardenEvent, "DTSTART;VALUE=DATE:20270314", "DTSTART;VALUE=DATE:20270314\r\nDTEND;VALUE=DATE:20270318", 1)

	object := collection + "native%20r%C3%A9union%25"
	since := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	streamCtx, cancelStream := context.WithTimeout(t.Context(), davWaitLimit)
	defer cancelStream()
	stream := apiclient.OpenWorkspaceStream(t, streamCtx, f.TI, f.AliceCookie, nil, since)
	created, _ := request(http.MethodPut, object, eventWithEnd, map[string]string{"If-None-Match": "*"}, 201)
	etag := created.Header.Get("ETag")
	if etag == "" {
		t.Fatal("missing PUT ETag")
	}
	request(http.MethodPut, object, eventWithEnd, map[string]string{"If-None-Match": "*"}, 412)
	if _, raw := request("PROPFIND", collection, "", map[string]string{"Depth": "1"}, 207); !strings.Contains(raw, object) ||
		!strings.Contains(raw, webPath) || !strings.Contains(raw, strings.Trim(etag, `"`)) {
		t.Fatalf("object listing lost its stable href or ETag: %s", raw)
	}

	list, jsonBody := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, list, jsonBody, 200, "")
	agenda := apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource
	}](t, jsonBody)
	if len(agenda.Items) != 2 {
		t.Fatalf("expected two events after retry: %s", jsonBody)
	}
	var davEvent httpapi.CalendarEventResource
	for _, item := range agenda.Items {
		if item.ETag == etag {
			davEvent = item
		}
	}
	if davEvent.Summary != "Garden day" || davEvent.Start != "2027-03-14" || davEvent.End != "2027-03-18" {
		t.Fatalf("DAV projection missing from Agenda: %s", jsonBody)
	}
	change := apiclient.ReadWorkspaceEvent(t, stream)
	cancelStream()
	if change.ResourceID != davEvent.ID || change.ETag == nil || *change.ETag != etag || change.Op != "upsert" {
		t.Fatalf("DAV change was not broadcast through Workspace SSE: %+v", change)
	}
	deltaPath := "/api/v1/sync/changes?pillars=calendar&since=" + strconv.FormatInt(since, 10)
	delta, jsonBody := apiclient.DoJSON(t, f.TI, http.MethodGet, deltaPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, delta, jsonBody, 200, "")
	changes := apiclient.Decode[httpapi.SyncChangesResponseBody](t, jsonBody)
	if len(changes.Items) != 1 || changes.Items[0].Seq != change.Seq || changes.Items[0].ResourceID != davEvent.ID {
		t.Fatalf("retry created extra changes or DAV write missed delta: %s", jsonBody)
	}
	jsonPath := calendarEventsPath + "/" + davEvent.ID
	read, jsonBody := apiclient.DoJSON(t, f.TI, http.MethodGet, jsonPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, read, jsonBody, 200, "")
	if doc := apiclient.Decode[httpapi.CalendarEventDocument](t, jsonBody); doc.ICalendar != eventWithEnd {
		t.Fatal("JSON read did not preserve the DAV payload bytes")
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = etag
	edit, jsonBody := apiclient.DoJSON(t, f.TI, http.MethodPatch, jsonPath, map[string]string{"summary": "Café"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, edit, jsonBody, 200, "")
	edited := apiclient.Decode[httpapi.CalendarEventDocument](t, jsonBody)
	request(http.MethodDelete, object, "", map[string]string{"If-Match": etag}, 412)
	request(http.MethodPut, object, eventWithEnd, nil, 428)
	request(http.MethodPut, object, eventWithEnd, map[string]string{"If-Match": "W/" + edited.ETag}, 412)
	request(http.MethodDelete, object, "", nil, 428)
	editedPayload := strings.Replace(eventWithEnd, "Garden day", "Café", 1)
	resp, raw = request(http.MethodGet, object, "", nil, 200)
	if raw != editedPayload || resp.Header.Get("ETag") != edited.ETag {
		t.Fatalf("browser edit changed the DAV href or unrelated fields: %s", raw)
	}

	changedUID := strings.Replace(eventWithEnd, "fixture@example.test", "changed@example.test", 1)
	if _, raw := request(http.MethodPut, object, changedUID, map[string]string{"If-Match": edited.ETag}, 403); !strings.Contains(raw, "no-uid-conflict") {
		t.Fatalf("changed UID lacks a DAV condition: %s", raw)
	}
	if _, raw := request(http.MethodPut, collection+"another", eventWithEnd, nil, 403); !strings.Contains(raw, "no-uid-conflict") ||
		!strings.Contains(raw, object) {
		t.Fatalf("duplicate UID lacks conflicting href: %s", raw)
	}
	zone := strings.Join([]string{
		"BEGIN:VTIMEZONE", "TZID:Europe/Paris",
		"BEGIN:STANDARD", "DTSTART:20261025T030000", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "END:STANDARD",
		"BEGIN:DAYLIGHT", "DTSTART:20270328T020000", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "END:DAYLIGHT",
		"END:VTIMEZONE", "",
	}, "\r\n")
	override := strings.Join([]string{
		"BEGIN:VEVENT", "UID:fixture@example.test", "DTSTAMP:20260101T000000Z",
		"RECURRENCE-ID;TZID=Europe/Paris:20270321T093000", "DTSTART;TZID=Europe/Paris:20270321T103000",
		"SUMMARY:Moved occurrence", "END:VEVENT", "",
	}, "\r\n")
	series := strings.NewReplacer(
		"BEGIN:VEVENT", zone+"BEGIN:VEVENT",
		"DTSTART;VALUE=DATE:20270314", "DTSTART;TZID=Europe/Paris:20270314T093000",
		"SUMMARY:Café", "RRULE:FREQ=WEEKLY;COUNT=3\r\nSUMMARY:Café",
		"END:VCALENDAR", override+"END:VCALENDAR",
	).Replace(editedPayload)
	resp, _ = request(http.MethodPut, object, series, map[string]string{"If-Match": `"irrelevant", ` + edited.ETag}, 204)
	seriesETag := resp.Header.Get("ETag")
	read, jsonBody = apiclient.DoJSON(t, f.TI, http.MethodGet, jsonPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, read, jsonBody, 200, "")
	if doc := apiclient.Decode[httpapi.CalendarEventDocument](t, jsonBody); !doc.Recurring || doc.ETag != seriesETag || doc.ICalendar != series || doc.Start != "2027-03-14T08:30:00Z" {
		t.Fatalf("DAV replacement did not update the series and projection: %s", jsonBody)
	}
	publicURL := f.TI.Instance.Config().PublicURL
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(dir), testutil.WithEnv(map[string]string{
		"OUTPOST_PUBLIC_URL": publicURL,
	}))
	if after := readDAVSetup(t, f.TI, f.AliceCookie); after != setup {
		t.Fatalf("DAV setup changed across restart: %+v", after)
	}
	if got, payload := request(http.MethodGet, object, "", nil, 200); payload != series || got.Header.Get("ETag") != seriesETag {
		t.Fatalf("DAV object changed across restart: %s", payload)
	}
	var statuses [2]int
	var writes sync.WaitGroup
	for i := range statuses {
		writes.Go(func() {
			next := strings.Replace(series, "Café", "Winner "+strconv.Itoa(i), 1)
			response, _ := davRequest(t, f.TI, http.MethodPut, object, next, setup.Username, credential.Password, map[string]string{"If-Match": seriesETag})
			statuses[i] = response.StatusCode
		})
	}
	writes.Wait()
	if statuses != [2]int{204, 412} && statuses != [2]int{412, 204} {
		t.Fatalf("concurrent DAV overwrites = %v, want one successful write", statuses)
	}
	request(http.MethodDelete, object, "", map[string]string{"If-Match": "*"}, 204)
	request(http.MethodGet, object, "", nil, 404)
	read, jsonBody = apiclient.DoJSON(t, f.TI, http.MethodGet, jsonPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, read, jsonBody, 404, "not_found")
}

func TestCalDAVCredentialBoundariesHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	cal := createCalendarHTTP(t, f)
	setup := readDAVSetup(t, f.TI, f.AliceCookie)
	collection := "/dav/" + setup.Username + "/calendars/" + cal.Slug + "/"
	object := collection + "test.ics"
	rw, _ := createAppPassword(t, f, f.AliceCookie, "Writable calendar", "")
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, appPasswordPath, map[string]string{
		"label": "Read-only calendar", "access": "read_only",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 201, "")
	ro := apiclient.Decode[auth.CreatedAppPassword](t, body)
	bob, _ := createAppPassword(t, f, f.BobCookie, "Bob's calendar", "")
	admin, _ := createAppPassword(t, f, f.AdminCookie, "Admin calendar", "")

	issueToken := func(cookie *http.Cookie, scope string) string {
		t.Helper()
		status, token := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, cookie, scope))
		if status != 200 || token.Access == "" {
			t.Fatalf("could not issue OAuth token with %q scope: %d", scope, status)
		}
		return token.Access
	}
	davToken := issueToken(f.AliceCookie, "dav")
	wrongScope := issueToken(f.AliceCookie, "workspace:read workspace:write")
	adminToken := issueToken(f.AdminCookie, "admin")
	bobToken := issueToken(f.BobCookie, "dav")

	request := func(method, path, raw, username, password string, headers map[string]string, want int) (*http.Response, string) {
		t.Helper()
		resp, raw := davRequest(t, f.TI, method, path, raw, username, password, headers)
		assertDAVStatus(t, resp, raw, want)
		return resp, raw
	}
	for _, tc := range []struct {
		name, username, password, token string
		read, write                     int
	}{
		{name: "App Password", username: setup.Username, password: rw.Password, read: 207, write: 201},
		{name: "legacy email identifier", username: f.Alice.Email, password: rw.Password, read: 207, write: 201},
		{name: "read-only App Password", username: setup.Username, password: ro.Password, read: 207, write: 403},
		{name: "primary password", username: setup.Username, password: testPassword, read: 401, write: 401},
		{name: "other Workspace App Password", username: "bob", password: bob.Password, read: 404, write: 404},
		{name: "Admin App Password", username: "admin", password: admin.Password, read: 404, write: 404},
		{name: "DAV Bearer", token: davToken, read: 207, write: 201},
		{name: "other Workspace Bearer", token: bobToken, read: 404, write: 404},
		{name: "workspace scopes", token: wrongScope, read: 403, write: 403},
		{name: "admin scope", token: adminToken, read: 403, write: 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			headers := map[string]string{"Depth": "0"}
			if tc.token != "" {
				headers["Authorization"] = "Bearer " + tc.token
			}
			response, raw := request("PROPFIND", collection, "", tc.username, tc.password, headers, tc.read)
			if tc.read == 401 && len(response.Header.Values("WWW-Authenticate")) != 2 {
				t.Fatalf("missing Basic and Bearer challenge: %v", response.Header)
			}
			if tc.read == 207 && (strings.Contains(raw, "write-content") != (tc.write == 201)) {
				t.Fatalf("privileges disagree with credential access: %s", raw)
			}
			response, _ = request(http.MethodPut, object, gardenEvent, tc.username, tc.password, headers, tc.write)
			if tc.write == 201 {
				headers["If-Match"] = response.Header.Get("ETag")
				request(http.MethodDelete, object, "", tc.username, tc.password, headers, 204)
			}
		})
	}

	request("PROPFIND", collection, "", "", "", map[string]string{
		"Depth": "0", "Cookie": f.AliceCookie.Name + "=" + f.AliceCookie.Value,
	}, 401)
	request(http.MethodPut, object, gardenEvent, setup.Username, rw.Password, nil, 201)
	request(http.MethodGet, object, "", setup.Username, ro.Password, nil, 200)
	request(http.MethodDelete, object, "", setup.Username, ro.Password, map[string]string{"If-Match": "*"}, 403)
	request(http.MethodGet, object, "", "", "", apiclient.BearerHeader(davToken), 200)
	for _, headers := range []map[string]string{
		{"Authorization": "Basic " + base64.StdEncoding.EncodeToString([]byte(setup.Username+":"+rw.Password))},
		apiclient.BearerHeader(davToken),
	} {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, davSetupPath, nil, nil, headers)
		want := 401
		if strings.HasPrefix(headers["Authorization"], "Bearer ") {
			want = 403
		}
		apiclient.AssertStatus(t, resp, body, want, "")
	}

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, appPasswordPath+"/"+rw.ID, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 204, "")
	request(http.MethodGet, object, "", setup.Username, rw.Password, nil, 401)
	request(http.MethodDelete, object, "", setup.Username, rw.Password, map[string]string{"If-Match": "*"}, 401)

	status, _ := apiclient.OAuthPost(t, f.TI, "revoke", url.Values{"token": {davToken}, "client_id": {"outpost-desktop"}})
	if status != 200 {
		t.Fatalf("OAuth revoke status = %d", status)
	}
	request(http.MethodGet, object, "", "", "", apiclient.BearerHeader(davToken), 401)
	request(http.MethodDelete, object, "", "", "", apiclient.BearerHeader(davToken), 401)

	expires := issueToken(f.AliceCookie, "dav")
	f.TI.Clock.Advance(16 * time.Minute)
	request(http.MethodGet, object, "", "", "", apiclient.BearerHeader(expires), 401)
	request(http.MethodDelete, object, "", "", "", apiclient.BearerHeader(expires), 401)

	apiclient.StepUp(t, f.TI, f.AdminCookie, testPassword)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, adminUserPath+"/"+f.Alice.ID,
		map[string]string{"status": "suspended"}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 200, "")
	request(http.MethodGet, object, "", setup.Username, ro.Password, nil, 401)
}

func TestCalDAVEventMoveAndDuplicateHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserDAVFixture(t)
	source, target := createCalendarHTTP(t, f), createCalendarHTTP(t, f)
	setup := readDAVSetup(t, f.TI, f.AliceCookie)
	principal, err := url.Parse(setup.ServerURL)
	if err != nil {
		t.Fatal(err)
	}
	credential, _ := createAppPassword(t, f, f.AliceCookie, "Calendar client", "")
	request := func(method, path, raw, etag string, status int) (*http.Response, string) {
		t.Helper()
		resp, body := davRequest(t, f.TI, method, path, raw, setup.Username, credential.Password, map[string]string{"If-Match": etag})
		assertDAVStatus(t, resp, body, status)
		return resp, body
	}
	sourceDir := principal.Path + "calendars/" + source.Slug + "/"
	targetDir := principal.Path + "calendars/" + target.Slug + "/"
	const member = "native%20event.ics"
	created, _ := request(http.MethodPut, sourceDir+member, gardenEvent, "", 201)
	etag := created.Header.Get("ETag")
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"?calendar_id="+source.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	list := apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource
	}](t, body)
	if len(list.Items) != 1 || list.Items[0].ETag != etag {
		t.Fatalf("expected one native event in the source Calendar: %s", body)
	}
	event := list.Items[0]
	jsonPath := calendarEventsPath + "/" + event.ID
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = etag
	move := map[string]string{"calendar_id": target.ID}

	other := strings.Replace(gardenEvent, "UID:fixture@example.test", "UID:other@example.test", 1)
	occupant, _ := request(http.MethodPut, targetDir+member, other, "", 201)
	since := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, jsonPath, move, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 409, "duplicate_event_name")
	if unchanged, raw := request(http.MethodGet, targetDir+member, "", "", 200); raw != other || unchanged.Header.Get("ETag") != occupant.Header.Get("ETag") {
		t.Fatal("failed move changed the destination member")
	}
	if apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID) != since {
		t.Fatal("failed move emitted a Workspace change")
	}
	request(http.MethodDelete, targetDir+member, "", occupant.Header.Get("ETag"), 204)

	occupant, _ = request(http.MethodPut, targetDir+"other.ics", gardenEvent, "", 201)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, jsonPath, move, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 409, "duplicate_event_uid")
	if unchanged, raw := request(http.MethodGet, sourceDir+member, "", "", 200); raw != gardenEvent || unchanged.Header.Get("ETag") != etag {
		t.Fatal("failed move changed the source member")
	}
	request(http.MethodDelete, targetDir+"other.ics", "", occupant.Header.Get("ETag"), 204)

	since = apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, jsonPath, move, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	moved := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if moved.ID != event.ID || moved.CalendarID != target.ID || moved.ETag == etag || moved.ICalendar != gardenEvent {
		t.Fatalf("move changed more than the collection and ETag: %s", body)
	}
	request(http.MethodGet, sourceDir+member, "", "", 404)
	native, raw := request(http.MethodGet, targetDir+member, "", "", 200)
	if native.Header.Get("ETag") != moved.ETag || raw != gardenEvent {
		t.Fatal("move lost the native member name or changed its representation")
	}
	request(http.MethodPut, targetDir+member, gardenEvent, etag, 412)
	deltaPath := "/api/v1/sync/changes?pillars=calendar&since=" + strconv.FormatInt(since, 10)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, deltaPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	changes := apiclient.Decode[httpapi.SyncChangesResponseBody](t, body)
	if len(changes.Items) != 1 || changes.Items[0].Op != "upsert" || changes.Items[0].ResourceID != event.ID ||
		changes.Items[0].ParentID == nil || *changes.Items[0].ParentID != target.ID {
		t.Fatalf("expected one Workspace upsert in the new Calendar: %s", body)
	}

	headers["If-Match"] = moved.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, jsonPath+"/duplicate", map[string]string{"calendar_id": source.ID}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	copied := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	native, raw = request(http.MethodGet, sourceDir+copied.ID+".ics", "", "", 200)
	if native.Header.Get("ETag") != copied.ETag || raw != strings.Replace(gardenEvent, "UID:fixture@example.test", "UID:"+copied.ID, 1) {
		t.Fatal("duplicate did not get its own DAV member and UID")
	}
	request(http.MethodGet, sourceDir+member, "", "", 404)

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, jsonPath, map[string]string{
		"start": "2027-03-14T01:30", "end": "2027-03-14T03:30", "timezone": "America/New_York",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	zoned := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if zoned.Start != "2027-03-14T06:30:00Z" || zoned.End != "2027-03-14T07:30:00Z" {
		t.Fatalf("unexpected DST projection: %s", body)
	}
	_, raw = request(http.MethodGet, targetDir+member, "", "", 200)
	if raw != zoned.ICalendar || !strings.Contains(raw, "TZID:America/New_York\r\n") ||
		!strings.Contains(raw, "TZOFFSETFROM:-0500\r\nTZOFFSETTO:-0400\r\n") {
		t.Fatal("DAV and browser representations must carry the same DST observances")
	}
	// A native client can move the event while keeping the old observances
	// and rewriting the iCalendar line endings.
	nativeEdit := strings.NewReplacer("20270314T013000", "20271201T090000", "20270314T033000", "20271201T100000", "\r\n", "\n").Replace(raw)
	externalZone := "BEGIN:VTIMEZONE\nTZID:Custom/Fixed\nBEGIN:STANDARD\n" +
		"DTSTART:20000101T000000\nTZOFFSETFROM:+0100\nTZOFFSETTO:+0100\nEND:STANDARD\nEND:VTIMEZONE\n"
	nativeEdit = strings.Replace(nativeEdit, "END:VCALENDAR", externalZone+"END:VCALENDAR", 1)
	replaced, _ := request(http.MethodPut, targetDir+member, nativeEdit, zoned.ETag, 204)
	headers["If-Match"] = replaced.Header.Get("ETag")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, jsonPath, map[string]string{
		"start": "2027-11-07T00:30", "end": "2027-11-07T02:30",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	movedDate := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if movedDate.Start != "2027-11-07T04:30:00Z" || movedDate.End != "2027-11-07T07:30:00Z" ||
		strings.Count(movedDate.ICalendar, "TZID:America/New_York\r\n") != 1 ||
		!strings.Contains(movedDate.ICalendar, "TZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500\r\n") ||
		!strings.Contains(movedDate.ICalendar, externalZone) {
		t.Fatalf("editing the date must update the generated observances: %s", body)
	}
}

func TestCalDAVEventValidationHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	cal := createCalendarHTTP(t, f)
	setup := readDAVSetup(t, f.TI, f.AliceCookie)
	collection := "/dav/" + setup.Username + "/calendars/" + cal.Slug + "/"
	credential, _ := createAppPassword(t, f, f.AliceCookie, "Calendar client", "")
	for _, tc := range []struct{ name, payload, condition string }{
		{"malformed", "garbage", "valid-calendar-data"},
		{"VERSION", strings.Replace(gardenEvent, "VERSION:2.0", "VERSION:1.0", 1), "valid-calendar-data"},
		{"only VTODO", strings.ReplaceAll(gardenEvent, "VEVENT", "VTODO"), "supported-calendar-component"},
		{"mixed components", strings.Replace(gardenEvent, "END:VCALENDAR", "BEGIN:VTODO\r\nUID:task\r\nEND:VTODO\r\nEND:VCALENDAR", 1), "supported-calendar-component"},
		{"scheduling", strings.Replace(gardenEvent, "BEGIN:VEVENT", "METHOD:REQUEST\r\nBEGIN:VEVENT", 1), "valid-calendar-object-resource"},
		{"missing timezone", strings.Replace(gardenEvent, "DTSTART;VALUE=DATE:20270314", "DTSTART;TZID=Europe/Paris:20270314T093000", 1), "valid-calendar-object-resource"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := collection + "invalid.ics"
			resp, body := davRequest(t, f.TI, http.MethodPut, path, tc.payload, setup.Username, credential.Password, nil)
			assertDAVStatus(t, resp, body, 403)
			var condition struct {
				XMLName xml.Name `xml:"DAV: error"`
				Cause   xml.Name `xml:",any"`
			}
			if err := xml.Unmarshal([]byte(body), &condition); err != nil ||
				condition.Cause != (xml.Name{Space: "urn:ietf:params:xml:ns:caldav", Local: tc.condition}) {
				t.Fatalf("wrong calendar precondition: %s (%v)", body, err)
			}
			resp, body = davRequest(t, f.TI, http.MethodGet, path, "", setup.Username, credential.Password, nil)
			assertDAVStatus(t, resp, body, 404)
		})
	}
}

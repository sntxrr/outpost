package dav_test

import (
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

// Apple Contacts writes vCard 3.0 with uppercase UUIDs, item-grouped custom
// labels and extensions it alone understands.
const appleAda = "BEGIN:VCARD\r\nVERSION:3.0\r\nPRODID:-//Apple Inc.//iOS 18.1//EN\r\nN:Lovelace;Ada;;;\r\nFN:Ada Lovelace\r\n" +
	"ORG:Analytical Engines;\r\nitem1.EMAIL;type=INTERNET;type=pref:ada@example.test\r\nitem1.X-ABLABEL:_$!<Other>!$_\r\n" +
	"item2.TEL;type=pref:+1 555 0100\r\nitem2.X-ABLABEL:Lab line\r\nX-ABShowAs:PERSON\r\n" +
	"X-APPLE-UNKNOWN;X-ARG=\"a:b\":kept as\r\n  written\r\nUID:6F1A0B2C-3D4E-4F50-8A6B-7C8D9E0F1A2B\r\nREV:2027-01-01T00:00:00Z\r\nEND:VCARD\r\n"

const appleAdaUID = "6f1a0b2c-3d4e-4f50-8a6b-7c8d9e0f1a2b"

const appleEngineers = "BEGIN:VCARD\r\nVERSION:3.0\r\nPRODID:-//Apple Inc.//iOS 18.1//EN\r\nN:Engineers\r\nFN:Engineers\r\n" +
	"X-ADDRESSBOOKSERVER-KIND:group\r\nX-ADDRESSBOOKSERVER-MEMBER:urn:uuid:6F1A0B2C-3D4E-4F50-8A6B-7C8D9E0F1A2B\r\n" +
	"UID:0B9C8D7E-6F5A-4B3C-9D2E-1F0A9B8C7D6E\r\nREV:2027-01-01T00:00:00Z\r\nEND:VCARD\r\n"

// DAVx⁵ writes vCard 4.0 through ez-vcard, with KIND:group cards.
const davx5Grace = "BEGIN:VCARD\nVERSION:4.0\nPRODID:+//IDN bitfire.at//DAVx5/4.4.3-ose ez-vcard/0.12.1\nUID:urn:uuid:2d1f3a4b-5c6d-4e7f-8a9b-0c1d2e3f4a5b\n" +
	"FN:Grace Hopper\nN:Hopper;Grace;;Rear Admiral;\nEMAIL;TYPE=work:grace@navy.test\nTEL;TYPE=cell;VALUE=uri:tel:+1-555-0199\n" +
	"X-PHONETIC-LAST-NAME:HOP-er\nNOTE:Compilers\\, mostly\nEND:VCARD\n"

const davx5Navy = "BEGIN:VCARD\nVERSION:4.0\nPRODID:+//IDN bitfire.at//DAVx5/4.4.3-ose ez-vcard/0.12.1\nUID:urn:uuid:9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b\n" +
	"KIND:group\nFN:Navy\nMEMBER:urn:uuid:2d1f3a4b-5c6d-4e7f-8a9b-0c1d2e3f4a5b\nEND:VCARD\n"

func TestCardDAVDiscoveryHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	book := createAddressBookFor(t, f, f.AliceCookie, "Friends & Family")
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, davSetupPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	setup := apiclient.Decode[struct {
		ServerURL       string `json:"server_url"`
		CalendarHomeURL string `json:"calendar_home_url"`
		ContactsHomeURL string `json:"contacts_home_url"`
	}](t, body)
	if setup.CalendarHomeURL != setup.ServerURL+"calendars/" || setup.ContactsHomeURL != setup.ServerURL+"contacts/" {
		t.Fatalf("setup URLs disagree with the principal: %+v", setup)
	}
	dav := newCardDAVClient(t, f, f.AliceCookie, "")
	principal := strings.TrimSuffix(dav.contacts, "contacts/")
	if home, _ := url.Parse(setup.ContactsHomeURL); home.Path != dav.contacts {
		t.Fatalf("contacts home = %q, want %q", home.Path, dav.contacts)
	}

	resp, raw := davRequest(t, f.TI, "PROPFIND", "/.well-known/carddav", "", "", "", nil)
	assertDAVStatus(t, resp, raw, 307)
	if resp.Header.Get("Location") != "/dav/" {
		t.Fatalf("well-known Location = %q", resp.Header.Get("Location"))
	}
	resp, raw = davRequest(t, f.TI, http.MethodOptions, "/dav/", "", "", "", nil)
	assertDAVStatus(t, resp, raw, 401)
	if !strings.Contains(resp.Header.Get("DAV"), "addressbook") {
		t.Fatalf("unauthenticated OPTIONS did not advertise CardDAV: %v", resp.Header)
	}

	// Apple Contacts asks the principal for its Address Book home.
	_, raw = dav.call(t, "PROPFIND", principal, `<D:propfind`+cardFixtureNS+`><D:prop><C:addressbook-home-set/><D:current-user-principal/></D:prop></D:propfind>`,
		map[string]string{"Depth": "0"}, 207)
	if !strings.Contains(raw, `">`+dav.contacts+"</href></addressbook-home-set>") || strings.Contains(raw, "404 Not Found") {
		t.Fatalf("principal did not name the Address Book home: %s", raw)
	}
	if _, raw = dav.call(t, "PROPFIND", principal, "", map[string]string{"Depth": "1"}, 207); !strings.Contains(raw, dav.contacts) {
		t.Fatalf("principal children omit the Address Book home: %s", raw)
	}

	collection := dav.contacts + book.Slug + "/"
	if book.Slug != "friends-family" {
		t.Fatalf("unexpected slug %q", book.Slug)
	}
	_, raw = dav.call(t, "PROPFIND", dav.contacts, `<D:propfind`+cardFixtureNS+`><D:prop><D:resourcetype/><D:displayname/><CS:getctag/>`+
		`<D:sync-token/><D:supported-report-set/><D:current-user-privilege-set/><C:supported-address-data/><C:max-resource-size/></D:prop></D:propfind>`,
		map[string]string{"Depth": "1"}, 207)
	// The home lists itself, the Address Book the Workspace started with, then this one.
	listing := readCardMultistatus(t, raw)
	if len(listing.Responses) != 3 || listing.Responses[1].Href != dav.contacts+"contacts/" || listing.Responses[2].Href != collection {
		t.Fatalf("home listing: %s", raw)
	}
	for _, want := range []string{`<addressbook xmlns="urn:ietf:params:xml:ns:carddav">`, "Friends &amp; Family", "addressbook-multiget",
		"addressbook-query", "sync-collection", `version="3.0"`, `version="4.0"`, "write-content", "5242880"} {
		if !strings.Contains(raw, want) {
			t.Fatalf("collection properties lack %q: %s", want, raw)
		}
	}
	props := listing.Responses[2].props(t)
	if props.CTag == "" || props.CTag != props.SyncToken || !strings.HasPrefix(props.SyncToken, "urn:outpost:carddav:sync:"+book.ID+":") {
		t.Fatalf("invalid collection validators: %+v", props)
	}

	resp, _ = dav.call(t, http.MethodOptions, collection, "", nil, 204)
	if resp.Header.Get("DAV") != "1, calendar-access, addressbook, sync-collection" || !strings.Contains(resp.Header.Get("Allow"), "REPORT") {
		t.Fatalf("collection OPTIONS: %v", resp.Header)
	}
	if resp, _ = dav.call(t, http.MethodOptions, collection+"new.vcf", "", nil, 204); !strings.Contains(resp.Header.Get("Allow"), "PUT, DELETE") {
		t.Fatalf("writable card OPTIONS: %v", resp.Header)
	}
	dav.call(t, "PROPFIND", collection, "", map[string]string{"Depth": "infinity"}, 403)
	dav.call(t, "PROPFIND", dav.contacts+"missing/", "", map[string]string{"Depth": "0"}, 404)
	dav.call(t, "PROPFIND", collection+"encoded%2Fsegment", "", map[string]string{"Depth": "0"}, 404)
	dav.call(t, "MKCOL", dav.contacts+"another/", "", nil, 405)
	dav.call(t, "PROPPATCH", collection, `<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><D:displayname>X</D:displayname></D:prop></D:set></D:propertyupdate>`, nil, 405)
	dav.call(t, "REPORT", collection, `<D:expand-property xmlns:D="DAV:"/>`, nil, 403)
}

func TestCardDAVNativeRoundTripHTTP(t *testing.T) {
	var js []byte
	t.Parallel()
	f := newSingleUserDAVFixture(t)
	book := createAddressBookFor(t, f, f.AliceCookie, "Personal")
	dav := newCardDAVClient(t, f, f.AliceCookie, "")
	collection := dav.contacts + book.Slug + "/"
	since := contactDelta(t, f, 0).LatestSeq

	// Apple Contacts creates a person card under its own member name.
	adaPath := collection + "6F1A0B2C-3D4E-4F50-8A6B-7C8D9E0F1A2B.vcf"
	created := dav.put(t, adaPath, appleAda, map[string]string{"If-None-Match": "*"}, 201)
	if created.Header.Get("Location") != adaPath {
		t.Fatalf("Location = %q", created.Header.Get("Location"))
	}
	resp, body := dav.call(t, http.MethodGet, adaPath, "", nil, 200)
	if body != appleAda || resp.Header.Get("Content-Type") != "text/vcard; charset=utf-8" || resp.Header.Get("ETag") != created.Header.Get("ETag") {
		t.Fatalf("GET changed the native card: %v\n%q", resp.Header, body)
	}
	ada := onlyContact(t, f, book.ID, "", "Ada Lovelace")
	if ada.ETag != created.Header.Get("ETag") {
		t.Fatalf("browser ETag %s != DAV ETag %s", ada.ETag, created.Header.Get("ETag"))
	}
	if raw, _ := rawContactVCard(t, f, ada.ID); raw != appleAda {
		t.Fatalf("browser raw vCard differs from DAV bytes: %q", raw)
	}
	resp, js = apiclient.DoJSON(t, f.TI, http.MethodGet, contactsPath+"/"+ada.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, js, 200, "")
	if !strings.Contains(string(js), `"label":"Lab line"`) || !strings.Contains(string(js), "ada@example.test") {
		t.Fatalf("browser projection lost native details: %s", js)
	}
	found := false
	for _, change := range contactDelta(t, f, since).Items {
		found = found || (change.ResourceType == "contact" && change.ResourceID == ada.ID && change.Op == "upsert" && *change.ETag == ada.ETag)
	}
	if !found {
		t.Fatal("DAV create did not reach the Workspace change feed")
	}

	// A browser edit keeps everything it does not edit, including Apple labels.
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = ada.ETag
	resp, js = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactsPath+"/"+ada.ID, map[string]string{"organization": "Difference Engines"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, js, 200, "")
	edited := resp.Header.Get("ETag")
	resp, body = dav.call(t, http.MethodGet, adaPath, "", nil, 200)
	for _, kept := range []string{"PRODID:-//Apple Inc.//iOS 18.1//EN", "item2.X-ABLABEL:Lab line", "item1.X-ABLABEL:_$!<Other>!$_",
		"X-APPLE-UNKNOWN;X-ARG=\"a:b\":kept as\r\n  written\r\n", "X-ABShowAs:PERSON", "Difference Engines"} {
		if !strings.Contains(body, kept) {
			t.Fatalf("browser edit lost %q:\n%s", kept, body)
		}
	}
	if resp.Header.Get("ETag") != edited {
		t.Fatalf("DAV ETag %s != browser ETag %s", resp.Header.Get("ETag"), edited)
	}
	dav.put(t, adaPath, appleAda, map[string]string{"If-Match": created.Header.Get("ETag")}, 412)
	replaced := dav.put(t, adaPath, appleAda, map[string]string{"If-Match": edited}, 204)
	if raw, etag := rawContactVCard(t, f, ada.ID); raw != appleAda || etag != replaced.Header.Get("ETag") {
		t.Fatalf("DAV replacement not visible in the browser: %s %q", etag, raw)
	}

	// An Apple group card keeps its representation and drives browser membership.
	groupPath := collection + "0B9C8D7E-6F5A-4B3C-9D2E-1F0A9B8C7D6E.vcf"
	dav.put(t, groupPath, appleEngineers, map[string]string{"If-None-Match": "*"}, 201)
	groups := bookGroups(t, f, book.ID)
	if len(groups) != 1 || groups[0].Name != "Engineers" {
		t.Fatalf("DAV group missing in the browser: %+v", groups)
	}
	onlyContact(t, f, book.ID, "?group_id="+groups[0].ID, "Ada Lovelace")
	lin, _ := groupContact(t, f, addressBooksPath+"/"+book.ID, "Lin")
	headers["If-Match"] = groups[0].ETag
	resp, js = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactGroupsPath+"/"+groups[0].ID,
		map[string]any{"name": "Engine Room", "add_contact_ids": []string{lin}}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, js, 200, "")
	group := apiclient.Decode[groupDocument](t, js)
	resp, body = dav.call(t, http.MethodGet, groupPath, "", nil, 200)
	linUID := strings.ToLower(strings.TrimPrefix(lin, "cnt_"))
	for _, want := range []string{"FN:Engine Room\r\n", "X-ADDRESSBOOKSERVER-KIND:group\r\n", "PRODID:-//Apple Inc.//iOS 18.1//EN\r\n",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:6F1A0B2C-3D4E-4F50-8A6B-7C8D9E0F1A2B\r\n", "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + linUID + "\r\n"} {
		if !strings.Contains(body, want) {
			t.Fatalf("browser group edit lost %q:\n%s", want, body)
		}
	}
	if body != group.VCard || resp.Header.Get("ETag") != group.ETag {
		t.Fatal("DAV and browser disagree on the group card")
	}

	// A browser-created Contact is a DAV member named by its ID.
	browserRaw, browserTag := rawContactVCard(t, f, lin)
	if resp, body = dav.call(t, http.MethodGet, collection+lin+".vcf", "", nil, 200); body != browserRaw || resp.Header.Get("ETag") != browserTag {
		t.Fatalf("browser Contact not served over DAV: %q", body)
	}

	// Deleting a Contact through DAV also removes it from its groups.
	dav.call(t, http.MethodDelete, adaPath, "", map[string]string{"If-Match": replaced.Header.Get("ETag")}, 204)
	resp, js = apiclient.DoJSON(t, f.TI, http.MethodGet, contactsPath+"/"+ada.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, js, 404, "")
	resp, body = dav.call(t, http.MethodGet, groupPath, "", nil, 200)
	if strings.Contains(body, "6F1A0B2C") || resp.Header.Get("ETag") == group.ETag || !strings.Contains(body, linUID) {
		t.Fatalf("deleted member still listed in its group: %s", body)
	}
	// Deleting a group keeps its member Contacts.
	dav.call(t, http.MethodDelete, groupPath, "", map[string]string{"If-Match": resp.Header.Get("ETag")}, 204)
	if groups := bookGroups(t, f, book.ID); len(groups) != 0 {
		t.Fatalf("DAV-deleted group remains: %+v", groups)
	}
	onlyContact(t, f, book.ID, "", "Lin")

	// DAVx⁵ vCard 4.0 cards and KIND:group membership.
	other := createAddressBookFor(t, f, f.AliceCookie, "Android")
	android := dav.contacts + other.Slug + "/"
	dav.put(t, android+"2d1f3a4b-5c6d-4e7f-8a9b-0c1d2e3f4a5b.vcf", davx5Grace, map[string]string{"If-None-Match": "*"}, 201)
	dav.put(t, android+"9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b.vcf", davx5Navy, map[string]string{"If-None-Match": "*"}, 201)
	for path, want := range map[string]string{"2d1f3a4b-5c6d-4e7f-8a9b-0c1d2e3f4a5b.vcf": davx5Grace, "9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b.vcf": davx5Navy} {
		if _, body := dav.call(t, http.MethodGet, android+path, "", nil, 200); body != want {
			t.Fatalf("vCard 4.0 round trip changed %s: %q", path, body)
		}
	}
	navy := bookGroups(t, f, other.ID)
	if len(navy) != 1 || navy[0].Name != "Navy" {
		t.Fatalf("vCard 4.0 group missing: %+v", navy)
	}
	onlyContact(t, f, other.ID, "?group_id="+navy[0].ID, "Grace Hopper")
}

func TestCardDAVIncrementalSyncHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	source, destination := createAddressBookFor(t, f, f.AliceCookie, "Source"), createAddressBookFor(t, f, f.AliceCookie, "Destination")
	dav := newCardDAVClient(t, f, f.AliceCookie, "")
	a, b := dav.contacts+source.Slug+"/", dav.contacts+destination.Slug+"/"
	oldA, oldB := dav.sync(t, a, "", "").Token, dav.sync(t, b, "", "").Token
	initial := dav.collection(t, a)
	if initial.SyncToken != oldA || initial.CTag == "" || oldA == oldB {
		t.Fatalf("invalid initial sync state: %+v", initial)
	}

	const member = "native%20card.vcf"
	created := dav.put(t, a+member, appleAda, map[string]string{"If": "<" + a + "> (<" + oldA + ">)", "If-None-Match": "*"}, 201)
	dav.put(t, a+"other.vcf", davx5Grace, map[string]string{"If": "<" + a + "> (<" + oldA + ">)", "If-None-Match": "*"}, 412)
	view := dav.collection(t, a)
	if view.CTag == initial.CTag || view.SyncToken == oldA {
		t.Fatal("creating a card did not advance both collection validators")
	}
	first := dav.sync(t, a, oldA, "")
	assertCardChange(t, first, a+member, "", created.Header.Get("ETag"))
	if first.Token != view.SyncToken {
		t.Fatal("sync report disagreed with the collection's token")
	}
	// A failed conditional write leaves the collection state intact.
	dav.put(t, a+member, appleAda, map[string]string{"If-Match": `"stale"`}, 412)
	if got := dav.sync(t, a, first.Token, ""); len(got.Responses) != 0 || got.Token != first.Token {
		t.Fatalf("failed write or repeated sync changed revision: %+v", got)
	}

	// Browser edits and group creation appear as incremental changes.
	ada := onlyContact(t, f, source.ID, "", "Ada Lovelace")
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = ada.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, contactsPath+"/"+ada.ID, map[string]string{"first_name": "Augusta"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	edited := dav.sync(t, a, first.Token, "")
	assertCardChange(t, edited, a+member, "", resp.Header.Get("ETag"))
	delete(headers, "If-Match")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+source.ID+"/groups", map[string]string{"name": "Family"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	family := apiclient.Decode[groupDocument](t, body)
	grouped := dav.sync(t, a, edited.Token, "")
	assertCardChange(t, grouped, a+family.ID+".vcf", "", family.ETag)
	if _, raw := dav.call(t, "REPORT", a, cardSyncReport(edited.Token, cardDataProps, ""), nil, 207); !strings.Contains(raw, "X-ADDRESSBOOKSERVER-KIND:group") {
		t.Fatalf("sync with address data omitted the card: %s", raw)
	}

	// A browser move removes the card at the source and adds it at the destination.
	moved := onlyContact(t, f, source.ID, "", "Augusta Lovelace")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+source.ID+"/contacts/bulk", map[string]any{
		"action": "move", "destination_book_id": destination.ID, "contacts": []map[string]string{{"id": moved.ID, "if_match": moved.ETag}},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	from, to := dav.sync(t, a, grouped.Token, ""), dav.sync(t, b, oldB, "")
	assertCardChange(t, from, a+member, "HTTP/1.1 404 Not Found", "")
	assertCardChange(t, to, b+member, "", onlyContact(t, f, destination.ID, "", "Augusta Lovelace").ETag)
	if fresh := dav.sync(t, a, "", ""); len(fresh.Responses) != 1 || fresh.Responses[0].Href != a+family.ID+".vcf" {
		t.Fatalf("initial sync included a tombstone: %+v", fresh)
	}

	// A DAV delete, then a recreation at the same URL.
	resp, _ = dav.call(t, http.MethodHead, b+member, "", nil, 200)
	dav.call(t, http.MethodDelete, b+member, "", map[string]string{"If-Match": resp.Header.Get("ETag")}, 204)
	removed := dav.sync(t, b, to.Token, "")
	assertCardChange(t, removed, b+member, "HTTP/1.1 404 Not Found", "")
	recreated := dav.put(t, b+member, appleAda, map[string]string{"If-None-Match": "*"}, 201)
	assertCardChange(t, dav.sync(t, b, to.Token, ""), b+member, "", recreated.Header.Get("ETag"))

	// One result per page includes RFC 6578's collection-level 507 and a
	// token which resumes after the exact last returned revision.
	lin, linETag := groupContact(t, f, addressBooksPath+"/"+destination.ID, "Lin")
	const limit = `<D:limit><D:nresults>1</D:nresults></D:limit>`
	page := dav.sync(t, b, "", limit)
	if len(page.Responses) != 2 || page.Responses[0].Href != b+member || page.Responses[1].Href != b ||
		page.Responses[1].Status != "HTTP/1.1 507 Insufficient Storage" {
		t.Fatalf("invalid truncated response: %+v", page)
	}
	continued := dav.sync(t, b, page.Token, limit)
	assertCardChange(t, continued, b+lin+".vcf", "", linETag)
	if done := dav.sync(t, b, continued.Token, ""); len(done.Responses) != 0 || done.Token != continued.Token {
		t.Fatalf("final token did not exhaust changes: %+v", done)
	}

	calendarToken := strings.Replace(continued.Token, "carddav", "caldav", 1)
	for _, bad := range []string{from.Token, "not-a-token", continued.Token + "9", calendarToken} {
		_, raw := dav.call(t, "REPORT", b, cardSyncReport(bad, cardSyncProps, ""), nil, 403)
		if !strings.Contains(raw, `<valid-sync-token xmlns="DAV:">`) {
			t.Fatalf("invalid cursor omitted DAV precondition: %s", raw)
		}
	}

	oldCTag := dav.collection(t, b).CTag
	// Seed a collection removal directly in SQLite. Exercise recovery through
	// HTTP when the browser creates a new Address Book at the same URL.
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(), "DELETE FROM address_books WHERE id = ?", destination.ID); err != nil {
		t.Fatal(err)
	}
	dav.call(t, "REPORT", b, cardSyncReport(continued.Token, cardSyncProps, ""), nil, 404)
	again := createAddressBookFor(t, f, f.AliceCookie, "Destination")
	if again.Slug != destination.Slug || again.ID == destination.ID {
		t.Fatalf("expected new collection at original URL: %+v", again)
	}
	_, invalid := dav.call(t, "REPORT", b, cardSyncReport(continued.Token, cardSyncProps, ""), nil, 403)
	if !strings.Contains(invalid, "valid-sync-token") || dav.collection(t, b).CTag == oldCTag {
		t.Fatalf("recreated collection did not have separate state: %s", invalid)
	}
	if got := dav.sync(t, b, "", ""); len(got.Responses) != 0 || got.Token == continued.Token {
		t.Fatalf("recreated collection inherited previous changes: %+v", got)
	}
}

func TestCardDAVReportsHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	book := createAddressBookFor(t, f, f.AliceCookie, "Reports")
	cal := createCalendarHTTP(t, f)
	dav := newCardDAVClient(t, f, f.AliceCookie, "")
	collection := dav.contacts + book.Slug + "/"
	adaPath, gracePath, groupPath := collection+"ada.vcf", collection+"grace.vcf", collection+"engineers.vcf"
	dav.put(t, adaPath, appleAda, map[string]string{"If-None-Match": "*"}, 201)
	dav.put(t, gracePath, davx5Grace, map[string]string{"If-None-Match": "*"}, 201)
	dav.put(t, groupPath, appleEngineers, map[string]string{"If-None-Match": "*"}, 201)

	// Thunderbird and DAVx⁵ fetch changed cards with a multiget.
	_, raw := dav.call(t, "REPORT", collection, `<C:addressbook-multiget`+cardFixtureNS+`>`+cardDataProps+
		`<D:href>`+adaPath+`</D:href><D:href>`+f.TI.URL+gracePath+`</D:href><D:href>`+collection+`missing.vcf</D:href>`+
		`<D:href>`+dav.home+cal.Slug+`/event.ics</D:href></C:addressbook-multiget>`, map[string]string{"Depth": "1"}, 207)
	got := readCardMultistatus(t, raw)
	if len(got.Responses) != 4 || got.Responses[0].props(t).Card != appleAda || got.Responses[1].props(t).Card != davx5Grace ||
		got.Responses[2].Status != "HTTP/1.1 404 Not Found" || got.Responses[3].Status != "HTTP/1.1 404 Not Found" {
		t.Fatalf("unexpected multiget: %s", raw)
	}
	_, raw = dav.call(t, "REPORT", collection, `<C:addressbook-multiget`+cardFixtureNS+`><D:prop><C:address-data content-type="text/vcard" version="3.0"><C:prop name="FN"/></C:address-data></D:prop>`+
		`<D:href>`+adaPath+`</D:href></C:addressbook-multiget>`, nil, 207)
	if readCardMultistatus(t, raw).Responses[0].props(t).Card != appleAda {
		t.Fatalf("a property subset should return the stored card: %s", raw)
	}
	_, raw = dav.call(t, "REPORT", collection, `<C:addressbook-multiget`+cardFixtureNS+`><D:prop><C:address-data content-type="application/vcard+json"/></D:prop>`+
		`<D:href>`+adaPath+`</D:href></C:addressbook-multiget>`, nil, 403)
	if !strings.Contains(raw, "supported-address-data") {
		t.Fatalf("unsupported address data type: %s", raw)
	}

	prop := func(name, inner string) string {
		return `<C:prop-filter name="` + name + `">` + inner + `</C:prop-filter>`
	}
	filter := func(test string, props ...string) string {
		return `<C:filter test="` + test + `">` + strings.Join(props, "") + `</C:filter>`
	}
	for _, tc := range []struct {
		name, filter string
		want         []string
	}{
		{"name contains", filter("anyof", prop("FN", `<C:text-match collation="i;unicode-casemap" match-type="contains">LOVELACE</C:text-match>`)), []string{adaPath}},
		{"email ends with", filter("anyof", prop("EMAIL", `<C:text-match match-type="ends-with">navy.test</C:text-match>`)), []string{gracePath}},
		{"either name", filter("anyof", prop("FN", `<C:text-match match-type="starts-with">ada</C:text-match>`), prop("FN", `<C:text-match>grace</C:text-match>`)), []string{adaPath, gracePath}},
		{"both names", filter("allof", prop("FN", `<C:text-match>ada</C:text-match>`), prop("FN", `<C:text-match>grace</C:text-match>`)), nil},
		{"uid equals", filter("anyof", prop("UID", `<C:text-match collation="i;octet" match-type="equals">urn:uuid:2d1f3a4b-5c6d-4e7f-8a9b-0c1d2e3f4a5b</C:text-match>`)), []string{gracePath}},
		{"no phone", filter("anyof", prop("TEL", `<C:is-not-defined/>`)), []string{groupPath}},
		{"email type", filter("anyof", prop("EMAIL", `<C:param-filter name="TYPE"><C:text-match match-type="equals">internet</C:text-match></C:param-filter>`)), []string{adaPath}},
		{"negated", filter("anyof", prop("FN", `<C:text-match negate-condition="yes">a</C:text-match>`)), []string{groupPath}},
		{"everything", `<C:filter/>`, []string{adaPath, groupPath, gracePath}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, raw := dav.query(t, collection, tc.filter, "", 207)
			hrefs := responseHrefs(got)
			if len(hrefs) != len(tc.want) {
				t.Fatalf("query matched %v, want %v: %s", hrefs, tc.want, raw)
			}
			for _, want := range tc.want {
				if !strings.Contains(strings.Join(hrefs, " "), want) {
					t.Fatalf("query matched %v, want %v", hrefs, tc.want)
				}
			}
		})
	}
	limited, raw := dav.query(t, collection, `<C:filter/>`, `<C:limit><C:nresults>1</C:nresults></C:limit>`, 207)
	if len(limited.Responses) != 2 || limited.Responses[1].Href != collection || limited.Responses[1].Status != "HTTP/1.1 507 Insufficient Storage" {
		t.Fatalf("client limit not reported: %s", raw)
	}
	if _, raw = dav.query(t, collection, filter("anyof", prop("FN", `<C:text-match collation="i;klingon">a</C:text-match>`)), "", 403); !strings.Contains(raw, "supported-collation") {
		t.Fatalf("unsupported collation: %s", raw)
	}
	dav.query(t, collection, "", "", 400)
	// A query on one card evaluates only that card.
	_, raw = dav.call(t, "REPORT", gracePath, `<C:addressbook-query`+cardFixtureNS+`>`+cardDataProps+filter("anyof", prop("FN", `<C:text-match>hopper</C:text-match>`))+`</C:addressbook-query>`,
		map[string]string{"Depth": "0"}, 207)
	if one := readCardMultistatus(t, raw); len(one.Responses) != 1 || one.Responses[0].Href != gracePath {
		t.Fatalf("card query: %s", raw)
	}
	dav.call(t, "REPORT", gracePath, `<C:addressbook-multiget`+cardFixtureNS+`>`+cardDataProps+`<D:href>`+gracePath+`</D:href></C:addressbook-multiget>`, nil, 403)
}

func TestCardDAVWriteValidationHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	book := createAddressBookFor(t, f, f.AliceCookie, "Personal")
	other := createAddressBookFor(t, f, f.AliceCookie, "Other")
	dav := newCardDAVClient(t, f, f.AliceCookie, "")
	reader := newCardDAVClient(t, f, f.AliceCookie, "read_only")
	collection := dav.contacts + book.Slug + "/"
	adaPath := collection + "ada.vcf"
	created := dav.put(t, adaPath, appleAda, map[string]string{"If-None-Match": "*"}, 201)
	etag := created.Header.Get("ETag")

	// A read-only App Password can read but never write.
	_, raw := reader.call(t, "PROPFIND", collection, "", map[string]string{"Depth": "0"}, 207)
	if strings.Contains(raw, "write-content") || !strings.Contains(raw, "<read") {
		t.Fatalf("read-only privileges: %s", raw)
	}
	if resp, _ := reader.call(t, http.MethodOptions, adaPath, "", nil, 204); strings.Contains(resp.Header.Get("Allow"), "PUT") {
		t.Fatalf("read-only Allow: %v", resp.Header)
	}
	reader.call(t, http.MethodGet, adaPath, "", nil, 200)
	reader.put(t, collection+"new.vcf", davx5Grace, map[string]string{"If-None-Match": "*"}, 403)
	reader.put(t, adaPath, appleAda, map[string]string{"If-Match": etag}, 403)
	reader.call(t, http.MethodDelete, adaPath, "", map[string]string{"If-Match": etag}, 403)

	conditions := func(raw, want string) {
		t.Helper()
		if !strings.Contains(raw, want) {
			t.Fatalf("missing %s condition: %s", want, raw)
		}
	}
	_, raw = dav.call(t, http.MethodPut, collection+"plain.vcf", appleAda, map[string]string{"Content-Type": "text/plain"}, 403)
	conditions(raw, `<supported-address-data xmlns="urn:ietf:params:xml:ns:carddav">`)
	for name, card := range map[string]string{
		"no UID":       strings.Replace(davx5Grace, "UID:urn:uuid:2d1f3a4b-5c6d-4e7f-8a9b-0c1d2e3f4a5b\n", "", 1),
		"two cards":    davx5Grace + davx5Navy,
		"no FN":        strings.Replace(davx5Grace, "FN:Grace Hopper\n", "", 1),
		"vCard 2.1":    strings.Replace(davx5Grace, "VERSION:4.0", "VERSION:2.1", 1),
		"text outside": "hello\n" + davx5Grace,
		"group name":   strings.Replace(davx5Navy, "FN:Navy", "FN:"+strings.Repeat("n", 129), 1),
	} {
		_, raw := dav.call(t, http.MethodPut, collection+"invalid.vcf", card, map[string]string{"Content-Type": "text/vcard", "If-None-Match": "*"}, 403)
		if !strings.Contains(raw, "valid-address-data") {
			t.Fatalf("%s: %s", name, raw)
		}
	}
	// Group cards share the browser's 1 MiB group cap (enforced by the shared
	// vCard parser) and trimmed names.
	bigNavy := strings.Replace(davx5Navy, "FN:Navy\n", "FN:Navy\nNOTE:"+strings.Repeat(strings.Repeat("n", 72)+"\n ", 15000)+"\n", 1)
	_, raw = dav.call(t, http.MethodPut, collection+"big.vcf", bigNavy, map[string]string{"Content-Type": "text/vcard", "If-None-Match": "*"}, 403)
	conditions(raw, "valid-address-data")
	navyPath := collection + "navy.vcf"
	dav.put(t, navyPath, strings.Replace(davx5Navy, "FN:Navy", "FN:  Navy  ", 1), map[string]string{"If-None-Match": "*"}, 201)
	if groups := bookGroups(t, f, book.ID); len(groups) != 1 || groups[0].Name != "Navy" {
		t.Fatalf("DAV group name was not trimmed: %+v", groups)
	}
	navyGet, _ := dav.call(t, http.MethodGet, navyPath, "", nil, 200)
	if _, raw := dav.call(t, "PROPFIND", collection, "", map[string]string{"Depth": "1"}, 207); !strings.Contains(raw, strings.ReplaceAll(navyGet.Header.Get("ETag"), `"`, "&#34;")) {
		t.Fatalf("group listing ETag differs from GET %s: %s", navyGet.Header.Get("ETag"), raw)
	}
	dav.call(t, http.MethodDelete, navyPath, "", map[string]string{"If-Match": navyGet.Header.Get("ETag")}, 204)
	// One UID per Address Book, kept across replacements.
	_, raw = dav.call(t, http.MethodPut, collection+"copy.vcf", appleAda, map[string]string{"Content-Type": "text/vcard", "If-None-Match": "*"}, 403)
	conditions(raw, `">`+adaPath+"</href></no-uid-conflict>")
	conditions(raw, "no-uid-conflict")
	_, raw = dav.call(t, http.MethodPut, adaPath, davx5Grace, map[string]string{"Content-Type": "text/vcard", "If-Match": etag}, 403)
	conditions(raw, "no-uid-conflict")
	navyAsAda := strings.Replace(davx5Navy, "UID:urn:uuid:9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b", "UID:"+appleAdaUID, 1)
	_, raw = dav.call(t, http.MethodPut, adaPath, navyAsAda, map[string]string{"Content-Type": "text/vcard", "If-Match": etag}, 403)
	conditions(raw, "valid-address-data")
	// Conditional writes and reads.
	dav.put(t, adaPath, appleAda, nil, 428)
	dav.put(t, adaPath, appleAda, map[string]string{"If-None-Match": "*"}, 412)
	dav.call(t, http.MethodDelete, collection+"missing.vcf", "", map[string]string{"If-Match": etag}, 404)
	dav.call(t, http.MethodGet, adaPath, "", map[string]string{"If-None-Match": etag}, 304)
	dav.put(t, adaPath, appleAda, map[string]string{"If": "([" + etag + "])"}, 204)
	if resp, raw := dav.call(t, http.MethodGet, adaPath, "", nil, 200); raw != appleAda || resp.Header.Get("ETag") != etag {
		t.Fatal("an unchanged replacement changed the card version")
	}

	// A moved Contact keeps its DAV member name, so the name must be free.
	dav.put(t, dav.contacts+other.Slug+"/ada.vcf", strings.Replace(appleAda, "6F1A0B2C", "7F1A0B2C", 1), map[string]string{"If-None-Match": "*"}, 201)
	ada := onlyContact(t, f, book.ID, "", "Ada Lovelace")
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+book.ID+"/contacts/bulk", map[string]any{
		"action": "move", "destination_book_id": other.ID, "contacts": []map[string]string{{"id": ada.ID, "if_match": ada.ETag}},
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 409, "duplicate_contact_name")

	// A revoked App Password stops working immediately.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, appPasswordPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	for _, password := range apiclient.Decode[struct{ Items []struct{ ID string } }](t, body).Items {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodDelete, appPasswordPath+"/"+password.ID, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, body, 204, "")
	}
	dav.call(t, http.MethodGet, adaPath, "", nil, 401)
	dav.call(t, http.MethodDelete, adaPath, "", map[string]string{"If-Match": etag}, 401)
}

func TestCardDAVIsolationHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	alice := newCardDAVClient(t, f, f.AliceCookie, "")
	bob := newCardDAVClient(t, f, f.BobCookie, "")
	aliceBook := createAddressBookFor(t, f, f.AliceCookie, "Personal")
	bobBook := createAddressBookFor(t, f, f.BobCookie, "Personal")
	if aliceBook.Slug != bobBook.Slug {
		t.Fatalf("expected matching slugs, got %q and %q", aliceBook.Slug, bobBook.Slug)
	}
	alicePath, bobPath := alice.contacts+aliceBook.Slug+"/", bob.contacts+bobBook.Slug+"/"
	member := alicePath + "private.vcf"
	alice.put(t, member, appleAda, map[string]string{"If-None-Match": "*"}, 201)
	// Bob's collection reaches the same revision, so only the collection
	// identity in the token can tell the two apart.
	bob.put(t, bobPath+"own.vcf", davx5Grace, map[string]string{"If-None-Match": "*"}, 201)
	aliceToken, bobToken := alice.sync(t, alicePath, "", "").Token, bob.sync(t, bobPath, "", "").Token
	if aliceToken == bobToken {
		t.Fatalf("two Workspaces share a sync token: %s", aliceToken)
	}

	// Another user's principal, home, collection and cards are invisible.
	for _, path := range []string{strings.TrimSuffix(alice.contacts, "contacts/"), alice.contacts, alicePath, member} {
		bob.call(t, "PROPFIND", path, "", map[string]string{"Depth": "0"}, 404)
	}
	bob.call(t, http.MethodGet, member, "", nil, 404)
	bob.put(t, member, davx5Grace, map[string]string{"If-Match": "*"}, 404)
	bob.call(t, http.MethodDelete, member, "", map[string]string{"If-Match": "*"}, 404)
	bob.call(t, "REPORT", alicePath, cardSyncReport("", cardSyncProps, ""), nil, 404)
	bob.call(t, "REPORT", alicePath, cardSyncReport(aliceToken, cardSyncProps, ""), nil, 404)
	bob.query(t, alicePath, `<C:filter/>`, "", 404)
	// Bob's home lists itself, the Address Book his Workspace started with and the one he made.
	if _, raw := bob.call(t, "PROPFIND", bob.contacts, "", map[string]string{"Depth": "1"}, 207); strings.Contains(raw, aliceBook.ID) ||
		len(readCardMultistatus(t, raw).Responses) != 3 {
		t.Fatalf("Bob's home listed another Workspace's Address Book: %s", raw)
	}

	// A multiget in Bob's collection naming Alice's card reveals nothing.
	_, raw := bob.call(t, "REPORT", bobPath, `<C:addressbook-multiget`+cardFixtureNS+`>`+cardDataProps+
		`<D:href>`+member+`</D:href></C:addressbook-multiget>`, map[string]string{"Depth": "1"}, 207)
	got := readCardMultistatus(t, raw)
	if len(got.Responses) != 1 || got.Responses[0].Status != "HTTP/1.1 404 Not Found" || strings.Contains(raw, "BEGIN:VCARD") {
		t.Fatalf("multiget leaked another Workspace's card: %s", raw)
	}
	if found, raw := bob.query(t, bobPath, `<C:filter/>`, "", 207); len(found.Responses) != 1 || strings.Contains(raw, "Lovelace") {
		t.Fatalf("query leaked another Workspace's card: %s", raw)
	}
	// Alice's token never continues a sync of Bob's same-slug collection.
	_, raw = bob.call(t, "REPORT", bobPath, cardSyncReport(aliceToken, cardSyncProps, ""), nil, 403)
	if !strings.Contains(raw, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("foreign sync token was not rejected as invalid: %s", raw)
	}
	// A conditional write in Bob's book cannot test Alice's state.
	bob.put(t, bobPath+"probe.vcf", davx5Navy, map[string]string{"If": "<" + member + "> ([\"x\"])"}, 412)
	if changes := bob.sync(t, bobPath, bobToken, ""); len(changes.Responses) != 0 {
		t.Fatalf("Alice's write appeared in Bob's changes: %+v", changes)
	}

	// A DAV Bearer token is scoped to its own Workspace too.
	status, token := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "dav"))
	if status != 200 || token.Access == "" {
		t.Fatalf("could not issue a DAV token: %d", status)
	}
	resp, body := davRequest(t, f.TI, http.MethodGet, member, "", "", "", apiclient.BearerHeader(token.Access))
	assertDAVStatus(t, resp, body, 404)
	resp, body = davRequest(t, f.TI, "PROPFIND", bobPath, "", "", "", map[string]string{"Authorization": "Bearer " + token.Access, "Depth": "0"})
	assertDAVStatus(t, resp, body, 207)
	resp, body = davRequest(t, f.TI, http.MethodPut, bobPath+"bearer.vcf", davx5Navy, "", "", map[string]string{
		"Authorization": "Bearer " + token.Access, "Content-Type": "text/vcard", "If-None-Match": "*",
	})
	assertDAVStatus(t, resp, body, 201)
}
// TestCardDAViOS2721GroupFixturesHTTP verifies Outpost's CardDAV person-card
// UIDs, Apple-style group member references, opaque non-UUID round-trips, and
// vCard 4.0 KIND:group RFC 6350 compliance against the checked-in iOS 27.2.1
// synthetic fixtures from #682.
func TestCardDAViOS2721GroupFixturesHTTP(t *testing.T) {
	t.Parallel()
	readFixture := func(name string) string {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join("testdata", name))
		if err != nil {
			t.Fatalf("read fixture %s: %v", name, err)
		}
		return string(raw)
	}

	personUpper := readFixture("ios_person_bare_upper.vcf")
	personNonUUID := readFixture("ios_person_non_uuid.vcf")
	personLegacyURN := readFixture("ios_person_urn_uuid_legacy.vcf")
	groupMatching := readFixture("ios_group_put_matching.vcf")
	groupNewEmpty := readFixture("ios_group_put_new_empty.vcf")

	f := newSingleUserDAVFixture(t)
	book := createAddressBookFor(t, f, f.AliceCookie, "iPhone 27")
	dav := newCardDAVClient(t, f, f.AliceCookie, "")
	collection := dav.contacts + book.Slug + "/"
	headers := apiclient.SameOriginHeaders(f.TI)

	// 1. Browser-created Contact serves bare UID:<uuid> over CardDAV (no urn:uuid:).
	localID, _ := groupContact(t, f, addressBooksPath+"/"+book.ID, "Local")
	localUUID := strings.TrimPrefix(localID, "cnt_")
	_, localBody := dav.call(t, http.MethodGet, collection+localID+".vcf", "", nil, 200)
	if !strings.Contains(localBody, "\r\nUID:"+localUUID+"\r\n") || strings.Contains(localBody, "UID:urn:uuid:") {
		t.Fatalf("browser-created Contact should serve bare UID:%s over CardDAV:\n%s", localUUID, localBody)
	}

	// 2. PUT the three checked-in iOS person fixtures and verify lossless storage.
	for name, body := range map[string]string{
		"alice-upper.vcf": personUpper,
		"cara-opaque.vcf": personNonUUID,
		"bob-legacy.vcf":  personLegacyURN,
	} {
		dav.put(t, collection+name, body, map[string]string{"If-None-Match": "*"}, 201)
		if _, got := dav.call(t, http.MethodGet, collection+name, "", nil, 200); got != body {
			t.Fatalf("fixture %s was not stored losslessly:\n got %q\nwant %q", name, got, body)
		}
	}

	// 3. PUT ios_group_put_matching.vcf -> browser resolves Alice Example (uppercase bare UID).
	dav.put(t, collection+"matching-group.vcf", groupMatching, map[string]string{"If-None-Match": "*"}, 201)
	groups := bookGroups(t, f, book.ID)
	if len(groups) != 1 || groups[0].Name != "Synthetic Group" {
		t.Fatalf("unexpected groups after iOS PUT: %+v", groups)
	}
	alice := onlyContact(t, f, book.ID, "?group_id="+groups[0].ID, "Alice Example")

	// Find Cara (imp-person-1) and Bob (urn:uuid:019a...) IDs via the Contacts list.
	resp, js := apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath+"/"+book.ID+"/contacts", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, js, 200, "")
	var caraID, bobID string
	for _, c := range apiclient.Decode[struct {
		Items []struct {
			ID          string
			DisplayName string `json:"display_name"`
		}
	}](t, js).Items {
		switch c.DisplayName {
		case "Cara Import":
			caraID = c.ID
		case "Bob Legacy":
			bobID = c.ID
		}
	}
	if caraID == "" || bobID == "" {
		t.Fatalf("missing Cara or Bob from book listing: %s", js)
	}

	// 4. Create an Apple-style group in Outpost and add all 4 contacts (bare local,
	// uppercase iOS UUID, non-UUID opaque imp-person-1, and legacy urn:uuid: UUID).
	resp, js = apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+book.ID+"/groups",
		map[string]string{"name": "Outpost List"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, js, 201, "")
	outpostGroup := apiclient.Decode[groupDocument](t, js)
	headers["If-Match"] = outpostGroup.ETag
	resp, js = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactGroupsPath+"/"+outpostGroup.ID,
		map[string][]string{"add_contact_ids": {localID, alice.ID, caraID, bobID}}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, js, 200, "")
	_, servedGroup := dav.call(t, http.MethodGet, collection+outpostGroup.ID+".vcf", "", nil, 200)
	for _, want := range []string{
		"X-ADDRESSBOOKSERVER-KIND:group\r\n",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + localUUID + "\r\n",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:A1B2C3D4-E5F6-4789-ABCD-0123456789AB\r\n",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:imp-person-1\r\n",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:019a0000-0000-7000-8000-000000000001\r\n",
	} {
		if !strings.Contains(servedGroup, want) {
			t.Fatalf("CardDAV Apple group missing %q:\n%s", want, servedGroup)
		}
	}
	if strings.Contains(servedGroup, "urn:uuid:urn:uuid:") {
		t.Fatalf("CardDAV Apple group doubled urn:uuid::\n%s", servedGroup)
	}

	// 5. PUT ios_group_put_new_empty.vcf, then PUT it again adding urn:uuid:imp-person-1
	// (how iOS 27.2.1 references an opaque non-UUID card), verify membership & removal round-trip.
	emptyPath := collection + "E2E67414-60F7-43D7-B182-109A82E35A4A.vcf"
	createdEmpty := dav.put(t, emptyPath, groupNewEmpty, map[string]string{"If-None-Match": "*"}, 201)
	withOpaque := strings.Replace(groupNewEmpty, "END:VCARD\r\n", "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:imp-person-1\r\nEND:VCARD\r\n", 1)
	dav.put(t, emptyPath, withOpaque, map[string]string{"If-Match": createdEmpty.Header.Get("ETag")}, 204)
	var synthList groupDocument
	for _, g := range bookGroups(t, f, book.ID) {
		if g.Name == "Synthetic List" {
			synthList = g
		}
	}
	if synthList.ID == "" {
		t.Fatal("Synthetic List group missing after iOS PUT")
	}
	onlyContact(t, f, book.ID, "?group_id="+synthList.ID, "Cara Import")
	// Removing Cara via browser PATCH removes X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:imp-person-1 cleanly.
	headers["If-Match"] = synthList.ETag
	resp, js = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactGroupsPath+"/"+synthList.ID,
		map[string][]string{"remove_contact_ids": {caraID}}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, js, 200, "")
	if _, afterRemove := dav.call(t, http.MethodGet, emptyPath, "", nil, 200); strings.Contains(afterRemove, "imp-person-1") {
		t.Fatalf("opaque member remained after browser remove:\n%s", afterRemove)
	}

	// 6. vCard 4.0 KIND:group stays RFC 6350 compliant when adding uppercase Apple UUID & local bare UUID.
	kindPath := collection + "rfc6350-team.vcf"
	const kindEmpty = "BEGIN:VCARD\r\nVERSION:4.0\r\nKIND:group\r\nUID:urn:uuid:9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b\r\nFN:RFC Team\r\nEND:VCARD\r\n"
	dav.put(t, kindPath, kindEmpty, map[string]string{"If-None-Match": "*"}, 201)
	var rfcTeam groupDocument
	for _, g := range bookGroups(t, f, book.ID) {
		if g.Name == "RFC Team" {
			rfcTeam = g
		}
	}
	headers["If-Match"] = rfcTeam.ETag
	resp, js = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactGroupsPath+"/"+rfcTeam.ID,
		map[string][]string{"add_contact_ids": {alice.ID, localID}}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, js, 200, "")
	_, servedKind := dav.call(t, http.MethodGet, kindPath, "", nil, 200)
	for _, want := range []string{
		"KIND:group\r\n",
		"MEMBER:urn:uuid:a1b2c3d4-e5f6-4789-abcd-0123456789ab\r\n",
		"MEMBER:urn:uuid:" + localUUID + "\r\n",
	} {
		if !strings.Contains(servedKind, want) {
			t.Fatalf("vCard 4.0 KIND:group missing %q:\n%s", want, servedKind)
		}
	}
	if strings.Contains(servedKind, "X-ADDRESSBOOKSERVER") {
		t.Fatalf("vCard 4.0 KIND:group emitted Apple extension for UUID members:\n%s", servedKind)
	}

	// 7. A legacy row kept back during collision-safe migration (contacts.uid =
	// "urn:uuid:imp-person-1" alongside bare "imp-person-1") can still be
	// updated via CardDAV PUT without 403 no-uid-conflict, while changing its
	// UID to another value is still rejected.
	keptBackID := id.MustNew(id.PrefixContact)
	keptBackCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:urn:uuid:imp-person-1\r\nFN:Cara Duplicate\r\nN:Duplicate;Cara;;;\r\nEND:VCARD\r\n"
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid, dav_name) VALUES (?, ?, ?, 'Cara', 'Duplicate', '', ?, 'urn:uuid:imp-person-1', 'kept-back.vcf')`,
		keptBackID, f.Alice.WorkspaceID, book.ID, keptBackCard); err != nil {
		t.Fatal(err)
	}
	keptBackPath := collection + "kept-back.vcf"
	getResp, _ := dav.call(t, http.MethodGet, keptBackPath, "", nil, 200)
	editedKeptBack := strings.Replace(keptBackCard, "FN:Cara Duplicate", "FN:Cara Duplicate Edited", 1)
	putResp := dav.put(t, keptBackPath, editedKeptBack, map[string]string{"If-Match": getResp.Header.Get("ETag")}, 204)
	if _, body := dav.call(t, http.MethodGet, keptBackPath, "", nil, 200); body != editedKeptBack {
		t.Fatalf("kept-back colliding card was not updated via CardDAV PUT:\n%q", body)
	}
	changedUID := strings.Replace(editedKeptBack, "UID:urn:uuid:imp-person-1", "UID:completely-different", 1)
	dav.put(t, keptBackPath, changedUID, map[string]string{"If-Match": putResp.Header.Get("ETag")}, 403)
}

func TestCardDAVLocalAddressBookBundleTrashAndRestore(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	book := createAddressBookFor(t, f, f.AliceCookie, "DAV Bundle")
	dav := newCardDAVClient(t, f, f.AliceCookie, "")
	collection := dav.contacts + book.Slug + "/"

	// Upload two contacts and one group via CardDAV.
	adaPath := collection + "ada.vcf"
	gracePath := collection + "grace.vcf"
	groupPath := collection + "team.vcf"
	dav.put(t, adaPath, appleAda, map[string]string{"If-None-Match": "*"}, 201)
	gracePut := dav.put(t, gracePath, davx5Grace, map[string]string{"If-None-Match": "*"}, 201)
	dav.put(t, groupPath, appleEngineers, map[string]string{"If-None-Match": "*"}, 201)

	// Capture initial CardDAV sync token and CTag BEFORE delete/restore.
	beforeSync := dav.sync(t, collection, "", "")
	beforeCTag := dav.collection(t, collection).CTag

	// Delete Grace individually via CardDAV DELETE -> moves Grace to Trash.
	dav.call(t, http.MethodDelete, gracePath, "", map[string]string{"If-Match": gracePut.Header.Get("ETag")}, 204)

	// Move the entire local Address Book to Trash via HTTP API.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodDelete, addressBooksPath+"/"+book.ID, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")

	// CardDAV collection and cards are gone (404) while trashed.
	dav.call(t, http.MethodGet, adaPath, "", nil, 404)
	dav.call(t, http.MethodGet, groupPath, "", nil, 404)

	// Individually CardDAV-deleted Grace stays independent in Trash; DAV Bundle is in address-books trash.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/contacts/trash", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	indTrash := apiclient.Decode[struct {
		Items []struct {
			DisplayName     string `json:"display_name"`
			AddressBookName string `json:"address_book_name"`
		}
	}](t, body)
	if len(indTrash.Items) != 1 || indTrash.Items[0].DisplayName != "Grace Hopper" || indTrash.Items[0].AddressBookName != "DAV Bundle" {
		t.Fatalf("unexpected independent trash after book delete: %s", body)
	}

	// Restore the Address Book bundle atomically -> CardDAV collection, Ada, and Team group return cleanly.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/contacts/trash/address-books/"+book.ID+"/restore", nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	restored := apiclient.Decode[struct {
		AddressBook struct {
			ID         string `json:"id"`
			Slug       string `json:"slug"`
			DAVExposed bool   `json:"dav_exposed"`
		} `json:"address_book"`
		RestoredContacts int `json:"restored_contacts"`
		RestoredGroups   int `json:"restored_groups"`
	}](t, body)
	if restored.AddressBook.ID == book.ID || restored.AddressBook.Slug != book.Slug || !restored.AddressBook.DAVExposed || restored.RestoredContacts != 1 || restored.RestoredGroups != 1 {
		t.Fatalf("unexpected restore response: %s", body)
	}

	// Add a new contact after restore so dav_revision advances past the pre-delete token revision.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+restored.AddressBook.ID+"/contacts", map[string]string{
		"first_name": "Linus",
		"last_name":  "New",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")

	// Pre-delete CardDAV sync token MUST be rejected with 403 valid-sync-token and CTag must differ.
	_, invalidRaw := dav.call(t, "REPORT", collection, cardSyncReport(beforeSync.Token, cardSyncProps, ""), nil, 403)
	if !strings.Contains(invalidRaw, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("expected valid-sync-token error for pre-delete token, got: %s", invalidRaw)
	}
	if afterCTag := dav.collection(t, collection).CTag; afterCTag == beforeCTag {
		t.Fatalf("expected CTag to change after delete+restore, still %q", afterCTag)
	}

	// Fresh sync returns Ada, Engineers group, and the new contact, and omits deleted Grace.
	afterSync := dav.sync(t, collection, "", "")
	if len(afterSync.Responses) != 3 {
		t.Fatalf("expected 3 items in fresh CardDAV sync after restore, got %+v", afterSync.Responses)
	}
	for _, r := range afterSync.Responses {
		if r.Href == gracePath {
			t.Fatalf("deleted Grace unexpectedly reappeared in CardDAV sync: %+v", afterSync.Responses)
		}
	}

	// Restored Ada and Team group (including Ada's member UID!) are readable over CardDAV at their original paths; Grace remains gone.
	_, gotAda := dav.call(t, http.MethodGet, adaPath, "", nil, 200)
	if !strings.Contains(gotAda, "Ada Lovelace") {
		t.Fatalf("restored Ada missing from CardDAV: %s", gotAda)
	}
	_, gotGroup := dav.call(t, http.MethodGet, groupPath, "", nil, 200)
	if !strings.Contains(gotGroup, "Engineers") || !strings.Contains(gotGroup, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:6F1A0B2C-3D4E-4F50-8A6B-7C8D9E0F1A2B") {
		t.Fatalf("restored group missing name or member UID in CardDAV:\n%s", gotGroup)
	}
	dav.call(t, http.MethodGet, gracePath, "", nil, 404)
}

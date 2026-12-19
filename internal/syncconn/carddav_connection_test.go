package syncconn_test

import (
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const (
	adaUID     = "6f1f4a32-0000-4000-8000-00000000000a"
	bobUID     = "6f1f4a32-0000-4000-8000-00000000000b"
	carolUID   = "6f1f4a32-0000-4000-8000-00000000000c"
	daveUID    = "6f1f4a32-0000-4000-8000-00000000000d"
	climberUID = "6f1f4a32-0000-4000-8000-0000000000aa"
	eveUID     = "6f1f4a32-0000-4000-8000-00000000000e"
	hikersUID  = "6f1f4a32-0000-4000-8000-0000000000bb"
	// otherHikersUID is a second group card that reuses the name Hikers.
	otherHikersUID = "6f1f4a32-0000-4000-8000-0000000000cc"
)

// appleGroup is a group card in the vCard 3 form Apple Contacts writes.
func appleGroup(uid, name string, members ...string) string {
	var lines strings.Builder
	for _, member := range members {
		lines.WriteString("X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + member + "\r\n")
	}
	return "BEGIN:VCARD\r\nVERSION:3.0\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nUID:" + uid + "\r\nFN:" + name +
		"\r\nN:" + name + ";;;;\r\n" + lines.String() + "END:VCARD\r\n"
}

type davDiscovery struct {
	Calendars    []httpapi.DiscoveredCalendar
	AddressBooks []httpapi.DiscoveredAddressBook `json:"address_books"`
}

func (f davConnectFixture) discoverAll(t *testing.T, account map[string]any) davDiscovery {
	t.Helper()
	resp, body := f.post(t, connectionsPath+"/caldav/discover", account)
	apiclient.AssertStatus(t, resp, body, 200, "")
	return apiclient.Decode[davDiscovery](t, body)
}

func (f davConnectFixture) connectAll(t *testing.T, account map[string]any, found davDiscovery) string {
	t.Helper()
	request := map[string]any{"calendars": found.Calendars, "address_books": found.AddressBooks}
	for key, value := range account {
		request[key] = value
	}
	resp, body := f.post(t, connectionsPath+"/caldav", request)
	return jobOf(t, resp, body)
}

func (f davConnectFixture) bookHref(slug string) string {
	return feedAddress(f.server, davProviderHost) + davProviderBooks + slug + "/"
}

type listedAddressBook struct {
	ID               string
	Name             string
	Slug             string
	Color            string
	Writable         bool
	SyncConnectionID string `json:"sync_connection_id"`
	DAVExposed       bool   `json:"dav_exposed"`
	PhotosWritable   bool   `json:"photos_writable"`
}

func listAddressBooks(t *testing.T, f davConnectFixture) map[string]listedAddressBook {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, addressBooksPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	books := map[string]listedAddressBook{}
	for _, book := range apiclient.Decode[struct{ Items []listedAddressBook }](t, body).Items {
		books[book.ID] = book
	}
	return books
}

// contactsByName lists a book's Contacts keyed by display name.
func contactsByName(t *testing.T, f davConnectFixture, bookID string) map[string]bookContact {
	t.Helper()
	byName := map[string]bookContact{}
	for _, contact := range bookContacts(t, f.syncFixture, bookID, "") {
		byName[contact.DisplayName] = contact
	}
	return byName
}

type contactMemberships struct {
	Items            []struct{ ID, Name string }
	InlineCategories []string `json:"inline_categories"`
}

func memberships(t *testing.T, f davConnectFixture, contactID string) contactMemberships {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, contactsPath+"/"+contactID+"/groups", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	return apiclient.Decode[contactMemberships](t, body)
}

func (f davConnectFixture) disconnectAll(t *testing.T, connectionID string, events, people int, keep bool) {
	t.Helper()
	resp, body := f.post(t, connectionsPath+"/"+connectionID+"/disconnect",
		map[string]any{"expected_events": events, "expected_contacts": people, "keep_copies": keep})
	apiclient.AssertStatus(t, resp, body, 204, "")
}

func searchIDs(t *testing.T, f davConnectFixture, term string) []string {
	t.Helper()
	var found []string
	for _, hit := range searchContactsHTTP(t, f.syncFixture, url.Values{"q": {term}}).Items {
		found = append(found, hit.ID)
	}
	return found
}

func TestCardDAVConnectionLifecycleHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVConnectFixture(t)
	f.provider.addCollection("home", "Home", "#AA3300")
	f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden day", "20270314"))
	f.provider.addBook("people", "People")
	f.provider.addBook("coworkers", "Coworkers")
	// This account may only read its Address Books.
	f.provider.setReadOnly("people")
	f.provider.setReadOnly("coworkers")
	f.provider.put("people", "ada.vcf", providerCard(adaUID, "Ada", "CATEGORIES:Friends,Chess\r\n", "X-PROVIDER-NOTE:keep me\r\n"))
	f.provider.put("people", "bob.vcf", providerCard(bobUID, "Bob"))
	f.provider.put("people", "climbers.vcf", providerGroup(climberUID, "Climbers", adaUID))
	f.provider.put("coworkers", "dave.vcf", providerCard(daveUID, "Dave"))

	// One connection test lists both pillars, and the wizard picks from each.
	found := f.discoverAll(t, f.account(davProviderPassword))
	if len(found.Calendars) != 1 || len(found.AddressBooks) != 2 || found.AddressBooks[0].Name != "Coworkers" ||
		found.AddressBooks[1].Name != "People" || found.AddressBooks[1].Href != f.bookHref("people") {
		t.Fatalf("discovery should list the Calendar and both Address Books: %+v", found)
	}
	found.AddressBooks = found.AddressBooks[1:]
	awaitSyncJob(t, f.syncFixture, f.connectAll(t, f.account(davProviderPassword), found), "succeeded")

	connection := f.connection(t)
	if connection.State != "ready" || len(connection.Collections) != 3 {
		t.Fatalf("unexpected connection: %+v", connection)
	}
	people, coworkers := f.collection(t, "People"), f.collection(t, "Coworkers")
	if people.Pillar != "contacts" || !people.Followed || people.AddressBookID == "" || people.CalendarID != "" ||
		coworkers.Followed || f.collection(t, "Home").Pillar != "calendar" || !f.collection(t, "Home").Followed {
		t.Fatalf("only the selected Address Book and Calendar should be followed: %+v", connection.Collections)
	}
	if len(subscriptionEvents(t, f.syncFixture)) != 1 {
		t.Fatal("the Calendar was not mirrored alongside the Address Book")
	}
	// An Address Book the provider will not let this account change stays a
	// read-only copy; the writable Calendar syncs both ways.
	if people.Writable || people.RemoteWritable || !f.collection(t, "Home").Writable {
		t.Fatalf("only the Calendar should upload local changes: %+v", connection.Collections)
	}
	bookID := people.AddressBookID
	if book := listAddressBooks(t, f)[bookID]; book.Name != "People" || book.Writable || book.SyncConnectionID != connection.ID {
		t.Fatalf("the mirror Address Book should be read-only and linked: %+v", book)
	}

	// Cards keep their custom properties, inline categories and group cards.
	listed := contactsByName(t, f, bookID)
	ada, bob := listed["Ada"], listed["Bob"]
	if len(listed) != 2 || ada.ID == "" || bob.ID == "" {
		t.Fatalf("expected Ada and Bob: %+v", listed)
	}
	if card, _ := rawContactVCard(t, f.syncFixture, ada.ID); !strings.Contains(card, "X-PROVIDER-NOTE:keep me") ||
		!strings.Contains(card, "CATEGORIES:Friends,Chess") {
		t.Fatalf("the mirrored card lost provider fields: %q", card)
	}
	groups := bookGroups(t, f.syncFixture, bookID)
	if len(groups) != 1 || groups[0].Name != "Climbers" {
		t.Fatalf("the group card was not imported: %+v", groups)
	}
	climbers := groups[0].ID
	got := memberships(t, f, ada.ID)
	if len(got.Items) != 1 || got.Items[0].ID != climbers || !slices.Equal(got.InlineCategories, []string{"Friends", "Chess"}) {
		t.Fatalf("Ada should be a Climber with two inline categories: %+v", got)
	}
	if ids := searchIDs(t, f, "ada"); !slices.Equal(ids, []string{ada.ID}) {
		t.Fatalf("search did not find the imported Contact: %v", ids)
	}

	// The mirror is read-only through every Contact writer.
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = ada.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, contactsPath+"/"+ada.ID, map[string]string{"first_name": "Local"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, contactsPath+"/"+ada.ID, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
	resp, body = f.post(t, addressBooksPath+"/"+bookID+"/contacts", map[string]string{"first_name": "New"})
	apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
	resp, body = f.post(t, addressBooksPath+"/"+bookID+"/groups", map[string]any{"name": "Locals"})
	apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
	resp, body = f.post(t, addressBooksPath+"/"+bookID+"/contacts/bulk", contactBatch{Action: "delete", Contacts: []selectedContact{{ada.ID, ada.ETag}}})
	apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
	mine := createAddressBookFor(t, f.syncFixture, f.AliceCookie, "Mine")
	resp, body = f.post(t, addressBooksPath+"/"+mine.ID+"/contacts/bulk", contactBatch{
		Action: "move", DestinationBookID: bookID, Contacts: []selectedContact{selectContact(t, f.syncFixture, addressBooksPath+"/"+mine.ID, "Zed")},
	})
	apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")

	// Copying makes a writable Contact with its own identity.
	resp, body = f.post(t, addressBooksPath+"/"+bookID+"/contacts/bulk", contactBatch{
		Action: "copy", DestinationBookID: mine.ID, Contacts: []selectedContact{{ada.ID, ada.ETag}},
	})
	apiclient.AssertStatus(t, resp, body, 200, "")
	copied := contactsByName(t, f, mine.ID)["Ada"]
	if copied.ID == "" || copied.ID == ada.ID {
		t.Fatalf("copy did not create a new Contact: %+v", copied)
	}
	if card, _ := rawContactVCard(t, f.syncFixture, copied.ID); !strings.Contains(card, "X-PROVIDER-NOTE:keep me") || strings.Contains(card, adaUID) {
		t.Fatalf("the copy should keep provider fields and take a new UID: %q", card)
	}
	headers["If-Match"] = copied.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactsPath+"/"+copied.ID, map[string]string{"first_name": "Ada", "last_name": "Copy"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if ids := searchIDs(t, f, "ada"); len(ids) != 2 || !slices.Contains(ids, copied.ID) {
		t.Fatalf("search should find the source and the copy: %v", ids)
	}

	// Incremental sync: change, add, remove, and new group membership.
	f.provider.put("people", "ada.vcf", providerCard(adaUID, "Ada Lovelace", "CATEGORIES:Friends\r\n", "X-PROVIDER-NOTE:keep me\r\n"))
	f.provider.put("people", "carol.vcf", providerCard(carolUID, "Carol"))
	f.provider.remove("people", "bob.vcf")
	f.provider.put("people", "climbers.vcf", providerGroup(climberUID, "Climbers", adaUID, carolUID))
	f.syncNow(t, "succeeded")
	listed = contactsByName(t, f, bookID)
	if listed["Ada Lovelace"].ID != ada.ID || listed["Carol"].ID == "" || listed["Bob"].ID != "" || len(listed) != 2 {
		t.Fatalf("incremental sync did not mirror the changes: %+v", listed)
	}
	carol := listed["Carol"]
	if got := memberships(t, f, carol.ID); len(got.Items) != 1 || got.Items[0].ID != climbers {
		t.Fatalf("Carol should have joined the imported group: %+v", got)
	}
	if got := memberships(t, f, ada.ID); !slices.Equal(got.InlineCategories, []string{"Friends"}) {
		t.Fatalf("inline categories did not follow the provider: %+v", got)
	}
	if ids := searchIDs(t, f, "bob"); len(ids) != 0 {
		t.Fatalf("a removed Contact is still searchable: %v", ids)
	}
	if ids := searchIDs(t, f, "lovelace"); !slices.Equal(ids, []string{ada.ID}) {
		t.Fatalf("search did not follow the changed card: %v", ids)
	}

	// Cursor expiry reconciles by UID and keeps identities and versions.
	before := contactsByName(t, f, bookID)
	f.provider.expireTokens()
	f.syncNow(t, "succeeded")
	for name, contact := range contactsByName(t, f, bookID) {
		if before[name] != contact {
			t.Fatalf("cursor expiry changed %s: %+v -> %+v", name, before[name], contact)
		}
	}

	// A followed Address Book that vanishes keeps its cached Contacts.
	resp, body = f.post(t, syncCollectionsPath+"/"+coworkers.ID+"/follow", nil)
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")
	coworkers = f.collection(t, "Coworkers")
	dave := contactsByName(t, f, coworkers.AddressBookID)["Dave"]
	if dave.ID == "" {
		t.Fatal("following Coworkers did not mirror its Contacts")
	}
	f.provider.removeCollection("coworkers")
	f.syncNow(t, "succeeded")
	if coworkers = f.collection(t, "Coworkers"); coworkers.Available || !coworkers.Followed ||
		contactsByName(t, f, coworkers.AddressBookID)["Dave"].ID != dave.ID {
		t.Fatalf("an unavailable Address Book must keep its cached Contacts: %+v", coworkers)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, syncCollectionsPath+"/"+coworkers.ID+"/unfollow", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := apiclient.Decode[struct{ Contacts int }](t, body).Contacts; got != 1 {
		t.Fatalf("cleanup preview counted %d contacts", got)
	}
	resp, body = f.post(t, syncCollectionsPath+"/"+coworkers.ID+"/unfollow", map[string]any{"expected_events": 0, "expected_contacts": 0})
	apiclient.AssertStatus(t, resp, body, 409, "disconnect_count_changed")
	resp, body = f.post(t, syncCollectionsPath+"/"+coworkers.ID+"/unfollow", map[string]any{"expected_events": 0, "expected_contacts": 1})
	apiclient.AssertStatus(t, resp, body, 204, "")
	if _, ok := listAddressBooks(t, f)[coworkers.AddressBookID]; ok || len(f.connection(t).Collections) != 2 || len(searchIDs(t, f, "dave")) != 0 {
		t.Fatal("cleanup did not remove the unavailable Address Book")
	}

	// An unexpectedly empty Address Book keeps its Contacts until confirmed.
	for _, member := range []string{"ada.vcf", "carol.vcf", "climbers.vcf"} {
		f.provider.remove("people", member)
	}
	f.syncNow(t, "succeeded")
	if guarded := f.collection(t, "People"); guarded.State != "empty_guard" || len(contactsByName(t, f, bookID)) != 2 {
		t.Fatalf("empty response removed Contacts: %+v", guarded)
	}
	if connection = f.connection(t); !strings.Contains(connection.Detail, "1 Address Book need") {
		t.Fatalf("the connection should name the guarded Address Book: %q", connection.Detail)
	}
	f.provider.put("people", "ada.vcf", providerCard(adaUID, "Ada Lovelace", "X-PROVIDER-NOTE:keep me\r\n"))
	f.syncNow(t, "succeeded")
	if state := f.collection(t, "People").State; state != "" || len(contactsByName(t, f, bookID)) != 1 || len(bookGroups(t, f.syncFixture, bookID)) != 0 {
		t.Fatalf("guard did not clear once the Address Book had cards again: %q", state)
	}

	// Reconnecting after a password change keeps every identity.
	f.provider.setPassword("rotated password")
	f.syncNow(t, "failed")
	if connection = f.connection(t); connection.State != "reauthorization_required" || contactsByName(t, f, bookID)["Ada Lovelace"].ID != ada.ID {
		t.Fatalf("a credential failure should keep cached Contacts: %+v", connection)
	}
	resp, body = f.post(t, connectionsPath+"/"+connection.ID+"/reauthorize", map[string]string{"username": "alice@provider.test", "password": "rotated password"})
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")
	if connection = f.connection(t); connection.State != "ready" || contactsByName(t, f, bookID)["Ada Lovelace"].ID != ada.ID {
		t.Fatalf("reauthorization did not resume sync: %+v", connection)
	}

	// Safe Disconnect counts Contacts and can keep a writable copy.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, connectionsPath+"/"+connection.ID+"/disconnect", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := apiclient.Decode[struct{ Events, Contacts int }](t, body); got.Events != 1 || got.Contacts != 1 {
		t.Fatalf("disconnect preview counted %+v", got)
	}
	resp, body = f.post(t, connectionsPath+"/"+connection.ID+"/disconnect", map[string]any{"expected_events": 1, "keep_copies": true})
	apiclient.AssertStatus(t, resp, body, 409, "disconnect_count_changed")
	f.disconnectAll(t, connection.ID, 1, 1, true)
	if book := listAddressBooks(t, f)[bookID]; !book.Writable || book.SyncConnectionID != "" {
		t.Fatalf("the detached Address Book still looks synced: %+v", book)
	}
	kept := contactsByName(t, f, bookID)["Ada Lovelace"]
	if kept.ID != ada.ID || !slices.Equal(searchIDs(t, f, "lovelace"), []string{ada.ID}) {
		t.Fatalf("keeping copies lost the Contact or its search entry: %+v", kept)
	}
	headers["If-Match"] = kept.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactsPath+"/"+ada.ID, map[string]string{"first_name": "Ada", "last_name": "Kept"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")

	// Every mirrored change went through the shared Workspace change log.
	deltas := contactDelta(t, f.syncFixture, 0)
	for _, item := range []struct{ id, op string }{
		{ada.ID, "upsert"}, {bob.ID, "delete"}, {carol.ID, "delete"}, {dave.ID, "delete"}, {climbers, "upsert"}, {climbers, "delete"},
		{bookID, "upsert"}, {coworkers.AddressBookID, "delete"},
	} {
		if !slices.ContainsFunc(deltas.Items, func(d httpapi.SyncChangeItem) bool { return d.ResourceID == item.id && d.Op == item.op }) {
			t.Errorf("missing shared Contacts change %s %s", item.op, item.id)
		}
	}
	f.assertReadOnlyProvider(t)
}

func TestCardDAVConnectionDisconnectRemovesHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVConnectFixture(t)
	f.provider.addBook("people", "People")
	f.provider.addBook("family", "Family")
	f.provider.put("people", "ada.vcf", providerCard(adaUID, "Ada"))
	f.provider.put("people", "climbers.vcf", providerGroup(climberUID, "Climbers", adaUID))
	f.provider.put("people", "hikers.vcf", appleGroup(hikersUID, "Hikers", adaUID))
	f.provider.put("family", "eve.vcf", providerCard(eveUID, "Eve"))
	native := newCardDAVClient(t, f.syncFixture, f.AliceCookie, "")
	local := createAddressBookFor(t, f.syncFixture, f.AliceCookie, "Local")

	// An account with only Address Books connects without a Calendar.
	found := f.discoverAll(t, f.account(davProviderPassword))
	if len(found.Calendars) != 0 || len(found.AddressBooks) != 2 {
		t.Fatalf("discovery should list just the Address Books: %+v", found)
	}
	awaitSyncJob(t, f.syncFixture, f.connectAll(t, f.account(davProviderPassword), found), "succeeded")
	connection := f.connection(t)
	bookID := f.collection(t, "People").AddressBookID
	ada := contactsByName(t, f, bookID)["Ada"]
	if connection.State != "ready" || ada.ID == "" {
		t.Fatalf("the Address Book was not mirrored: %+v", connection)
	}

	// Apple-style group cards import as groups too.
	var groupNames []string
	for _, group := range memberships(t, f, ada.ID).Items {
		groupNames = append(groupNames, group.Name)
	}
	if slices.Sort(groupNames); !slices.Equal(groupNames, []string{"Climbers", "Hikers"}) {
		t.Fatalf("Ada should belong to both imported groups: %v", groupNames)
	}

	// Imported groups keep their own identity even when two share a name.
	f.provider.put("people", "hikers-2.vcf", providerGroup(otherHikersUID, "Hikers", adaUID))
	f.syncNow(t, "succeeded")
	if people, got := f.collection(t, "People"), memberships(t, f, ada.ID).Items; people.State != "" || len(got) != 3 {
		t.Fatalf("a second group named Hikers should be imported: %+v %+v", people, got)
	}
	f.provider.remove("people", "hikers-2.vcf")
	f.syncNow(t, "succeeded")

	// Stop following with keep: the book becomes a normal writable book.
	family := f.collection(t, "Family")
	familyBook := family.AddressBookID
	eve := contactsByName(t, f, familyBook)["Eve"]
	resp, body := f.post(t, syncCollectionsPath+"/"+family.ID+"/unfollow",
		map[string]any{"expected_events": 0, "expected_contacts": 1, "keep_copies": true})
	apiclient.AssertStatus(t, resp, body, 204, "")
	if book := listAddressBooks(t, f)[family.AddressBookID]; !book.Writable || book.SyncConnectionID != "" ||
		contactsByName(t, f, family.AddressBookID)["Eve"].ID != eve.ID || !slices.Contains(searchIDs(t, f, "eve"), eve.ID) {
		t.Fatalf("keeping an unfollowed Address Book should leave a writable local copy: %+v", book)
	}
	if family = f.collection(t, "Family"); family.Followed || family.AddressBookID != "" {
		t.Fatalf("the kept book should no longer be followed: %+v", family)
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = eve.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactsPath+"/"+eve.ID, map[string]string{"first_name": "Eve", "last_name": "Kept"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")

	// Native CardDAV clients see only exposed Address Books, as with
	// Calendars. Mirrors start hidden, and the kept Family copy keeps that
	// setting until the User turns it on.
	listNative := func() []string {
		_, raw := native.call(t, "PROPFIND", native.contacts, `<D:propfind xmlns:D="DAV:"><D:prop><D:displayname/></D:prop></D:propfind>`,
			map[string]string{"Depth": "1"}, 207)
		var hrefs []string
		for _, response := range readCardMultistatus(t, raw).Responses[1:] {
			hrefs = append(hrefs, response.Href)
		}
		return hrefs
	}
	// The local books are the one the Workspace started with and the one made here.
	starting := native.contacts + "contacts/"
	if hrefs := listNative(); len(hrefs) != 2 || !slices.Contains(hrefs, starting) || !slices.Contains(hrefs, native.contacts+local.Slug+"/") {
		t.Fatalf("native CardDAV should list only the local books: %v", hrefs)
	}
	resp, body = f.post(t, addressBooksPath+"/"+familyBook+"/dav-exposure", map[string]bool{"dav_exposed": true})
	apiclient.AssertStatus(t, resp, body, 200, "")
	if hrefs := listNative(); len(hrefs) != 3 || !slices.Contains(hrefs, starting) || !slices.Contains(hrefs, native.contacts+local.Slug+"/") ||
		!slices.ContainsFunc(hrefs, func(href string) bool { return strings.HasSuffix(href, "/family/") }) {
		t.Fatalf("native CardDAV should list the local and exposed kept books but not the mirror: %v", hrefs)
	}

	f.disconnectAll(t, connection.ID, 0, 1, false)
	if _, ok := listAddressBooks(t, f)[bookID]; ok || len(searchIDs(t, f, "ada")) != 0 {
		t.Fatal("removing copies left the Address Book or its search entries")
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, contactsPath+"/"+ada.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 404, "")
	deltas := contactDelta(t, f.syncFixture, 0)
	for _, id := range []string{ada.ID, bookID} {
		if !slices.ContainsFunc(deltas.Items, func(d httpapi.SyncChangeItem) bool { return d.ResourceID == id && d.Op == "delete" }) {
			t.Errorf("missing shared Contacts delete for %s", id)
		}
	}
	if slices.ContainsFunc(listConnections(t, f.syncFixture, f.AliceCookie), func(c httpapi.SyncConnectionResource) bool { return c.ID == connection.ID }) {
		t.Fatal("disconnected connection still listed")
	}
	f.assertReadOnlyProvider(t)
}

// TestCardDAVScopedPasswordKeepsCalendarsHTTP covers an app password that
// reaches CalDAV but not CardDAV: the Calendar side keeps working.
func TestCardDAVScopedPasswordKeepsCalendarsHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVConnectFixture(t)
	f.provider.addCollection("home", "Home", "#AA3300")
	f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden day", "20270314"))
	f.provider.addBook("people", "People")
	f.provider.mu.Lock()
	f.provider.denyBooks = true
	f.provider.mu.Unlock()

	found := f.discoverAll(t, f.account(davProviderPassword))
	if len(found.Calendars) != 1 || len(found.AddressBooks) != 0 {
		t.Fatalf("discovery should list the Calendar and skip the refused Address Books: %+v", found)
	}
	awaitSyncJob(t, f.syncFixture, f.connectAll(t, f.account(davProviderPassword), found), "succeeded")
	if connection := f.connection(t); connection.State != "ready" || len(connection.Collections) != 1 {
		t.Fatalf("the Calendar-only connection should be ready: %+v", connection)
	}
	f.provider.put("home", "picnic.ics", providerEvent("picnic@provider", "Picnic", "20270315"))
	f.syncNow(t, "succeeded")
	if connection := f.connection(t); connection.State != "ready" || len(subscriptionEvents(t, f.syncFixture)) != 2 {
		t.Fatalf("later polls should keep syncing the Calendar: %+v", connection)
	}
}

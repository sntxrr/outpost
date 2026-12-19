package app_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// A new Workspace starts with one Calendar and one Address Book, whichever
// way its account is created. These tests cover the four ways: first-run
// setup, an Admin creating a User, registration from an invite, and a first
// single sign-on.

type startingAddressBook struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Slug             string `json:"slug"`
	Writable         bool   `json:"writable"`
	SyncConnectionID string `json:"sync_connection_id"`
	DAVExposed       bool   `json:"dav_exposed"`
	ContactCount     int64  `json:"contact_count"`
}

func listCalendarsHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) []httpapi.CalendarResource {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, calendarsPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[struct {
		Items []httpapi.CalendarResource `json:"items"`
	}](t, body).Items
}

func listAddressBooksHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) []startingAddressBook {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, addressBooksPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[struct {
		Items []startingAddressBook `json:"items"`
	}](t, body).Items
}

// requireStartingCollections fails unless the signed-in Workspace holds
// exactly the Calendar and the Address Book a new Workspace is given.
func requireStartingCollections(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) (httpapi.CalendarResource, startingAddressBook) {
	t.Helper()
	calendars := listCalendarsHTTP(t, ti, cookie)
	if len(calendars) != 1 {
		t.Fatalf("new Workspace has %d Calendars, want 1: %+v", len(calendars), calendars)
	}
	cal := calendars[0]
	if cal.Name != "Calendar" || cal.Slug != "calendar" || cal.ReadOnly || cal.Hidden || !cal.DAVExposed || cal.SyncConnectionID != "" {
		t.Fatalf("starting Calendar is not a writable local Calendar named Calendar: %+v", cal)
	}
	books := listAddressBooksHTTP(t, ti, cookie)
	if len(books) != 1 {
		t.Fatalf("new Workspace has %d Address Books, want 1: %+v", len(books), books)
	}
	book := books[0]
	if book.Name != "Contacts" || book.Slug != "contacts" || !book.Writable || !book.DAVExposed || book.SyncConnectionID != "" || book.ContactCount != 0 {
		t.Fatalf("starting Address Book is not an empty writable local Address Book named Contacts: %+v", book)
	}
	// Both are in the Workspace change log, so a client that replays the log
	// from its start learns of them too.
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/sync/changes?pillars=calendar,contacts", nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	changes := decodeIsolation[httpapi.SyncChangesResponseBody](t, body).Items
	if !slices.ContainsFunc(changes, func(c httpapi.SyncChangeItem) bool {
		return c.Pillar == "calendar" && c.ResourceType == "calendar" && c.ResourceID == cal.ID && c.Op == "upsert" && c.ETag != nil && *c.ETag == cal.ETag
	}) {
		t.Fatalf("change log has no entry for the starting Calendar %s at %s: %s", cal.ID, cal.ETag, body)
	}
	if !slices.ContainsFunc(changes, func(c httpapi.SyncChangeItem) bool {
		return c.Pillar == "contacts" && c.ResourceType == "address_book" && c.ResourceID == book.ID && c.Op == "upsert"
	}) {
		t.Fatalf("change log has no entry for the starting Address Book %s: %s", book.ID, body)
	}
	return cal, book
}

func TestAdminCreatedUserStartsWithCalendarAndAddressBook(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
	stepUpAccount(t, ti, admin, isolationPassword)
	resp, body := doJSONReq(t, ti, http.MethodPost, adminUserPath,
		map[string]string{"email": "made@example.test", "username": "made", "password": isolationPassword},
		admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	cal, book := requireStartingCollections(t, ti, loginAccount(t, ti, "made", isolationPassword))

	// Each Workspace gets its own pair, not a share of the Admin's.
	adminCal, adminBook := requireStartingCollections(t, ti, admin)
	if adminCal.ID == cal.ID || adminBook.ID == book.ID {
		t.Fatal("two Workspaces share a starting Calendar or Address Book")
	}
}

func TestInviteRegistrationStartsWorkspaceWithCalendarAndAddressBook(t *testing.T) {
	t.Parallel()
	const publicURL = "http://outpost.example.test:8123"
	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{"OUTPOST_PUBLIC_URL": publicURL}))
	_, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/invites", map[string]string{"email": "invitee@example.test"}, admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/register", map[string]string{
		"invite_token": linkToken(t, body, publicURL+"/invite"), "username": "invitee", "password": isolationPassword,
	}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	requireStartingCollections(t, ti, loginAccount(t, ti, "invitee", isolationPassword))
}

func TestOIDCFirstSignInStartsWorkspaceWithCalendarAndAddressBook(t *testing.T) {
	t.Parallel()
	idp := newOIDCProvider(t)
	ti := testutil.NewTestInstance(t, testutil.WithOIDCHTTPClient(idp.server.Client()))
	_, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
	updateOIDC(t, ti, admin, map[string]any{
		"login_mode": "hybrid", "issuer": idp.server.URL, "client_id": "outpost", "client_secret": oidcClientSecret,
		"jit_provisioning": true,
	})
	markOIDCTested(t, ti)
	claims := map[string]any{"sub": "newcomer", "email": "newcomer@example.test", "email_verified": true}
	signIn := func() *http.Cookie {
		t.Helper()
		resp, body := idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil, claims)
		assertAccountStatus(t, resp, body, http.StatusFound, "")
		cookie := findCookie(resp, sessionCookieName(ti))
		if cookie == nil {
			t.Fatal("single sign-on did not issue a session")
		}
		return cookie
	}
	first := signIn()
	cal, book := requireStartingCollections(t, ti, first)

	// The Calendar is renamed and the Address Book deleted. A later single
	// sign-on finds the same account and must leave both as the User left them.
	headers := sameOriginHeaders(ti)
	headers["If-Match"] = cal.ETag
	resp, body := doJSONReq(t, ti, http.MethodPatch, calendarsPath+"/"+cal.ID, map[string]string{"name": "Family"}, first, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, ti, http.MethodDelete, addressBooksPath+"/"+book.ID, nil, first, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	second := signIn()
	if oidcProfile(t, ti, second).ID != oidcProfile(t, ti, first).ID {
		t.Fatal("the second single sign-on reached another account")
	}
	calendars := listCalendarsHTTP(t, ti, second)
	if len(calendars) != 1 || calendars[0].ID != cal.ID || calendars[0].Name != "Family" {
		t.Fatalf("a later single sign-on changed the renamed Calendar: %+v", calendars)
	}
	if books := listAddressBooksHTTP(t, ti, second); len(books) != 0 {
		t.Fatalf("a later single sign-on brought the deleted Address Book back: %+v", books)
	}
}

// TestStartingCollectionsStayRenamedOrDeleted: the starting Calendar and
// Address Book are made once, when the account is. Renaming or removing them
// holds through every later sign-in and through a restart.
func TestStartingCollectionsStayRenamedOrDeleted(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	ti := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	user, cookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
	cal, book := requireStartingCollections(t, ti, cookie)

	headers := sameOriginHeaders(ti)
	resp, body := doJSONReq(t, ti, http.MethodPatch, addressBooksPath+"/"+book.ID, map[string]string{"name": "People"}, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	// The app has no way to delete a local Calendar yet, so the row is removed
	// here the way such a delete would remove it.
	if _, err := ti.DB.Writer().ExecContext(t.Context(), "DELETE FROM calendars WHERE workspace_id = ? AND id = ?", user.WorkspaceID, cal.ID); err != nil {
		t.Fatal(err)
	}

	check := func(ti *testutil.TestInstance, when string) {
		t.Helper()
		session := loginAccount(t, ti, "admin", isolationPassword)
		if calendars := listCalendarsHTTP(t, ti, session); len(calendars) != 0 {
			t.Fatalf("%s brought the deleted Calendar back: %+v", when, calendars)
		}
		books := listAddressBooksHTTP(t, ti, session)
		if len(books) != 1 || books[0].ID != book.ID || books[0].Name != "People" {
			t.Fatalf("%s changed the renamed Address Book: %+v", when, books)
		}
	}
	check(ti, "signing in again")
	if err := ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	check(testutil.NewTestInstance(t, testutil.WithDataDir(dataDir)), "a restart")
}

// TestStartingCollectionsOverDAV: a CalDAV or CardDAV client that connects to
// a new Workspace finds the starting Calendar and Address Book and can write
// to both, with no setup in the web app first.
func TestStartingCollectionsOverDAV(t *testing.T) {
	t.Parallel()
	f := isolationFixture{ti: testutil.NewTestInstance(t)}
	_, f.aliceCookie = setupAdminHTTP(t, f.ti, "admin@example.test", "admin", isolationPassword)
	cal, book := requireStartingCollections(t, f.ti, f.aliceCookie)
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	dav := newCardDAVClient(t, f, f.aliceCookie, "")

	_, listing := dav.call(t, "PROPFIND", dav.home, `<D:propfind xmlns:D="DAV:"><D:prop><D:displayname/><D:resourcetype/></D:prop></D:propfind>`,
		map[string]string{"Depth": "1"}, 207)
	if !strings.Contains(listing, dav.home+"calendar/") || !strings.Contains(listing, "<displayname xmlns=\"DAV:\">Calendar</displayname>") {
		t.Fatalf("CalDAV home does not list the starting Calendar: %s", listing)
	}
	_, listing = dav.call(t, "PROPFIND", dav.contacts, `<D:propfind xmlns:D="DAV:"><D:prop><D:displayname/><D:resourcetype/></D:prop></D:propfind>`,
		map[string]string{"Depth": "1"}, 207)
	if !strings.Contains(listing, dav.contacts+"contacts/") || !strings.Contains(listing, "<displayname xmlns=\"DAV:\">Contacts</displayname>") {
		t.Fatalf("CardDAV home does not list the starting Address Book: %s", listing)
	}

	dav.call(t, http.MethodPut, dav.home+"calendar/garden.ics", gardenEvent, map[string]string{"If-None-Match": "*"}, 201)
	dav.put(t, dav.contacts+"contacts/ada.vcf", appleAda, map[string]string{"If-None-Match": "*"}, 201)

	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	events := decodeIsolation[struct {
		Items []httpapi.CalendarEventResource `json:"items"`
	}](t, body).Items
	if len(events) != 1 || events[0].CalendarID != cal.ID || events[0].Summary != "Garden day" {
		t.Fatalf("the event a CalDAV client wrote is not in the starting Calendar: %+v", events)
	}
	books := listAddressBooksHTTP(t, f.ti, f.aliceCookie)
	if len(books) != 1 || books[0].ID != book.ID || books[0].ContactCount != 1 {
		t.Fatalf("the Contact a CardDAV client wrote is not in the starting Address Book: %+v", books)
	}
}

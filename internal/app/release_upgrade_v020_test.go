package app_test

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// firstMigrationAfterV020Alpha names the first migration that v0.2.0-alpha
// did not ship. Every migration before it is byte-identical to the release
// commit (fixes/v0.2 at 7e9ac00), so
// testutil.MigrationsBefore(t, firstMigrationAfterV020Alpha) builds the
// released schema.
const firstMigrationAfterV020Alpha = "mail_accounts"

const (
	v020NoteContent  = "# Harvest plan\r\n\r\nWritten on v0.2.0-alpha: emberwick.\r\n"
	v020FileContents = "budget bytes from v0.2.0-alpha\n"
	// v020SharePassword protects one Share Link. v0.2.0-alpha keeps an
	// encrypted copy the owner can reveal.
	v020SharePassword = "share password from v0.2"
)

// v020AlphaSnapshot records what a populated v0.2.0-alpha Instance holds
// before the upgrade, so the upgraded Instance can be compared against it.
type v020AlphaSnapshot struct {
	f                   davConnectFixture
	totpSecret          string
	recoveryCode        string
	appPassword         auth.CreatedAppPassword
	note                drive.NoteDocument
	file                drive.Item
	shareID             string
	shareToken          string
	protectedShareID    string
	protectedShareToken string
	calendar            httpapi.CalendarResource
	event               httpapi.CalendarEventDocument
	book                struct{ ID, Slug string }
	contactID           string
	connectionID        string
	mirroredCalendarID  string
	mirroredEvent       httpapi.CalendarEventResource
	oauthAppID          string
	masterKey           []byte
	rows                map[string]string
}

// TestUpgradeFromV020AlphaHTTP starts a populated v0.2.0-alpha Instance,
// upgrades it to the current schema and checks, through the HTTP API and
// native DAV, that identity, credentials, Drive, Notes, Share Links,
// Calendar, Contacts and Sync Connections survive, that the automatic
// pre-migration backup holds the original data, and that the Instance works
// with no Mail Account set up.
func TestUpgradeFromV020AlphaHTTP(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	provider := newDAVProvider("alice@provider.test", davProviderPassword)
	server, _, network := testFeed(t, provider.ServeHTTP)
	before := populateV020Alpha(t, dir, provider, server, network)

	live := testutil.NewTestInstance(t, testutil.WithDataDir(dir), network)
	f := before.f
	f.ti = live

	assertV020Backup(t, live, before)
	if key, err := os.ReadFile(filepath.Join(dir, "master.key")); err != nil || !bytes.Equal(key, before.masterKey) {
		t.Fatalf("the upgrade changed the Instance Master Key file (%v)", err)
	}

	// Identity: the same accounts and Workspaces, and Alice's TOTP and
	// recovery codes still sign her in.
	for username, workspaceID := range map[string]string{"alice": f.alice.WorkspaceID, "bob": f.bob.WorkspaceID} {
		var cookie *http.Cookie
		if username == "alice" {
			cookie = loginWithTOTP(t, live, before.totpSecret)
		} else {
			cookie = loginAccount(t, live, username, isolationPassword)
		}
		resp, body := doJSONReq(t, live, http.MethodGet, "/api/v1/me", nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		if got := decodeIsolation[httpapi.UserProfileResponse](t, body); got.WorkspaceID != workspaceID || got.Username != username {
			t.Fatalf("%s's account changed across the upgrade: %s", username, body)
		}
	}
	resp, body := doJSONReq(t, live, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier": "alice", "password": isolationPassword, "recovery_code": before.recoveryCode,
	}, nil, nil)
	if resp.StatusCode != http.StatusOK || findCookie(resp, sessionCookieName(live)) == nil {
		t.Fatalf("a v0.2.0-alpha recovery code no longer signs in: %d %s", resp.StatusCode, body)
	}
	// Alice signs in afresh so the checks below run on a session from the
	// upgraded Instance, with Step-up Re-authentication for the reveal.
	f.aliceCookie = loginWithTOTP(t, live, before.totpSecret)
	live.Clock.Advance(30 * time.Second)
	code, err := auth.ComputeTOTPCode(before.totpSecret, live.Clock.Now())
	if err != nil {
		t.Fatal(err)
	}
	resp, body = doJSONReq(t, live, http.MethodPost, "/api/v1/auth/step-up",
		map[string]string{"password": isolationPassword, "totp_code": code}, f.aliceCookie, sameOriginHeaders(live))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	f.bobCookie = loginAccount(t, live, "bob", isolationPassword)
	f.adminCookie = loginAccount(t, live, "admin", isolationPassword)

	// Stored credentials: the App Password authenticates native DAV, and
	// the Admin's OAuth application keeps its sealed client secret.
	verified, err := live.Instance.Auth().VerifyDAVPassword(t.Context(), "alice", before.appPassword.Password)
	if err != nil || verified.AppPasswordID != before.appPassword.ID || !verified.CanWrite {
		t.Fatalf("the v0.2.0-alpha App Password did not survive: %+v, %v", verified, err)
	}
	resp, body = doJSONReq(t, live, http.MethodGet, "/api/v1/admin/sync/oauth-applications", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if apps := decodeIsolation[struct {
		Items []httpapi.SyncOAuthApplication
	}](t, body).Items; len(apps) != 1 ||
		apps[0].ID != before.oauthAppID || !apps[0].ClientSecretSet {
		t.Fatalf("the Admin's OAuth application did not survive: %s", body)
	}

	// Drive, Notes and Share Links keep their identities and bytes.
	if got := getNoteHTTP(t, live, f.aliceCookie, before.note.ID); got.Content != v020NoteContent {
		t.Fatalf("the upgrade changed a Note's bytes: %q", got.Content)
	}
	if got := searchNotesHTTP(t, live, f.aliceCookie, nil, url.Values{"q": {"emberwick"}}); got.TotalCount != 1 || len(got.Items) != 1 || got.Items[0].ID != before.note.ID {
		t.Fatalf("the upgraded Note is not searchable: %+v", got)
	}
	resp, raw := doJSONReq(t, live, http.MethodGet, itemDownloadPath(before.file.ID), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if string(raw) != v020FileContents {
		t.Fatalf("the upgrade changed a Drive file's bytes: %q", raw)
	}
	resp, raw = doJSONReq(t, live, http.MethodGet, itemDownloadPath(before.file.ID), nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	if link := getShareLinkForTest(t, live, f.aliceCookie, before.shareID); extractShareToken(t, link.URL) != before.shareToken {
		t.Fatalf("the owner lost the Share Link URL: %+v", link)
	}
	public := "/api/v1/public/shares/"
	resp, raw = doJSONReq(t, live, http.MethodGet, public+before.shareToken+"/download", nil, nil, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if string(raw) != v020FileContents {
		t.Fatalf("the public Share Link downloads %q", raw)
	}
	protected := public + before.protectedShareToken
	resp, raw = doJSONReq(t, live, http.MethodGet, protected+"/download", nil, nil, nil)
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "share_locked")
	resp, raw = doJSONReq(t, live, http.MethodPost, protected+"/unlock",
		map[string]string{"password": v020SharePassword}, nil, sameOriginHeaders(live))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	if len(resp.Cookies()) != 1 {
		t.Fatal("unlocking a v0.2.0-alpha protected Share Link set no cookie")
	}
	resp, raw = doJSONReq(t, live, http.MethodPost, "/api/v1/shares/"+before.protectedShareID+"/password/reveal",
		nil, f.aliceCookie, sameOriginHeaders(live))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if got := decodeIsolation[map[string]string](t, raw)["password"]; got != v020SharePassword {
		t.Fatalf("the owner can no longer reveal the Share Link password: %q", got)
	}

	assertV020CalendarAndContacts(t, f.isolationFixture, before)
	assertV020SyncConnection(t, f, before)
	assertMailWithoutAccounts(t, f.isolationFixture, before.oauthAppID)
}

// populateV020Alpha starts the released schema in dir and fills every
// pillar v0.2.0-alpha shipped: two accounts, TOTP, an App Password, a Drive
// file, a Note, an open and a password-protected Share Link, a Calendar with
// an event, an Address Book with a Contact, a CalDAV Sync Connection with a
// mirrored event, and an Admin OAuth application. Then it stops.
func populateV020Alpha(t *testing.T, dir string, provider *davProvider, server *httptest.Server, network testutil.Option) v020AlphaSnapshot {
	t.Helper()
	f := davConnectFixture{
		isolationFixture: newIsolationFixture(t, testutil.WithDataDir(dir), network,
			testutil.WithMigrationsFS(testutil.MigrationsBefore(t, firstMigrationAfterV020Alpha))),
		provider: provider, server: server,
	}
	snap := v020AlphaSnapshot{f: f}
	headers := sameOriginHeaders(f.ti)

	snap.totpSecret, snap.recoveryCode = enrollV010TOTP(t, f.isolationFixture)
	snap.appPassword, _ = f.createAppPassword(t, f.aliceCookie, "Phone from v0.2.0-alpha", "")

	snap.note = createNoteHTTP(t, f.isolationFixture, map[string]any{"name": "Harvest plan.md", "content": v020NoteContent}, nil)
	snap.file = seedDownloadFile(t, f.isolationFixture, "Budget.txt", v020FileContents)
	open := createShareLinkForTest(t, f.isolationFixture, snap.file.ID, "Budget for the board")
	snap.shareID, snap.shareToken = open.ID, extractShareToken(t, open.URL)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id": snap.file.ID, "label": "Protected budget", "password": v020SharePassword,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	protected := decodeIsolation[struct{ ID, URL string }](t, body)
	snap.protectedShareID, snap.protectedShareToken = protected.ID, extractShareToken(t, protected.URL)

	snap.calendar = createCalendarHTTP(t, f.isolationFixture)
	snap.event = createCalendarEventHTTP(t, f.isolationFixture, map[string]string{
		"calendar_id": snap.calendar.ID, "summary": "Lantern supper cindermoth", "start": "2027-04-02",
	}, "")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, addressBooksPath, map[string]string{"name": "Family"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	snap.book = decodeIsolation[struct{ ID, Slug string }](t, body)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+snap.book.ID+"/contacts",
		map[string]string{"first_name": "Rowan", "last_name": "Cindermoth"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	snap.contactID = decodeIsolation[struct{ ID string }](t, body).ID

	provider.addCollection("home", "Home", "#AA3300")
	provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden day", "20270314"))
	awaitSyncJob(t, f.isolationFixture, f.connect(t, f.account(davProviderPassword), f.discover(t, f.account(davProviderPassword))), "succeeded")
	connection := f.connection(t)
	snap.connectionID = connection.ID
	snap.mirroredCalendarID = f.collection(t, "Home").CalendarID
	snap.mirroredEvent = subscriptionEvents(t, f.isolationFixture)["Garden day"]
	if snap.mirroredEvent.ID == "" || snap.mirroredEvent.CalendarID != snap.mirroredCalendarID {
		t.Fatalf("the v0.2.0-alpha Sync Connection mirrored nothing: %+v", connection)
	}

	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/admin/sync/oauth-applications", map[string]any{
		"provider": "google", "name": "Google", "authorization_url": "https://accounts.google.com/o/oauth2/v2/auth",
		"token_url": "https://oauth2.googleapis.com/token", "client_id": "outpost-client",
		"client_secret": "client secret from v0.2", "scopes": "https://www.googleapis.com/auth/calendar",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	snap.oauthAppID = decodeIsolation[httpapi.SyncOAuthApplication](t, body).ID

	snap.rows = readV020Rows(t, f.ti.DB.Reader(), snap)
	key, err := os.ReadFile(filepath.Join(dir, "master.key"))
	if err != nil {
		t.Fatal(err)
	}
	snap.masterKey = key
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	return snap
}

// readV020Rows captures the rows the upgrade must carry over unchanged:
// identity, every stored credential and secret, and the content of each
// pillar, keyed by a label for error messages.
func readV020Rows(t *testing.T, conn *sql.DB, snap v020AlphaSnapshot) map[string]string {
	t.Helper()
	f := snap.f
	rows := map[string]string{}
	read := func(label, query string, args ...any) {
		t.Helper()
		var value sql.NullString
		if err := conn.QueryRowContext(t.Context(), query, args...).Scan(&value); err != nil || !value.Valid || value.String == "" {
			t.Fatalf("read %s: %q %v", label, value.String, err)
		}
		rows[label] = value.String
	}
	for _, user := range []auth.User{f.alice, f.bob} {
		read(user.Username+" account", `SELECT u.id || '|' || w.id || '|' || u.username || '|' || u.email || '|' || u.storage_slug || '|' ||
			u.password_hash || '|' || u.totp_enabled || '|' || COALESCE(u.totp_secret_encrypted, '')
			FROM users AS u JOIN workspaces AS w ON w.user_id = u.id WHERE u.id = ?`, user.ID)
	}
	read("recovery codes", `SELECT group_concat(code_hash, ',') FROM
		(SELECT code_hash FROM user_recovery_codes WHERE user_id = ? ORDER BY code_hash)`, f.alice.ID)
	read("App Password", `SELECT prefix || '|' || hex(secret_mac) || '|' || key_id || '|' || access FROM app_passwords WHERE id = ?`, snap.appPassword.ID)
	for _, share := range []string{snap.shareID, snap.protectedShareID} {
		read("Share Link "+share, `SELECT token_hash || '|' || token_ciphertext || '|' || item_id || '|' ||
			COALESCE(password_hash, '') || '|' || COALESCE(password_ciphertext, '') FROM share_links WHERE id = ?`, share)
	}
	read("Drive items", `SELECT group_concat(id || ':' || name, ',') FROM
		(SELECT id, name FROM drive_items WHERE id IN (?, ?) ORDER BY id)`, snap.file.ID, snap.note.ID)
	read("Calendars", `SELECT group_concat(id || ':' || name || ':' || COALESCE(sync_connection_id, ''), ',') FROM
		(SELECT id, name, sync_connection_id FROM calendars WHERE workspace_id = ? ORDER BY id)`, f.alice.WorkspaceID)
	read("Calendar events", `SELECT group_concat(id || ':' || calendar_id || ':' || version || ':' || ical, ',') FROM
		(SELECT id, calendar_id, version, ical FROM calendar_events WHERE workspace_id = ? ORDER BY id)`, f.alice.WorkspaceID)
	read("Contacts", `SELECT group_concat(id || ':' || address_book_id || ':' || version || ':' || card, ',') FROM
		(SELECT id, address_book_id, version, card FROM contacts WHERE workspace_id = ? ORDER BY id)`, f.alice.WorkspaceID)
	read("Sync Connection", `SELECT c.id || '|' || c.kind || '|' || c.state || '|' || d.credential_cipher
		FROM sync_connections AS c JOIN dav_connections AS d ON d.connection_id = c.id WHERE c.id = ?`, snap.connectionID)
	read("OAuth application", `SELECT id || '|' || provider || '|' || client_id || '|' || client_secret_cipher
		FROM sync_oauth_applications WHERE id = ?`, snap.oauthAppID)
	read("wrapped data keys", `SELECT group_concat(owner_id || ':' || key_id || ':' || wrapped_dek, ',') FROM
		(SELECT owner_id, key_id, wrapped_dek FROM encryption_keys ORDER BY owner_id)`)
	return rows
}

func assertV020Backup(t *testing.T, live *testutil.TestInstance, before v020AlphaSnapshot) {
	t.Helper()
	version := testutil.MigrationVersionBefore(t, firstMigrationAfterV020Alpha)
	backups, err := filepath.Glob(filepath.Join(live.DB.PreMigrationBackupDir(), fmt.Sprintf("outpost-pre-migration-v%d-*.db", version)))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected one version %d pre-migration backup, got %v (%v)", version, backups, err)
	}
	dsn := url.URL{Scheme: "file", Path: backups[0], RawQuery: "mode=ro"}
	backup, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		t.Fatal(err)
	}
	defer backup.Close()
	ctx := t.Context()
	var integrity string
	if err := backup.QueryRowContext(ctx, "PRAGMA integrity_check").Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("backup integrity = %q (%v)", integrity, err)
	}
	var got int64
	if err := backup.QueryRowContext(ctx, "SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").Scan(&got); err != nil || got != version {
		t.Fatalf("backup schema version = %d, want %d (%v)", got, version, err)
	}
	var mailTables int
	if err := backup.QueryRowContext(ctx, "SELECT count(*) FROM sqlite_master WHERE name = 'mail_accounts'").Scan(&mailTables); err != nil || mailTables != 0 {
		t.Fatalf("the backup is not the v0.2.0-alpha schema: mail_accounts tables = %d (%v)", mailTables, err)
	}
	assertSameRows(t, "backup", readV020Rows(t, backup, before), before.rows)
	// The mail migrations add tables and columns but rewrite none of these rows.
	assertSameRows(t, "upgraded database", readV020Rows(t, live.DB.Reader(), before), before.rows)
}

// assertV020CalendarAndContacts checks that the Calendar event and Contact
// made on v0.2.0-alpha read back unchanged through the web API, search and
// native DAV with the App Password issued before the upgrade.
func assertV020CalendarAndContacts(t *testing.T, f isolationFixture, before v020AlphaSnapshot) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+before.event.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := decodeIsolation[httpapi.CalendarEventDocument](t, body); got.ETag != before.event.ETag || got.ICalendar != before.event.ICalendar {
		t.Fatalf("the upgrade changed a Calendar event: %+v", got)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/contacts/"+before.contactID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if !strings.Contains(string(body), "Cindermoth") {
		t.Fatalf("the upgrade changed a Contact: %s", body)
	}
	found := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"cindermoth"}})
	if len(found.Calendar) != 1 || found.Calendar[0].ID != before.event.ID ||
		len(found.Contacts) != 1 || found.Contacts[0].ID != before.contactID {
		t.Fatalf("search does not find the v0.2.0-alpha event and Contact: %+v", found)
	}

	setup := readDAVSetup(t, f.ti, f.aliceCookie)
	principal, err := url.Parse(setup.ServerURL)
	if err != nil {
		t.Fatal(err)
	}
	client := davFixtureClient{f.ti, setup.Username, before.appPassword.Password, principal.Path + "calendars/"}
	if got := davChildren(t, client, client.home); !slices.Contains(got, client.home+before.calendar.Slug+"/") {
		t.Fatalf("native CalDAV does not list the v0.2.0-alpha Calendar: %v", got)
	}
	if _, ics := client.call(t, http.MethodGet, client.home+before.calendar.Slug+"/"+before.event.ID+".ics", "", nil, http.StatusOK); !strings.Contains(ics, "Lantern supper cindermoth") {
		t.Fatalf("native CalDAV does not read the v0.2.0-alpha event: %q", ics)
	}
	contacts := principal.Path + "contacts/"
	if _, card := client.call(t, http.MethodGet, contacts+before.book.Slug+"/"+before.contactID+".vcf", "", nil, http.StatusOK); !strings.Contains(card, "FN:Rowan Cindermoth") {
		t.Fatalf("native CardDAV does not read the v0.2.0-alpha Contact: %q", card)
	}
}

// assertV020SyncConnection checks that the CalDAV Sync Connection is still
// ready, keeps its mirrored event, and syncs a new provider change with the
// credential saved on v0.2.0-alpha.
func assertV020SyncConnection(t *testing.T, f davConnectFixture, before v020AlphaSnapshot) {
	t.Helper()
	connection := f.connection(t)
	if connection.ID != before.connectionID || connection.State != "ready" || !connection.Refreshable {
		t.Fatalf("the Sync Connection changed across the upgrade: %+v", connection)
	}
	if home := f.collection(t, "Home"); !home.Followed || home.CalendarID != before.mirroredCalendarID {
		t.Fatalf("the followed Calendar changed across the upgrade: %+v", home)
	}
	if got := subscriptionEvents(t, f.isolationFixture)["Garden day"]; got.ID != before.mirroredEvent.ID || got.ETag != before.mirroredEvent.ETag {
		t.Fatalf("the mirrored event changed across the upgrade: %+v", got)
	}
	// The provider checks the password, so a successful sync proves the
	// saved credential still decrypts.
	f.provider.put("home", "harvest.ics", providerEvent("harvest@provider", "Harvest fair", "20270920"))
	f.syncNow(t, "succeeded")
	events := subscriptionEvents(t, f.isolationFixture)
	if events["Harvest fair"].ID == "" || events["Garden day"].ID != before.mirroredEvent.ID {
		t.Fatalf("the upgraded Sync Connection did not sync: %+v", events)
	}
}

// assertMailWithoutAccounts checks that an upgraded Workspace with no Mail
// Account gets empty, well-formed answers from Email, and that the Admin's
// existing Google application is offered for Gmail sign-in.
func assertMailWithoutAccounts(t *testing.T, f isolationFixture, oauthAppID string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if !decodeIsolation[struct {
		Features struct{ Mail bool }
	}](t, body).Features.Mail {
		t.Fatalf("Email is not available after the upgrade: %s", body)
	}
	for _, path := range []string{
		"/api/v1/mail/accounts", "/api/v1/mail/conversations", "/api/v1/mail/conversations?view=flagged",
		"/api/v1/mail/messages", "/api/v1/mail/folders", "/api/v1/mail/outbox", "/api/v1/mail/drafts",
		"/api/v1/mail/identities", "/api/v1/mail/scheduled", "/api/v1/mail/search?q=cindermoth",
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		assertJSONFields(t, "GET "+path, body, map[string]string{"items": "[]"})
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/snoozes/counts", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	assertJSONFields(t, "snooze counts", body, map[string]string{"conversation_count": "0", "message_count": "0"})
	resp, body = doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?q=cindermoth", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	assertJSONFields(t, "unified search", body, map[string]string{"mail": "[]"})
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailOAuthAppsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if apps := decodeIsolation[struct{ Items []mail.OAuthApplicationChoice }](t, body).Items; len(apps) != 1 ||
		apps[0].ID != oauthAppID || apps[0].Provider != "gmail" {
		t.Fatalf("the v0.2.0-alpha Google application is not offered for Gmail: %s", body)
	}
}

// assertJSONFields checks that the JSON object in body has each named field,
// with exactly the given JSON value, so a missing field fails instead of
// decoding to an empty value.
func assertJSONFields(t *testing.T, what string, body []byte, want map[string]string) {
	t.Helper()
	fields := decodeIsolation[map[string]json.RawMessage](t, body)
	for name, value := range want {
		got, ok := fields[name]
		if !ok || string(got) != value {
			t.Fatalf("%s: %q = %s (present %v), want %s; body %s", what, name, got, ok, value, body)
		}
	}
}

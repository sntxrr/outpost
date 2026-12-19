package app_test

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// firstMigrationAfterV010Alpha names the first migration that v0.1.0-alpha
// did not ship. Every migration before it is byte-identical to the tag, so
// testutil.MigrationsBefore(t, firstMigrationAfterV010Alpha) builds the
// released schema.
const firstMigrationAfterV010Alpha = "s3_permissions"

// v010AlphaSnapshot records what a populated v0.1.0-alpha Instance holds
// before the upgrade, so the upgraded Instance can be compared against it.
type v010AlphaSnapshot struct {
	f                   isolationFixture
	totpSecret          string
	recoveryCode        string
	appPassword         auth.CreatedAppPassword
	note                drive.NoteDocument
	file                drive.Item
	shareID             string
	shareToken          string
	protectedShareID    string
	protectedShareToken string
	masterKey           []byte
	identityRows        map[string]string
	s3                  *fakeS3Server
	s3File              string
	s3FileContents      []byte
}

const (
	v010NoteContent  = "\ufeff# Field notes\r\n\r\nWritten on v0.1.0-alpha: lanternmoss.\r\n"
	v010FileContents = "quarterly report bytes from v0.1.0-alpha\n"
	v010S3Bucket     = "alpha-bucket"
	// v010SharePassword protects one Share Link. v0.1.0-alpha stored only
	// its hash; later releases also keep an encrypted copy.
	v010SharePassword = "share password from alpha"
)

// TestUpgradeFromV010AlphaHTTP starts a populated v0.1.0-alpha Instance,
// upgrades it to the current schema and checks, through the HTTP API and
// native DAV, that its accounts, credentials and content survive, that the
// automatic pre-migration backup holds the original data, and that Calendar
// and Contacts are ready to use.
func TestUpgradeFromV010AlphaHTTP(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	before := populateV010Alpha(t, dir)

	live := testutil.NewTestInstance(t, testutil.WithDataDir(dir), testutil.WithS3HTTPClient(before.s3.Client()))
	f := before.f
	f.ti = live

	assertV010Backup(t, live, before)
	if key, err := os.ReadFile(filepath.Join(dir, "master.key")); err != nil || !bytes.Equal(key, before.masterKey) {
		t.Fatalf("the upgrade changed the Instance Master Key file (%v)", err)
	}

	// Identity: the same accounts and Workspaces, and Alice's original TOTP
	// enrollment and recovery codes still sign her in.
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
		t.Fatalf("a v0.1.0-alpha recovery code no longer signs in: %d %s", resp.StatusCode, body)
	}

	// Stored credentials: the App Password still authenticates native DAV,
	// and Bob's encrypted S3 keys still sign requests to his bucket.
	verified, err := live.Instance.Auth().VerifyDAVPassword(t.Context(), "alice", before.appPassword.Password)
	if err != nil || verified.AppPasswordID != before.appPassword.ID || !verified.CanWrite {
		t.Fatalf("the v0.1.0-alpha App Password did not survive: %+v, %v", verified, err)
	}
	s3Item := driveItemNamed(t, listDrive(t, live, f.bobCookie, "").Items, before.s3File)
	resp, raw := doJSONReq(t, live, http.MethodGet, itemDownloadPath(s3Item.ID), nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if !bytes.Equal(raw, before.s3FileContents) {
		t.Fatalf("S3 download through the stored keys = %q", raw)
	}

	// Drive, Notes and Share Links keep their identities and bytes.
	if got := getNoteHTTP(t, live, f.aliceCookie, before.note.ID); got.Content != v010NoteContent {
		t.Fatalf("the upgrade changed a Note's bytes: %q", got.Content)
	}
	if got := searchNotesHTTP(t, live, f.aliceCookie, nil, url.Values{"q": {"lanternmoss"}}); got.TotalCount != 1 || got.Items[0].ID != before.note.ID {
		t.Fatalf("the upgraded Note is not searchable: %+v", got)
	}
	resp, raw = doJSONReq(t, live, http.MethodGet, itemDownloadPath(before.file.ID), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if string(raw) != v010FileContents {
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
	if string(raw) != v010FileContents {
		t.Fatalf("the public Share Link downloads %q", raw)
	}
	protected := public + before.protectedShareToken
	resp, raw = doJSONReq(t, live, http.MethodGet, protected+"/download", nil, nil, nil)
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "share_locked")
	resp, raw = doJSONReq(t, live, http.MethodPost, protected+"/unlock",
		map[string]string{"password": v010SharePassword}, nil, sameOriginHeaders(live))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	if len(resp.Cookies()) != 1 {
		t.Fatal("unlocking a v0.1.0-alpha protected Share Link set no cookie")
	}
	resp, raw = doJSONReq(t, live, http.MethodGet, protected+"/download", nil, resp.Cookies()[0], nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if string(raw) != v010FileContents {
		t.Fatalf("the protected Share Link downloads %q", raw)
	}

	assertCalendarAndContactsReady(t, f, before.appPassword.Password)
}

// populateV010Alpha starts the released schema in dir and fills it with two
// accounts, TOTP, an App Password, Drive files, a Note, a Share Link and an
// S3-backed Workspace, then stops it.
func populateV010Alpha(t *testing.T, dir string) v010AlphaSnapshot {
	t.Helper()
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, v010S3Bucket)
	s3File, s3FileContents := "From the bucket.txt", []byte("bytes stored in S3 before the upgrade\n")
	s3.Put(v010S3Bucket, "bob/"+s3File, s3FileContents, time.Time{})
	f := newIsolationFixture(t, testutil.WithDataDir(dir),
		testutil.WithMigrationsFS(testutil.MigrationsBefore(t, firstMigrationAfterV010Alpha)),
		testutil.WithS3HTTPClient(s3.Client()))
	snap := v010AlphaSnapshot{f: f, s3: s3, s3File: s3File, s3FileContents: s3FileContents}

	snap.totpSecret, snap.recoveryCode = enrollV010TOTP(t, f)
	snap.appPassword, _ = f.createAppPassword(t, f.aliceCookie, "Phone from v0.1.0-alpha", "")

	// v0.1.0-alpha kept Notes in Drive folders the user picked. Pick the
	// Notes folder, the one the current release always uses.
	notesFolder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Notes")
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO note_folders (workspace_id, item_id) VALUES (?, ?)", f.alice.WorkspaceID, notesFolder.ID); err != nil {
		t.Fatal(err)
	}
	snap.note = createNoteHTTP(t, f, map[string]any{"name": "Field notes.md", "content": v010NoteContent}, nil)
	snap.file = seedDownloadFile(t, f, "Report.txt", v010FileContents)
	snap.shareID, snap.shareToken = seedV010ShareLink(t, f, snap.file.ID, "Report for the board", "")
	snap.protectedShareID, snap.protectedShareToken = seedV010ShareLink(t, f, snap.file.ID, "Protected report", v010SharePassword)
	seedV010WorkspaceS3(t, f, s3)

	snap.identityRows = readV010IdentityRows(t, f.ti.DB.Reader(), f, snap)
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

// seedV010ShareLink writes a Share Link row the way v0.1.0-alpha stored it.
// The current code also writes a column that release lacked, so it cannot
// create one through the API on the old schema. The token format and the
// encryption purpose are part of the stored format.
func seedV010ShareLink(t *testing.T, f isolationFixture, itemID, label, password string) (string, string) {
	t.Helper()
	ctx := t.Context()
	shareID, err := id.New(id.PrefixShareLink)
	if err != nil {
		t.Fatal(err)
	}
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	digest := sha256.Sum256([]byte(token))
	ciphertext, err := f.ti.Instance.Crypto().EncryptWithExistingUserDEK(ctx, f.alice.ID, shareID, "share_token", []byte(token))
	if err != nil {
		t.Fatal(err)
	}
	var passwordHash sql.NullString
	if password != "" {
		hash, err := auth.HashPassword(password, auth.Argon2Params{
			Memory: 64, Iterations: 1, Parallelism: 1, SaltLength: 16, KeyLength: 32,
		})
		if err != nil {
			t.Fatal(err)
		}
		passwordHash = sql.NullString{String: hash, Valid: true}
	}
	now := db.FormatTime(f.ti.Clock.Now())
	if _, err := f.ti.DB.Writer().ExecContext(ctx, `
		INSERT INTO share_links (id, workspace_id, user_id, item_id, token_hash, token_ciphertext, label, password_hash, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		shareID, f.alice.WorkspaceID, f.alice.ID, itemID, hex.EncodeToString(digest[:]), ciphertext, label, passwordHash, now, now); err != nil {
		t.Fatal(err)
	}
	return shareID, token
}

// seedV010WorkspaceS3 writes Bob's S3 assignment the way v0.1.0-alpha
// stored it: no permissions column, keys encrypted under his Workspace. The
// purposes are part of the stored format, so they are spelled out here.
func seedV010WorkspaceS3(t *testing.T, f isolationFixture, s3 *fakeS3Server) {
	t.Helper()
	ctx := t.Context()
	crypt := f.ti.Instance.Crypto()
	ak, err := crypt.EncryptForUser(ctx, f.bob.ID, f.bob.WorkspaceID, "workspace_s3_access_key_id", []byte(s3TestAccessKey))
	if err != nil {
		t.Fatal(err)
	}
	sk, err := crypt.EncryptForUser(ctx, f.bob.ID, f.bob.WorkspaceID, "workspace_s3_secret_access_key", []byte(s3TestSecretKey))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(ctx, `
		INSERT INTO workspace_s3_overrides
			(workspace_id, endpoint, region, bucket, prefix, path_style, access_key_id_enc, secret_access_key_enc, updated_at)
		VALUES (?, ?, ?, ?, 'bob', 1, ?, ?, ?)`,
		f.bob.WorkspaceID, s3.URL(), s3TestRegion, v010S3Bucket, ak, sk, db.FormatTime(f.ti.Clock.Now())); err != nil {
		t.Fatal(err)
	}
}

// enrollV010TOTP turns on TOTP for Alice and returns the secret and one
// recovery code.
func enrollV010TOTP(t *testing.T, f isolationFixture) (string, string) {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/me/security/totp/enroll", nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	secret := decodeIsolation[struct{ Secret string }](t, body).Secret
	code, err := auth.ComputeTOTPCode(secret, f.ti.Clock.Now())
	if err != nil {
		t.Fatal(err)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/me/security/totp/confirm",
		map[string]string{"code": code}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	codes := decodeIsolation[struct {
		RecoveryCodes []string `json:"recovery_codes"`
	}](t, body).RecoveryCodes
	if secret == "" || len(codes) == 0 {
		t.Fatalf("TOTP enrollment returned no secret or recovery codes: %s", body)
	}
	return secret, codes[0]
}

// readV010IdentityRows captures the identity and credential columns the
// upgrade must carry over unchanged, keyed by a label for error messages.
func readV010IdentityRows(t *testing.T, conn *sql.DB, f isolationFixture, snap v010AlphaSnapshot) map[string]string {
	t.Helper()
	rows := map[string]string{}
	read := func(label, query string, args ...any) {
		t.Helper()
		var value string
		if err := conn.QueryRowContext(t.Context(), query, args...).Scan(&value); err != nil {
			t.Fatalf("read %s: %v", label, err)
		}
		rows[label] = value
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
		read("Share Link "+share, `SELECT token_hash || '|' || token_ciphertext || '|' || item_id || '|' || COALESCE(password_hash, '')
			FROM share_links WHERE id = ?`, share)
	}
	read("S3 keys", `SELECT access_key_id_enc || '|' || secret_access_key_enc FROM workspace_s3_overrides WHERE workspace_id = ?`, f.bob.WorkspaceID)
	read("Drive items", `SELECT group_concat(id || ':' || name, ',') FROM
		(SELECT id, name FROM drive_items WHERE id IN (?, ?) ORDER BY id)`, snap.file.ID, snap.note.ID)
	read("wrapped data keys", `SELECT group_concat(owner_id || ':' || key_id || ':' || wrapped_dek, ',') FROM
		(SELECT owner_id, key_id, wrapped_dek FROM encryption_keys ORDER BY owner_id)`)
	return rows
}

func assertV010Backup(t *testing.T, live *testutil.TestInstance, before v010AlphaSnapshot) {
	t.Helper()
	version := testutil.MigrationVersionBefore(t, firstMigrationAfterV010Alpha)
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
	assertSameRows(t, "backup", readV010IdentityRows(t, backup, before.f, before), before.identityRows)
	// The migrations add tables and columns but rewrite none of these rows.
	assertSameRows(t, "upgraded database", readV010IdentityRows(t, live.DB.Reader(), before.f, before), before.identityRows)
}

func assertSameRows(t *testing.T, where string, got, want map[string]string) {
	t.Helper()
	for label, value := range want {
		if got[label] != value {
			t.Errorf("%s: %s = %q, want %q", where, label, got[label], value)
		}
	}
}

// loginWithTOTP signs Alice in with her password and a fresh code from the
// TOTP secret she enrolled before the upgrade.
func loginWithTOTP(t *testing.T, ti *testutil.TestInstance, secret string) *http.Cookie {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier": "alice", "password": isolationPassword,
	}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	step := decodeIsolation[struct {
		MFARequired bool   `json:"mfa_required"`
		MFAToken    string `json:"mfa_token"`
	}](t, body)
	if !step.MFARequired || step.MFAToken == "" {
		t.Fatalf("Alice's TOTP requirement was lost: %s", body)
	}
	// Step past the enrollment code's window so the code is not a replay.
	ti.Clock.Advance(30 * time.Second)
	code, err := auth.ComputeTOTPCode(secret, ti.Clock.Now())
	if err != nil {
		t.Fatal(err)
	}
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login/totp", map[string]any{
		"mfa_token": step.MFAToken, "code": code,
	}, nil, nil)
	cookie := findCookie(resp, sessionCookieName(ti))
	if resp.StatusCode != http.StatusOK || cookie == nil {
		t.Fatalf("the v0.1.0-alpha TOTP secret no longer signs in: %d %s", resp.StatusCode, body)
	}
	return cookie
}

// assertCalendarAndContactsReady checks that an upgraded Workspace can start
// using Calendar and Contacts from the web API and from native DAV with an
// App Password issued before the upgrade.
func assertCalendarAndContactsReady(t *testing.T, f isolationFixture, appPassword string) {
	t.Helper()
	if got := listConnections(t, f, f.aliceCookie); len(got) != 0 {
		t.Fatalf("an upgraded Workspace starts with Sync Connections: %+v", got)
	}
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID, "summary": "First event after the upgrade fernquill", "start": "2027-03-14",
	}, "")
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, addressBooksPath, map[string]string{"name": "Family"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	book := decodeIsolation[struct{ ID, Slug string }](t, body)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+book.ID+"/contacts",
		map[string]string{"first_name": "Wren", "last_name": "Fernquill"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	contact := decodeIsolation[struct{ ID string }](t, body)

	found := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"fernquill"}})
	if len(found.Calendar) != 1 || found.Calendar[0].ID != event.ID ||
		len(found.Contacts) != 1 || found.Contacts[0].ID != contact.ID {
		t.Fatalf("search does not find the new Calendar event and Contact: %+v", found)
	}

	setup := readDAVSetup(t, f.ti, f.aliceCookie)
	principal, err := url.Parse(setup.ServerURL)
	if err != nil {
		t.Fatal(err)
	}
	calendars := davFixtureClient{f.ti, setup.Username, appPassword, principal.Path + "calendars/"}
	if got := davChildren(t, calendars, calendars.home); !slices.Contains(got, calendars.home+cal.Slug+"/") {
		t.Fatalf("native CalDAV does not list the new Calendar: %v", got)
	}
	calendars.call(t, http.MethodGet, calendars.home+cal.Slug+"/"+event.ID+".ics", "", nil, http.StatusOK)
	contacts := principal.Path + "contacts/"
	if got := davChildren(t, calendars, contacts); !slices.Equal(got, []string{contacts + book.Slug + "/"}) {
		t.Fatalf("native CardDAV does not list the new Address Book: %v", got)
	}
	if _, card := calendars.call(t, http.MethodGet, contacts+book.Slug+"/"+contact.ID+".vcf", "", nil, http.StatusOK); !strings.Contains(card, "FN:Wren Fernquill") {
		t.Fatalf("native CardDAV does not read the new Contact: %q", card)
	}
}

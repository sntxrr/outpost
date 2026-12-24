package db_test

import (
	"context"
	"database/sql"
	"io"
	"io/fs"
	"log/slog"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	_ "github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// TestSQLMigrationBackfills walks the real embedded migration chain once from
// version 0 to HEAD, pausing right before every migration that performs SQL
// data backfill, table rebuild, or FTS indexing to seed pre-migration rows and
// verify the exact post-migration database state.
//
// Migrations that invoke Calendar or Contacts SQLite FTS scalar functions
// (contacts_search, calendar_search) are verified in internal/contacts and
// internal/calendar where those UDFs are registered.
func TestSQLMigrationBackfills(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC))
	discardLog := slog.New(slog.NewTextHandler(io.Discard, nil))

	type migFile struct {
		name    string
		stem    string
		version int64
		data    []byte
	}
	embedded := db.MigrationsFS()
	entries, err := fs.ReadDir(embedded, ".")
	if err != nil {
		t.Fatalf("read migrations: %v", err)
	}
	var allMigs []migFile
	stemIndex := make(map[string]int, len(entries))
	for _, entry := range entries {
		numStr, stem, ok := strings.Cut(strings.TrimSuffix(entry.Name(), ".sql"), "_")
		if !ok {
			t.Fatalf("migration %q missing numeric prefix", entry.Name())
		}
		ver, err := strconv.ParseInt(numStr, 10, 64)
		if err != nil {
			t.Fatalf("parse migration version %q: %v", entry.Name(), err)
		}
		data, err := fs.ReadFile(embedded, entry.Name())
		if err != nil {
			t.Fatalf("read migration %q: %v", entry.Name(), err)
		}
		stemIndex[stem] = len(allMigs)
		allMigs = append(allMigs, migFile{name: entry.Name(), stem: stem, version: ver, data: data})
	}

	// migrateUpTo advances the single walk database through allMigs[:endExclusive].
	appliedCount := 0
	migrateUpTo := func(endExclusive int) *db.Store {
		t.Helper()
		if endExclusive < appliedCount {
			t.Fatalf("migration walk out of order: requested %d < applied %d", endExclusive, appliedCount)
		}
		fsys := fstest.MapFS{}
		for i := 0; i < endExclusive; i++ {
			fsys[allMigs[i].name] = &fstest.MapFile{Data: allMigs[i].data}
		}
		store, err := db.Open(ctx, db.OpenOptions{
			DataDir:      dataDir,
			MigrationsFS: fsys,
			Logger:       discardLog,
			Clock:        fc,
		})
		if err != nil {
			t.Fatalf("db.Open up to %d: %v", endExclusive, err)
		}
		if err := store.Migrate(ctx); err != nil {
			_ = store.Close()
			t.Fatalf("store.Migrate up to %d: %v", endExclusive, err)
		}
		appliedCount = endExclusive
		return store
	}
	migrateBefore := func(stem string) *db.Store {
		t.Helper()
		idx, ok := stemIndex[stem]
		if !ok {
			t.Fatalf("unknown migration stem %q", stem)
		}
		return migrateUpTo(idx)
	}
	migrateThrough := func(stem string) *db.Store {
		t.Helper()
		idx, ok := stemIndex[stem]
		if !ok {
			t.Fatalf("unknown migration stem %q", stem)
		}
		return migrateUpTo(idx + 1)
	}
	mustExec := func(s *db.Store, query string, args ...any) {
		t.Helper()
		if _, err := s.Writer().ExecContext(ctx, query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	}

	const (
		now     = "2026-12-01T12:00:00.000000Z"
		userID  = "usr_01950000-0000-7000-8000-000000000001"
		wsID    = "ws_01950000-0000-7000-8000-000000000001"
		user2ID = "usr_01950000-0000-7000-8000-000000000002"
		ws2ID   = "ws_01950000-0000-7000-8000-000000000002"
	)

	// -------------------------------------------------------------------------
	// 1. storage_usage: backfills indexed_storage_usage from existing drive_items
	// -------------------------------------------------------------------------
	s := migrateBefore("storage_usage")
	mustExec(s, `INSERT INTO users (id, email, username, display_name, storage_slug, created_at, updated_at) VALUES (?, 'alice@example.test', 'alice', 'Alice', 'alice', ?, ?)`, userID, now, now)
	mustExec(s, `INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, wsID, userID, now)
	mustExec(s, `INSERT INTO users (id, email, username, display_name, storage_slug, created_at, updated_at) VALUES (?, 'bob@example.test', 'bob', 'Bob', 'bob', ?, ?)`, user2ID, now, now)
	mustExec(s, `INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, ws2ID, user2ID, now)
	mustExec(s, `INSERT INTO drive_items (id, workspace_id, rel_path, name, kind, size_bytes, modified_ns, classification, scan_generation, self_write) VALUES
		('drv_file1', ?, 'Files/a.txt', 'a.txt', 'file', 120, 1, 'visible', 1, 0),
		('drv_note1', ?, 'Notes/n.md', 'n.md', 'file', 80, 1, 'visible', 1, 0),
		('drv_trash1', ?, '.trash/old.txt', 'old.txt', 'file', 50, 1, 'visible', 1, 0)`,
		wsID, wsID, wsID)
	_ = s.Close()

	s = migrateThrough("storage_usage")
	var filesBytes, notesBytes, trashBytes int64
	if err := s.Reader().QueryRowContext(ctx, `SELECT bytes FROM indexed_storage_usage WHERE workspace_id = ? AND folder = 'Files'`, wsID).Scan(&filesBytes); err != nil || filesBytes != 120 {
		t.Fatalf("storage_usage Files bytes = (%d, %v), want 120", filesBytes, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT bytes FROM indexed_storage_usage WHERE workspace_id = ? AND folder = 'Notes'`, wsID).Scan(&notesBytes); err != nil || notesBytes != 80 {
		t.Fatalf("storage_usage Notes bytes = (%d, %v), want 80", notesBytes, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT bytes FROM indexed_storage_usage WHERE workspace_id = ? AND folder = '.trash'`, wsID).Scan(&trashBytes); err != nil || trashBytes != 50 {
		t.Fatalf("storage_usage .trash bytes = (%d, %v), want 50", trashBytes, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 2. note_properties: invalidates existing notes_fts_entries so metadata reindexes
	// -------------------------------------------------------------------------
	s = migrateBefore("note_properties")
	mustExec(s, `INSERT INTO note_metadata (workspace_id, item_id, content_version, title, headings, tags, aliases) VALUES (?, 'drv_note1', 'v1', 'Note', '[]', '[]', '[]')`, wsID)
	mustExec(s, `INSERT INTO notes_fts_entries (workspace_id, item_id) VALUES (?, 'drv_note1')`, wsID)
	_ = s.Close()

	s = migrateThrough("note_properties")
	var noteFtsCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM notes_fts_entries`).Scan(&noteFtsCount); err != nil || noteFtsCount != 0 {
		t.Fatalf("note_properties notes_fts_entries count = (%d, %v), want 0", noteFtsCount, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 3. local_caldav: backfills dav_principals for existing users + trigger for new users
	// -------------------------------------------------------------------------
	s = migrateBefore("local_caldav")
	mustExec(s, `INSERT INTO calendars (id, workspace_id, slug, name) VALUES ('cal_1', ?, 'work', 'Work')`, wsID)
	mustExec(s, `INSERT INTO calendar_events (id, workspace_id, calendar_id, uid, ical, summary, starts_at, unresolved_start_zone, editable_start, recurring) VALUES ('evt_1', ?, 'cal_1', 'uid-1', 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', 'Standup', ?, '', 1, 0)`, wsID, now)
	_ = s.Close()

	s = migrateThrough("local_caldav")
	var handle string
	if err := s.Reader().QueryRowContext(ctx, `SELECT handle FROM dav_principals WHERE user_id = ?`, userID).Scan(&handle); err != nil || !strings.HasPrefix(handle, "alice-") {
		t.Fatalf("local_caldav dav_principals handle = (%q, %v), want alice-*", handle, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 4. contact_groups: backfills contacts.uid from contact id
	// -------------------------------------------------------------------------
	s = migrateBefore("contact_groups")
	mustExec(s, `INSERT INTO address_books (id, workspace_id, name, slug) VALUES ('abk_1', ?, 'Personal', 'personal')`, wsID)
	mustExec(s, `INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card) VALUES ('cnt_ABC123', ?, 'abk_1', 'Ada', 'Lovelace', '', 'BEGIN:VCARD\r\nFN:Ada\r\nEND:VCARD\r\n')`, wsID)
	_ = s.Close()

	s = migrateThrough("contact_groups")
	var contactUID string
	if err := s.Reader().QueryRowContext(ctx, `SELECT uid FROM contacts WHERE id = 'cnt_ABC123'`).Scan(&contactUID); err != nil || contactUID != "abc123" {
		t.Fatalf("contact_groups uid = (%q, %v), want abc123", contactUID, err)
	}
	// Seed a group + member for the preserve_imported_group_names table rebuild next.
	mustExec(s, `INSERT INTO contact_groups (id, workspace_id, address_book_id, uid, name, card) VALUES ('cgp_1', ?, 'abk_1', 'grp-1', 'Friends', 'BEGIN:VCARD\r\nKIND:group\r\nEND:VCARD\r\n')`, wsID)
	mustExec(s, `INSERT INTO contact_group_members (group_id, member_uid) VALUES ('cgp_1', 'abc123')`)
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 5. preserve_imported_group_names: rebuilds contact_groups preserving rows + allowing duplicate names
	// -------------------------------------------------------------------------
	s = migrateThrough("preserve_imported_group_names")
	var groupMembers int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM contact_group_members WHERE group_id = 'cgp_1' AND member_uid = 'abc123'`).Scan(&groupMembers); err != nil || groupMembers != 1 {
		t.Fatalf("preserve_imported_group_names members = (%d, %v), want 1", groupMembers, err)
	}
	// Duplicate name in the same address book is now allowed at the schema level.
	mustExec(s, `INSERT INTO contact_groups (id, workspace_id, address_book_id, uid, name, card) VALUES ('cgp_2', ?, 'abk_1', 'grp-2', 'Friends', 'BEGIN:VCARD\r\nKIND:group\r\nEND:VCARD\r\n')`, wsID)
	// Remove temporary contact before contacts_search runs (contacts_search UDF is registered in internal/contacts).
	mustExec(s, `DELETE FROM contacts WHERE id = 'cnt_ABC123'`)
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 6. caldav_sync: backfills calendar_dav_changes + calendars.dav_revision
	// -------------------------------------------------------------------------
	s = migrateThrough("caldav_sync")
	var calRev int
	if err := s.Reader().QueryRowContext(ctx, `SELECT dav_revision FROM calendars WHERE id = 'cal_1'`).Scan(&calRev); err != nil || calRev != 1 {
		t.Fatalf("caldav_sync dav_revision = (%d, %v), want 1", calRev, err)
	}
	var calChangeEvent string
	if err := s.Reader().QueryRowContext(ctx, `SELECT event_id FROM calendar_dav_changes WHERE calendar_id = 'cal_1'`).Scan(&calChangeEvent); err != nil || calChangeEvent != "evt_1" {
		t.Fatalf("caldav_sync calendar_dav_changes = (%q, %v), want evt_1", calChangeEvent, err)
	}
	// Remove temporary event before calendar_search runs (calendar_search UDF is registered in internal/calendar).
	mustExec(s, `DELETE FROM calendar_events WHERE id = 'evt_1'`)
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 7. carddav_sync: backfills address_book_dav_changes + address_books.dav_revision
	// -------------------------------------------------------------------------
	s = migrateBefore("carddav_sync")
	mustExec(s, `INSERT INTO contacts (id, workspace_id, address_book_id, uid, first_name, last_name, organization, card) VALUES ('cnt_CARD1', ?, 'abk_1', 'card-1', 'Grace', 'Hopper', '', 'BEGIN:VCARD\r\nFN:Grace\r\nEND:VCARD\r\n')`, wsID)
	_ = s.Close()

	s = migrateThrough("carddav_sync")
	var abRev int
	if err := s.Reader().QueryRowContext(ctx, `SELECT dav_revision FROM address_books WHERE id = 'abk_1'`).Scan(&abRev); err != nil || abRev < 1 {
		t.Fatalf("carddav_sync address_books.dav_revision = (%d, %v), want >= 1", abRev, err)
	}
	var cardChangeCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM address_book_dav_changes WHERE address_book_id = 'abk_1'`).Scan(&cardChangeCount); err != nil || cardChangeCount < 1 {
		t.Fatalf("carddav_sync address_book_dav_changes count = (%d, %v), want >= 1", cardChangeCount, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 8. caldav_two_way_sync: flips writable mirrored CalDAV calendars to read_only = FALSE
	// -------------------------------------------------------------------------
	s = migrateBefore("caldav_two_way_sync")
	mustExec(s, `INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES ('scn_dav', ?, 'caldav', 'synced')`, wsID)
	mustExec(s, `INSERT INTO dav_connections (connection_id, provider, account_label, server_url, origin, auth_kind, credential_cipher, calendar_home_url) VALUES ('scn_dav', 'caldav', 'Fastmail', 'https://cal.example.test', 'https://cal.example.test', 'basic', 'enc', 'https://cal.example.test/dav/')`)
	mustExec(s, `INSERT INTO calendars (id, workspace_id, slug, name, read_only, sync_connection_id) VALUES
		('cal_rw', ?, 'mirror-rw', 'Mirror RW', 1, 'scn_dav'),
		('cal_ro', ?, 'mirror-ro', 'Mirror RO', 1, 'scn_dav')`, wsID, wsID)
	mustExec(s, `INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_color, remote_writable, available, calendar_id, sync_token, ctag, state, detail, allow_empty, name_preference, color_preference) VALUES
		('dcol_rw', 'scn_dav', ?, 'calendar', '/rw/', 'RW', '', 1, 1, 'cal_rw', '', '', 'synced', '', 0, 0, 0),
		('dcol_ro', 'scn_dav', ?, 'calendar', '/ro/', 'RO', '', 0, 1, 'cal_ro', '', '', 'synced', '', 0, 0, 0)`, wsID, wsID)
	_ = s.Close()

	s = migrateThrough("caldav_two_way_sync")
	var rwReadOnly, roReadOnly bool
	if err := s.Reader().QueryRowContext(ctx, `SELECT read_only FROM calendars WHERE id = 'cal_rw'`).Scan(&rwReadOnly); err != nil || rwReadOnly {
		t.Fatalf("caldav_two_way_sync writable mirror read_only = (%v, %v), want false", rwReadOnly, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT read_only FROM calendars WHERE id = 'cal_ro'`).Scan(&roReadOnly); err != nil || !roReadOnly {
		t.Fatalf("caldav_two_way_sync readonly mirror read_only = (%v, %v), want true", roReadOnly, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 9. carddav_two_way_sync: flips writable mirrored CardDAV address_books to read_only = FALSE
	// -------------------------------------------------------------------------
	s = migrateBefore("carddav_two_way_sync")
	mustExec(s, `INSERT INTO address_books (id, workspace_id, name, slug, read_only, sync_connection_id) VALUES
		('abk_rw', ?, 'Remote RW', 'remote-rw', 1, 'scn_dav'),
		('abk_ro', ?, 'Remote RO', 'remote-ro', 1, 'scn_dav')`, wsID, wsID)
	mustExec(s, `INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_color, remote_writable, available, address_book_id, sync_token, ctag, state, detail, allow_empty, name_preference, color_preference) VALUES
		('dcol_ab_rw', 'scn_dav', ?, 'contacts', '/ab-rw/', 'AB RW', '', 1, 1, 'abk_rw', '', '', 'synced', '', 0, 0, 0),
		('dcol_ab_ro', 'scn_dav', ?, 'contacts', '/ab-ro/', 'AB RO', '', 0, 1, 'abk_ro', '', '', 'synced', '', 0, 0, 0)`, wsID, wsID)
	_ = s.Close()

	s = migrateThrough("carddav_two_way_sync")
	if err := s.Reader().QueryRowContext(ctx, `SELECT read_only FROM address_books WHERE id = 'abk_rw'`).Scan(&rwReadOnly); err != nil || rwReadOnly {
		t.Fatalf("carddav_two_way_sync writable book read_only = (%v, %v), want false", rwReadOnly, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT read_only FROM address_books WHERE id = 'abk_ro'`).Scan(&roReadOnly); err != nil || !roReadOnly {
		t.Fatalf("carddav_two_way_sync readonly book read_only = (%v, %v), want true", roReadOnly, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 10. google_contacts_sync: marks existing google dav_connections as contacts_scope_missing = 1
	// -------------------------------------------------------------------------
	s = migrateBefore("google_contacts_sync")
	mustExec(s, `INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES ('scn_goog', ?, 'google', 'synced')`, wsID)
	mustExec(s, `INSERT INTO dav_connections (connection_id, provider, account_label, server_url, origin, auth_kind, credential_cipher, calendar_home_url) VALUES ('scn_goog', 'google', 'g@example.test', 'https://www.googleapis.com', 'https://www.googleapis.com', 'oauth2', 'enc', '')`)
	_ = s.Close()

	s = migrateThrough("google_contacts_sync")
	var googMissing, davMissing bool
	if err := s.Reader().QueryRowContext(ctx, `SELECT contacts_scope_missing FROM dav_connections WHERE connection_id = 'scn_goog'`).Scan(&googMissing); err != nil || !googMissing {
		t.Fatalf("google_contacts_sync google contacts_scope_missing = (%v, %v), want true", googMissing, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT contacts_scope_missing FROM dav_connections WHERE connection_id = 'scn_dav'`).Scan(&davMissing); err != nil || davMissing {
		t.Fatalf("google_contacts_sync non-google contacts_scope_missing = (%v, %v), want false", davMissing, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 11. dav_exposed_address_books: hides mirrored address books, keeps local ones exposed
	// -------------------------------------------------------------------------
	s = migrateThrough("dav_exposed_address_books")
	var localExposed, mirrorExposed bool
	if err := s.Reader().QueryRowContext(ctx, `SELECT dav_exposed FROM address_books WHERE id = 'abk_1'`).Scan(&localExposed); err != nil || !localExposed {
		t.Fatalf("dav_exposed_address_books local dav_exposed = (%v, %v), want true", localExposed, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT dav_exposed FROM address_books WHERE id = 'abk_rw'`).Scan(&mirrorExposed); err != nil || mirrorExposed {
		t.Fatalf("dav_exposed_address_books mirror dav_exposed = (%v, %v), want false", mirrorExposed, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 12. google_contacts_writes: upgrades Google OAuth scope & clears Google contacts sync_token
	// -------------------------------------------------------------------------
	s = migrateBefore("google_contacts_writes")
	mustExec(s, `INSERT INTO sync_oauth_applications (id, provider, name, authorization_url, token_url, client_id, scopes, revision) VALUES
		('app_goog', 'google', 'Google', 'https://accounts.google.com/o/oauth2/v2/auth', 'https://oauth2.googleapis.com/token', 'cid', 'https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/contacts.readonly', 1)`)
	mustExec(s, `INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_color, remote_writable, available, sync_token, ctag, state, detail, allow_empty, name_preference, color_preference) VALUES
		('dcol_g_ct', 'scn_goog', ?, 'contacts', 'people/me', 'Google Contacts', '', 1, 1, 'tok-old', '', 'synced', '', 0, 0, 0),
		('dcol_g_cal', 'scn_goog', ?, 'calendar', 'primary', 'Google Cal', '', 1, 1, 'tok-keep', '', 'synced', '', 0, 0, 0)`, wsID, wsID)
	_ = s.Close()

	s = migrateThrough("google_contacts_writes")
	var scopes, ctTok, calTok string
	var appRev int
	if err := s.Reader().QueryRowContext(ctx, `SELECT scopes, revision FROM sync_oauth_applications WHERE id = 'app_goog'`).Scan(&scopes, &appRev); err != nil || !strings.Contains(scopes, "/auth/contacts") || strings.Contains(scopes, "contacts.readonly") || appRev != 2 {
		t.Fatalf("google_contacts_writes app = (%q, rev=%d, err=%v)", scopes, appRev, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT sync_token FROM dav_collections WHERE id = 'dcol_g_ct'`).Scan(&ctTok); err != nil || ctTok != "" {
		t.Fatalf("google_contacts_writes contacts sync_token = (%q, %v), want empty", ctTok, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT sync_token FROM dav_collections WHERE id = 'dcol_g_cal'`).Scan(&calTok); err != nil || calTok != "tok-keep" {
		t.Fatalf("google_contacts_writes calendar sync_token = (%q, %v), want tok-keep", calTok, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 13. mail_search: backfills mail_fts_entries + mail_fts from existing mail_messages
	// -------------------------------------------------------------------------
	s = migrateBefore("mail_search")
	mustExec(s, `INSERT INTO mail_accounts (id, workspace_id, name, email, color, provider, protocol, auth_kind, imap_host, imap_port, imap_security, imap_username, credential_cipher, state, created_at, updated_at) VALUES
		('mac_b', ?, 'Second', 'second@example.test', '#3b82f6', 'generic', 'imap', 'password', 'imap.example.test', 993, 'tls', 'second@example.test', 'enc', 'ready', ?, ?),
		('mac_a', ?, 'First', 'first@example.test', '#3b82f6', 'generic', 'imap', 'password', 'imap.example.test', 993, 'tls', 'first@example.test', 'enc', 'ready', ?, ?)`,
		wsID, now, now, wsID, now, now)
	mustExec(s, `INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, created_at, updated_at) VALUES
		('mfd_inbox', ?, 'mac_a', 'INBOX', 'Inbox', '/', 'inbox', ?, ?),
		('mfd_sent', ?, 'mac_a', 'Sent', 'Sent', '/', 'sent', ?, ?)`,
		wsID, now, now, wsID, now, now)
	mustExec(s, `INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id, message_id_header, in_reply_to, references_json, subject, from_name, from_address, from_json, to_json, cc_json, bcc_json, reply_to_json, sent_at, received_at, size_bytes, flags_json, is_read, is_flagged, is_answered, is_draft, has_attachments, body_structure_json, attachments_json, snippet, text_body, has_html, raw_blob_sha256, body_fetched, version, created_at, updated_at) VALUES
		('msg_1', ?, 'mac_a', 'mfd_inbox', 1, 1, 'thr_1', '<m1@example.test>', '', '[]', 'Quarterly Budget', 'Dana', 'dana@partner.example', '{"name":"Dana","address":"dana@partner.example"}', '[{"name":"Alice","address":"first@example.test"}]', '[]', '[]', '[]', ?, ?, 100, '[]', 0, 0, 0, 0, 0, '{}', '[]', 'forecast', 'UniqueForecastToken', 0, '', 1, 1, ?, ?)`,
		wsID, now, now, now, now)
	mustExec(s, `INSERT INTO mail_outbox (id, workspace_id, mail_account_id, draft_id, idempotency_key, message_id_header, subject, envelope_from, recipients_json, raw_message, draft_json, status, attempts, last_error, deliver_at, smtp_accepted_at, sent_copy_state, version, created_at, updated_at) VALUES
		('mob_1', ?, 'mac_a', '', '', '<o1@example.test>', 'Outbox Note', 'first@example.test', '["carol@vendor.example"]', X'4869', '{"to":[{"name":"Carol","address":"carol@vendor.example"}]}', 'sent', 1, '', ?, ?, 'appended', 1, ?, ?)`,
		wsID, now, now, now, now)
	_ = s.Close()

	s = migrateThrough("mail_search")
	var matchedMsgID string
	if err := s.Reader().QueryRowContext(ctx, `SELECT message_id FROM mail_fts WHERE mail_fts MATCH 'UniqueForecastToken'`).Scan(&matchedMsgID); err != nil || matchedMsgID != "msg_1" {
		t.Fatalf("mail_search backfill match = (%q, %v), want msg_1", matchedMsgID, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 14. mail_correspondents: backfills correspondents from existing messages + outbox
	// -------------------------------------------------------------------------
	s = migrateThrough("mail_correspondents")
	var corrCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_correspondents WHERE mail_account_id = 'mac_a' AND address_key IN ('dana@partner.example', 'carol@vendor.example')`).Scan(&corrCount); err != nil || corrCount != 2 {
		t.Fatalf("mail_correspondents backfilled count = (%d, %v), want 2", corrCount, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 15. mail_identities: backfills one primary identity per existing mail account
	// -------------------------------------------------------------------------
	s = migrateThrough("mail_identities")
	var primCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_identities WHERE workspace_id = ? AND is_primary = 1`, wsID).Scan(&primCount); err != nil || primCount != 2 {
		t.Fatalf("mail_identities primary count = (%d, %v), want 2", primCount, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 16. calendar_palette_colors: recolors duplicate default-#3b82f6 local calendars + emits workspace_changes
	// -------------------------------------------------------------------------
	s = migrateBefore("calendar_palette_colors")
	mustExec(s, `INSERT INTO calendars (id, workspace_id, slug, name, color, dav_order) VALUES
		('cal_2', ?, 'second', 'Second', '#3b82f6', 1),
		('cal_3', ?, 'custom', 'Custom', '#16a34a', 2)`, wsID, wsID)
	_ = s.Close()

	s = migrateThrough("calendar_palette_colors")
	var c1Color, c2Color, c3Color string
	_ = s.Reader().QueryRowContext(ctx, `SELECT color FROM calendars WHERE id = 'cal_1'`).Scan(&c1Color)
	_ = s.Reader().QueryRowContext(ctx, `SELECT color FROM calendars WHERE id = 'cal_2'`).Scan(&c2Color)
	_ = s.Reader().QueryRowContext(ctx, `SELECT color FROM calendars WHERE id = 'cal_3'`).Scan(&c3Color)
	if c1Color != "#3b82f6" || c3Color != "#16a34a" || c2Color == "#3b82f6" || c2Color == "#16a34a" {
		t.Fatalf("calendar_palette_colors = (c1=%q, c2=%q, c3=%q), want c1=#3b82f6 c3=#16a34a and c2 distinct", c1Color, c2Color, c3Color)
	}
	var calChangeRows int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM workspace_changes WHERE workspace_id = ? AND resource_type = 'calendar' AND resource_id = 'cal_2'`, wsID).Scan(&calChangeRows); err != nil || calChangeRows != 1 {
		t.Fatalf("calendar_palette_colors workspace_changes = (%d, %v), want 1", calChangeRows, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 17. notes_search_excerpts: clears notes_fts_entries + notes_fts for excerpt reindex
	// -------------------------------------------------------------------------
	s = migrateBefore("notes_search_excerpts")
	mustExec(s, `INSERT INTO notes_fts_entries (workspace_id, item_id) VALUES (?, 'drv_note1')`, wsID)
	_ = s.Close()

	s = migrateThrough("notes_search_excerpts")
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM notes_fts_entries`).Scan(&noteFtsCount); err != nil || noteFtsCount != 0 {
		t.Fatalf("notes_search_excerpts notes_fts_entries count = (%d, %v), want 0", noteFtsCount, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 18. mail_account_order: assigns ascending sort_position matching id ASC per workspace
	// -------------------------------------------------------------------------
	s = migrateThrough("mail_account_order")
	var posA, posB int
	_ = s.Reader().QueryRowContext(ctx, `SELECT sort_position FROM mail_accounts WHERE id = 'mac_a'`).Scan(&posA)
	_ = s.Reader().QueryRowContext(ctx, `SELECT sort_position FROM mail_accounts WHERE id = 'mac_b'`).Scan(&posB)
	if posA != 0 || posB != 1 {
		t.Fatalf("mail_account_order sort_position = (mac_a=%d, mac_b=%d), want (0, 1)", posA, posB)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 19. tasks_core: backfills task_counters, 4 default columns (valid col_ IDs), and workspace_changes
	// -------------------------------------------------------------------------
	s = migrateThrough("tasks_core")
	var nextNum int
	if err := s.Reader().QueryRowContext(ctx, `SELECT next_number FROM task_counters WHERE workspace_id = ?`, wsID).Scan(&nextNum); err != nil || nextNum != 1 {
		t.Fatalf("tasks_core next_number = (%d, %v), want 1", nextNum, err)
	}
	rows, err := s.Reader().QueryContext(ctx, `SELECT id, role FROM task_columns WHERE workspace_id = ? ORDER BY position`, wsID)
	if err != nil {
		t.Fatalf("query task_columns: %v", err)
	}
	var firstColID string
	colCount := 0
	for rows.Next() {
		var cid, role string
		if err := rows.Scan(&cid, &role); err != nil {
			t.Fatal(err)
		}
		if !id.IsValid(id.PrefixTaskColumn, cid) {
			t.Fatalf("backfilled column ID %q is not a valid col_ ID", cid)
		}
		if firstColID == "" {
			firstColID = cid
		}
		colCount++
	}
	_ = rows.Close()
	if colCount != 4 {
		t.Fatalf("tasks_core column count = %d, want 4", colCount)
	}
	var taskColChanges int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM workspace_changes WHERE workspace_id = ? AND pillar = 'tasks' AND resource_type = 'column'`, wsID).Scan(&taskColChanges); err != nil || taskColChanges != 4 {
		t.Fatalf("tasks_core workspace_changes = (%d, %v), want 4", taskColChanges, err)
	}
	// Seed a task for tasks_search backfill next.
	mustExec(s, `INSERT INTO tasks (id, workspace_id, task_number, column_id, position, title, description, created_at, updated_at) VALUES ('tsk_1', ?, 1, ?, 'a0', 'Ship release', '**Bold** markdown note', ?, ?)`, wsID, firstColID, now, now)
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 20. tasks_search: backfills tasks_fts_entries + tasks_fts with stripped markdown
	// -------------------------------------------------------------------------
	s = migrateThrough("tasks_search")
	var matchedTaskID string
	if err := s.Reader().QueryRowContext(ctx, `SELECT task_id FROM tasks_fts WHERE tasks_fts MATCH 'Bold'`).Scan(&matchedTaskID); err != nil || matchedTaskID != "tsk_1" {
		t.Fatalf("tasks_search backfill match = (%q, %v), want tsk_1", matchedTaskID, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 21. mail_thread_drafts_id: backfills thread_id on reply/forward/ref/aliased drafts
	// -------------------------------------------------------------------------
	s = migrateBefore("mail_thread_drafts_id")
	mustExec(s, `INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, role, detected_role, uidvalidity, created_at, updated_at)
		VALUES ('mfd_drafts', ?, 'mac_a', 'Drafts', 'Drafts', 'drafts', 'drafts', 1, ?, ?),
		       ('mfd_trash', ?, 'mac_a', 'Trash', 'Trash', 'trash', 'trash', 1, ?, ?)`, wsID, now, now, wsID, now, now)
	mustExec(s, `INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		message_id_header, in_reply_to, references_json, thread_id, subject, from_name, from_address, received_at, is_read, created_at, updated_at)
		VALUES ('msg_tda1', ?, 'mac_a', 'mfd_inbox', 1, 101, 'tda1@studio.example', '', '[]', 'thr_tda', 'Ridge', 'Sam', 'sam@studio.example', '2026-12-01T08:00:00.000000Z', 1, ?, ?),
		       ('msg_tda2', ?, 'mac_a', 'mfd_inbox', 1, 102, 'tda2@studio.example', 'tda1@studio.example', '["tda1@studio.example"]', 'thr_tda', 'Re: Ridge', 'Sam', 'sam@studio.example', '2026-12-01T08:30:00.000000Z', 1, ?, ?),
		       ('msg_tdold', ?, 'mac_a', 'mfd_inbox', 1, 103, 'tdold@studio.example', '', '[]', 'thr_tdold', 'Merged', 'Sam', 'sam@studio.example', '2026-12-01T08:40:00.000000Z', 1, ?, ?),
		       ('msg_tdcan', ?, 'mac_a', 'mfd_inbox', 1, 104, 'tdcan@studio.example', '', '[]', 'thr_tdcan', 'Merged', 'Sam', 'sam@studio.example', '2026-12-01T08:45:00.000000Z', 1, ?, ?)`,
		wsID, now, now, wsID, now, now, wsID, now, now, wsID, now, now)
	mustExec(s, `INSERT INTO mail_message_refs (message_id, workspace_id, mail_account_id, ref) VALUES
		('msg_tda1', ?, 'mac_a', 'tda1@studio.example'),
		('msg_tda2', ?, 'mac_a', 'tda2@studio.example'),
		('msg_tda2', ?, 'mac_a', 'tda1@studio.example')`, wsID, wsID, wsID)
	mustExec(s, `INSERT INTO mail_thread_aliases (workspace_id, old_thread_id, mail_account_id, thread_id)
		VALUES (?, 'thr_tdold', 'mac_a', 'thr_tdcan')`, wsID)
	mustExec(s, `INSERT INTO mail_drafts (id, workspace_id, mail_account_id, to_json, cc_json, bcc_json, subject, body_html, body_text, snippet, in_reply_to, references_json, source_message_id, source_kind, quote_html, version, created_at, updated_at) VALUES
		('drf_src_reply', ?, 'mac_a', '[]', '[]', '[]', 'Re: Ridge', '<p>b</p>', 'b', 's', 'tda1@studio.example', '["tda1@studio.example"]', 'msg_tda1', 'reply', '', 1, ?, '2026-12-01T09:01:00.000000Z'),
		('drf_src_fwd',   ?, 'mac_a', '[]', '[]', '[]', 'Fwd: Ridge', '<p>b</p>', 'b', 's', '', '[]', 'msg_tda1', 'forward', '', 1, ?, '2026-12-01T09:02:00.000000Z'),
		('drf_irt',       ?, 'mac_a', '[]', '[]', '[]', 'Re: Ridge', '<p>b</p>', 'b', 's', '<tda2@studio.example>', '[]', '', '', '', 1, ?, '2026-12-01T09:03:00.000000Z'),
		('drf_refs',      ?, 'mac_a', '[]', '[]', '[]', 'Re: Ridge', '<p>b</p>', 'b', 's', '', '["<tda1@studio.example>", "<gone@studio.example>"]', '', '', '', 1, ?, '2026-12-01T09:04:00.000000Z'),
		('drf_alias',     ?, 'mac_a', '[]', '[]', '[]', 'Re: Merged', '<p>b</p>', 'b', 's', '', '[]', 'msg_tdold', 'reply', '', 1, ?, '2026-12-01T09:05:00.000000Z'),
		('drf_alone',     ?, 'mac_a', '[]', '[]', '[]', 'Standalone', '<p>b</p>', 'b', 's', '', '[]', '', '', '', 1, ?, '2026-12-01T09:06:00.000000Z')`,
		wsID, now, wsID, now, wsID, now, wsID, now, wsID, now, wsID, now)
	_ = s.Close()

	s = migrateThrough("mail_thread_drafts_id")
	for did, want := range map[string]string{
		"drf_src_reply": "thr_tda",
		"drf_src_fwd":   "thr_tda",
		"drf_irt":       "thr_tda",
		"drf_refs":      "thr_tda",
		"drf_alias":     "thr_tdcan",
		"drf_alone":     "",
	} {
		var got string
		if err := s.Reader().QueryRowContext(ctx, `SELECT thread_id FROM mail_drafts WHERE id = ?`, did).Scan(&got); err != nil || got != want {
			t.Fatalf("mail_thread_drafts_id draft %s thread_id = (%q, %v), want %q", did, got, err, want)
		}
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 22. mail_signatures: backfills named signatures, disambiguates duplicates, clamps >100 chars
	// -------------------------------------------------------------------------
	s = migrateBefore("mail_signatures")
	longDisp := strings.Repeat("LongName", 15) // 120 chars
	mustExec(s, `UPDATE mail_identities SET display_name = 'Alice Smith', signature_html = '<p>Personal</p>', signature_text = 'Personal', signature_on_replies = 1 WHERE id = 'sid_a'`)
	mustExec(s, `INSERT INTO mail_identities (id, workspace_id, mail_account_id, is_primary, email, display_name, signature_html, signature_text, signature_on_replies, created_at, updated_at) VALUES
		('sid_dup',  ?, 'mac_a', 0, 'alice@alias.test', 'Alice Smith', '<p>Alias</p>', 'Alias', 0, ?, ?),
		('sid_no1',  ?, 'mac_a', 0, 'support@example.test', '', '<p>S1</p>', 'S1', 1, ?, ?),
		('sid_no2',  ?, 'mac_b', 0, 'support@example.test', '', '<p>S2</p>', 'S2', 1, ?, ?),
		('sid_emp',  ?, 'mac_a', 0, 'nosig@example.test', 'No Sig', '', '', 1, ?, ?),
		('sid_long', ?, 'mac_b', 0, 'long@example.test', ?, '<p>L</p>', 'L', 0, ?, ?)`,
		wsID, now, now, wsID, now, now, wsID, now, now, wsID, now, now, wsID, longDisp, now, now)
	_ = s.Close()

	s = migrateThrough("mail_signatures")
	for identID, want := range map[string]struct {
		name      string
		onReplies bool
	}{
		"sid_a":    {"Alice Smith (first@example.test)", true},
		"sid_dup":  {"Alice Smith (alice@alias.test)", false},
		"sid_no1":  {"support@example.test", true},
		"sid_no2":  {"support@example.test (2)", true},
		"sid_long": {longDisp[:100], false},
	} {
		var newID, replyID, sigName string
		if err := s.Reader().QueryRowContext(ctx,
			`SELECT mi.new_signature_id, mi.reply_signature_id, ms.name
			 FROM mail_identities mi JOIN mail_signatures ms ON ms.id = mi.new_signature_id
			 WHERE mi.id = ?`, identID).Scan(&newID, &replyID, &sigName); err != nil {
			t.Fatalf("mail_signatures %s: %v", identID, err)
		}
		if !id.IsValid(id.PrefixMailSignature, newID) {
			t.Fatalf("mail_signatures %s invalid sig_ ID %q", identID, newID)
		}
		if sigName != want.name {
			t.Fatalf("mail_signatures %s name = %q, want %q", identID, sigName, want.name)
		}
		if want.onReplies && replyID != newID {
			t.Fatalf("mail_signatures %s reply_signature_id = %q, want %q", identID, replyID, newID)
		}
		if !want.onReplies && replyID != "" {
			t.Fatalf("mail_signatures %s reply_signature_id = %q, want empty", identID, replyID)
		}
	}
	var empNewSig string
	if err := s.Reader().QueryRowContext(ctx, `SELECT new_signature_id FROM mail_identities WHERE id = 'sid_emp'`).Scan(&empNewSig); err != nil || empNewSig != "" {
		t.Fatalf("mail_signatures empty identity got %q (%v), want empty", empNewSig, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 23. mail_thread_drafts_bump: backfills draft_bumped_at + sort_at on newest non-draft per folder
	// -------------------------------------------------------------------------
	s = migrateBefore("mail_thread_drafts_bump")
	const (
		tbBase       = "2026-12-01T08:00:00.000000Z"
		tbNewer      = "2026-12-01T09:00:00.000000Z"
		tbDraftLocal = "2026-12-01T11:00:00.000000Z"
		tbDraftRem   = "2026-12-01T12:00:00.000000Z"
		tbResurf     = "2026-12-01T15:00:00.000000Z"
	)
	mustExec(s, `INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id, message_id_header, subject, received_at, resurfaced_at, sort_at, is_draft, created_at, updated_at) VALUES
		('msg_b1old',   ?, 'mac_a', 'mfd_inbox',  1, 201, 'thr_b1', 'b1old@ex', 'S', ?, '', ?, 0, ?, ?),
		('msg_b1new',   ?, 'mac_a', 'mfd_inbox',  1, 202, 'thr_b1', 'b1new@ex', 'S', ?, '', ?, 0, ?, ?),
		('msg_b1trash', ?, 'mac_a', 'mfd_trash',  1, 203, 'thr_b1', 'b1tr@ex',  'S', ?, '', ?, 0, ?, ?),
		('msg_b2',      ?, 'mac_a', 'mfd_inbox',  1, 204, 'thr_b2', 'b2@ex',    'S', ?, '', ?, 0, ?, ?),
		('msg_b2rem',   ?, 'mac_a', 'mfd_drafts', 1, 205, 'thr_b2', 'b2rem@ex', 'S', ?, '', ?, 1, ?, ?),
		('msg_b3',      ?, 'mac_a', 'mfd_inbox',  1, 206, 'thr_b3', 'b3@ex',    'S', ?, ?, ?, 0, ?, ?),
		('msg_b4',      ?, 'mac_a', 'mfd_inbox',  1, 207, 'thr_b4', 'b4@ex',    'S', ?, '', ?, 0, ?, ?),
		('msg_b4rem',   ?, 'mac_a', 'mfd_drafts', 1, 208, 'thr_b4', 'b4rem@ex', 'S', ?, '', ?, 1, ?, ?)`,
		wsID, tbBase, tbBase, tbBase, tbBase,
		wsID, tbNewer, tbNewer, tbNewer, tbNewer,
		wsID, tbNewer, tbNewer, tbNewer, tbNewer,
		wsID, tbBase, tbBase, tbBase, tbBase,
		wsID, tbDraftRem, tbDraftRem, tbDraftRem, tbDraftRem,
		wsID, tbBase, tbResurf, tbResurf, tbBase, tbBase,
		wsID, tbBase, tbBase, tbBase, tbBase,
		wsID, tbDraftRem, tbDraftRem, tbDraftRem, tbDraftRem)
	mustExec(s, `INSERT INTO mail_drafts (id, workspace_id, mail_account_id, thread_id, subject, snippet, created_at, updated_at) VALUES
		('drf_b1', ?, 'mac_a', 'thr_b1', 'Re: S', 'Local', ?, ?),
		('drf_b3', ?, 'mac_a', 'thr_b3', 'Re: S', 'Older', ?, ?)`,
		wsID, tbDraftLocal, tbDraftLocal, wsID, tbDraftLocal, tbDraftLocal)
	mustExec(s, `INSERT INTO mail_outbox (id, workspace_id, mail_account_id, draft_id, message_id_header, subject, envelope_from, recipients_json, raw_message, draft_json, remote_draft_account_id, remote_draft_folder, remote_draft_uidvalidity, remote_draft_uid, remote_draft_message_id, status, deliver_at, created_at, updated_at)
		VALUES ('obx_b4', ?, 'mac_a', 'drf_obx4', 'sent-b4@ex', 'Re: S', 'a@example.test', '["b@ex"]', X'', '{}', 'mac_a', 'Drafts', 1, 208, 'b4rem@ex', 'queued', ?, ?, ?)`,
		wsID, tbDraftRem, tbDraftRem, tbDraftRem)
	_ = s.Close()

	s = migrateThrough("mail_thread_drafts_bump")
	for mid, want := range map[string][2]string{
		"msg_b1old":   {"", tbBase},
		"msg_b1new":   {tbDraftLocal, tbDraftLocal},
		"msg_b1trash": {"", tbNewer},
		"msg_b2":      {tbDraftRem, tbDraftRem},
		"msg_b3":      {tbDraftLocal, tbResurf},
		"msg_b4":      {"", tbBase},
	} {
		var gotBump, gotSort string
		if err := s.Reader().QueryRowContext(ctx, `SELECT draft_bumped_at, sort_at FROM mail_messages WHERE id = ?`, mid).Scan(&gotBump, &gotSort); err != nil {
			t.Fatalf("mail_thread_drafts_bump %s: %v", mid, err)
		}
		if gotBump != want[0] || gotSort != want[1] {
			t.Fatalf("mail_thread_drafts_bump %s = (%q, %q), want (%q, %q)", mid, gotBump, gotSort, want[0], want[1])
		}
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 24. calendar_auto_apply_mail_invites: backfills auth_sender_verified = 1 where auth_dmarc_pass = 1
	// -------------------------------------------------------------------------
	s = migrateBefore("calendar_auto_apply_mail_invites")
	mustExec(s, `UPDATE mail_messages SET auth_dmarc_pass = 1 WHERE id = 'msg_1'`)
	mustExec(s, `INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id, message_id_header, in_reply_to, references_json, subject, from_name, from_address, from_json, to_json, cc_json, bcc_json, reply_to_json, sent_at, received_at, size_bytes, flags_json, is_read, is_flagged, is_answered, is_draft, has_attachments, body_structure_json, attachments_json, snippet, text_body, has_html, raw_blob_sha256, body_fetched, auth_dmarc_pass, version, created_at, updated_at) VALUES
		('msg_2', ?, 'mac_a', 'mfd_inbox', 1, 2, 'thr_2', '<m2@example.test>', '', '[]', 'Unverified', 'Eve', 'eve@example.test', '{}', '[]', '[]', '[]', '[]', ?, ?, 10, '[]', 0, 0, 0, 0, 0, '{}', '[]', '', '', 0, '', 1, 0, 1, ?, ?)`,
		wsID, now, now, now, now)
	_ = s.Close()

	s = migrateThrough("calendar_auto_apply_mail_invites")
	var v1, v2 int
	_ = s.Reader().QueryRowContext(ctx, `SELECT auth_sender_verified FROM mail_messages WHERE id = 'msg_1'`).Scan(&v1)
	_ = s.Reader().QueryRowContext(ctx, `SELECT auth_sender_verified FROM mail_messages WHERE id = 'msg_2'`).Scan(&v2)
	if v1 != 1 || v2 != 0 {
		t.Fatalf("calendar_auto_apply_mail_invites auth_sender_verified = (msg_1=%d, msg_2=%d), want (1, 0)", v1, v2)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 25. normalize_opaque_contact_uids: re-normalizes urn:uuid:<opaque> and
	//     urn:uuid:cnt_<uuid> across contacts, contact_groups,
	//     contact_group_members, and contact_trash collision-safely, and
	//     refreshes contacts_fts.groups.
	// -------------------------------------------------------------------------
	s = migrateBefore("normalize_opaque_contact_uids")
	normBookID := id.MustNew(id.PrefixAddressBook)
	mustExec(s, `INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, 'Opaque UIDs', 'opaque-uids')`, normBookID, wsID)

	const legacyUUID = "019a0000-0000-7000-8000-000000000042"
	const (
		cOpaque       = "cnt_00000000-0000-7000-8000-000000000001"
		cBareExisting = "cnt_00000000-0000-7000-8000-000000000002"
		cCollidingURN = "cnt_00000000-0000-7000-8000-000000000003"
		cCaseWin      = "cnt_00000000-0000-7000-8000-000000000004"
		cCaseLose     = "cnt_00000000-0000-7000-8000-000000000005"
		cCrossTable   = "cnt_00000000-0000-7000-8000-000000000006"
		cLegacyCnt    = "cnt_00000000-0000-7000-8000-000000000007"
		cFTSLinked    = "cnt_00000000-0000-7000-8000-000000000008"
		cBlankURN     = "cnt_00000000-0000-7000-8000-000000000009"
	)
	makePersonCard := func(uid, fn string) string {
		return "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:" + fn + "\r\nN:;" + fn + ";;;\r\nEND:VCARD\r\n"
	}
	for _, row := range []struct{ id, uid, fn string }{
		{cOpaque, "urn:uuid:imp-person-1", "Opaque One"},
		{cBareExisting, "imp-person-2", "Bare Two"},
		{cCollidingURN, "urn:uuid:imp-person-2", "Colliding Two"},
		{cCaseWin, "urn:uuid:imp-person-3", "Case Winner"},
		{cCaseLose, "URN:UUID:imp-person-3", "Case Loser"},
		{cCrossTable, "urn:uuid:shared-obj", "Cross Table"},
		{cLegacyCnt, "urn:uuid:cnt_" + legacyUUID, "Legacy Cnt"},
		{cFTSLinked, "imp-fts-person", "Cara FTS"},
		{cBlankURN, "urn:uuid: ", "Blank URN"},
	} {
		mustExec(s, `INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid) VALUES (?, ?, ?, ?, '', '', ?, ?)`,
			row.id, wsID, normBookID, row.fn, makePersonCard(row.uid, row.fn), row.uid)
	}

	const (
		gOpaque       = "cgr_00000000-0000-7000-8000-000000000001"
		gBareExisting = "cgr_00000000-0000-7000-8000-000000000002"
		gCollidingURN = "cgr_00000000-0000-7000-8000-000000000003"
		gCaseWin      = "cgr_00000000-0000-7000-8000-000000000004"
		gCaseLose     = "cgr_00000000-0000-7000-8000-000000000005"
		gSharedObj    = "cgr_00000000-0000-7000-8000-000000000006"
	)
	makeGroupCard := func(uid, fn string) string {
		return "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:" + fn + "\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nEND:VCARD\r\n"
	}
	for _, row := range []struct{ id, uid, name string }{
		{gOpaque, "urn:uuid:imp-group-1", "Observatory"},
		{gBareExisting, "imp-group-2", "Bare Group"},
		{gCollidingURN, "urn:uuid:imp-group-2", "Colliding Group"},
		{gCaseWin, "urn:uuid:imp-group-3", "Case Group Win"},
		{gCaseLose, "URN:UUID:imp-group-3", "Case Group Lose"},
		{gSharedObj, "shared-obj", "Shared Group"},
	} {
		mustExec(s, `INSERT INTO contact_groups (id, workspace_id, address_book_id, uid, name, card) VALUES (?, ?, ?, ?, ?, ?)`,
			row.id, wsID, normBookID, row.uid, row.name, makeGroupCard(row.uid, row.name))
	}

	for _, memberUID := range []string{
		"urn:uuid:imp-person-1",
		"imp-person-2",
		"urn:uuid:imp-person-2",
		"urn:uuid:imp-person-4",
		"URN:UUID:imp-person-4",
		"urn:uuid:cnt_" + legacyUUID,
		"urn:uuid:imp-fts-person",
	} {
		mustExec(s, `INSERT INTO contact_group_members (group_id, member_uid) VALUES (?, ?)`, gOpaque, memberUID)
	}

	mustExec(s, `INSERT INTO contacts_fts_entries (contact_id) VALUES (?)`, cFTSLinked)
	mustExec(s, `INSERT INTO contacts_fts (rowid, ws_token, contact_id, display_name, aliases, emails, phones, org_title, "groups", categories, notes)
		SELECT fts_rowid, ws_token, contact_id, fields->>'Name', fields->>'Aliases', fields->>'Emails', fields->>'Phones', fields->>'OrgTitle', "groups", fields->>'Categories', fields->>'Notes'
		FROM (SELECT * FROM contact_search_source WHERE contact_id = ? LIMIT -1 OFFSET 0)`, cFTSLinked)

	const cTrash = "cnt_00000000-0000-7000-8000-000000000099"
	mustExec(s, `INSERT INTO contact_trash (id, workspace_id, address_book_id, uid, first_name, last_name, organization, card, deleted_at) VALUES (?, ?, ?, ?, 'Trash', '', '', ?, '2026-01-02T00:00:00Z')`,
		cTrash, wsID, normBookID, "urn:uuid:trashed-opaque-1", makePersonCard("urn:uuid:trashed-opaque-1", "Trash"))
	_ = s.Close()

	s = migrateThrough("normalize_opaque_contact_uids")
	queryString := func(query string, args ...any) string {
		t.Helper()
		var out string
		if err := s.Reader().QueryRowContext(ctx, query, args...).Scan(&out); err != nil {
			t.Fatalf("query %q: %v", query, err)
		}
		return out
	}
	for cid, want := range map[string]string{
		cOpaque:       "imp-person-1",
		cBareExisting: "imp-person-2",
		cCollidingURN: "urn:uuid:imp-person-2",
		cCaseWin:      "imp-person-3",
		cCaseLose:     "URN:UUID:imp-person-3",
		cCrossTable:   "urn:uuid:shared-obj",
		cLegacyCnt:    legacyUUID,
		cFTSLinked:    "imp-fts-person",
		cBlankURN:     "urn:uuid: ",
	} {
		if got := queryString(`SELECT uid FROM contacts WHERE id = ?`, cid); got != want {
			t.Errorf("normalize_opaque_contact_uids contacts[%s].uid = %q, want %q", cid, got, want)
		}
	}
	for gid, want := range map[string]string{
		gOpaque:       "imp-group-1",
		gBareExisting: "imp-group-2",
		gCollidingURN: "urn:uuid:imp-group-2",
		gCaseWin:      "imp-group-3",
		gCaseLose:     "URN:UUID:imp-group-3",
		gSharedObj:    "shared-obj",
	} {
		if got := queryString(`SELECT uid FROM contact_groups WHERE id = ?`, gid); got != want {
			t.Errorf("normalize_opaque_contact_uids contact_groups[%s].uid = %q, want %q", gid, got, want)
		}
	}
	memberRows, err := s.Reader().QueryContext(ctx, `SELECT member_uid FROM contact_group_members WHERE group_id = ? ORDER BY member_uid`, gOpaque)
	if err != nil {
		t.Fatalf("query contact_group_members: %v", err)
	}
	var gotMembers []string
	for memberRows.Next() {
		var u string
		if err := memberRows.Scan(&u); err != nil {
			_ = memberRows.Close()
			t.Fatal(err)
		}
		gotMembers = append(gotMembers, u)
	}
	if err := memberRows.Err(); err != nil {
		_ = memberRows.Close()
		t.Fatal(err)
	}
	_ = memberRows.Close()
	wantMembers := []string{legacyUUID, "imp-fts-person", "imp-person-1", "imp-person-2", "imp-person-4"}
	if len(gotMembers) != len(wantMembers) {
		t.Fatalf("normalize_opaque_contact_uids members = %v, want %v", gotMembers, wantMembers)
	}
	for i := range wantMembers {
		if gotMembers[i] != wantMembers[i] {
			t.Fatalf("normalize_opaque_contact_uids members[%d] = %q, want %q (all: %v)", i, gotMembers[i], wantMembers[i], gotMembers)
		}
	}
	if got := queryString(`SELECT uid FROM contact_trash WHERE id = ?`, cTrash); got != "trashed-opaque-1" {
		t.Errorf("normalize_opaque_contact_uids contact_trash.uid = %q, want trashed-opaque-1", got)
	}
	if got := queryString(`SELECT "groups" FROM contacts_fts WHERE contact_id = ?`, cFTSLinked); got != "Observatory" {
		t.Errorf("normalize_opaque_contact_uids contacts_fts.groups = %q, want Observatory", got)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 26. carddav_uid_repair_marker: populated database gets "pending" marker.
	// -------------------------------------------------------------------------
	s = migrateThrough("carddav_uid_repair_marker")
	markerRow, err := s.Queries().GetSetting(ctx, contacts.CardDAVUIDRepairMarkerKey)
	if err != nil {
		t.Fatalf("carddav_uid_repair_marker get setting: %v", err)
	}
	if markerRow.Value != "pending" {
		t.Fatalf("carddav_uid_repair_marker populated value = %q, want pending", markerRow.Value)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 27. mail_html_text_backfill: database with a stored HTML-only message
	//     lacking text_body seeds backfill state as "pending".
	// -------------------------------------------------------------------------
	s = migrateBefore("mail_html_text_backfill")
	mustExec(s, `INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id, message_id_header, in_reply_to, references_json, subject, from_name, from_address, from_json, to_json, cc_json, bcc_json, reply_to_json, sent_at, received_at, sort_at, size_bytes, flags_json, is_read, is_flagged, is_answered, is_draft, has_attachments, body_structure_json, attachments_json, snippet, text_body, has_html, raw_blob_sha256, body_fetched, version, created_at, updated_at) VALUES
		('msg_html_backfill', ?, 'mac_a', 'mfd_inbox', 1, 99, 'thr_html_bf', '<html-bf@example.test>', '', '[]', 'HTML Newsletter', 'News', 'news@example.test', '[]', '[]', '[]', '[]', '[]', ?, ?, ?, 128, '[]', 0, 0, 0, 0, 0, '{}', '[]', 'Preview', '', 1, '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 1, 1, ?, ?)`,
		wsID, now, now, now, now, now)
	_ = s.Close()

	s = migrateThrough("mail_html_text_backfill")
	bfState, err := s.Queries().GetMailHTMLTextBackfillState(ctx)
	if err != nil {
		t.Fatalf("mail_html_text_backfill get state: %v", err)
	}
	if bfState.Status != "pending" {
		t.Fatalf("mail_html_text_backfill populated status = %q, want pending", bfState.Status)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 28. drive_fts_tags: copy-forward rebuild appends tags as the last column
	//     without losing existing body_text, rowids, or column indices.
	// -------------------------------------------------------------------------
	s = migrateBefore("drive_fts_tags")
	ftsTestWSToken := fts.WorkspaceToken(wsID)
	const (
		ftsFileRowID   = 4101
		ftsMDRowID     = 4102
		ftsFolderRowID = 4103
	)
	mustExec(s, `INSERT INTO drive_items (id, workspace_id, rel_path, name, kind, size_bytes, modified_ns, classification, scan_generation, self_write) VALUES
		('drv_md1', ?, 'Files/legacy-guide.md', 'legacy-guide.md', 'file', 64, 2, 'visible', 1, 0),
		('drv_dir1', ?, 'Files', 'Files', 'folder', 0, 2, 'visible', 1, 0)`, wsID, wsID)
	mustExec(s, `INSERT INTO drive_fts_entries (fts_rowid, workspace_id, item_id) VALUES
		(?, ?, 'drv_file1'),
		(?, ?, 'drv_md1'),
		(?, ?, 'drv_dir1')`,
		ftsFileRowID, wsID, ftsMDRowID, wsID, ftsFolderRowID, wsID)
	mustExec(s, `INSERT INTO drive_fts (rowid, ws_token, item_id, name, rel_path, extension, media_category, body_text) VALUES
		(?, ?, 'drv_file1', 'a.txt', 'Files/a.txt', 'txt', 'text', 'PreservedCopyForwardBody9012 quarterly ledger'),
		(?, ?, 'drv_md1', 'legacy-guide.md', 'Files/legacy-guide.md', 'md', 'markdown text', 'Standalone markdown body LegacyGuideToken9012'),
		(?, ?, 'drv_dir1', 'Files', 'Files', '', 'folder', NULL)`,
		ftsFileRowID, ftsTestWSToken,
		ftsMDRowID, ftsTestWSToken,
		ftsFolderRowID, ftsTestWSToken)
	mustExec(s, `INSERT INTO drive_search_state (workspace_id, schema_version, rebuilt_at) VALUES (?, 4, 1700000000)`, wsID)
	_ = s.Close()

	s = migrateThrough("drive_fts_tags")
	// Verify tags is the last column (cid 7) so highlight(2), highlight(3), and snippet(6) stay intact.
	colRows, err := s.Reader().QueryContext(ctx, `SELECT name FROM pragma_table_info('drive_fts')`)
	if err != nil {
		t.Fatalf("drive_fts_tags pragma_table_info: %v", err)
	}
	var ftsCols []string
	for colRows.Next() {
		var colName string
		if err := colRows.Scan(&colName); err != nil {
			_ = colRows.Close()
			t.Fatal(err)
		}
		ftsCols = append(ftsCols, colName)
	}
	_ = colRows.Close()
	wantCols := []string{"ws_token", "item_id", "name", "rel_path", "extension", "media_category", "body_text", "tags"}
	if strings.Join(ftsCols, ",") != strings.Join(wantCols, ",") {
		t.Fatalf("drive_fts_tags columns = %v, want %v", ftsCols, wantCols)
	}

	var gotRowID int64
	var gotItemID, gotBody, gotTags, gotHLName, gotSnippet string
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT rowid, item_id, body_text, tags,
		        highlight(drive_fts, 2, '[', ']'),
		        snippet(drive_fts, 6, '[', ']', '...', 12)
		 FROM drive_fts
		 WHERE drive_fts MATCH 'PreservedCopyForwardBody9012'`,
	).Scan(&gotRowID, &gotItemID, &gotBody, &gotTags, &gotHLName, &gotSnippet); err != nil {
		t.Fatalf("drive_fts_tags query preserved body_text: %v", err)
	}
	if gotRowID != ftsFileRowID || gotItemID != "drv_file1" || gotTags != "" ||
		!strings.Contains(gotBody, "PreservedCopyForwardBody9012") ||
		gotHLName != "a.txt" || !strings.Contains(gotSnippet, "[PreservedCopyForwardBody9012]") {
		t.Fatalf("drive_fts_tags preserved row = (rowid=%d item=%q body=%q tags=%q hl=%q snip=%q)",
			gotRowID, gotItemID, gotBody, gotTags, gotHLName, gotSnippet)
	}

	var mdRowID int64
	var mdBody, mdTags string
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT rowid, body_text, tags FROM drive_fts WHERE drive_fts MATCH 'LegacyGuideToken9012'`,
	).Scan(&mdRowID, &mdBody, &mdTags); err != nil || mdRowID != ftsMDRowID || mdTags != "" || !strings.Contains(mdBody, "LegacyGuideToken9012") {
		t.Fatalf("drive_fts_tags preserved md row = (rowid=%d body=%q tags=%q err=%v)", mdRowID, mdBody, mdTags, err)
	}

	var dirBodyNull bool
	var dirTags string
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT body_text IS NULL, tags FROM drive_fts WHERE rowid = ?`, ftsFolderRowID,
	).Scan(&dirBodyNull, &dirTags); err != nil || !dirBodyNull || dirTags != "" {
		t.Fatalf("drive_fts_tags preserved NULL body row = (isNull=%v tags=%q err=%v)", dirBodyNull, dirTags, err)
	}

	var schemaVer int
	if err := s.Reader().QueryRowContext(ctx, `SELECT schema_version FROM drive_search_state WHERE workspace_id = ?`, wsID).Scan(&schemaVer); err != nil || schemaVer != 4 {
		t.Fatalf("drive_fts_tags schema_version = (%d, %v), want 4 so startup triggers background rebuild", schemaVer, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 29. mail_outbox_pending_approval: rebuilds mail_outbox to allow
	//     pending_approval + MCP source columns while preserving existing rows,
	//     all indexes, and all four triggers intact and functional.
	// -------------------------------------------------------------------------
	s = migrateBefore("mail_outbox_pending_approval")
	mustExec(s, `INSERT INTO mail_drafts (id, workspace_id, mail_account_id, subject, created_at, updated_at) VALUES
		('drf_keep_att', ?, 'mac_a', 'With attachment', ?, ?)`, wsID, now, now)
	mustExec(s, `INSERT INTO mail_draft_attachments (id, workspace_id, draft_id, position, attached, inline, filename, content_type, size_bytes, data, created_at) VALUES
		('att_keep_1', ?, 'drf_keep_att', 0, 1, 0, 'doc.pdf', 'application/pdf', 4, X'CAFEBABE', ?),
		('att_del_outbox', ?, 'drf_gone_for_outbox', 0, 1, 0, 'gone.txt', 'text/plain', 2, X'ABCD', ?)`, wsID, now, wsID, now)
	mustExec(s, `INSERT INTO mail_outbox (
		id, workspace_id, mail_account_id, draft_id, idempotency_key,
		message_id_header, subject, envelope_from, recipients_json,
		raw_message, draft_json, status, attempts, last_error,
		deliver_at, smtp_accepted_at, sent_copy_state, version,
		created_at, updated_at,
		remote_draft_account_id, remote_draft_folder, remote_draft_uidvalidity,
		remote_draft_uid, remote_draft_message_id, remote_draft_pending_message_id,
		scheduled, calendar_event_state, calendar_event_ical
	) VALUES
		('obx_pre_queued', ?, 'mac_a', 'drf_keep_att', 'idem-pre-queued',
		 'pre-queued@example.test', 'Pre Queued', 'alice@example.test', '["bob@example.test"]',
		 X'524157', '{"to":[{"name":"Bob","address":"bob@example.test"}]}', 'queued', 0, '',
		 ?, '', 'pending', 1, ?, ?,
		 'mac_a', 'Drafts', 10, 42, 'remote-msg-1@example.test', '',
		 1, 'none', ''),
		('obx_pre_del', ?, 'mac_a', 'drf_gone_for_outbox', '',
		 'pre-del@example.test', 'Pre Del', 'alice@example.test', '["eve@example.test"]',
		 X'524157', '{"to":[{"name":"Eve","address":"eve@example.test"}]}', 'failed', 1, 'boom',
		 ?, '', 'pending', 1, ?, ?,
		 '', '', 0, 0, '', '',
		 0, 'none', '')`,
		wsID, now, now, now,
		wsID, now, now, now)
	_ = s.Close()

	s = migrateThrough("mail_outbox_pending_approval")

	// Verify existing row data was preserved and new columns defaulted cleanly.
	var (
		gotSubject, gotRemoteMsg, gotMCPKind, gotMCPID, gotMCPLabel string
		gotScheduled                                                bool
	)
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT subject, remote_draft_message_id, scheduled, mcp_source_kind, mcp_source_id, mcp_source_label
		 FROM mail_outbox WHERE id = 'obx_pre_queued'`,
	).Scan(&gotSubject, &gotRemoteMsg, &gotScheduled, &gotMCPKind, &gotMCPID, &gotMCPLabel); err != nil {
		t.Fatalf("mail_outbox_pending_approval preserved row query: %v", err)
	}
	if gotSubject != "Pre Queued" || gotRemoteMsg != "remote-msg-1@example.test" || !gotScheduled ||
		gotMCPKind != "" || gotMCPID != "" || gotMCPLabel != "" {
		t.Fatalf("mail_outbox_pending_approval preserved row = (%q, %q, %v, %q, %q, %q)",
			gotSubject, gotRemoteMsg, gotScheduled, gotMCPKind, gotMCPID, gotMCPLabel)
	}

	// Verify pending_approval + draft_id="" + non-cascading MCP columns + workspace-scoped idempotency_key work.
	mustExec(s, `INSERT INTO mail_outbox (
		id, workspace_id, mail_account_id, draft_id, idempotency_key,
		message_id_header, subject, envelope_from, recipients_json,
		raw_message, draft_json, status, deliver_at,
		mcp_source_kind, mcp_source_id, mcp_source_label, created_at, updated_at
	) VALUES (
		'obx_pending_1', ?, 'mac_a', '', 'mcp:retry-key-1',
		'pending-1@example.test', 'Pending', 'alice@example.test', '["newperson@example.test"]',
		X'524157', '{"to":[{"name":"New Person","address":"newperson@example.test"}]}', 'pending_approval', '',
		'connection', 'mcc_test_1', 'Claude Desktop', ?, ?
	)`, wsID, now, now)
	if _, err := s.Writer().ExecContext(ctx, `INSERT INTO mail_outbox (
		id, workspace_id, mail_account_id, draft_id, idempotency_key,
		message_id_header, subject, envelope_from, recipients_json,
		raw_message, draft_json, status, deliver_at,
		mcp_source_kind, mcp_source_id, mcp_source_label, created_at, updated_at
	) VALUES (
		'obx_pending_dup', ?, 'mac_a', '', 'mcp:retry-key-1',
		'pending-dup@example.test', 'Dup', 'alice@example.test', '["newperson@example.test"]',
		X'524157', '{}', 'pending_approval', '',
		'connection', 'mcc_test_1', 'Claude Desktop', ?, ?
	)`, wsID, now, now); err == nil {
		t.Fatal("expected duplicate workspace-scoped idempotency_key insert to fail")
	}

	// Verify all four triggers exist in sqlite_master.
	for _, trigName := range []string{
		"record_mail_correspondents_outbox",
		"delete_mail_draft_attachments_with_draft",
		"delete_mail_draft_attachments_with_outbox",
		"delete_mail_draft_attachments_once_sent",
	} {
		var trigCount int
		if err := s.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name = ?`, trigName,
		).Scan(&trigCount); err != nil || trigCount != 1 {
			t.Fatalf("mail_outbox_pending_approval trigger %q count = (%d, %v), want 1", trigName, trigCount, err)
		}
	}

	// Trigger 1 & 2: deleting drf_keep_att while obx_pre_queued is still unsent keeps att_keep_1;
	// accepting SMTP fires record_mail_correspondents_outbox AND delete_mail_draft_attachments_once_sent.
	mustExec(s, `DELETE FROM mail_drafts WHERE id = 'drf_keep_att'`)
	var attKeepCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_draft_attachments WHERE id = 'att_keep_1'`).Scan(&attKeepCount); err != nil || attKeepCount != 1 {
		t.Fatalf("delete_mail_draft_attachments_with_draft removed attachment still held by unsent outbox: count=%d err=%v", attKeepCount, err)
	}
	mustExec(s, `UPDATE mail_outbox SET smtp_accepted_at = ?, status = 'sent' WHERE id = 'obx_pre_queued'`, now)
	var bobCorrCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_correspondents WHERE workspace_id = ? AND address_key = 'bob@example.test'`, wsID).Scan(&bobCorrCount); err != nil || bobCorrCount != 1 {
		t.Fatalf("record_mail_correspondents_outbox did not record bob@example.test: count=%d err=%v", bobCorrCount, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_draft_attachments WHERE id = 'att_keep_1'`).Scan(&attKeepCount); err != nil || attKeepCount != 0 {
		t.Fatalf("delete_mail_draft_attachments_once_sent did not clean up att_keep_1: count=%d err=%v", attKeepCount, err)
	}

	// Trigger 3: deleting obx_pre_del (whose draft is already gone) removes att_del_outbox.
	mustExec(s, `DELETE FROM mail_outbox WHERE id = 'obx_pre_del'`)
	var attDelCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_draft_attachments WHERE id = 'att_del_outbox'`).Scan(&attDelCount); err != nil || attDelCount != 0 {
		t.Fatalf("delete_mail_draft_attachments_with_outbox did not clean up att_del_outbox: count=%d err=%v", attDelCount, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 30. mcp_core: adds users.mcp_enabled, extends oauth_clients (multi-URI +
	//     immutable purpose + CIMD/DCR metadata), rebuilds oauth_approvals (no
	//     client FK + CIMD snapshot & selected permissions) and oauth_families
	//     (purpose + nullable session_id, preserving oauth_tokens FK cascade),
	//     and creates mcp_connections and mcp_access_tokens.
	// -------------------------------------------------------------------------
	s = migrateBefore("mcp_core")
	const (
		mcpPreSessionID = "ses_01950000-0000-7000-8000-000000000030"
		mcpPreFamilyID  = "oaf_pre_mcp_core_1"
		mcpFuture       = "2027-01-01T12:00:00.000000Z"
	)
	mustExec(s, `INSERT INTO sessions (id, user_id, workspace_id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
		VALUES (?, ?, ?, 'ses-hash-mcp-30', ?, ?, ?, ?)`, mcpPreSessionID, userID, wsID, now, now, mcpFuture, mcpFuture)
	mustExec(s, `INSERT INTO oauth_approvals (approval_hash, client_id, session_id, redirect_uri, challenge, scopes, state, expires_at)
		VALUES ('appr-pre-30', 'outpost-desktop', ?, 'http://127.0.0.1:4321/oauth/callback', 'chal-30', 'workspace:read', 'st-30', ?)`, mcpPreSessionID, mcpFuture)
	mustExec(s, `INSERT INTO oauth_auth_codes (code_hash, client_id, session_id, redirect_uri, challenge, scopes, expires_at)
		VALUES ('code-pre-30', 'outpost-desktop', ?, 'http://127.0.0.1:4321/oauth/callback', 'chal-30', 'workspace:read', ?)`, mcpPreSessionID, mcpFuture)
	mustExec(s, `INSERT INTO oauth_families (id, client_id, user_id, session_id, idle_expires_at, absolute_expires_at)
		VALUES (?, 'outpost-desktop', ?, ?, ?, ?)`, mcpPreFamilyID, userID, mcpPreSessionID, mcpFuture, mcpFuture)
	mustExec(s, `INSERT INTO oauth_tokens (token_hash, family_id, kind, scopes, expires_at)
		VALUES ('tok-pre-30', ?, 'access', 'workspace:read', ?)`, mcpPreFamilyID, mcpFuture)
	_ = s.Close()

	s = migrateThrough("mcp_core")

	// Existing users default to mcp_enabled = 0.
	var mcpEnabled int
	if err := s.Reader().QueryRowContext(ctx, `SELECT mcp_enabled FROM users WHERE id = ?`, userID).Scan(&mcpEnabled); err != nil || mcpEnabled != 0 {
		t.Fatalf("mcp_core existing user mcp_enabled = (%d, %v), want 0", mcpEnabled, err)
	}

	// Built-in oauth_clients backfilled redirect_uris_json, purpose='api', registration_type='builtin'.
	var desktopURIs, desktopPurpose, desktopRegType string
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT redirect_uris_json, purpose, registration_type FROM oauth_clients WHERE id = 'outpost-desktop'`,
	).Scan(&desktopURIs, &desktopPurpose, &desktopRegType); err != nil {
		t.Fatalf("mcp_core oauth_clients backfill query: %v", err)
	}
	if desktopURIs != `["http://127.0.0.1/oauth/callback"]` || desktopPurpose != "api" || desktopRegType != "builtin" {
		t.Fatalf("mcp_core outpost-desktop = (%q, %q, %q)", desktopURIs, desktopPurpose, desktopRegType)
	}

	// oauth_clients.purpose is immutable via trigger.
	if _, err := s.Writer().ExecContext(ctx, `UPDATE oauth_clients SET purpose = 'mcp' WHERE id = 'outpost-desktop'`); err == nil {
		t.Fatal("mcp_core allowed mutating oauth_clients.purpose; expected trigger abort")
	}

	// Pre-existing oauth_approvals, oauth_auth_codes, oauth_families, and oauth_tokens survived intact.
	var apprPurpose, codePurpose, famPurpose, famSession string
	if err := s.Reader().QueryRowContext(ctx, `SELECT purpose FROM oauth_approvals WHERE approval_hash = 'appr-pre-30'`).Scan(&apprPurpose); err != nil || apprPurpose != "api" {
		t.Fatalf("mcp_core preserved approval purpose = (%q, %v), want api", apprPurpose, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT purpose FROM oauth_auth_codes WHERE code_hash = 'code-pre-30'`).Scan(&codePurpose); err != nil || codePurpose != "api" {
		t.Fatalf("mcp_core preserved code purpose = (%q, %v), want api", codePurpose, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT purpose, session_id FROM oauth_families WHERE id = ?`, mcpPreFamilyID).Scan(&famPurpose, &famSession); err != nil || famPurpose != "api" || famSession != mcpPreSessionID {
		t.Fatalf("mcp_core preserved family = (%q, %q, %v)", famPurpose, famSession, err)
	}
	var tokCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM oauth_tokens WHERE token_hash = 'tok-pre-30'`).Scan(&tokCount); err != nil || tokCount != 1 {
		t.Fatalf("mcp_core preserved token count = (%d, %v), want 1", tokCount, err)
	}

	// Unapproved CIMD client can snapshot metadata onto oauth_approvals before persisting to oauth_clients.
	const cimdClientID = "https://claude.ai/oauth/client-metadata.json"
	mustExec(s, `INSERT INTO oauth_approvals (
		approval_hash, client_id, session_id, redirect_uri, challenge, scopes, state,
		purpose, resource, cimd_metadata_json, selected_permissions_json, allowed_identity_ids_json, display_name, expires_at
	) VALUES (
		'appr-cimd-30', ?, ?, 'https://claude.ai/api/mcp/auth_callback', 'chal-cimd', 'mcp', 'st-cimd',
		'mcp', 'https://outpost.example/mcp', '{"client_name":"Claude"}', '{"notes":{"read":true}}', '[]', 'Claude', ?
	)`, cimdClientID, mcpPreSessionID, mcpFuture)

	// Persist multi-URI CIMD client on Allow, create session-decoupled MCP family (session_id IS NULL),
	// link mcp_connections and oauth_tokens, and prove deleting oauth_families cascades to both.
	mustExec(s, `INSERT INTO oauth_clients (
		id, redirect_uri, loopback, redirect_uris_json, purpose, registration_type,
		client_name, metadata_origin, grant_types_json, created_at, approved_at
	) VALUES (
		?, 'https://claude.ai/api/mcp/auth_callback', 0,
		'["https://claude.ai/api/mcp/auth_callback","https://claude.ai/alt"]',
		'mcp', 'cimd', 'Claude', 'https://claude.ai', '["authorization_code","refresh_token"]', ?, ?
	)`, cimdClientID, now, now)
	const mcpFamID = "oaf_mcp_30"
	const mcpConnID = "mcc_01950000-0000-7000-8000-000000000030"
	mustExec(s, `INSERT INTO oauth_families (id, client_id, user_id, session_id, purpose, resource, idle_expires_at, absolute_expires_at)
		VALUES (?, ?, ?, NULL, 'mcp', 'https://outpost.example/mcp', ?, ?)`, mcpFamID, cimdClientID, userID, mcpFuture, mcpFuture)
	mustExec(s, `INSERT INTO oauth_tokens (token_hash, family_id, kind, scopes, expires_at)
		VALUES ('tok-mcp-30', ?, 'access', 'mcp', ?)`, mcpFamID, mcpFuture)
	mustExec(s, `INSERT INTO mcp_connections (
		id, user_id, workspace_id, oauth_family_id, client_id, display_name, redirect_uri,
		permissions_json, allowed_identity_ids_json, created_at, updated_at, max_expires_at
	) VALUES (?, ?, ?, ?, ?, 'Claude', 'https://claude.ai/api/mcp/auth_callback', '{"notes":{"read":true}}', '[]', ?, ?, ?)`,
		mcpConnID, userID, wsID, mcpFamID, cimdClientID, now, now, mcpFuture)

	// Deleting the MCP family must cascade both oauth_tokens and mcp_connections.
	mustExec(s, `DELETE FROM oauth_families WHERE id = ?`, mcpFamID)
	var remainingMCPTok, remainingMCPConn int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM oauth_tokens WHERE family_id = ?`, mcpFamID).Scan(&remainingMCPTok); err != nil || remainingMCPTok != 0 {
		t.Fatalf("mcp_core oauth_tokens cascade count = (%d, %v), want 0", remainingMCPTok, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mcp_connections WHERE id = ?`, mcpConnID).Scan(&remainingMCPConn); err != nil || remainingMCPConn != 0 {
		t.Fatalf("mcp_core mcp_connections cascade count = (%d, %v), want 0", remainingMCPConn, err)
	}

	// Verify mcp_access_tokens insert and nullable expires_at.
	const mcpTokenID = "mct_01950000-0000-7000-8000-000000000030"
	mustExec(s, `INSERT INTO mcp_access_tokens (
		id, user_id, workspace_id, prefix, secret_mac, key_id, label,
		permissions_json, allowed_identity_ids_json, expires_at, created_at, updated_at
	) VALUES (?, ?, ?, '0123456789abcdef01234567', X'DEADBEEF', 'k1', 'Hermes', '{"notes":{"read":true}}', '[]', NULL, ?, ?)`,
		mcpTokenID, userID, wsID, now, now)
	var tokLabel string
	if err := s.Reader().QueryRowContext(ctx, `SELECT label FROM mcp_access_tokens WHERE id = ?`, mcpTokenID).Scan(&tokLabel); err != nil || tokLabel != "Hermes" {
		t.Fatalf("mcp_core mcp_access_tokens label = (%q, %v), want Hermes", tokLabel, err)
	}
	_ = s.Close()

	// Finish walking to HEAD after verifying mail_purchases migration resets
	// any previously completed mail_views_backfill_state rows to pending.
	s = migrateBefore("mail_purchases")
	const purchAcctID = "mac_01950000-0000-7000-8000-000000000099"
	mustExec(s, `INSERT INTO mail_accounts (
		id, workspace_id, provider, protocol, name, email,
		imap_host, imap_port, imap_security, imap_username,
		created_at, updated_at
	) VALUES (?, ?, 'generic', 'imap', 'Pre-959', 'pre959@example.test',
		'imap.example.test', 993, 'tls', 'pre959@example.test', ?, ?)`,
		purchAcctID, wsID, now, now)
	mustExec(s, `INSERT INTO mail_views_backfill_state (
		mail_account_id, workspace_id, status, processed_count,
		cursor_received_at, cursor_message_id, updated_at
	) VALUES (?, ?, 'completed', 42, ?, 'msg_cursor_old', ?)`,
		purchAcctID, wsID, now, now)
	_ = s.Close()

	s = migrateThrough("mail_purchases")
	var bfStatus, bfCursorAt, bfCursorID string
	var bfProcessed int64
	if err := s.Reader().QueryRowContext(ctx, `SELECT status, processed_count, cursor_received_at, cursor_message_id FROM mail_views_backfill_state WHERE mail_account_id = ?`, purchAcctID).
		Scan(&bfStatus, &bfProcessed, &bfCursorAt, &bfCursorID); err != nil {
		t.Fatalf("read mail_views_backfill_state after mail_purchases: %v", err)
	}
	if bfStatus != "pending" || bfProcessed != 0 || bfCursorAt != "" || bfCursorID != "" {
		t.Fatalf("mail_views_backfill_state after mail_purchases = (%q, %d, %q, %q), want (pending, 0, '', '')",
			bfStatus, bfProcessed, bfCursorAt, bfCursorID)
	}
	if _, err := s.Writer().ExecContext(ctx,
		`INSERT INTO mail_purchase_sender_feedback (workspace_id, sender_address, bias_level, updated_at) VALUES (?, 'bad@example.test', 0, ?)`,
		wsID, now,
	); err == nil {
		t.Fatal("expected CHECK constraint failure for bias_level = 0")
	}
	mustExec(s, `INSERT INTO mail_purchase_sender_feedback (workspace_id, sender_address, bias_level, updated_at) VALUES (?, 'ok@example.test', 1, ?)`, wsID, now)
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 31. mobile_oauth_families: rebuilds oauth_families (nullable idle/absolute
	//     expiry + created_at + device metadata + last_seen_at/last_client_ip)
	//     while preserving oauth_tokens AND mcp_connections (rows, FKs,
	//     ON DELETE CASCADE, and indexes), adds device metadata columns on
	//     oauth_approvals and oauth_auth_codes, and registers the dev redirect
	//     URI on outpost-mobile.
	// -------------------------------------------------------------------------
	s = migrateBefore("mobile_oauth_families")
	const (
		mobPreSessionID = "ses_01950000-0000-7000-8000-000000000031"
		mobPreDesktopID = "oaf_pre_mobile_desktop_31"
		mobPreMCPFamID  = "oaf_pre_mobile_mcp_31"
		mobPreMCPConnID = "mcc_01950000-0000-7000-8000-000000000031"
		mobFutureIdle   = "2027-02-01T12:00:00.000000Z"
		mobFutureAbs    = "2027-04-01T12:00:00.000000Z"
		mobMCPCreated   = "2026-11-15T08:30:00.000000Z"
		mobMCPLastUsed  = "2026-12-01T09:45:00.000000Z"
	)
	mustExec(s, `INSERT INTO sessions (id, user_id, workspace_id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
		VALUES (?, ?, ?, 'ses-hash-mob-31', ?, ?, ?, ?)`, mobPreSessionID, userID, wsID, now, now, mobFutureIdle, mobFutureAbs)
	mustExec(s, `INSERT INTO oauth_families (id, client_id, user_id, session_id, purpose, resource, idle_expires_at, absolute_expires_at)
		VALUES (?, 'outpost-desktop', ?, ?, 'api', '', ?, ?)`, mobPreDesktopID, userID, mobPreSessionID, mobFutureIdle, mobFutureAbs)
	mustExec(s, `INSERT INTO oauth_tokens (token_hash, family_id, kind, scopes, expires_at)
		VALUES ('tok-desktop-access-31', ?, 'access', 'workspace:read offline_access', ?),
		       ('tok-desktop-refresh-31', ?, 'refresh', 'workspace:read offline_access', ?)`,
		mobPreDesktopID, mobFutureIdle, mobPreDesktopID, mobFutureIdle)

	mustExec(s, `INSERT INTO oauth_families (id, client_id, user_id, session_id, purpose, resource, idle_expires_at, absolute_expires_at)
		VALUES (?, ?, ?, NULL, 'mcp', 'https://outpost.example/mcp', ?, ?)`, mobPreMCPFamID, cimdClientID, userID, mobFutureIdle, mobFutureAbs)
	mustExec(s, `INSERT INTO oauth_tokens (token_hash, family_id, kind, scopes, expires_at)
		VALUES ('tok-mcp-access-31', ?, 'access', 'mcp', ?),
		       ('tok-mcp-refresh-31', ?, 'refresh', 'mcp', ?)`,
		mobPreMCPFamID, mobFutureIdle, mobPreMCPFamID, mobFutureIdle)
	mustExec(s, `INSERT INTO mcp_connections (
		id, user_id, workspace_id, oauth_family_id, client_id, display_name, redirect_uri,
		permissions_json, allowed_identity_ids_json, created_at, updated_at, last_used_at, max_expires_at
	) VALUES (?, ?, ?, ?, ?, 'Claude Pre-Mobile', 'https://claude.ai/api/mcp/auth_callback', '{"notes":{"read":true}}', '[]', ?, ?, ?, ?)`,
		mobPreMCPConnID, userID, wsID, mobPreMCPFamID, cimdClientID, mobMCPCreated, mobMCPCreated, mobMCPLastUsed, mobFutureAbs)
	_ = s.Close()

	s = migrateThrough("mobile_oauth_families")

	// Desktop family and its tokens survived intact with exact expiry timestamps and non-empty created_at.
	var deskIdle, deskAbs sql.NullString
	var deskSession sql.NullString
	var deskCreated, deskDevName, deskDevPlatform, deskAppVer, deskLastIP string
	if err := s.Reader().QueryRowContext(ctx, `
		SELECT session_id, idle_expires_at, absolute_expires_at, created_at, device_name, device_platform, app_version, last_client_ip
		FROM oauth_families WHERE id = ?`, mobPreDesktopID,
	).Scan(&deskSession, &deskIdle, &deskAbs, &deskCreated, &deskDevName, &deskDevPlatform, &deskAppVer, &deskLastIP); err != nil {
		t.Fatalf("mobile_oauth_families desktop family query: %v", err)
	}
	if !deskSession.Valid || deskSession.String != mobPreSessionID ||
		!deskIdle.Valid || deskIdle.String != mobFutureIdle ||
		!deskAbs.Valid || deskAbs.String != mobFutureAbs ||
		deskCreated == "" || deskDevName != "" || deskDevPlatform != "" || deskAppVer != "" || deskLastIP != "" {
		t.Fatalf("mobile_oauth_families preserved desktop family = (session=%v, idle=%v, abs=%v, created=%q)", deskSession, deskIdle, deskAbs, deskCreated)
	}
	var deskTokCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM oauth_tokens WHERE family_id = ?`, mobPreDesktopID).Scan(&deskTokCount); err != nil || deskTokCount != 2 {
		t.Fatalf("mobile_oauth_families desktop token count = (%d, %v), want 2", deskTokCount, err)
	}
	// Verify preserved desktop tokens keep exact kind, scopes, and expires_at.
	for _, want := range []struct {
		hash   string
		kind   string
		scopes string
	}{
		{"tok-desktop-access-31", "access", "workspace:read offline_access"},
		{"tok-desktop-refresh-31", "refresh", "workspace:read offline_access"},
	} {
		var famID, scopes, expiresAt string
		var idleExp, absExp sql.NullString
		err := s.Reader().QueryRowContext(ctx, `
			SELECT t.family_id, t.scopes, t.expires_at, f.idle_expires_at, f.absolute_expires_at
			FROM oauth_tokens t JOIN oauth_families f ON f.id = t.family_id
			WHERE t.token_hash = ? AND t.kind = ?`, want.hash, want.kind,
		).Scan(&famID, &scopes, &expiresAt, &idleExp, &absExp)
		if err != nil {
			t.Fatalf("mobile_oauth_families desktop token(%s, %s): %v", want.hash, want.kind, err)
		}
		if famID != mobPreDesktopID || scopes != want.scopes || expiresAt != mobFutureIdle ||
			!idleExp.Valid || idleExp.String != mobFutureIdle ||
			!absExp.Valid || absExp.String != mobFutureAbs {
			t.Fatalf("mobile_oauth_families desktop token(%s) = (fam=%q, scopes=%q, exp=%q, idle=%v, abs=%v)", want.hash, famID, scopes, expiresAt, idleExp, absExp)
		}
	}

	// MCP family, tokens, and mcp_connections row survived intact, inheriting created_at & last_used_at.
	var mcpIdle, mcpAbs, mcpLastSeen sql.NullString
	var mcpFamCreated, mcpConnName, mcpConnMaxExp string
	if err := s.Reader().QueryRowContext(ctx, `
		SELECT f.idle_expires_at, f.absolute_expires_at, f.created_at, f.last_seen_at, c.display_name, c.max_expires_at
		FROM oauth_families f
		JOIN mcp_connections c ON c.oauth_family_id = f.id
		WHERE f.id = ? AND c.id = ?`, mobPreMCPFamID, mobPreMCPConnID,
	).Scan(&mcpIdle, &mcpAbs, &mcpFamCreated, &mcpLastSeen, &mcpConnName, &mcpConnMaxExp); err != nil {
		t.Fatalf("mobile_oauth_families MCP family+connection query: %v", err)
	}
	if !mcpIdle.Valid || mcpIdle.String != mobFutureIdle ||
		!mcpAbs.Valid || mcpAbs.String != mobFutureAbs ||
		mcpFamCreated != mobMCPCreated ||
		!mcpLastSeen.Valid || mcpLastSeen.String != mobMCPLastUsed ||
		mcpConnName != "Claude Pre-Mobile" || mcpConnMaxExp != mobFutureAbs {
		t.Fatalf("mobile_oauth_families preserved MCP = (idle=%v, abs=%v, created=%q, lastSeen=%v, name=%q, max=%q)",
			mcpIdle, mcpAbs, mcpFamCreated, mcpLastSeen, mcpConnName, mcpConnMaxExp)
	}
	var mcpTokCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM oauth_tokens WHERE family_id = ?`, mobPreMCPFamID).Scan(&mcpTokCount); err != nil || mcpTokCount != 2 {
		t.Fatalf("mobile_oauth_families MCP token count = (%d, %v), want 2", mcpTokCount, err)
	}
	// Verify preserved MCP tokens and connection remain intact.
	var mcpTokFam, mcpTokPurpose, mcpTokScopes string
	var mcpTokIdle, mcpTokAbs sql.NullString
	if err := s.Reader().QueryRowContext(ctx, `
		SELECT t.family_id, f.purpose, t.scopes, f.idle_expires_at, f.absolute_expires_at
		FROM oauth_tokens t JOIN oauth_families f ON f.id = t.family_id
		WHERE t.token_hash = 'tok-mcp-access-31' AND t.kind = 'access'`,
	).Scan(&mcpTokFam, &mcpTokPurpose, &mcpTokScopes, &mcpTokIdle, &mcpTokAbs); err != nil ||
		mcpTokFam != mobPreMCPFamID || mcpTokPurpose != "mcp" || mcpTokScopes != "mcp" ||
		!mcpTokIdle.Valid || mcpTokIdle.String != mobFutureIdle ||
		!mcpTokAbs.Valid || mcpTokAbs.String != mobFutureAbs {
		t.Fatalf("mobile_oauth_families MCP token = (fam=%q, purpose=%q, scopes=%q, idle=%v, abs=%v, err=%v)",
			mcpTokFam, mcpTokPurpose, mcpTokScopes, mcpTokIdle, mcpTokAbs, err)
	}
	mcpConnRow, err := s.Queries().GetMCPConnectionByFamilyID(ctx, mobPreMCPFamID)
	if err != nil || mcpConnRow.ID != mobPreMCPConnID || mcpConnRow.MaxExpiresAt != mobFutureAbs {
		t.Fatalf("mobile_oauth_families GetMCPConnectionByFamilyID = (%+v, %v)", mcpConnRow, err)
	}

	// Verify all preserved and new indexes exist after the three-table rebuild.
	for _, idxName := range []string{
		"idx_oauth_families_user",
		"idx_oauth_families_session",
		"idx_oauth_families_expiry",
		"idx_oauth_families_user_purpose",
		"idx_oauth_families_client",
		"idx_oauth_families_user_created",
		"idx_oauth_tokens_family",
		"idx_oauth_tokens_expiry",
		"idx_oauth_tokens_rotation",
		"idx_mcp_connections_user",
		"idx_mcp_connections_workspace",
		"idx_mcp_connections_client",
	} {
		var found int
		if err := s.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, idxName,
		).Scan(&found); err != nil || found != 1 {
			t.Fatalf("mobile_oauth_families missing index %q (count=%d, err=%v)", idxName, found, err)
		}
	}

	// Verify outpost-mobile accepts both store and .dev redirect URIs.
	var mobileURIs string
	if err := s.Reader().QueryRowContext(ctx, `SELECT redirect_uris_json FROM oauth_clients WHERE id = 'outpost-mobile'`).Scan(&mobileURIs); err != nil {
		t.Fatalf("mobile_oauth_families outpost-mobile query: %v", err)
	}
	if mobileURIs != `["com.tumbleweedlabs.outpost:/oauth/callback","com.tumbleweedlabs.outpost.dev:/oauth/callback"]` {
		t.Fatalf("mobile_oauth_families outpost-mobile redirect_uris_json = %q", mobileURIs)
	}

	// Verify mobile family can be inserted with NULL session_id and NULL expiry columns.
	const mobNewFamID = "oaf_mobile_new_31"
	mustExec(s, `INSERT INTO oauth_families (
		id, client_id, user_id, session_id, purpose, resource,
		idle_expires_at, absolute_expires_at,
		created_at, device_name, device_platform, app_version, last_seen_at, last_client_ip
	) VALUES (?, 'outpost-mobile', ?, NULL, 'api', '', NULL, NULL, ?, 'Maya iPhone', 'ios', '0.1.0', ?, '203.0.113.10')`,
		mobNewFamID, userID, now, now)

	// Deleting the preserved MCP family must still cascade to both oauth_tokens and mcp_connections.
	mustExec(s, `DELETE FROM oauth_families WHERE id = ?`, mobPreMCPFamID)
	var afterMCPTok, afterMCPConn int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM oauth_tokens WHERE family_id = ?`, mobPreMCPFamID).Scan(&afterMCPTok); err != nil || afterMCPTok != 0 {
		t.Fatalf("mobile_oauth_families post-rebuild oauth_tokens cascade count = (%d, %v), want 0", afterMCPTok, err)
	}
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mcp_connections WHERE id = ?`, mobPreMCPConnID).Scan(&afterMCPConn); err != nil || afterMCPConn != 0 {
		t.Fatalf("mobile_oauth_families post-rebuild mcp_connections cascade count = (%d, %v), want 0", afterMCPConn, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 32. address_book_colors: backfills color on existing local and synced
	//     Address Books (inheriting linked provider Mail Account color or next
	//     unused preset) and emits workspace_changes rows.
	// -------------------------------------------------------------------------
	s = migrateBefore("address_book_colors")
	for _, idxName := range []string{
		"contacts_workspace_sort_first",
		"contacts_workspace_sort_last",
	} {
		var found int
		if err := s.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, idxName,
		).Scan(&found); err != nil || found != 1 {
			t.Fatalf("contacts_unified_indexes missing index %q (count=%d, err=%v)", idxName, found, err)
		}
	}

	// Seed ws2ID with a mix of synced books (matching Google->Gmail, Fastmail,
	// and unmatched iCloud) plus local books exceeding the 6 presets, and seed
	// a cross-Workspace distractor iCloud Mail Account in wsID that must not
	// leak into ws2ID.
	mustExec(s, `INSERT INTO mail_accounts (
		id, workspace_id, name, email, color, provider, protocol, auth_kind,
		imap_host, imap_port, imap_security, imap_username, credential_cipher,
		state, sort_position, created_at, updated_at
	) VALUES
		('mac_bf_gmail',    ?, 'Bob Gmail',    'bob.gmail@example.test', '#F59E0B', 'gmail',    'imap', 'oauth',    'imap.gmail.com',    993, 'tls', 'bob.gmail@example.test', 'enc', 'ready', 0, ?, ?),
		('mac_bf_fm',       ?, 'Bob Fastmail', 'bob@fastmail.test',      '#3b82f6', 'fastmail', 'imap', 'password', 'imap.fastmail.com', 993, 'tls', 'bob@fastmail.test',      'enc', 'ready', 1, ?, ?),
		('mac_bf_other_ws', ?, 'Alice iCloud', 'bob@icloud.test',        '#06b6d4', 'icloud',   'imap', 'password', 'imap.mail.me.com',  993, 'tls', 'bob@icloud.test',        'enc', 'ready', 9, ?, ?)`,
		ws2ID, now, now,
		ws2ID, now, now,
		wsID, now, now,
	)
	mustExec(s, `INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES
		('scn_bf_goog', ?, 'google', 'synced'),
		('scn_bf_fm',   ?, 'caldav', 'synced'),
		('scn_bf_ic',   ?, 'caldav', 'synced')`, ws2ID, ws2ID, ws2ID)
	mustExec(s, `INSERT INTO dav_connections (
		connection_id, provider, account_label, server_url, origin, auth_kind, credential_cipher, calendar_home_url
	) VALUES
		('scn_bf_goog', 'google',   'Bob.Gmail@Example.Test', 'https://www.googleapis.com', 'https://www.googleapis.com', 'oauth2', 'enc', ''),
		('scn_bf_fm',   'fastmail', 'bob@fastmail.test',      'https://carddav.fastmail.com', 'https://carddav.fastmail.com', 'basic', 'enc', ''),
		('scn_bf_ic',   'icloud',   'bob@icloud.test',        'https://contacts.icloud.com',  'https://contacts.icloud.com',  'basic', 'enc', '')`)
	mustExec(s, `INSERT INTO address_books (id, workspace_id, name, slug, sync_connection_id) VALUES
		('abk_bf_goog', ?, 'Google Contacts', 'google-contacts', 'scn_bf_goog'),
		('abk_bf_fm',   ?, 'Fastmail',        'fastmail',        'scn_bf_fm'),
		('abk_bf_ic',   ?, 'iCloud',          'icloud',          'scn_bf_ic'),
		('abk_bf_loc1', ?, 'Local 1',         'local-1',         NULL),
		('abk_bf_loc2', ?, 'Local 2',         'local-2',         NULL),
		('abk_bf_loc3', ?, 'Local 3',         'local-3',         NULL),
		('abk_bf_loc4', ?, 'Local 4',         'local-4',         NULL),
		('abk_bf_loc5', ?, 'Local 5',         'local-5',         NULL)`,
		ws2ID, ws2ID, ws2ID, ws2ID, ws2ID, ws2ID, ws2ID, ws2ID,
	)
	var preABChangeCount int
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM workspace_changes WHERE workspace_id = ? AND pillar = 'contacts' AND resource_type = 'address_book'`, ws2ID,
	).Scan(&preABChangeCount); err != nil || preABChangeCount != 0 {
		t.Fatalf("pre address_book_colors workspace_changes count = (%d, %v), want 0", preABChangeCount, err)
	}
	_ = s.Close()

	s = migrateThrough("address_book_colors")
	wantWS2Colors := map[string]string{
		"abk_bf_goog": "#f59e0b", // inherited from Gmail Mail Account (normalized lowercase)
		"abk_bf_fm":   "#3b82f6", // inherited from Fastmail Mail Account
		"abk_bf_ic":   "#10b981", // unmatched in ws2ID (ignores wsID's icloud account) -> 1st unused preset
		"abk_bf_loc1": "#f43f5e", // 2nd unused preset
		"abk_bf_loc2": "#8b5cf6", // 3rd unused preset
		"abk_bf_loc3": "#06b6d4", // 4th unused preset
		"abk_bf_loc4": "#3b82f6", // cycles after all 6 presets taken
		"abk_bf_loc5": "#10b981", // cycles next
	}
	for bookID, wantColor := range wantWS2Colors {
		var gotColor string
		if err := s.Reader().QueryRowContext(ctx,
			`SELECT color FROM address_books WHERE workspace_id = ? AND id = ?`, ws2ID, bookID,
		).Scan(&gotColor); err != nil || gotColor != wantColor {
			t.Fatalf("address_book_colors %s = (%q, %v), want %q", bookID, gotColor, err, wantColor)
		}
		var changeCount int
		if err := s.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM workspace_changes WHERE workspace_id = ? AND pillar = 'contacts' AND resource_type = 'address_book' AND resource_id = ? AND op = 'upsert'`,
			ws2ID, bookID,
		).Scan(&changeCount); err != nil || changeCount != 1 {
			t.Fatalf("address_book_colors workspace_changes(%s) = (%d, %v), want 1", bookID, changeCount, err)
		}
	}
	// Pre-existing wsID books also received distinct palette colors and workspace_changes rows.
	var ws1BookCount, ws1DistinctColors, ws1ChangeCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*), COUNT(DISTINCT color) FROM address_books WHERE workspace_id = ?`, wsID).Scan(&ws1BookCount, &ws1DistinctColors); err != nil {
		t.Fatalf("query wsID address_books: %v", err)
	}
	if ws1BookCount < 4 || ws1DistinctColors != ws1BookCount {
		t.Fatalf("address_book_colors wsID books=%d distinct_colors=%d, want distinct presets", ws1BookCount, ws1DistinctColors)
	}
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM workspace_changes WHERE workspace_id = ? AND pillar = 'contacts' AND resource_type = 'address_book' AND op = 'upsert'`, wsID,
	).Scan(&ws1ChangeCount); err != nil || ws1ChangeCount < ws1BookCount {
		t.Fatalf("address_book_colors wsID workspace_changes = (%d, %v), want >= %d", ws1ChangeCount, err, ws1BookCount)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 33. task_waiting_on_email: rebuilds task_waiting_on allowing 'email' kind
	//     and adding mail_message_id_header / mail_account_id fallback columns
	//     while preserving existing rows, indexes, and ON DELETE CASCADE FKs.
	// -------------------------------------------------------------------------
	s = migrateBefore("task_waiting_on_email")
	mustExec(s, `INSERT INTO tasks (id, workspace_id, task_number, column_id, position, title, description, created_at, updated_at) VALUES
		('tsk_wait_cascade', ?, 2, ?, 'a1', 'Cascade task', '', ?, ?)`, wsID, firstColID, now, now)
	mustExec(s, `INSERT INTO task_waiting_on (workspace_id, task_id, kind, target_id, position, last_known_label, created_at, updated_at) VALUES
		(?, 'tsk_1', 'task', 'tsk_wait_cascade', 0, 'Cascade task', ?, ?),
		(?, 'tsk_1', 'contact', 'cnt_CARD1', 1, 'Grace Hopper', ?, ?),
		(?, 'tsk_1', 'tag', 'finance/q4', 2, 'finance/q4', ?, ?),
		(?, 'tsk_1', 'text', 'Wire transfer', 3, 'Wire transfer', ?, ?),
		(?, 'tsk_wait_cascade', 'text', 'Cascade check', 0, 'Cascade check', ?, ?)`,
		wsID, now, now,
		wsID, now, now,
		wsID, now, now,
		wsID, now, now,
		wsID, now, now,
	)
	// Pre-migration schema rejects kind = 'email'.
	if _, err := s.Writer().ExecContext(ctx,
		`INSERT INTO task_waiting_on (workspace_id, task_id, kind, target_id, position, last_known_label, created_at, updated_at)
		 VALUES (?, 'tsk_1', 'email', 'msg_1', 4, 'Quarterly Budget', ?, ?)`,
		wsID, now, now,
	); err == nil {
		t.Fatal("expected pre-migration task_waiting_on to reject kind = 'email'")
	}
	_ = s.Close()

	s = migrateThrough("task_waiting_on_email")
	// Existing rows survive intact with empty fallback columns.
	type waitRow struct {
		kind, targetID, label, msgID, acctID string
		pos                                  int64
	}
	wRows, err := s.Reader().QueryContext(ctx,
		`SELECT kind, target_id, position, last_known_label, mail_message_id_header, mail_account_id
		 FROM task_waiting_on
		 WHERE workspace_id = ? AND task_id = 'tsk_1'
		 ORDER BY position ASC`, wsID)
	if err != nil {
		t.Fatalf("query migrated task_waiting_on: %v", err)
	}
	var gotWait []waitRow
	for wRows.Next() {
		var r waitRow
		if err := wRows.Scan(&r.kind, &r.targetID, &r.pos, &r.label, &r.msgID, &r.acctID); err != nil {
			t.Fatal(err)
		}
		gotWait = append(gotWait, r)
	}
	_ = wRows.Close()
	wantWait := []waitRow{
		{kind: "task", targetID: "tsk_wait_cascade", pos: 0, label: "Cascade task"},
		{kind: "contact", targetID: "cnt_CARD1", pos: 1, label: "Grace Hopper"},
		{kind: "tag", targetID: "finance/q4", pos: 2, label: "finance/q4"},
		{kind: "text", targetID: "Wire transfer", pos: 3, label: "Wire transfer"},
	}
	if len(gotWait) != len(wantWait) {
		t.Fatalf("task_waiting_on_email preserved rows = %+v, want %+v", gotWait, wantWait)
	}
	for i := range wantWait {
		if gotWait[i] != wantWait[i] {
			t.Fatalf("task_waiting_on_email row[%d] = %+v, want %+v", i, gotWait[i], wantWait[i])
		}
	}
	// Post-migration schema accepts 'email' with fallback columns and still rejects unknown kinds.
	mustExec(s, `INSERT INTO task_waiting_on (workspace_id, task_id, kind, target_id, position, last_known_label, mail_message_id_header, mail_account_id, created_at, updated_at)
		VALUES (?, 'tsk_1', 'email', 'msg_1', 4, 'Quarterly Budget', 'm1@example.test', 'mac_a', ?, ?),
		       (?, 'tsk_wait_cascade', 'email', 'msg_1', 1, 'Quarterly Budget', 'm1@example.test', 'mac_a', ?, ?)`,
		wsID, now, now, wsID, now, now)
	if _, err := s.Writer().ExecContext(ctx,
		`INSERT INTO task_waiting_on (workspace_id, task_id, kind, target_id, position, last_known_label, created_at, updated_at)
		 VALUES (?, 'tsk_1', 'bogus', 'x', 5, 'x', ?, ?)`,
		wsID, now, now,
	); err == nil {
		t.Fatal("expected post-migration task_waiting_on to reject unknown kind 'bogus'")
	}
	// Verify all three indexes exist after rebuild.
	for _, idxName := range []string{
		"idx_task_waiting_on_workspace_task",
		"idx_task_waiting_on_workspace_target",
		"idx_task_waiting_on_workspace_message_id",
	} {
		var found int
		if err := s.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, idxName,
		).Scan(&found); err != nil || found != 1 {
			t.Fatalf("task_waiting_on_email missing index %q (count=%d, err=%v)", idxName, found, err)
		}
	}
	// Verify ON DELETE CASCADE on task_id still fires cleanly after rebuild.
	mustExec(s, `DELETE FROM tasks WHERE id = 'tsk_wait_cascade'`)
	var cascadeLeft int
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM task_waiting_on WHERE task_id = 'tsk_wait_cascade'`,
	).Scan(&cascadeLeft); err != nil || cascadeLeft != 0 {
		t.Fatalf("task_waiting_on_email post-rebuild task cascade count = (%d, %v), want 0", cascadeLeft, err)
	}
	// Verify tsk_1's rows (including the new 'email' row) remain intact.
	var tsk1WaitCount int
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM task_waiting_on WHERE task_id = 'tsk_1'`,
	).Scan(&tsk1WaitCount); err != nil || tsk1WaitCount != 5 {
		t.Fatalf("task_waiting_on_email tsk_1 row count = (%d, %v), want 5", tsk1WaitCount, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 34. drive_content_sha256_and_attribution: adds nullable content_sha256,
	//     last_modified_device_name, and last_modified_source, backfilling only
	//     64-char hex Local Disk file content_hash rows as lowercase hex while
	//     leaving S3 etag:, non-hex, empty, and folder rows NULL.
	// -------------------------------------------------------------------------
	s = migrateBefore("drive_content_sha256_and_attribution")
	const (
		localHexLower = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
		localHexUpper = "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789"
		localHexFold  = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
		s3EtagMD5     = "etag:d41d8cd98f00b204e9800998ecf8427e"
		s3Etag64      = "etag:0123456789abcdef0123456789abcdef0123456789abcdef0123456789a"
		nonHex64      = "gggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggg"
	)
	mustExec(s, `INSERT INTO drive_items (id, workspace_id, rel_path, name, kind, size_bytes, modified_ns, classification, scan_generation, self_write, content_hash) VALUES
		('itm_sha_lower', ?, 'Files/local-lower.txt', 'local-lower.txt', 'file', 10, 1, 'visible', 1, '', ?),
		('itm_sha_upper', ?, 'Files/local-upper.txt', 'local-upper.txt', 'file', 10, 1, 'visible', 1, '', ?),
		('itm_sha_s3_md5', ?, 'Files/s3-md5.txt', 's3-md5.txt', 'file', 10, 1, 'visible', 1, '', ?),
		('itm_sha_s3_64', ?, 'Files/s3-64.txt', 's3-64.txt', 'file', 10, 1, 'visible', 1, '', ?),
		('itm_sha_nonhex', ?, 'Files/nonhex.txt', 'nonhex.txt', 'file', 10, 1, 'visible', 1, '', ?),
		('itm_sha_empty', ?, 'Files/empty.txt', 'empty.txt', 'file', 10, 1, 'visible', 1, '', ''),
		('itm_sha_folder', ?, 'Files/FolderWithHash', 'FolderWithHash', 'folder', 0, 0, 'visible', 1, '', ?)`,
		wsID, localHexLower,
		wsID, localHexUpper,
		wsID, s3EtagMD5,
		wsID, s3Etag64,
		wsID, nonHex64,
		wsID,
		wsID, localHexLower)
	_ = s.Close()

	s = migrateThrough("drive_content_sha256_and_attribution")
	for _, tc := range []struct {
		id        string
		wantValid bool
		wantVal   string
	}{
		{"itm_sha_lower", true, localHexLower},
		{"itm_sha_upper", true, localHexFold},
		{"itm_sha_s3_md5", false, ""},
		{"itm_sha_s3_64", false, ""},
		{"itm_sha_nonhex", false, ""},
		{"itm_sha_empty", false, ""},
		{"itm_sha_folder", false, ""},
	} {
		var sha, dev, src sql.NullString
		if err := s.Reader().QueryRowContext(ctx,
			`SELECT content_sha256, last_modified_device_name, last_modified_source FROM drive_items WHERE id = ?`, tc.id,
		).Scan(&sha, &dev, &src); err != nil {
			t.Fatalf("query backfilled drive_items %s: %v", tc.id, err)
		}
		if sha.Valid != tc.wantValid || sha.String != tc.wantVal {
			t.Fatalf("drive_items[%s].content_sha256 = (%q, valid=%t), want (%q, valid=%t)", tc.id, sha.String, sha.Valid, tc.wantVal, tc.wantValid)
		}
		if dev.Valid || src.Valid {
			t.Fatalf("drive_items[%s] attribution = (dev=%+v, src=%+v), want both NULL after migration", tc.id, dev, src)
		}
	}
	for _, validSource := range []string{"drive", "mobile", "desktop", "web", "mcp", "server", "external"} {
		mustExec(s, `UPDATE drive_items SET last_modified_source = ?, last_modified_device_name = ? WHERE id = 'itm_sha_lower'`, validSource, "Laptop")
	}
	mustExec(s, `UPDATE drive_items SET last_modified_source = NULL, last_modified_device_name = NULL WHERE id = 'itm_sha_lower'`)
	if _, err := s.Writer().ExecContext(ctx, `UPDATE drive_items SET last_modified_source = 'bogus' WHERE id = 'itm_sha_lower'`); err == nil {
		t.Fatal("expected drive_items.last_modified_source CHECK constraint to reject 'bogus'")
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 35. address_book_trash: rebuilds contact_trash preserving rows,
	//     backfilling original_address_book_id & address_book_name, switching
	//     address_book_id to ON DELETE SET NULL, and recreating FTS & VIP triggers.
	// -------------------------------------------------------------------------
	s = migrateBefore("address_book_trash")
	preBookID := id.MustNew(id.PrefixAddressBook)
	preTrashedContactID := id.MustNew(id.PrefixContact)
	preVIPID := id.MustNew(id.PrefixMailVIP)
	preCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + contacts.NormalizeUID(preTrashedContactID) + "\r\nFN:Pre Upgrade Contact\r\nN:Contact;Pre Upgrade;;;\r\nEMAIL:pre@example.test\r\nEND:VCARD\r\n"
	mustExec(s, `INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, 'Legacy Book', 'legacy-book')`, preBookID, wsID)
	mustExec(s, `INSERT INTO contact_trash (id, workspace_id, address_book_id, uid, first_name, last_name, organization, card, groups_json, groups_text, deleted_at)
		VALUES (?, ?, ?, ?, 'Pre Upgrade', 'Contact', '', ?, '[]', 'LegacyGroup', ?)`,
		preTrashedContactID, wsID, preBookID, contacts.NormalizeUID(preTrashedContactID), preCard, now)
	mustExec(s, `INSERT INTO mail_vips (id, workspace_id, contact_id, created_at) VALUES (?, ?, ?, ?)`, preVIPID, wsID, preTrashedContactID, now)
	_ = s.Close()

	s = migrateThrough("address_book_trash")
	for _, trig := range []struct {
		tbl  string
		name string
	}{
		{"contact_trash", "index_contact_trash"},
		{"contact_trash", "unindex_contact_trash"},
		{"contact_trash", "cleanup_mail_vips_on_contact_trash_delete"},
		{"contacts", "cleanup_mail_vips_on_contact_delete"},
	} {
		var found string
		if err := s.Reader().QueryRowContext(ctx,
			`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND name = ?`,
			trig.tbl, trig.name,
		).Scan(&found); err != nil || found != trig.name {
			t.Fatalf("address_book_trash missing trigger %s.%s: err=%v", trig.tbl, trig.name, err)
		}
	}

	var backfilledOrigBookID, backfilledBookName string
	var trashBookID sql.NullString
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT original_address_book_id, address_book_name, address_book_trash_id FROM contact_trash WHERE id = ?`,
		preTrashedContactID,
	).Scan(&backfilledOrigBookID, &backfilledBookName, &trashBookID); err != nil {
		t.Fatalf("address_book_trash read upgraded row: %v", err)
	}
	if backfilledOrigBookID != preBookID || backfilledBookName != "Legacy Book" || trashBookID.Valid {
		t.Fatalf("address_book_trash upgraded row = (orig=%q, name=%q, trashBookID=%+v), want (%q, 'Legacy Book', NULL)",
			backfilledOrigBookID, backfilledBookName, trashBookID, preBookID)
	}

	// Verify ON DELETE SET NULL on address_book_id preserves the trashed contact and its snapshotted book name.
	mustExec(s, `DELETE FROM address_books WHERE id = ?`, preBookID)
	var nullBookID sql.NullString
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT address_book_id, address_book_name FROM contact_trash WHERE id = ?`,
		preTrashedContactID,
	).Scan(&nullBookID, &backfilledBookName); err != nil {
		t.Fatalf("address_book_trash read row after book delete: %v", err)
	}
	if nullBookID.Valid || backfilledBookName != "Legacy Book" {
		t.Fatalf("address_book_trash after book delete = (bookID=%+v, name=%q), want (NULL, 'Legacy Book')", nullBookID, backfilledBookName)
	}

	// Verify recreated index_contact_trash, unindex_contact_trash, and cleanup_mail_vips_on_contact_trash_delete triggers fire cleanly.
	postTrashedContactID := id.MustNew(id.PrefixContact)
	postVIPID := id.MustNew(id.PrefixMailVIP)
	postCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + contacts.NormalizeUID(postTrashedContactID) + "\r\nFN:Triggered Searchable\r\nN:Searchable;Triggered;;;\r\nEMAIL:trig@example.test\r\nEND:VCARD\r\n"
	mustExec(s, `INSERT INTO mail_vips (id, workspace_id, contact_id, created_at) VALUES (?, ?, ?, ?)`, postVIPID, wsID, postTrashedContactID, now)
	mustExec(s, `INSERT INTO contact_trash (id, workspace_id, address_book_id, original_address_book_id, address_book_name, address_book_trash_id, uid, first_name, last_name, organization, card, groups_json, groups_text, deleted_at)
		VALUES (?, ?, NULL, '', 'Legacy Book', NULL, ?, 'Triggered', 'Searchable', '', ?, '[]', '', ?)`,
		postTrashedContactID, wsID, contacts.NormalizeUID(postTrashedContactID), postCard, now)
	var ctFTSHits int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM contact_trash_fts WHERE contact_trash_fts MATCH 'Triggered'`).Scan(&ctFTSHits); err != nil || ctFTSHits != 1 {
		t.Fatalf("address_book_trash index_contact_trash FTS hits = (%d, %v), want 1", ctFTSHits, err)
	}
	mustExec(s, `DELETE FROM contact_trash WHERE id = ?`, postTrashedContactID)
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM contact_trash_fts WHERE contact_trash_fts MATCH 'Triggered'`).Scan(&ctFTSHits); err != nil || ctFTSHits != 0 {
		t.Fatalf("address_book_trash unindex_contact_trash FTS hits = (%d, %v), want 0", ctFTSHits, err)
	}
	var postVIPCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_vips WHERE id = ?`, postVIPID).Scan(&postVIPCount); err != nil || postVIPCount != 0 {
		t.Fatalf("address_book_trash post-upgrade VIP cleanup count = (%d, %v), want 0", postVIPCount, err)
	}
	mustExec(s, `DELETE FROM contact_trash WHERE id = ?`, preTrashedContactID)
	var preVIPCount int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_vips WHERE id = ?`, preVIPID).Scan(&preVIPCount); err != nil || preVIPCount != 0 {
		t.Fatalf("address_book_trash pre-upgrade VIP cleanup count = (%d, %v), want 0", preVIPCount, err)
	}
	_ = s.Close()

	// -------------------------------------------------------------------------
	// 36. calendar_trash: rebuilds calendar_event_trash preserving rows,
	//     backfilling original_calendar_id / calendar_name / calendar_color,
	//     switching calendar_id to ON DELETE SET NULL, and recreating FTS triggers.
	// -------------------------------------------------------------------------
	s = migrateBefore("calendar_trash")
	preCalID := id.MustNew(id.PrefixCalendar)
	preEvtID := id.MustNew(id.PrefixEvent)
	preEventIcal := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Test//EN\r\nBEGIN:VEVENT\r\nUID:pre-upgrade@example.test\r\nDTSTART:20270316T090000Z\r\nDTEND:20270316T100000Z\r\nSUMMARY:Pre Upgrade Review\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	mustExec(s, `INSERT INTO calendars (id, workspace_id, slug, name, color) VALUES (?, ?, 'projects', 'Projects', '#10b981')`, preCalID, wsID)
	mustExec(s, `INSERT INTO calendar_event_trash (id, workspace_id, calendar_id, uid, ical, summary, starts_at, ends_at, deleted_at)
		VALUES (?, ?, ?, 'pre-upgrade@example.test', ?, 'Pre Upgrade Review', '2027-03-16T09:00:00Z', '2027-03-16T10:00:00Z', ?)`,
		preEvtID, wsID, preCalID, preEventIcal, now)
	_ = s.Close()

	s = migrateThrough("calendar_trash")
	var origCalID, calName, calColor string
	var calTrashID sql.NullString
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT original_calendar_id, calendar_name, calendar_color, calendar_trash_id FROM calendar_event_trash WHERE id = ?`,
		preEvtID,
	).Scan(&origCalID, &calName, &calColor, &calTrashID); err != nil {
		t.Fatalf("calendar_trash read backfilled row: %v", err)
	}
	if origCalID != preCalID || calName != "Projects" || calColor != "#10b981" || calTrashID.Valid {
		t.Fatalf("calendar_trash backfill = (orig=%q, name=%q, color=%q, trashID=%+v), want (%q, 'Projects', '#10b981', NULL)",
			origCalID, calName, calColor, calTrashID, preCalID)
	}
	var preCalFTSHits int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM calendar_trash_fts WHERE calendar_trash_fts MATCH '"Pre Upgrade Review"'`).Scan(&preCalFTSHits); err != nil || preCalFTSHits != 1 {
		t.Fatalf("calendar_trash pre-upgrade FTS hits = (%d, %v), want 1", preCalFTSHits, err)
	}

	// Verify ON DELETE SET NULL on calendar_id preserves the trashed event and its snapshotted metadata.
	mustExec(s, `DELETE FROM calendars WHERE id = ?`, preCalID)
	var nullCalID sql.NullString
	if err := s.Reader().QueryRowContext(ctx,
		`SELECT calendar_id, calendar_name, calendar_color FROM calendar_event_trash WHERE id = ?`,
		preEvtID,
	).Scan(&nullCalID, &calName, &calColor); err != nil {
		t.Fatalf("calendar_trash read row after calendar delete: %v", err)
	}
	if nullCalID.Valid || calName != "Projects" || calColor != "#10b981" {
		t.Fatalf("calendar_trash after calendar delete = (calID=%+v, name=%q, color=%q), want (NULL, 'Projects', '#10b981')",
			nullCalID, calName, calColor)
	}

	// Verify recreated index_calendar_event_trash and unindex_calendar_event_trash triggers fire cleanly.
	postEvtID := id.MustNew(id.PrefixEvent)
	postEventIcal := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Test//EN\r\nBEGIN:VEVENT\r\nUID:post-upgrade@example.test\r\nDTSTART:20270320T090000Z\r\nDTEND:20270320T100000Z\r\nSUMMARY:PostTriggerToken\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	mustExec(s, `INSERT INTO calendar_event_trash (id, workspace_id, calendar_id, original_calendar_id, calendar_name, calendar_color, calendar_trash_id, uid, ical, summary, starts_at, ends_at, deleted_at)
		VALUES (?, ?, NULL, '', 'Projects', '#10b981', NULL, 'post-upgrade@example.test', ?, 'PostTriggerToken', '2027-03-20T09:00:00Z', '2027-03-20T10:00:00Z', ?)`,
		postEvtID, wsID, postEventIcal, now)
	var postCalFTSHits int
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM calendar_trash_fts WHERE calendar_trash_fts MATCH 'PostTriggerToken'`).Scan(&postCalFTSHits); err != nil || postCalFTSHits != 1 {
		t.Fatalf("calendar_trash index_calendar_event_trash hits = (%d, %v), want 1", postCalFTSHits, err)
	}
	mustExec(s, `DELETE FROM calendar_event_trash WHERE id = ?`, postEvtID)
	if err := s.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM calendar_trash_fts WHERE calendar_trash_fts MATCH 'PostTriggerToken'`).Scan(&postCalFTSHits); err != nil || postCalFTSHits != 0 {
		t.Fatalf("calendar_trash unindex_calendar_event_trash hits = (%d, %v), want 0", postCalFTSHits, err)
	}
	_ = s.Close()

	// Finish walking to HEAD so we also prove the mutated database upgrades cleanly all the way to latest.
	s = migrateUpTo(len(allMigs))
	if _, err := filepath.Glob(filepath.Join(s.PreMigrationBackupDir(), "outpost-pre-migration-*.db")); err != nil {
		t.Fatalf("pre-migration backup glob: %v", err)
	}
	// Verify migrated desktop OAuth credentials remain readable via live sqlcgen GetOAuthCredential at HEAD.
	for _, want := range []struct {
		hash   string
		kind   string
		scopes string
	}{
		{"tok-desktop-access-31", "access", "workspace:read offline_access"},
		{"tok-desktop-refresh-31", "refresh", "workspace:read offline_access"},
	} {
		cred, err := s.Queries().GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{
			TokenHash: want.hash,
			Kind:      want.kind,
		})
		if err != nil {
			t.Fatalf("HEAD GetOAuthCredential(%s, %s): %v", want.hash, want.kind, err)
		}
		if cred.FamilyID != mobPreDesktopID || cred.Scopes != want.scopes || cred.RetryAttemptID.Valid || cred.ParentRefreshHash.Valid {
			t.Fatalf("HEAD GetOAuthCredential(%s) = %+v", want.hash, cred)
		}
	}
	_ = s.Close()
}

// TestCardDAVUIDRepairMarkerEmptyDatabaseDone verifies that a freshly migrated
// empty database starts with the one-time CardDAV UID repair marker already
// marked "done".
func TestCardDAVUIDRepairMarkerEmptyDatabaseDone(t *testing.T) {
	t.Parallel()
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})
	row, err := store.Queries().GetSetting(t.Context(), contacts.CardDAVUIDRepairMarkerKey)
	if err != nil {
		t.Fatalf("get repair marker: %v", err)
	}
	if row.Value != "done" {
		t.Fatalf("repair marker on fresh empty DB = %q, want done", row.Value)
	}
}

// TestMailHTMLTextBackfillStateEmptyDatabaseCompleted verifies that a freshly
// migrated empty database starts with mail_html_text_backfill_state already
// marked "completed".
func TestMailHTMLTextBackfillStateEmptyDatabaseCompleted(t *testing.T) {
	t.Parallel()
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})
	state, err := store.Queries().GetMailHTMLTextBackfillState(t.Context())
	if err != nil {
		t.Fatalf("GetMailHTMLTextBackfillState: %v", err)
	}
	if state.Status != "completed" {
		t.Fatalf("HTML text backfill status on fresh empty DB = %q, want completed", state.Status)
	}
}

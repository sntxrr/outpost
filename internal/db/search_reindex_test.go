package db_test

import (
	"errors"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/fts"
)

func TestReindexTasksSearch(t *testing.T) {
	ctx := t.Context()

	if _, err := db.ReindexTasksSearch(ctx, nil, nil); err == nil {
		t.Fatal("expected error for nil store")
	}

	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})

	// Fails loudly when no task description converter is registered.
	db.RegisterTaskDescriptionPlainText(nil)
	if _, err := db.ReindexTasksSearch(ctx, store, nil); err == nil || !strings.Contains(err.Error(), "not registered") {
		t.Fatalf("expected error when description converter unset, got %v", err)
	}

	// Register a deterministic description projection and restore on cleanup.
	db.RegisterTaskDescriptionPlainText(func(raw string) string {
		return strings.ReplaceAll(raw, "**", "")
	})
	t.Cleanup(func() { db.RegisterTaskDescriptionPlainText(nil) })

	now := "2026-12-01T12:00:00.000000Z"
	wsID := "ws_01965f00-0000-7000-8000-000000000001"
	userID := "usr_01965f00-0000-7000-8000-000000000001"
	colID := "col_01965f00-0000-7000-8000-000000000001"
	bookID := "abk_01965f00-0000-7000-8000-000000000001"
	contactLiveID := "cnt_01965f00-0000-7000-8000-000000000001"
	contactGoneID := "cnt_01965f00-0000-7000-8000-000000000002"
	task1ID := "tsk_01965f00-0000-7000-8000-000000000001"
	task12ID := "tsk_01965f00-0000-7000-8000-000000000012"
	task105ID := "tsk_01965f00-0000-7000-8000-000000000105"

	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := store.Writer().ExecContext(ctx, query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	}

	exec(`INSERT INTO users (id, email, username, display_name, password_hash, is_admin, status, storage_slug, created_at, updated_at)
		VALUES (?, 'tasks@example.test', 'tasksuser', 'Tasks User', 'hash', 0, 'active', 'tasksuser', ?, ?)`, userID, now, now)
	exec(`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, wsID, userID, now)
	exec(`INSERT INTO task_columns (id, workspace_id, name, role, position, version, created_at, updated_at)
		VALUES (?, ?, 'Inbox', 'inbox', 'C', 1, ?, ?)`, colID, wsID, now, now)
	exec(`INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, 'Contacts', 'contacts')`, bookID, wsID)
	exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid, dav_name)
		VALUES (?, ?, ?, 'Grace', 'Hopper', 'Navy', ?, 'uid-1', 'uid-1.vcf')`,
		contactLiveID, wsID, bookID,
		"BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Admiral Grace\\, Hopper\r\nN:Hopper;Grace;;;\r\nEND:VCARD\r\n",
	)

	// Task 1: active, single-digit T-number, explicit + implicit ancestor tag, plain-text + live Contact + deleted Contact + task/tag blockers (last two must be excluded).
	exec(`INSERT INTO tasks (id, workspace_id, task_number, column_id, position, title, description, created_at, updated_at)
		VALUES (?, ?, 1, ?, 'C', 'Call plumber', 'Check **basement** valve', ?, ?)`,
		task1ID, wsID, colID, now, now)
	exec(`INSERT INTO task_tag_paths (workspace_id, task_id, path, is_explicit, updated_at) VALUES
		(?, ?, 'home', 0, ?),
		(?, ?, 'home/plumbing', 1, ?),
		(?, ?, 'urgent', 1, ?)`,
		wsID, task1ID, now,
		wsID, task1ID, now,
		wsID, task1ID, now,
	)
	exec(`INSERT INTO task_waiting_on (workspace_id, task_id, kind, target_id, position, last_known_label, created_at, updated_at) VALUES
		(?, ?, 'text', 'Vendor quote', 0, 'Vendor quote', ?, ?),
		(?, ?, 'contact', ?, 1, 'Old Stale Name', ?, ?),
		(?, ?, 'contact', ?, 2, 'Deleted Contact Snapshot', ?, ?),
		(?, ?, 'task', ?, 3, 'ExcludedTaskBlocker', ?, ?),
		(?, ?, 'tag', 'excludedtag', 4, 'ExcludedTagBlocker', ?, ?)`,
		wsID, task1ID, now, now,
		wsID, task1ID, contactLiveID, now, now,
		wsID, task1ID, contactGoneID, now, now,
		wsID, task1ID, task12ID, now, now,
		wsID, task1ID, now, now,
	)

	// Task 12: archived (still indexed so in:archive search works).
	exec(`INSERT INTO tasks (id, workspace_id, task_number, column_id, position, title, description, archived_at, created_at, updated_at)
		VALUES (?, ?, 12, ?, 'P', 'Archived taxes', 'Receipt folder', ?, ?, ?)`,
		task12ID, wsID, colID, now, now, now)

	// Task 105: trashed (still indexed so in:trash search works).
	exec(`INSERT INTO tasks (id, workspace_id, task_number, column_id, position, title, description, deleted_at, created_at, updated_at)
		VALUES (?, ?, 105, ?, 'b', 'Trashed draft', 'Old notes', ?, ?, ?)`,
		task105ID, wsID, colID, now, now, now)

	// Plant a stray orphan row directly in tasks_fts with no corresponding task.
	exec(`INSERT INTO tasks_fts (rowid, ws_token, task_id, task_ref, title, tags, description, waiting_on)
		VALUES (999999, ?, 'tsk_orphan', 'T-99', 'Ghost Task', '', '', '')`, fts.WorkspaceToken(wsID))

	// Cooperative cancel stops before rebuilding.
	if _, err := db.ReindexTasksSearch(ctx, store, func() bool { return true }); !errors.Is(err, db.ErrSearchReindexCancelled) {
		t.Fatalf("cancelled ReindexTasksSearch err = %v, want ErrSearchReindexCancelled", err)
	}

	// Full reindex rebuilds all 3 tasks and sweeps the stray orphan row.
	n, err := db.ReindexTasksSearch(ctx, store, nil)
	if err != nil {
		t.Fatalf("ReindexTasksSearch: %v", err)
	}
	if n != 3 {
		t.Fatalf("ReindexTasksSearch count = %d, want 3", n)
	}

	var ftsCount, entryCount int64
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM tasks_fts`).Scan(&ftsCount); err != nil {
		t.Fatalf("count tasks_fts: %v", err)
	}
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM tasks_fts_entries`).Scan(&entryCount); err != nil {
		t.Fatalf("count tasks_fts_entries: %v", err)
	}
	if ftsCount != 3 || entryCount != 3 {
		t.Fatalf("counts after reindex: tasks_fts=%d tasks_fts_entries=%d, want 3/3", ftsCount, entryCount)
	}

	type ftsRow struct {
		wsToken, taskRef, title, tags, desc, waitingOn string
	}
	readRow := func(taskID string) ftsRow {
		t.Helper()
		var r ftsRow
		err := store.Reader().QueryRowContext(ctx, `
			SELECT f.ws_token, f.task_ref, f.title, f.tags, f.description, f.waiting_on
			FROM tasks_fts f
			JOIN tasks_fts_entries e ON e.fts_rowid = f.rowid
			WHERE e.task_id = ? AND f.task_id = ?`, taskID, taskID,
		).Scan(&r.wsToken, &r.taskRef, &r.title, &r.tags, &r.desc, &r.waitingOn)
		if err != nil {
			t.Fatalf("read fts row for %s: %v", taskID, err)
		}
		return r
	}

	r1 := readRow(task1ID)
	if r1.wsToken != fts.WorkspaceToken(wsID) {
		t.Errorf("task1 ws_token = %q, want %q", r1.wsToken, fts.WorkspaceToken(wsID))
	}
	if r1.taskRef != "T-01 T-1" {
		t.Errorf("task1 task_ref = %q, want %q", r1.taskRef, "T-01 T-1")
	}
	if r1.title != "Call plumber" {
		t.Errorf("task1 title = %q, want %q", r1.title, "Call plumber")
	}
	if r1.tags != "home/plumbing urgent" {
		t.Errorf("task1 tags = %q, want %q", r1.tags, "home/plumbing urgent")
	}
	if r1.desc != "Check basement valve" {
		t.Errorf("task1 description = %q, want %q", r1.desc, "Check basement valve")
	}
	wantWaiting := "Vendor quote Admiral Grace, Hopper Deleted Contact Snapshot"
	if r1.waitingOn != wantWaiting {
		t.Errorf("task1 waiting_on = %q, want %q", r1.waitingOn, wantWaiting)
	}

	r12 := readRow(task12ID)
	if r12.taskRef != "T-12" || r12.title != "Archived taxes" {
		t.Errorf("task12 = %+v, want ref=T-12 title='Archived taxes'", r12)
	}

	r105 := readRow(task105ID)
	if r105.taskRef != "T-105" || r105.title != "Trashed draft" {
		t.Errorf("task105 = %+v, want ref=T-105 title='Trashed draft'", r105)
	}

	// Re-running after wiping tasks_fts (leaving tasks_fts_entries intact) restores all rows cleanly.
	exec(`DELETE FROM tasks_fts`)
	if _, err := db.ReindexTasksSearch(ctx, store, nil); err != nil {
		t.Fatalf("second ReindexTasksSearch: %v", err)
	}
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM tasks_fts`).Scan(&ftsCount); err != nil || ftsCount != 3 {
		t.Fatalf("tasks_fts count after rebuild = %d (err=%v), want 3", ftsCount, err)
	}
}

func TestReindexCalendarAndContactsTrashSearch(t *testing.T) {
	ctx := t.Context()

	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})

	prevCal := db.RegisterCalendarSearchDocuments(func(raw string) (string, error) {
		return `[{"Source":"","Start":"2027-03-16T09:00:00Z","Summary":"Trashed Standup","Location":"Room 4","Attendees":"","Description":"Agenda notes"}]`, nil
	})
	prevContacts := db.RegisterContactSearchFields(func(card string) (string, error) {
		return `{"Name":"Ada Lovelace","Aliases":"","Emails":"ada@example.test","Phones":"","OrgTitle":"Math","Categories":"","Notes":"Analytical Engine"}`, nil
	})
	t.Cleanup(func() {
		db.RegisterCalendarSearchDocuments(prevCal)
		db.RegisterContactSearchFields(prevContacts)
	})

	now := "2026-12-01T12:00:00.000000Z"
	wsID := "ws_01965f00-0000-7000-8000-000000000099"
	userID := "usr_01965f00-0000-7000-8000-000000000099"
	calID := "cal_01965f00-0000-7000-8000-000000000099"
	evtID := "evt_01965f00-0000-7000-8000-000000000099"
	bookID := "abk_01965f00-0000-7000-8000-000000000099"
	cntID := "cnt_01965f00-0000-7000-8000-000000000099"

	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := store.Writer().ExecContext(ctx, query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	}

	exec(`INSERT INTO users (id, email, username, display_name, password_hash, is_admin, status, storage_slug, created_at, updated_at)
		VALUES (?, 'trash@example.test', 'trashuser', 'Trash User', 'hash', 0, 'active', 'trashuser', ?, ?)`, userID, now, now)
	exec(`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, wsID, userID, now)
	calTrashID := "cal_01965f00-0000-7000-8000-00000000009a"
	bundledEvtID := "evt_01965f00-0000-7000-8000-00000000009a"
	orphanCalEvtID := "evt_01965f00-0000-7000-8000-00000000009b"
	exec(`INSERT INTO calendars (id, workspace_id, slug, name, color) VALUES (?, ?, 'personal', 'Personal', '#2563eb')`, calID, wsID)
	exec(`INSERT INTO calendar_trash (id, workspace_id, name, slug, color, hidden, dav_exposed, deleted_at)
		VALUES (?, ?, 'Deleted Calendar', 'deleted-cal', '#2563eb', 0, 1, ?)`, calTrashID, wsID, now)
	exec(`INSERT INTO calendar_event_trash (id, workspace_id, calendar_id, original_calendar_id, calendar_name, calendar_color, calendar_trash_id, uid, ical, summary, starts_at, deleted_at)
		VALUES (?, ?, ?, ?, 'Personal', '#2563eb', NULL, 'uid-trashed-1', 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', 'Trashed Standup', '2027-03-16T09:00:00Z', ?)`,
		evtID, wsID, calID, calID, now)
	exec(`INSERT INTO calendar_event_trash (id, workspace_id, calendar_id, original_calendar_id, calendar_name, calendar_color, calendar_trash_id, uid, ical, summary, starts_at, deleted_at)
		VALUES (?, ?, NULL, '', 'Deleted Calendar', '#2563eb', ?, 'uid-trashed-2', 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', 'Bundled Standup', '2027-03-17T09:00:00Z', ?)`,
		bundledEvtID, wsID, calTrashID, now)
	exec(`INSERT INTO calendar_event_trash (id, workspace_id, calendar_id, original_calendar_id, calendar_name, calendar_color, calendar_trash_id, uid, ical, summary, starts_at, deleted_at)
		VALUES (?, ?, NULL, '', 'Former Calendar', '#2563eb', NULL, 'uid-trashed-3', 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', 'Orphan Standup', '2027-03-18T09:00:00Z', ?)`,
		orphanCalEvtID, wsID, now)
	bookTrashID := "abk_01965f00-0000-7000-8000-00000000009a"
	bundledCntID := "cnt_01965f00-0000-7000-8000-00000000009a"
	orphanBookCntID := "cnt_01965f00-0000-7000-8000-00000000009b"

	exec(`INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, 'Personal', 'personal')`, bookID, wsID)
	exec(`INSERT INTO address_book_trash (id, workspace_id, name, slug, color, dav_exposed, groups_json, deleted_at)
		VALUES (?, ?, 'Deleted Book', 'deleted-book', '#3b82f6', 1, '[]', ?)`, bookTrashID, wsID, now)
	exec(`INSERT INTO contact_trash (id, workspace_id, address_book_id, address_book_name, address_book_trash_id, uid, first_name, last_name, card, groups_json, groups_text, deleted_at)
		VALUES (?, ?, ?, 'Personal', NULL, 'uid-cnt-1', 'Ada', 'Lovelace', 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada Lovelace\r\nEND:VCARD\r\n', '[]', 'Family', ?)`,
		cntID, wsID, bookID, now)
	exec(`INSERT INTO contact_trash (id, workspace_id, address_book_id, address_book_name, address_book_trash_id, uid, first_name, last_name, card, groups_json, groups_text, deleted_at)
		VALUES (?, ?, NULL, 'Deleted Book', ?, 'uid-cnt-2', 'Grace', 'Hopper', 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Grace Hopper\r\nEND:VCARD\r\n', '[]', 'Pioneers', ?)`,
		bundledCntID, wsID, bookTrashID, now)
	exec(`INSERT INTO contact_trash (id, workspace_id, address_book_id, address_book_name, address_book_trash_id, uid, first_name, last_name, card, groups_json, groups_text, deleted_at)
		VALUES (?, ?, NULL, 'Former Book', NULL, 'uid-cnt-3', 'Alan', 'Turing', 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Alan Turing\r\nEND:VCARD\r\n', '[]', '', ?)`,
		orphanBookCntID, wsID, now)

	// Wipe both trash FTS tables and plant orphan rows to verify full rebuild + orphan sweep.
	exec(`DELETE FROM calendar_trash_fts`)
	exec(`INSERT INTO calendar_trash_fts (ws_token, event_token, event_id, recurrence_id, starts_at, summary, location, attendees, description)
		VALUES (?, 'evtorphan', 'evt_orphan', '', '', 'Ghost Event', '', '', '')`, fts.WorkspaceToken(wsID))
	exec(`DELETE FROM contact_trash_fts`)
	exec(`INSERT INTO contact_trash_fts (ws_token, contact_token, contact_id, display_name, aliases, emails, phones, org_title, "groups", categories, notes)
		VALUES (?, 'cntorphan', 'cnt_orphan', 'Ghost Contact', '', '', '', '', '', '', '')`, fts.WorkspaceToken(wsID))

	calIndexed, err := db.ReindexCalendarSearch(ctx, store, nil)
	if err != nil {
		t.Fatalf("ReindexCalendarSearch: %v", err)
	}
	if calIndexed != 3 {
		t.Fatalf("ReindexCalendarSearch count = %d, want 3", calIndexed)
	}
	for _, wantEvtID := range []string{evtID, bundledEvtID, orphanCalEvtID} {
		var calTrashFTS int64
		if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM calendar_trash_fts WHERE event_id = ?`, wantEvtID).Scan(&calTrashFTS); err != nil || calTrashFTS != 1 {
			t.Fatalf("calendar_trash_fts count for %s = %d (err=%v), want 1", wantEvtID, calTrashFTS, err)
		}
	}
	var calTrashOrphan int64
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM calendar_trash_fts WHERE event_id = 'evt_orphan'`).Scan(&calTrashOrphan); err != nil || calTrashOrphan != 0 {
		t.Fatalf("calendar_trash_fts orphan count = %d (err=%v), want 0", calTrashOrphan, err)
	}

	cntIndexed, err := db.ReindexContactsSearch(ctx, store, nil)
	if err != nil {
		t.Fatalf("ReindexContactsSearch: %v", err)
	}
	if cntIndexed != 3 {
		t.Fatalf("ReindexContactsSearch count = %d, want 3", cntIndexed)
	}
	var cntTrashFTS int64
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM contact_trash_fts WHERE contact_id = ? AND "groups" = 'Family'`, cntID).Scan(&cntTrashFTS); err != nil || cntTrashFTS != 1 {
		t.Fatalf("contact_trash_fts count for %s = %d (err=%v), want 1", cntID, cntTrashFTS, err)
	}
	var bundledFTS int64
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM contact_trash_fts WHERE contact_id = ? AND "groups" = 'Pioneers'`, bundledCntID).Scan(&bundledFTS); err != nil || bundledFTS != 1 {
		t.Fatalf("contact_trash_fts count for bundled %s = %d (err=%v), want 1", bundledCntID, bundledFTS, err)
	}
	var orphanBookFTS int64
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM contact_trash_fts WHERE contact_id = ?`, orphanBookCntID).Scan(&orphanBookFTS); err != nil || orphanBookFTS != 1 {
		t.Fatalf("contact_trash_fts count for null-book %s = %d (err=%v), want 1", orphanBookCntID, orphanBookFTS, err)
	}
	var cntTrashOrphan int64
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM contact_trash_fts WHERE contact_id = 'cnt_orphan'`).Scan(&cntTrashOrphan); err != nil || cntTrashOrphan != 0 {
		t.Fatalf("contact_trash_fts orphan count = %d (err=%v), want 0", cntTrashOrphan, err)
	}
}

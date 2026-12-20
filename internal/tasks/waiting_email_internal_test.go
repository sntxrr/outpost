package tasks

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

type countingMailDBTX struct {
	inner       sqlcgen.DBTX
	mailQueries int
}

func (c *countingMailDBTX) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return c.inner.ExecContext(ctx, query, args...)
}

func (c *countingMailDBTX) PrepareContext(ctx context.Context, query string) (*sql.Stmt, error) {
	return c.inner.PrepareContext(ctx, query)
}

func (c *countingMailDBTX) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if strings.Contains(query, "mail_messages") {
		c.mailQueries++
	}
	return c.inner.QueryContext(ctx, query, args...)
}

func (c *countingMailDBTX) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	if strings.Contains(query, "mail_messages") {
		c.mailQueries++
	}
	return c.inner.QueryRowContext(ctx, query, args...)
}

func TestAttachTaskWaitingOnEmailBatchZeroNPlusOne(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	nowStr := db.FormatTime(now)
	clk := clock.NewFake(now)
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir(), Clock: clk})
	svc, err := NewService(Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_01950000-0000-7000-8000-000000000011"
	otherUserID := id.MustNew(id.PrefixUser)
	otherWSID := "ws_01950000-0000-7000-8000-000000000012"

	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := store.Writer().ExecContext(ctx, q, args...); err != nil {
			t.Fatalf("exec %q: %v", q, err)
		}
	}

	exec(`INSERT INTO users (id, email, username, display_name, storage_slug, created_at, updated_at) VALUES
		(?, 'alice@example.test', 'alice', 'Alice', 'alice', ?, ?),
		(?, 'bob@example.test', 'bob', 'Bob', 'bob', ?, ?)`,
		userID, nowStr, nowStr, otherUserID, nowStr, nowStr)
	exec(`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?), (?, ?, ?)`,
		wsID, userID, nowStr, otherWSID, otherUserID, nowStr)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := ProvisionNewTx(ctx, q, clk, wsID)
		return err
	}); err != nil {
		t.Fatalf("ProvisionNewTx: %v", err)
	}

	acct1 := id.MustNew(id.PrefixMailAccount)
	acct2 := id.MustNew(id.PrefixMailAccount)
	otherAcct := id.MustNew(id.PrefixMailAccount)
	for _, a := range []struct{ id, ws, name, email string }{
		{acct1, wsID, "Primary", "alice@example.test"},
		{acct2, wsID, "Mirror", "alice-mirror@example.test"},
		{otherAcct, otherWSID, "Bob", "bob@example.test"},
	} {
		exec(`INSERT INTO mail_accounts (
			id, workspace_id, name, email, color, provider, protocol, auth_kind,
			imap_host, imap_port, imap_security, imap_username, credential_cipher,
			state, sort_position, created_at, updated_at
		) VALUES (?, ?, ?, ?, '#3b82f6', 'generic', 'imap', 'password', 'imap.example.test', 993, 'tls', ?, 'enc', 'ready', 0, ?, ?)`,
			a.id, a.ws, a.name, a.email, a.email, nowStr, nowStr)
	}

	addFolder := func(ws, acct, name, role string) string {
		fid := id.MustNew(id.PrefixMailFolder)
		exec(`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, detected_role, uidvalidity, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, '/', ?, ?, 1, ?, ?)`,
			fid, ws, acct, name, name, role, role, nowStr, nowStr)
		return fid
	}
	fInbox1 := addFolder(wsID, acct1, "INBOX", "inbox")
	fArchive1 := addFolder(wsID, acct1, "Archive", "archive")
	fTrash1 := addFolder(wsID, acct1, "Trash", "trash")
	fInbox2 := addFolder(wsID, acct2, "INBOX", "inbox")
	fOtherInbox := addFolder(otherWSID, otherAcct, "INBOX", "inbox")

	var uidSeq int64
	addMsg := func(ws, acct, folder, msgIDHdr, subject, fromName, fromAddr string, recAt time.Time) (string, string) {
		uidSeq++
		mid := id.MustNew(id.PrefixMessage)
		tid := id.MustNew(id.PrefixThread)
		ts := db.FormatTime(recAt)
		exec(`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			message_id_header, subject, from_name, from_address, sent_at, received_at, sort_at,
			created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			mid, ws, acct, folder, uidSeq, tid, msgIDHdr, subject, fromName, fromAddr, ts, ts, ts, nowStr, nowStr)
		return mid, tid
	}

	// Seed 10 live direct messages + moved / trashed / deleted / cross-workspace distractors.
	var taskRes []*TaskResource
	directIDs := make([]string, 6)
	directThreads := make([]string, 6)
	for i := range directIDs {
		directIDs[i], directThreads[i] = addMsg(
			wsID, acct1, fInbox1,
			fmt.Sprintf("direct-%d@example.test", i),
			fmt.Sprintf("Direct Subject %d", i),
			"Sender", "sender@example.test",
			now.Add(time.Duration(i)*time.Minute),
		)
	}
	movedNewID, movedNewThread := addMsg(wsID, acct1, fArchive1, "moved-1@example.test", "Moved Subject", "Dana", "dana@example.test", now)
	// Preferred acct1 beats newer acct2 copy when both are live.
	tieAcct1ID, tieAcct1Thread := addMsg(wsID, acct1, fArchive1, "tie-1@example.test", "Tie Preferred", "Dana", "dana@example.test", now)
	_, _ = addMsg(wsID, acct2, fInbox2, "tie-1@example.test", "Tie Newer Other Acct", "Dana", "dana@example.test", now.Add(time.Hour))
	// Trash copy in acct1 yields to live copy in acct2.
	trashCopyID, _ := addMsg(wsID, acct1, fTrash1, "trash-live@example.test", "Trashed Copy", "Dana", "dana@example.test", now)
	acct2LiveID, acct2LiveThread := addMsg(wsID, acct2, fInbox2, "trash-live@example.test", "Live Mirror Copy", "Dana", "dana@example.test", now)
	// Trash-only copy resolves as deleted.
	trashOnlyID, _ := addMsg(wsID, acct1, fTrash1, "trash-only@example.test", "Only In Trash", "Dana", "dana@example.test", now)
	// Cross-workspace copy sharing Message-ID with Alice's deleted email must NEVER match.
	_, _ = addMsg(otherWSID, otherAcct, fOtherInbox, "cross-ws@example.test", "Bob Secret Email", "Bob", "bob@example.test", now)

	// Create 6 tasks (and 2 embedded subtasks) covering all 11 email blockers.
	var inboxColID string
	if err := store.Reader().QueryRowContext(ctx, `SELECT id FROM task_columns WHERE workspace_id = ? AND role = 'inbox'`, wsID).Scan(&inboxColID); err != nil {
		t.Fatalf("find inbox col: %v", err)
	}
	createRawTask := func(num int64, title string) string {
		tid := id.MustNew(id.PrefixTask)
		exec(`INSERT INTO tasks (id, workspace_id, task_number, column_id, position, title, description, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)`,
			tid, wsID, num, inboxColID, fmt.Sprintf("a%d", num), title, nowStr, nowStr)
		return tid
	}
	insertWaiting := func(taskID, targetID string, pos int64, label, msgIDHdr, acctID string) {
		exec(`INSERT INTO task_waiting_on (workspace_id, task_id, kind, target_id, position, last_known_label, mail_message_id_header, mail_account_id, created_at, updated_at)
			VALUES (?, ?, 'email', ?, ?, ?, ?, ?, ?, ?)`,
			wsID, taskID, targetID, pos, label, msgIDHdr, acctID, nowStr, nowStr)
	}

	for i := 0; i < 6; i++ {
		tid := createRawTask(int64(i+1), fmt.Sprintf("Task %d", i+1))
		insertWaiting(tid, directIDs[i], 0, "Old", fmt.Sprintf("direct-%d@example.test", i), acct1)
		taskRes = append(taskRes, &TaskResource{ID: tid})
	}
	// Attach extra moved/tie/trash/deleted/cross-ws blockers across tasks and a subtask.
	subID := createRawTask(10, "Subtask")
	taskRes[0].Subtasks = []TaskResource{{ID: subID}}
	insertWaiting(taskRes[0].ID, "msg_stale_moved", 1, "Moved Snapshot", "moved-1@example.test", acct1)
	insertWaiting(taskRes[1].ID, "msg_stale_tie", 1, "Tie Snapshot", "tie-1@example.test", acct1)
	insertWaiting(taskRes[2].ID, trashCopyID, 1, "Trash Live Snapshot", "trash-live@example.test", acct1)
	insertWaiting(taskRes[3].ID, trashOnlyID, 1, "Trash Only Snapshot", "trash-only@example.test", acct1)
	insertWaiting(subID, "msg_deleted_cross_ws", 0, "Alice Deleted Email", "cross-ws@example.test", acct1)

	counter := &countingMailDBTX{inner: store.Reader()}
	q := sqlcgen.New(counter)
	if err := svc.attachTaskWaitingOnTx(ctx, q, wsID, taskRes...); err != nil {
		t.Fatalf("attachTaskWaitingOnTx: %v", err)
	}

	// Strictly 2 mail_messages SQL queries total for 11 email blockers across 7 tasks/subtasks:
	// 1 batch lookup by ID + 1 batch fallback lookup by message_id_header.
	if counter.mailQueries != 2 {
		t.Fatalf("mail_messages query count = %d, want exactly 2 (zero N+1)", counter.mailQueries)
	}

	// Verify direct live resolution.
	for i := 0; i < 6; i++ {
		got := taskRes[i].WaitingOn[0]
		if got.Kind != WaitingKindEmail || got.Status != WaitingStatusLive || got.TargetID != directIDs[i] ||
			got.Label != fmt.Sprintf("Direct Subject %d", i) ||
			got.ThreadID == nil || *got.ThreadID != directThreads[i] ||
			got.AccountID == nil || *got.AccountID != acct1 ||
			got.FolderID == nil || *got.FolderID != fInbox1 {
			t.Fatalf("direct email[%d] = %+v", i, got)
		}
	}
	// Moved email heals to Archive copy.
	movedGot := taskRes[0].WaitingOn[1]
	if movedGot.Status != WaitingStatusLive || movedGot.TargetID != movedNewID ||
		movedGot.ThreadID == nil || *movedGot.ThreadID != movedNewThread ||
		movedGot.FolderID == nil || *movedGot.FolderID != fArchive1 ||
		movedGot.AccountID == nil || *movedGot.AccountID != acct1 {
		t.Fatalf("moved email = %+v, want live %s", movedGot, movedNewID)
	}
	// Tie-breaker prefers acct1 over newer acct2 copy.
	tieGot := taskRes[1].WaitingOn[1]
	if tieGot.Status != WaitingStatusLive || tieGot.TargetID != tieAcct1ID ||
		tieGot.ThreadID == nil || *tieGot.ThreadID != tieAcct1Thread ||
		tieGot.AccountID == nil || *tieGot.AccountID != acct1 {
		t.Fatalf("tie-breaker email = %+v, want acct1 %s", tieGot, tieAcct1ID)
	}
	// Trash copy in acct1 heals to live copy in acct2.
	trashLiveGot := taskRes[2].WaitingOn[1]
	if trashLiveGot.Status != WaitingStatusLive || trashLiveGot.TargetID != acct2LiveID ||
		trashLiveGot.ThreadID == nil || *trashLiveGot.ThreadID != acct2LiveThread ||
		trashLiveGot.AccountID == nil || *trashLiveGot.AccountID != acct2 ||
		trashLiveGot.FolderID == nil || *trashLiveGot.FolderID != fInbox2 {
		t.Fatalf("trash-with-live-copy email = %+v, want live acct2 %s", trashLiveGot, acct2LiveID)
	}
	// Trash-only copy resolves as deleted without click-through thread/folder IDs.
	trashOnlyGot := taskRes[3].WaitingOn[1]
	if trashOnlyGot.Status != WaitingStatusDeleted || trashOnlyGot.TargetID != trashOnlyID ||
		trashOnlyGot.Label != "Trash Only Snapshot" ||
		trashOnlyGot.ThreadID != nil || trashOnlyGot.FolderID != nil ||
		trashOnlyGot.AccountID == nil || *trashOnlyGot.AccountID != acct1 {
		t.Fatalf("trash-only email = %+v, want deleted snapshot", trashOnlyGot)
	}
	// Deleted email with cross-workspace Message-ID collision resolves as deleted (never leaks Bob's email!).
	subGot := taskRes[0].Subtasks[0].WaitingOn[0]
	if subGot.Status != WaitingStatusDeleted || subGot.TargetID != "msg_deleted_cross_ws" ||
		subGot.Label != "Alice Deleted Email" ||
		subGot.ThreadID != nil || subGot.FolderID != nil ||
		subGot.AccountID == nil || *subGot.AccountID != acct1 {
		t.Fatalf("cross-workspace deleted email = %+v, want deleted Alice snapshot", subGot)
	}

	// Verify zero fallback query is executed when all email blockers resolve live by direct ID.
	liveOnly := []*TaskResource{{ID: taskRes[4].ID}, {ID: taskRes[5].ID}}
	counterDirect := &countingMailDBTX{inner: store.Reader()}
	if err := svc.attachTaskWaitingOnTx(ctx, sqlcgen.New(counterDirect), wsID, liveOnly...); err != nil {
		t.Fatalf("attachTaskWaitingOnTx direct-only: %v", err)
	}
	if counterDirect.mailQueries != 1 {
		t.Fatalf("direct-only mail_messages query count = %d, want 1", counterDirect.mailQueries)
	}
}

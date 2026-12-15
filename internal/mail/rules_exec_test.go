package mail

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type ruleExecFixture struct {
	t      *testing.T
	store  *db.Store
	jobs   *jobs.Manager
	clk    clock.Clock
	svc    *Service
	userID string
	wsID   string
	uidSeq int64
}

func newRuleExecFixture(t *testing.T) *ruleExecFixture {
	t.Helper()
	dataDir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir})
	clk := clock.NewFake(time.Date(2026, 12, 9, 15, 0, 0, 0, time.UTC))
	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	svc, err := NewService(Options{
		Store:  store,
		Jobs:   mgr,
		Clock:  clk,
		Config: func() *config.Config { return &config.Config{DataDir: dataDir} },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	userID := id.MustNew(id.PrefixUser)
	wsID := "wks_" + strings.TrimPrefix(userID, "usr_")
	now := db.FormatTime(clk.Now().UTC())
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice", StorageSlug: "alice",
			Status: "active", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		_, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: wsID, UserID: userID, CreatedAt: now,
		})
		return err
	}); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}

	return &ruleExecFixture{
		t:      t,
		store:  store,
		jobs:   mgr,
		clk:    clk,
		svc:    svc,
		userID: userID,
		wsID:   wsID,
		uidSeq: 100,
	}
}

func (f *ruleExecFixture) exec(query string, args ...any) {
	f.t.Helper()
	if _, err := f.store.Writer().ExecContext(f.t.Context(), query, args...); err != nil {
		f.t.Fatalf("%s: %v", query, err)
	}
}

func (f *ruleExecFixture) account(protocol, name, email string) string {
	f.t.Helper()
	acctID := id.MustNew(id.PrefixMailAccount)
	now := db.FormatTime(f.clk.Now().UTC())
	f.exec(
		`INSERT INTO mail_accounts (id, workspace_id, protocol, name, email, color, provider, imap_host, imap_port, imap_security, imap_username, credential_cipher, state, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, '#3b82f6', 'generic', 'imap.example.test', 993, 'tls', ?, 'cipher', 'ready', ?, ?)`,
		acctID, f.wsID, protocol, name, email, email, now, now,
	)
	return acctID
}

func (f *ruleExecFixture) folder(acctID, name, role string, selectable bool) string {
	f.t.Helper()
	folderID := id.MustNew(id.PrefixMailFolder)
	now := db.FormatTime(f.clk.Now().UTC())
	sel := 0
	if selectable {
		sel = 1
	}
	f.exec(
		`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, detected_role, selectable, uidvalidity, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, '/', ?, ?, ?, 1, ?, ?)`,
		folderID, f.wsID, acctID, name, name, role, role, sel, now, now,
	)
	return folderID
}

type seedMsgOpts struct {
	accountID       string
	folderID        string
	fromName        string
	fromAddr        string
	subject         string
	body            string
	listID          string
	listUnsubscribe string
	uidvalidity     int64
	uid             int64
	isRead          bool
	isFlagged       bool
	pinnedAt        string
	receivedAt      string
	rawBlobSha256   string
}

func (f *ruleExecFixture) message(o seedMsgOpts) string {
	f.t.Helper()
	msgID := id.MustNew(id.PrefixMessage)
	threadID := id.MustNew(id.PrefixThread)
	uidv := o.uidvalidity
	uid := o.uid
	if uid == 0 {
		f.uidSeq++
		uid = f.uidSeq
	}
	if o.uidvalidity == 0 && o.uid >= 0 {
		uidv = 1
	}
	receivedAt := o.receivedAt
	if receivedAt == "" {
		receivedAt = db.FormatTime(f.clk.Now().UTC())
	}
	fromJSON := "[]"
	if o.fromAddr != "" || o.fromName != "" {
		raw, _ := json.Marshal([]MailAddress{{Name: o.fromName, Address: o.fromAddr}})
		fromJSON = string(raw)
	}
	f.exec(
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			message_id_header, subject, from_name, from_address, from_json, text_body,
			list_id, list_unsubscribe, received_at, sort_at,
			is_read, is_flagged, pinned_at, body_fetched, raw_blob_sha256, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
		msgID, f.wsID, o.accountID, o.folderID, uidv, uid, threadID,
		fmt.Sprintf("<%s@example.test>", msgID), o.subject, o.fromName, o.fromAddr, fromJSON, o.body,
		o.listID, o.listUnsubscribe, receivedAt, receivedAt,
		boolToInt64(o.isRead), boolToInt64(o.isFlagged), o.pinnedAt, o.rawBlobSha256, receivedAt, receivedAt,
	)
	return msgID
}

func (f *ruleExecFixture) mustGetMessage(msgID string) sqlcgen.MailMessage {
	f.t.Helper()
	row, err := f.store.Queries().GetMailMessage(f.t.Context(), sqlcgen.GetMailMessageParams{
		WorkspaceID: f.wsID,
		ID:          msgID,
	})
	if err != nil {
		f.t.Fatalf("GetMailMessage(%s): %v", msgID, err)
	}
	return row
}

func (f *ruleExecFixture) mustGetRule(ruleID string) sqlcgen.MailRule {
	f.t.Helper()
	row, err := f.store.Queries().GetMailRule(f.t.Context(), sqlcgen.GetMailRuleParams{
		WorkspaceID: f.wsID,
		ID:          ruleID,
	})
	if err != nil {
		f.t.Fatalf("GetMailRule(%s): %v", ruleID, err)
	}
	return row
}

func (f *ruleExecFixture) queuedJobsByKind(kind string) []string {
	f.t.Helper()
	rows, err := f.store.Reader().QueryContext(f.t.Context(),
		`SELECT payload_json FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'queued' ORDER BY id ASC`,
		f.wsID, kind)
	if err != nil {
		f.t.Fatalf("query jobs %s: %v", kind, err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			f.t.Fatalf("scan job: %v", err)
		}
		out = append(out, p)
	}
	return out
}

func boolPtrExec(v bool) *bool { return &v }

func TestRulesExecOrderingAndStopProcessing(t *testing.T) {
	t.Parallel()
	f := newRuleExecFixture(t)
	acct := f.account("imap", "Work", "alice@work.test")
	inbox := f.folder(acct, "INBOX", RoleInbox, true)

	// Position 0: disabled rule (must be skipped by ExecuteRulesOnMessages).
	disabledRule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Disabled trash",
		Enabled:    boolPtrExec(false),
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "invoice"}},
		Actions:    []MailRuleAction{{Type: RuleActionTrash}},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Position 1: star (no stop_processing).
	r1, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Star invoices",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "invoice"}},
		Actions:    []MailRuleAction{{Type: RuleActionStar}},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Position 2: pin + stop_processing.
	r2, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:           "Pin and stop",
		MatchMode:      RuleMatchAll,
		Conditions:     []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "invoice"}},
		Actions:        []MailRuleAction{{Type: RuleActionPin}},
		StopProcessing: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Position 3: mark_read (must NOT run because r2 stopped processing).
	r3, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Mark read after stop",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "invoice"}},
		Actions:    []MailRuleAction{{Type: RuleActionMarkRead}},
	})
	if err != nil {
		t.Fatal(err)
	}

	msgID := f.message(seedMsgOpts{
		accountID: acct,
		folderID:  inbox,
		fromAddr:  "billing@vendor.test",
		subject:   "Monthly invoice #42",
	})

	res, err := f.svc.ExecuteRulesOnMessages(t.Context(), f.wsID, []string{msgID})
	if err != nil {
		t.Fatalf("ExecuteRulesOnMessages: %v", err)
	}
	if res.MatchedCount != 1 || res.AppliedCount != 1 || res.SkippedCount != 0 {
		t.Fatalf("batch counts = %+v, want matched=1 applied=1 skipped=0", res)
	}
	if len(res.Outcomes) != 1 {
		t.Fatalf("outcomes len = %d, want 1", len(res.Outcomes))
	}
	o := res.Outcomes[0]
	if !slices.Equal(o.MatchedRuleIDs, []string{r1.ID, r2.ID}) {
		t.Fatalf("MatchedRuleIDs = %v, want [%s %s]", o.MatchedRuleIDs, r1.ID, r2.ID)
	}
	if !o.Applied || !o.Starred || !o.Pinned || o.MarkedRead || o.Moved || o.SuppressNotification() {
		t.Fatalf("unexpected outcome: %+v", o)
	}

	msg := f.mustGetMessage(msgID)
	if msg.IsFlagged != 1 || msg.PinnedAt == "" || msg.IsRead != 0 || msg.FolderID != inbox {
		t.Fatalf("msg after rules = flagged:%d pinned:%q read:%d folder:%s", msg.IsFlagged, msg.PinnedAt, msg.IsRead, msg.FolderID)
	}

	if got := f.mustGetRule(disabledRule.ID); got.MatchCount != 0 || got.LastMatchedAt.Valid {
		t.Fatalf("disabled rule stats mutated: %+v", got)
	}
	if got := f.mustGetRule(r1.ID); got.MatchCount != 1 || !got.LastMatchedAt.Valid {
		t.Fatalf("r1 stats = count:%d last:%v", got.MatchCount, got.LastMatchedAt)
	}
	if got := f.mustGetRule(r2.ID); got.MatchCount != 1 || !got.LastMatchedAt.Valid {
		t.Fatalf("r2 stats = count:%d last:%v", got.MatchCount, got.LastMatchedAt)
	}
	if got := f.mustGetRule(r3.ID); got.MatchCount != 0 || got.LastMatchedAt.Valid {
		t.Fatalf("r3 should not match after stop_processing: %+v", got)
	}

	// IMAP star action queues a durable store_flags job.
	flagJobs := f.queuedJobsByKind(KindStoreFlags)
	if len(flagJobs) != 1 {
		t.Fatalf("queued store_flags jobs = %d, want 1", len(flagJobs))
	}
}

func TestRulesExecMoveStopsLaterRulesAndDropsPin(t *testing.T) {
	t.Parallel()
	f := newRuleExecFixture(t)
	acct := f.account("imap", "Work", "alice@work.test")
	inbox := f.folder(acct, "INBOX", RoleInbox, true)
	archive := f.folder(acct, "Archive", RoleArchive, true)
	trash := f.folder(acct, "Trash", RoleTrash, true)
	receipts := f.folder(acct, "Receipts", "", true)

	// Rule 1: Pin + Star (no stop_processing).
	r1, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Pin and star",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "digest"}},
		Actions:    []MailRuleAction{{Type: RuleActionPin}, {Type: RuleActionStar}},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Rule 2: Archive (no stop_processing, but moving out of Inbox MUST drop pin and stop later rules).
	r2, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Archive digests",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "digest"}},
		Actions:    []MailRuleAction{{Type: RuleActionArchive}},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Rule 3: Mark read (must NOT run because Rule 2 moved the message out of Inbox).
	r3, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Mark read after archive",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "digest"}},
		Actions:    []MailRuleAction{{Type: RuleActionMarkRead}},
	})
	if err != nil {
		t.Fatal(err)
	}

	msgID := f.message(seedMsgOpts{
		accountID: acct,
		folderID:  inbox,
		fromAddr:  "news@example.test",
		subject:   "Weekly digest",
	})

	res, err := f.svc.ExecuteRulesOnMessages(t.Context(), f.wsID, []string{msgID})
	if err != nil {
		t.Fatalf("ExecuteRulesOnMessages: %v", err)
	}
	o := res.Outcomes[0]
	if !slices.Equal(o.MatchedRuleIDs, []string{r1.ID, r2.ID}) {
		t.Fatalf("MatchedRuleIDs = %v, want [%s %s]", o.MatchedRuleIDs, r1.ID, r2.ID)
	}
	if !o.Applied || !o.Moved || !o.Archived || o.Trashed || o.Pinned || !o.Starred || o.MarkedRead {
		t.Fatalf("unexpected outcome: %+v", o)
	}
	if !o.SuppressNotification() {
		t.Fatal("archived message must suppress notifications")
	}

	got := f.mustGetMessage(msgID)
	if got.FolderID != archive || got.PinnedAt != "" || got.IsFlagged != 1 || got.IsRead != 0 || got.Uidvalidity != 0 {
		t.Fatalf("msg after pin+star+archive = folder:%s pinned:%q flagged:%d read:%d uidv:%d",
			got.FolderID, got.PinnedAt, got.IsFlagged, got.IsRead, got.Uidvalidity)
	}
	if f.mustGetRule(r3.ID).MatchCount != 0 {
		t.Fatal("rule 3 matched after rule 2 moved message out of Inbox")
	}
	if gotMoveJobs := f.queuedJobsByKind(KindMoveMessages); len(gotMoveJobs) != 1 {
		t.Fatalf("move jobs = %d, want 1", len(gotMoveJobs))
	}
	// Star alongside move also queues store_flags with BaseUIDValidity==0 and
	// destination FolderID so wakePendingFlagWritesTx wakes it as soon as the move settles.
	gotFlagJobs := f.queuedJobsByKind(KindStoreFlags)
	if len(gotFlagJobs) != 1 {
		t.Fatalf("store_flags jobs = %d, want 1", len(gotFlagJobs))
	}
	var sfPayload storeFlagsPayload
	if err := json.Unmarshal([]byte(gotFlagJobs[0]), &sfPayload); err != nil {
		t.Fatalf("unmarshal store_flags payload: %v", err)
	}
	if len(sfPayload.Items) != 1 || sfPayload.Items[0].FolderID != archive || sfPayload.Items[0].BaseUIDValidity != 0 || sfPayload.Items[0].BaseModSeq != 0 {
		t.Fatalf("star+move store_flags item = %+v, want FolderID=%s BaseUIDValidity=0 BaseModSeq=0", sfPayload.Items, archive)
	}

	// Verify SuppressNotification for Trash (true) vs custom move_to_folder without mark_read (false).
	_, err = f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Trash promos",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "promo"}},
		Actions:    []MailRuleAction{{Type: RuleActionTrash}},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:          "File receipts",
		MailAccountID: acct,
		MatchMode:     RuleMatchAll,
		Conditions:    []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "receipt"}},
		Actions:       []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: receipts}},
	})
	if err != nil {
		t.Fatal(err)
	}

	promoID := f.message(seedMsgOpts{accountID: acct, folderID: inbox, subject: "Big promo"})
	receiptID := f.message(seedMsgOpts{accountID: acct, folderID: inbox, subject: "Coffee receipt"})
	res2, err := f.svc.ExecuteRulesOnMessages(t.Context(), f.wsID, []string{promoID, receiptID})
	if err != nil {
		t.Fatal(err)
	}
	if !res2.Outcomes[0].Trashed || !res2.Outcomes[0].SuppressNotification() || f.mustGetMessage(promoID).FolderID != trash {
		t.Fatalf("promo outcome = %+v", res2.Outcomes[0])
	}
	if !res2.Outcomes[1].Moved || res2.Outcomes[1].MovedToFolder != receipts || res2.Outcomes[1].SuppressNotification() {
		t.Fatalf("receipt outcome = %+v", res2.Outcomes[1])
	}

	// Verify a no-op move_to_folder targeting Inbox does not block a later rule's move.
	_, err = f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:          "Noop inbox move",
		MailAccountID: acct,
		MatchMode:     RuleMatchAll,
		Conditions:    []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "noop-inbox"}},
		Actions:       []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: inbox}},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Archive after noop",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "noop-inbox"}},
		Actions:    []MailRuleAction{{Type: RuleActionArchive}},
	})
	if err != nil {
		t.Fatal(err)
	}
	noopID := f.message(seedMsgOpts{accountID: acct, folderID: inbox, subject: "noop-inbox test"})
	resNoop, err := f.svc.ExecuteRulesOnMessages(t.Context(), f.wsID, []string{noopID})
	if err != nil {
		t.Fatal(err)
	}
	if !resNoop.Outcomes[0].Archived || f.mustGetMessage(noopID).FolderID != archive {
		t.Fatalf("no-op inbox move blocked later archive rule: outcome=%+v folder=%s", resNoop.Outcomes[0], f.mustGetMessage(noopID).FolderID)
	}
}

func TestRulesExecMissingTargetFolderSkippedGracefully(t *testing.T) {
	t.Parallel()
	f := newRuleExecFixture(t)
	acct := f.account("imap", "Work", "alice@work.test")
	inbox := f.folder(acct, "INBOX", RoleInbox, true)
	deletedFolder := f.folder(acct, "OldFolder", "", true)
	deletedFolder2 := f.folder(acct, "OldFolder2", "", true)

	// Rule A: move_to_folder(deletedFolder) + mark_read.
	ruleMixed, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:          "Move and read",
		MailAccountID: acct,
		MatchMode:     RuleMatchAll,
		Conditions:    []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "alpha"}},
		Actions:       []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: deletedFolder}, {Type: RuleActionMarkRead}},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Rule B: move_to_folder(deletedFolder2) only.
	ruleMoveOnly, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:          "Move only",
		MailAccountID: acct,
		MatchMode:     RuleMatchAll,
		Conditions:    []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "beta"}},
		Actions:       []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: deletedFolder2}},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Rule C: star beta (must still run after Rule B skips its deleted folder).
	ruleStarBeta, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Star beta",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "beta"}},
		Actions:    []MailRuleAction{{Type: RuleActionStar}},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Delete both target folders (or make non-selectable).
	f.exec(`DELETE FROM mail_folders WHERE id = ?`, deletedFolder)
	f.exec(`UPDATE mail_folders SET selectable = 0 WHERE id = ?`, deletedFolder2)

	alphaID := f.message(seedMsgOpts{accountID: acct, folderID: inbox, subject: "alpha notice"})
	betaID := f.message(seedMsgOpts{accountID: acct, folderID: inbox, subject: "beta notice"})

	res, err := f.svc.ExecuteRulesOnMessages(t.Context(), f.wsID, []string{alphaID, betaID})
	if err != nil {
		t.Fatalf("ExecuteRulesOnMessages: %v", err)
	}
	if res.AppliedCount != 2 || res.SkippedCount != 0 {
		t.Fatalf("res = %+v", res)
	}
	// alpha: missing move skipped gracefully, mark_read still applied.
	if !res.Outcomes[0].MoveSkipped || !res.Outcomes[0].MarkedRead || res.Outcomes[0].Moved {
		t.Fatalf("alpha outcome = %+v", res.Outcomes[0])
	}
	if got := f.mustGetMessage(alphaID); got.FolderID != inbox || got.IsRead != 1 {
		t.Fatalf("alpha msg = folder:%s read:%d", got.FolderID, got.IsRead)
	}
	// beta: Rule B's non-selectable move skipped gracefully, Rule C's star still ran.
	if !res.Outcomes[1].MoveSkipped || !res.Outcomes[1].Starred || res.Outcomes[1].Moved {
		t.Fatalf("beta outcome = %+v", res.Outcomes[1])
	}
	if got := f.mustGetMessage(betaID); got.FolderID != inbox || got.IsFlagged != 1 {
		t.Fatalf("beta msg = folder:%s flagged:%d", got.FolderID, got.IsFlagged)
	}
	if f.mustGetRule(ruleMixed.ID).MatchCount != 1 || f.mustGetRule(ruleStarBeta.ID).MatchCount != 1 {
		t.Fatalf("unexpected match counts: mixed=%d star=%d", f.mustGetRule(ruleMixed.ID).MatchCount, f.mustGetRule(ruleStarBeta.ID).MatchCount)
	}
	if f.mustGetRule(ruleMoveOnly.ID).MatchCount != 0 {
		t.Fatalf("ruleMoveOnly match_count = %d, want 0", f.mustGetRule(ruleMoveOnly.ID).MatchCount)
	}

	// RunRule directly on ruleMoveOnly (only action is unresolvable move): skipped and counted in skipped_count.
	runRes, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, ruleMoveOnly.ID, false)
	if err != nil {
		t.Fatalf("RunRule on broken rule: %v", err)
	}
	if runRes.MatchedCount != 1 || runRes.AppliedCount != 0 || runRes.SkippedCount != 1 || runRes.Truncated {
		t.Fatalf("runRes = %+v, want matched=1 applied=0 skipped=1", runRes)
	}
}

func TestRulesExecMidMoveSkippedWithoutAbortingBatch(t *testing.T) {
	t.Parallel()
	f := newRuleExecFixture(t)
	acct := f.account("imap", "Work", "alice@work.test")
	inbox := f.folder(acct, "INBOX", RoleInbox, true)
	archive := f.folder(acct, "Archive", RoleArchive, true)

	rule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Archive reports",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "report"}},
		Actions:    []MailRuleAction{{Type: RuleActionArchive}, {Type: RuleActionMarkRead}},
	})
	if err != nil {
		t.Fatal(err)
	}

	msg1 := f.message(seedMsgOpts{accountID: acct, folderID: inbox, subject: "report 1", uidvalidity: 1, uid: 101})
	msgMidMove := f.message(seedMsgOpts{accountID: acct, folderID: inbox, subject: "report 2 mid-move", uidvalidity: 0, uid: -1})
	msg3 := f.message(seedMsgOpts{accountID: acct, folderID: inbox, subject: "report 3", uidvalidity: 1, uid: 103})

	runRes, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, rule.ID, false)
	if err != nil {
		t.Fatalf("RunRule: %v", err)
	}
	if runRes.MatchedCount != 3 || runRes.AppliedCount != 2 || runRes.SkippedCount != 1 || runRes.Truncated {
		t.Fatalf("runRes = %+v, want matched=3 applied=2 skipped=1", runRes)
	}

	if got := f.mustGetMessage(msg1); got.FolderID != archive || got.IsRead != 1 {
		t.Fatalf("msg1 not archived+read: folder=%s read=%d", got.FolderID, got.IsRead)
	}
	if got := f.mustGetMessage(msgMidMove); got.FolderID != inbox || got.IsRead != 0 || got.Uidvalidity != 0 {
		t.Fatalf("mid-move msg should remain untouched: folder=%s read=%d uidv=%d", got.FolderID, got.IsRead, got.Uidvalidity)
	}
	if got := f.mustGetMessage(msg3); got.FolderID != archive || got.IsRead != 1 {
		t.Fatalf("msg3 not archived+read: folder=%s read=%d", got.FolderID, got.IsRead)
	}
	if gotRule := f.mustGetRule(rule.ID); gotRule.MatchCount != 2 || !gotRule.LastMatchedAt.Valid {
		t.Fatalf("rule stats = count:%d last:%v, want 2", gotRule.MatchCount, gotRule.LastMatchedAt)
	}

	// Verify the move job carries exactly msg1 and msg3 with Seen=true, and zero store_flags jobs.
	moveJobs := f.queuedJobsByKind(KindMoveMessages)
	if len(moveJobs) != 1 {
		t.Fatalf("move jobs = %d, want 1", len(moveJobs))
	}
	var payload moveJobPayload
	if err := json.Unmarshal([]byte(moveJobs[0]), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Items) != 2 {
		t.Fatalf("move job items = %d, want 2: %+v", len(payload.Items), payload.Items)
	}
	for _, it := range payload.Items {
		if !it.Seen || it.MessageID == msgMidMove {
			t.Fatalf("unexpected move job item: %+v", it)
		}
	}
	if flagJobs := f.queuedJobsByKind(KindStoreFlags); len(flagJobs) != 0 {
		t.Fatalf("expected 0 store_flags jobs when move handles mark_read, got %d", len(flagJobs))
	}
}

func TestRulesExecPOP3LocalTriage(t *testing.T) {
	t.Parallel()
	f := newRuleExecFixture(t)
	popAcct := f.account("pop3", "POP3 Box", "alice@pop.test")
	inbox := f.folder(popAcct, "INBOX", RoleInbox, true)
	archive := f.folder(popAcct, "Archive", RoleArchive, true)

	rule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:          "POP3 archive + star + read",
		MailAccountID: popAcct,
		MatchMode:     RuleMatchAll,
		Conditions:    []MailRuleCondition{{Field: RuleFieldFrom, Operator: RuleOpContains, Value: "news@pop.test"}},
		Actions:       []MailRuleAction{{Type: RuleActionArchive}, {Type: RuleActionMarkRead}, {Type: RuleActionStar}},
	})
	if err != nil {
		t.Fatal(err)
	}

	msgID := f.message(seedMsgOpts{
		accountID:   popAcct,
		folderID:    inbox,
		fromAddr:    "news@pop.test",
		subject:     "POP3 newsletter",
		uidvalidity: localUIDValidity,
		uid:         1,
	})

	runRes, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, rule.ID, false)
	if err != nil {
		t.Fatalf("RunRule POP3: %v", err)
	}
	if runRes.MatchedCount != 1 || runRes.AppliedCount != 1 || runRes.SkippedCount != 0 {
		t.Fatalf("POP3 runRes = %+v", runRes)
	}
	got := f.mustGetMessage(msgID)
	if got.FolderID != archive || got.Uidvalidity != localUIDValidity || got.Uid <= 0 || got.IsRead != 1 || got.IsFlagged != 1 {
		t.Fatalf("POP3 msg after rule = folder:%s uidv:%d uid:%d read:%d flagged:%d",
			got.FolderID, got.Uidvalidity, got.Uid, got.IsRead, got.IsFlagged)
	}
	if len(f.queuedJobsByKind(KindMoveMessages)) != 0 || len(f.queuedJobsByKind(KindStoreFlags)) != 0 {
		t.Fatal("POP3 local triage must not enqueue IMAP jobs")
	}
}

func TestRulesExecRunNowDryRunApplyAndDisabledRule(t *testing.T) {
	t.Parallel()
	f := newRuleExecFixture(t)
	acct1 := f.account("imap", "Work", "work@example.test")
	acct2 := f.account("imap", "Personal", "personal@example.test")
	inbox1 := f.folder(acct1, "INBOX", RoleInbox, true)
	archive1 := f.folder(acct1, "Archive", RoleArchive, true)
	inbox2 := f.folder(acct2, "INBOX", RoleInbox, true)

	// Create a DISABLED rule scoped to acct1: Run Now must still evaluate and apply it.
	rule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:          "Disabled manual rule",
		MailAccountID: acct1,
		Enabled:       boolPtrExec(false),
		MatchMode:     RuleMatchAll,
		Conditions:    []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "alert"}},
		Actions:       []MailRuleAction{{Type: RuleActionStar}},
	})
	if err != nil {
		t.Fatal(err)
	}

	mInbox1 := f.message(seedMsgOpts{accountID: acct1, folderID: inbox1, subject: "Server alert"})
	mArchive1 := f.message(seedMsgOpts{accountID: acct1, folderID: archive1, subject: "Old alert in Archive"})
	mInbox2 := f.message(seedMsgOpts{accountID: acct2, folderID: inbox2, subject: "Personal alert"})

	// Dry run must count only acct1 Inbox (1), and mutate nothing.
	dry, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, rule.ID, true)
	if err != nil {
		t.Fatalf("RunRule dry_run=true: %v", err)
	}
	if dry.MatchedCount != 1 || dry.AppliedCount != 0 || dry.SkippedCount != 0 || dry.Truncated {
		t.Fatalf("dry = %+v, want matched=1 applied=0 skipped=0 truncated=false", dry)
	}
	if f.mustGetMessage(mInbox1).IsFlagged != 0 {
		t.Fatal("dry_run mutated message")
	}
	if gotRule := f.mustGetRule(rule.ID); gotRule.MatchCount != 0 || gotRule.LastMatchedAt.Valid {
		t.Fatalf("dry_run mutated rule stats: %+v", gotRule)
	}

	// Real run applies to mInbox1 only (not Archive, not acct2).
	applied, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, rule.ID, false)
	if err != nil {
		t.Fatalf("RunRule dry_run=false: %v", err)
	}
	if applied.MatchedCount != 1 || applied.AppliedCount != 1 || applied.SkippedCount != 0 || applied.Truncated {
		t.Fatalf("applied = %+v", applied)
	}
	if f.mustGetMessage(mInbox1).IsFlagged != 1 {
		t.Fatal("mInbox1 should be starred")
	}
	if f.mustGetMessage(mArchive1).IsFlagged != 0 {
		t.Fatal("Archive message must not be touched by RunRule")
	}
	if f.mustGetMessage(mInbox2).IsFlagged != 0 {
		t.Fatal("other account Inbox message must not be touched by account-scoped RunRule")
	}
	if gotRule := f.mustGetRule(rule.ID); gotRule.MatchCount != 1 || !gotRule.LastMatchedAt.Valid {
		t.Fatalf("rule stats after apply = count:%d last:%v", gotRule.MatchCount, gotRule.LastMatchedAt)
	}
}

func TestRulesExecRunNowTruncationCap2000(t *testing.T) {
	t.Parallel()
	f := newRuleExecFixture(t)
	acct := f.account("pop3", "Bulk", "bulk@pop.test")
	inbox := f.folder(acct, "INBOX", RoleInbox, true)
	archive := f.folder(acct, "Archive", RoleArchive, true)

	rule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:          "Archive bulk",
		MailAccountID: acct,
		MatchMode:     RuleMatchAll,
		Conditions:    []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpStartsWith, Value: "bulk-"}},
		Actions:       []MailRuleAction{{Type: RuleActionArchive}},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Seed 2,001 matching messages in one transaction.
	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	tx, err := f.store.Writer().BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	stmt, err := tx.PrepareContext(t.Context(),
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			subject, from_address, received_at, sort_at, body_fetched, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'sender@example.test', ?, ?, 1, ?, ?)`)
	if err != nil {
		_ = tx.Rollback()
		t.Fatal(err)
	}
	for i := 1; i <= MaxRuleRunScanLimit+1; i++ {
		msgID := id.MustNew(id.PrefixMessage)
		thrID := id.MustNew(id.PrefixThread)
		ts := db.FormatTime(base.Add(time.Duration(i) * time.Second))
		if _, err := stmt.ExecContext(t.Context(),
			msgID, f.wsID, acct, inbox, int64(i), thrID, fmt.Sprintf("bulk-%04d", i), ts, ts, ts, ts,
		); err != nil {
			_ = stmt.Close()
			_ = tx.Rollback()
			t.Fatal(err)
		}
	}
	_ = stmt.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	dry, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, rule.ID, true)
	if err != nil {
		t.Fatalf("dry run 2001: %v", err)
	}
	if dry.MatchedCount != MaxRuleRunScanLimit || dry.AppliedCount != 0 || dry.SkippedCount != 0 || !dry.Truncated || dry.Background || dry.RunID != "" {
		t.Fatalf("dry 2001 = %+v, want matched=2000 applied=0 skipped=0 truncated=true background=false run_id=''", dry)
	}

	// Register mail.run_rule and observe terminal job updates via channel (no sleeps).
	updates := make(chan jobs.Job, 16)
	f.jobs.SetOnJobUpdated(func(j jobs.Job) {
		if j.Kind != KindRunRule || (j.Status != jobs.StatusSucceeded && j.Status != jobs.StatusFailed && j.Status != jobs.StatusCancelled) {
			return
		}
		updates <- j
	})
	if err := f.svc.registerRuleJobs(f.jobs); err != nil {
		t.Fatalf("registerRuleJobs: %v", err)
	}
	if err := f.jobs.Start(t.Context()); err != nil {
		t.Fatalf("jobs.Start: %v", err)
	}
	t.Cleanup(func() { _ = f.jobs.Shutdown(context.Background()) })

	var acctVersionBefore int64
	if err := f.store.Reader().QueryRowContext(t.Context(),
		`SELECT version FROM mail_accounts WHERE id = ?`, acct).Scan(&acctVersionBefore); err != nil {
		t.Fatal(err)
	}

	// Confirming on >2,000 Inbox enqueues background mail.run_rule and returns immediately.
	bgRes, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, rule.ID, false)
	if err != nil {
		t.Fatalf("background apply 2001: %v", err)
	}
	if !bgRes.Truncated || !bgRes.Background || !id.IsValid(id.PrefixMailRuleRun, bgRes.RunID) {
		t.Fatalf("bgRes = %+v, want truncated=true background=true valid mrr_ run_id", bgRes)
	}

	// Wait for mail.run_rule to finish all 2,001 messages in 200-message keyset chunks.
	for {
		select {
		case j := <-updates:
			if j.Kind == KindRunRule && j.Status == jobs.StatusSucceeded {
				goto done
			}
			if j.Kind == KindRunRule && (j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled) {
				t.Fatalf("mail.run_rule unexpectedly finished with status %s (err=%v)", j.Status, j.LastError)
			}
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for mail.run_rule: %v", t.Context().Err())
		}
	}
done:

	var archivedCount int64
	if err := f.store.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM mail_messages WHERE workspace_id = ? AND folder_id = ?`,
		f.wsID, archive).Scan(&archivedCount); err != nil {
		t.Fatal(err)
	}
	if archivedCount != MaxRuleRunScanLimit+1 {
		t.Fatalf("archived count = %d, want %d", archivedCount, MaxRuleRunScanLimit+1)
	}

	// mail_accounts.version must never be bumped by background rule execution.
	var acctVersionAfter int64
	if err := f.store.Reader().QueryRowContext(t.Context(),
		`SELECT version FROM mail_accounts WHERE id = ?`, acct).Scan(&acctVersionAfter); err != nil {
		t.Fatal(err)
	}
	if acctVersionAfter != acctVersionBefore {
		t.Fatalf("mail_accounts.version bumped from %d to %d", acctVersionBefore, acctVersionAfter)
	}

	// mail_rule_runs row is persisted and readable via ListRuleRuns.
	runs, err := f.svc.ListRuleRuns(t.Context(), f.wsID)
	if err != nil {
		t.Fatalf("ListRuleRuns: %v", err)
	}
	if len(runs) != 1 || runs[0].ID != bgRes.RunID || runs[0].Status != "completed" ||
		runs[0].AppliedCount != MaxRuleRunScanLimit+1 || runs[0].SkippedCount != 0 ||
		runs[0].RuleName != "Archive bulk" || runs[0].DestFolderID != "" {
		t.Fatalf("ListRuleRuns = %+v", runs)
	}

	// item.changed (pillar: "mail", resource_type: "mail_rule_run") was recorded in workspace_changes.
	var changeCount int
	if err := f.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM workspace_changes WHERE workspace_id = ? AND pillar = 'mail' AND resource_type = 'mail_rule_run' AND resource_id = ?`,
		f.wsID, bgRes.RunID).Scan(&changeCount); err != nil {
		t.Fatal(err)
	}
	if changeCount != 1 {
		t.Fatalf("mail_rule_run workspace_changes count = %d, want 1", changeCount)
	}
}

func TestRulesExecGetMessageOnDemandListID(t *testing.T) {
	t.Parallel()
	f := newRuleExecFixture(t)
	acct := f.account("imap", "Work", "alice@work.test")
	inbox := f.folder(acct, "INBOX", RoleInbox, true)

	bs, err := f.svc.BlobStore()
	if err != nil {
		t.Fatalf("BlobStore: %v", err)
	}
	raw := []byte("From: Digest <digest@lists.example.test>\r\n" +
		"To: alice@work.test\r\n" +
		"Subject: Legacy list message\r\n" +
		"List-Id: Engineering Updates <eng-updates.lists.example.test>\r\n" +
		"List-Unsubscribe: <https://lists.example.test/unsub>\r\n" +
		"Content-Type: text/plain; charset=utf-8\r\n\r\n" +
		"Old cached message body\r\n")
	stored, err := bs.Put(f.wsID, raw)
	if err != nil {
		t.Fatalf("bs.Put: %v", err)
	}

	// Simulate a message synced before migration 00099_mail_rules.sql (empty list_id & list_unsubscribe).
	msgID := f.message(seedMsgOpts{
		accountID:     acct,
		folderID:      inbox,
		fromAddr:      "digest@lists.example.test",
		subject:       "Legacy list message",
		rawBlobSha256: stored.SHA256,
	})

	detail, err := f.svc.GetMessage(t.Context(), f.wsID, msgID)
	if err != nil {
		t.Fatalf("GetMessage: %v", err)
	}
	wantListID := "Engineering Updates <eng-updates.lists.example.test>"
	if detail.ListID != wantListID {
		t.Fatalf("detail.ListID = %q, want %q", detail.ListID, wantListID)
	}

	// Verify best-effort hydration persisted list_id/list_unsubscribe so mailing_list rules now match it.
	hydrated := f.mustGetMessage(msgID)
	if hydrated.ListID != wantListID || hydrated.ListUnsubscribe != "<https://lists.example.test/unsub>" {
		t.Fatalf("hydrated columns = (%q, %q)", hydrated.ListID, hydrated.ListUnsubscribe)
	}

	rule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Star eng updates",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldMailingList, Operator: RuleOpContains, Value: "eng-updates.lists.example.test"}},
		Actions:    []MailRuleAction{{Type: RuleActionStar}},
	})
	if err != nil {
		t.Fatal(err)
	}
	dry, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, rule.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	if dry.MatchedCount != 1 {
		t.Fatalf("dry.MatchedCount after hydration = %d, want 1", dry.MatchedCount)
	}

	// A regular message with no list headers caches its SHA so repeat opens skip disk reads.
	plainRaw := []byte("From: friend@example.test\r\nSubject: Plain\r\n\r\nJust saying hi\r\n")
	plainBlob, err := bs.Put(f.wsID, plainRaw)
	if err != nil {
		t.Fatalf("bs.Put plain: %v", err)
	}
	plainMsgID := f.message(seedMsgOpts{
		accountID:     acct,
		folderID:      inbox,
		fromAddr:      "friend@example.test",
		subject:       "Plain",
		rawBlobSha256: plainBlob.SHA256,
	})
	plainDetail, err := f.svc.GetMessage(t.Context(), f.wsID, plainMsgID)
	if err != nil {
		t.Fatalf("GetMessage plain: %v", err)
	}
	if plainDetail.ListID != "" {
		t.Fatalf("plainDetail.ListID = %q, want empty", plainDetail.ListID)
	}
	if !f.svc.hasNoListHeaders(plainBlob.SHA256) {
		t.Fatal("expected plain message blob SHA to be cached in noListHeaders after first open")
	}
}

func TestRulesExecUnfetchedBodyNeverMatches(t *testing.T) {
	f := newRuleExecFixture(t)
	acct := f.account("imap", "Primary", "imap-unfetched@example.test")
	inbox := f.folder(acct, "INBOX", RoleInbox, true)
	trash := f.folder(acct, "Trash", RoleTrash, true)

	// Seed an older message whose body was never fetched (body_fetched = 0, text_body = '').
	unfetchedID := f.message(seedMsgOpts{
		accountID: acct,
		folderID:  inbox,
		fromAddr:  "archive@example.test",
		subject:   "Old unfetched email",
		body:      "",
	})
	f.exec(`UPDATE mail_messages SET body_fetched = 0 WHERE id = ?`, unfetchedID)

	// Seed a fetched message whose body is genuinely empty (body_fetched = 1, text_body = '').
	fetchedEmptyID := f.message(seedMsgOpts{
		accountID: acct,
		folderID:  inbox,
		fromAddr:  "empty@example.test",
		subject:   "Fetched empty email",
		body:      "",
	})

	// Seed a fetched message containing "keep".
	keepID := f.message(seedMsgOpts{
		accountID: acct,
		folderID:  inbox,
		fromAddr:  "keep@example.test",
		subject:   "Keep me",
		body:      "Please keep this receipt",
	})

	// Destructive not_contains rule must NOT match or trash the unfetched message,
	// while still matching the genuinely fetched empty-body message.
	notContainsRule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Trash unless body says keep",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldBody, Operator: RuleOpNotContains, Value: "keep"}},
		Actions:    []MailRuleAction{{Type: RuleActionTrash}},
	})
	if err != nil {
		t.Fatalf("CreateRule not_contains: %v", err)
	}

	dry, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, notContainsRule.ID, true)
	if err != nil {
		t.Fatalf("RunRule dry_run: %v", err)
	}
	if dry.MatchedCount != 1 {
		t.Fatalf("dry.MatchedCount = %d, want 1 (only fetchedEmptyID; unfetchedID must not match)", dry.MatchedCount)
	}

	res, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, notContainsRule.ID, false)
	if err != nil {
		t.Fatalf("RunRule apply: %v", err)
	}
	if res.MatchedCount != 1 || res.AppliedCount != 1 {
		t.Fatalf("RunRule apply = %+v, want matched=1 applied=1", res)
	}
	if got := f.mustGetMessage(unfetchedID).FolderID; got != inbox {
		t.Fatalf("unfetched message moved to %s, want it left safely in inbox %s", got, inbox)
	}
	if got := f.mustGetMessage(fetchedEmptyID).FolderID; got != trash {
		t.Fatalf("fetchedEmptyID folder = %s, want trash %s", got, trash)
	}
	if got := f.mustGetMessage(keepID).FolderID; got != inbox {
		t.Fatalf("keepID folder = %s, want inbox %s", got, inbox)
	}

	// contains rule must also return false for unfetched bodies.
	containsRule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Star receipts",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldBody, Operator: RuleOpContains, Value: "receipt"}},
		Actions:    []MailRuleAction{{Type: RuleActionStar}},
	})
	if err != nil {
		t.Fatalf("CreateRule contains: %v", err)
	}
	dryContains, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, containsRule.ID, true)
	if err != nil {
		t.Fatalf("RunRule contains dry_run: %v", err)
	}
	if dryContains.MatchedCount != 1 {
		t.Fatalf("dryContains.MatchedCount = %d, want 1 (only keepID)", dryContains.MatchedCount)
	}
}

func seedBulkInboxMessages(t *testing.T, f *ruleExecFixture, acctID, inboxID string, count int, spec func(i int) (fromAddr, subject string, uidvalidity, uid int64)) {
	t.Helper()
	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	tx, err := f.store.Writer().BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	stmt, err := tx.PrepareContext(t.Context(),
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			subject, from_address, received_at, sort_at, body_fetched, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
	if err != nil {
		_ = tx.Rollback()
		t.Fatal(err)
	}
	for i := 1; i <= count; i++ {
		msgID := id.MustNew(id.PrefixMessage)
		thrID := id.MustNew(id.PrefixThread)
		fromAddr, subject, uidv, uid := spec(i)
		ts := db.FormatTime(base.Add(time.Duration(i) * time.Second))
		if _, err := stmt.ExecContext(t.Context(),
			msgID, f.wsID, acctID, inboxID, uidv, uid, thrID, subject, fromAddr, ts, ts, ts, ts,
		); err != nil {
			_ = stmt.Close()
			_ = tx.Rollback()
			t.Fatal(err)
		}
	}
	_ = stmt.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

// TestRulesExecBackgroundPaginationSkipAndDestFolder verifies >2,000 Inbox
// keyset pagination across non-matching, matching, and mid-move skipped
// messages (including matches older than the 2,000 newest cap), plus
// ListRuleRuns behavior when the destination folder or rule is later deleted.
func TestRulesExecBackgroundPaginationSkipAndDestFolder(t *testing.T) {
	t.Parallel()
	f := newRuleExecFixture(t)
	acct := f.account("pop3", "Personal", "alice@pop.test")
	inbox := f.folder(acct, "INBOX", RoleInbox, true)
	receipts := f.folder(acct, "Receipts", "", true)

	// 2,250 Inbox messages:
	// - i = 1..50 (oldest, beyond newest 2,000): 48 matching + 2 mid-move skipped
	// - i = 51..250 (also beyond newest 2,000): 20 matching (i%10==0) + 180 non-matching
	// - i = 251..2250 (newest 2,000): 200 matching (i%10==0) + 1800 non-matching
	const total = 2250
	seedBulkInboxMessages(t, f, acct, inbox, total, func(i int) (string, string, int64, int64) {
		if i <= 2 {
			return "billing@vendor.test", fmt.Sprintf("Old mid-move receipt %d", i), 0, -int64(i)
		}
		if i <= 50 {
			return "billing@vendor.test", fmt.Sprintf("Old receipt %d", i), 1, int64(i)
		}
		if i%10 == 0 {
			return "billing@vendor.test", fmt.Sprintf("Recent receipt %d", i), 1, int64(i)
		}
		return "friend@example.test", fmt.Sprintf("Chat %d", i), 1, int64(i)
	})

	rule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:          "File receipts",
		MailAccountID: acct,
		MatchMode:     RuleMatchAll,
		Conditions:    []MailRuleCondition{{Field: RuleFieldFrom, Operator: RuleOpContains, Value: "billing@vendor.test"}},
		Actions:       []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: receipts}},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Dry run reports only matches in newest 2,000 (200) and truncated=true.
	dry, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, rule.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	if dry.MatchedCount != 200 || !dry.Truncated || dry.Background {
		t.Fatalf("dry = %+v, want matched=200 truncated=true background=false", dry)
	}

	updates := make(chan jobs.Job, 16)
	f.jobs.SetOnJobUpdated(func(j jobs.Job) {
		if j.Kind != KindRunRule || (j.Status != jobs.StatusSucceeded && j.Status != jobs.StatusFailed && j.Status != jobs.StatusCancelled) {
			return
		}
		updates <- j
	})
	if err := f.svc.registerRuleJobs(f.jobs); err != nil {
		t.Fatal(err)
	}
	if err := f.jobs.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.jobs.Shutdown(context.Background()) })

	bg, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, rule.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	if !bg.Background || !bg.Truncated || !id.IsValid(id.PrefixMailRuleRun, bg.RunID) {
		t.Fatalf("bg = %+v", bg)
	}

	for {
		select {
		case j := <-updates:
			if j.Kind == KindRunRule && j.Status == jobs.StatusSucceeded {
				goto finished
			}
			if j.Kind == KindRunRule && (j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled) {
				t.Fatalf("mail.run_rule failed: %s (%v)", j.Status, j.LastError)
			}
		case <-t.Context().Done():
			t.Fatal(t.Context().Err())
		}
	}
finished:

	// 200 recent + 20 older (51..250) + 48 oldest (3..50) = 268 moved to Receipts; 2 old mid-move skipped.
	var movedCount int64
	if err := f.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM mail_messages WHERE workspace_id = ? AND folder_id = ?`, f.wsID, receipts).Scan(&movedCount); err != nil {
		t.Fatal(err)
	}
	if movedCount != 268 {
		t.Fatalf("movedCount = %d, want 268", movedCount)
	}

	runs, err := f.svc.ListRuleRuns(t.Context(), f.wsID)
	if err != nil {
		t.Fatal(err)
	}
	if len(runs) != 1 || runs[0].AppliedCount != 268 || runs[0].SkippedCount != 2 ||
		runs[0].DestFolderID != receipts || runs[0].DestFolderName != "Receipts" || runs[0].RuleID != rule.ID {
		t.Fatalf("ListRuleRuns = %+v", runs)
	}

	// Deleting the rule sets rule_id to NULL (ON DELETE SET NULL) while keeping the run history.
	if err := f.svc.DeleteRule(t.Context(), f.wsID, f.userID, rule.ID, ""); err != nil {
		t.Fatal(err)
	}
	runsAfterRuleDel, err := f.svc.ListRuleRuns(t.Context(), f.wsID)
	if err != nil {
		t.Fatal(err)
	}
	if len(runsAfterRuleDel) != 1 || runsAfterRuleDel[0].RuleID != "" || runsAfterRuleDel[0].RuleName != "File receipts" {
		t.Fatalf("ListRuleRuns after rule delete = %+v", runsAfterRuleDel)
	}

	// Deleting the destination folder clears live DestFolderID so Bell falls back to Settings -> Rules.
	f.exec(`DELETE FROM mail_folders WHERE workspace_id = ? AND id = ?`, f.wsID, receipts)
	runsAfterFolderDel, err := f.svc.ListRuleRuns(t.Context(), f.wsID)
	if err != nil {
		t.Fatal(err)
	}
	if len(runsAfterFolderDel) != 1 || runsAfterFolderDel[0].DestFolderID != "" {
		t.Fatalf("ListRuleRuns after folder delete = %+v", runsAfterFolderDel)
	}
}

// TestRulesExecBackgroundRunTerminalFailureAndBlockedAdminRetry proves that a
// terminal mail.run_rule failure invokes RegisterOnFailed to mark the
// mail_rule_runs row failed (preserving committed partial counts), emits
// item.changed (pillar: "mail", resource_type: "mail_rule_run"), and blocks
// raw Admin job retry with jobs.ErrJobNotRetryable.
func TestRulesExecBackgroundRunTerminalFailureAndBlockedAdminRetry(t *testing.T) {
	t.Parallel()
	f := newRuleExecFixture(t)
	syncSvc := wsync.NewService(f.store, f.clk)
	f.svc.syncSvc = syncSvc

	acct := f.account("pop3", "Personal", "alice@pop.test")
	inbox := f.folder(acct, "INBOX", RoleInbox, true)
	seedBulkInboxMessages(t, f, acct, inbox, MaxRuleRunScanLimit+5, func(i int) (string, string, int64, int64) {
		return "news@vendor.test", fmt.Sprintf("News %d", i), 1, int64(i)
	})

	rule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:          "Mark news read",
		MailAccountID: acct,
		MatchMode:     RuleMatchAll,
		Conditions:    []MailRuleCondition{{Field: RuleFieldFrom, Operator: RuleOpContains, Value: "news@vendor.test"}},
		Actions:       []MailRuleAction{{Type: RuleActionMarkRead}},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Inject a permanent failure on chunk 1 (after chunk 0 commits 200 messages).
	f.svc.mu.Lock()
	f.svc.beforeRunRuleChunk = func(_ context.Context, _ string, _ string, chunkIndex int) error {
		if chunkIndex == 1 {
			return jobs.Permanent(errors.New("simulated unrecoverable failure"))
		}
		return nil
	}
	f.svc.mu.Unlock()

	updates := make(chan jobs.Job, 16)
	f.jobs.SetOnJobUpdated(func(j jobs.Job) {
		if j.Kind != KindRunRule || (j.Status != jobs.StatusSucceeded && j.Status != jobs.StatusFailed && j.Status != jobs.StatusCancelled) {
			return
		}
		updates <- j
	})
	if err := f.svc.registerRuleJobs(f.jobs); err != nil {
		t.Fatal(err)
	}
	if err := f.jobs.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.jobs.Shutdown(context.Background()) })

	bg, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, rule.ID, false)
	if err != nil {
		t.Fatal(err)
	}

	var failedJob jobs.Job
	for {
		select {
		case j := <-updates:
			if j.Kind == KindRunRule && j.Status == jobs.StatusFailed {
				failedJob = j
				goto failed
			}
		case <-t.Context().Done():
			t.Fatal(t.Context().Err())
		}
	}
failed:
	// Terminal failure hook marked mail_rule_runs failed with committed chunk 0 count (200).
	runs, err := f.svc.ListRuleRuns(t.Context(), f.wsID)
	if err != nil {
		t.Fatal(err)
	}
	if len(runs) != 1 || runs[0].ID != bg.RunID || runs[0].Status != "failed" ||
		runs[0].AppliedCount != ruleRunChunkSize || runs[0].CompletedAt == "" {
		t.Fatalf("ListRuleRuns after terminal failure = %+v", runs)
	}

	// item.changed (pillar: "mail", resource_type: "mail_rule_run") emitted.
	var changeCount int
	if err := f.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM workspace_changes WHERE workspace_id = ? AND pillar = 'mail' AND resource_type = 'mail_rule_run' AND resource_id = ?`,
		f.wsID, bg.RunID).Scan(&changeCount); err != nil {
		t.Fatal(err)
	}
	if changeCount != 1 {
		t.Fatalf("mail_rule_run workspace_changes count = %d, want 1", changeCount)
	}

	// Raw Admin retry must be refused with ErrJobNotRetryable.
	err = f.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, rerr := f.jobs.RetryJobTx(ctx, q, failedJob.ID)
		return rerr
	})
	if !errors.Is(err, jobs.ErrJobNotRetryable) {
		t.Fatalf("RetryJobTx(mail.run_rule) err = %v, want ErrJobNotRetryable", err)
	}
}

// TestRulesExecAccountRemovalCancelsQueuedAndExitsMidRun verifies both queued
// account-scoped mail.run_rule cancellation on DeleteAccount (leaving
// all-accounts runs intact) and quiet exit when an account is removed mid-run.
func TestRulesExecAccountRemovalCancelsQueuedAndExitsMidRun(t *testing.T) {
	t.Parallel()

	t.Run("cancels queued account-scoped job on account removal", func(t *testing.T) {
		t.Parallel()
		f := newRuleExecFixture(t)
		acctA := f.account("pop3", "Account A", "a@example.test")
		acctB := f.account("pop3", "Account B", "b@example.test")
		inboxA := f.folder(acctA, "INBOX", RoleInbox, true)
		inboxB := f.folder(acctB, "INBOX", RoleInbox, true)

		seedBulkInboxMessages(t, f, acctA, inboxA, MaxRuleRunScanLimit+1, func(i int) (string, string, int64, int64) {
			return "a-sender@vendor.test", fmt.Sprintf("A-%d", i), 1, int64(i)
		})
		seedBulkInboxMessages(t, f, acctB, inboxB, 5, func(i int) (string, string, int64, int64) {
			return "b-sender@vendor.test", fmt.Sprintf("B-%d", i), 1, int64(i)
		})

		acctRule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
			Name:          "Acct A rule",
			MailAccountID: acctA,
			MatchMode:     RuleMatchAll,
			Conditions:    []MailRuleCondition{{Field: RuleFieldFrom, Operator: RuleOpContains, Value: "a-sender@vendor.test"}},
			Actions:       []MailRuleAction{{Type: RuleActionStar}},
		})
		if err != nil {
			t.Fatal(err)
		}
		allAcctsRule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
			Name:          "All accounts rule",
			MailAccountID: "",
			MatchMode:     RuleMatchAll,
			Conditions:    []MailRuleCondition{{Field: RuleFieldFrom, Operator: RuleOpContains, Value: "b-sender@vendor.test"}},
			Actions:       []MailRuleAction{{Type: RuleActionStar}},
		})
		if err != nil {
			t.Fatal(err)
		}

		// Do not start f.jobs yet so both enqueued mail.run_rule jobs remain queued.
		acctRun, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, acctRule.ID, false)
		if err != nil {
			t.Fatal(err)
		}
		allRun, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, allAcctsRule.ID, false)
		if err != nil {
			t.Fatal(err)
		}
		if !acctRun.Background || !allRun.Background {
			t.Fatalf("expected both runs to enqueue in background: acct=%+v all=%+v", acctRun, allRun)
		}

		// Removing Account A cancels Account A's queued mail.run_rule job and
		// removes its incomplete mail_rule_runs row, while leaving the
		// all-accounts job queued.
		if err := f.svc.DeleteAccount(t.Context(), f.wsID, f.userID, acctA, ""); err != nil {
			t.Fatalf("DeleteAccount(acctA): %v", err)
		}

		var acctJobStatus, allJobStatus string
		if err := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT status FROM jobs WHERE workspace_id = ? AND kind = ? AND dedupe_key = ?`,
			f.wsID, KindRunRule, KindRunRule+":"+acctRun.RunID).Scan(&acctJobStatus); err != nil {
			t.Fatal(err)
		}
		if err := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT status FROM jobs WHERE workspace_id = ? AND kind = ? AND dedupe_key = ?`,
			f.wsID, KindRunRule, KindRunRule+":"+allRun.RunID).Scan(&allJobStatus); err != nil {
			t.Fatal(err)
		}
		if acctJobStatus != string(jobs.StatusCancelled) {
			t.Fatalf("account-scoped mail.run_rule job status = %q, want cancelled", acctJobStatus)
		}
		if allJobStatus != string(jobs.StatusQueued) {
			t.Fatalf("all-accounts mail.run_rule job status = %q, want queued", allJobStatus)
		}

		var acctRunRowCount int
		if err := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM mail_rule_runs WHERE id = ?`, acctRun.RunID).Scan(&acctRunRowCount); err != nil {
			t.Fatal(err)
		}
		if acctRunRowCount != 0 {
			t.Fatalf("incomplete mail_rule_runs row count = %d, want 0 after account removal", acctRunRowCount)
		}
	})

	t.Run("exits quietly when target account is removed mid-run", func(t *testing.T) {
		t.Parallel()
		f := newRuleExecFixture(t)
		acct := f.account("pop3", "Removed mid-run", "mid@example.test")
		inbox := f.folder(acct, "INBOX", RoleInbox, true)
		seedBulkInboxMessages(t, f, acct, inbox, MaxRuleRunScanLimit+1, func(i int) (string, string, int64, int64) {
			return "mid@vendor.test", fmt.Sprintf("Mid-%d", i), 1, int64(i)
		})

		rule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
			Name:          "Mid-run rule",
			MailAccountID: acct,
			MatchMode:     RuleMatchAll,
			Conditions:    []MailRuleCondition{{Field: RuleFieldFrom, Operator: RuleOpContains, Value: "mid@vendor.test"}},
			Actions:       []MailRuleAction{{Type: RuleActionMarkRead}},
		})
		if err != nil {
			t.Fatal(err)
		}

		f.svc.mu.Lock()
		f.svc.beforeRunRuleChunk = func(ctx context.Context, _ string, _ string, chunkIndex int) error {
			if chunkIndex == 1 {
				return f.svc.DeleteAccount(ctx, f.wsID, f.userID, acct, "")
			}
			return nil
		}
		f.svc.mu.Unlock()

		updates := make(chan jobs.Job, 16)
		f.jobs.SetOnJobUpdated(func(j jobs.Job) {
			if j.Kind != KindRunRule || (j.Status != jobs.StatusSucceeded && j.Status != jobs.StatusFailed && j.Status != jobs.StatusCancelled) {
				return
			}
			updates <- j
		})
		if err := f.svc.registerRuleJobs(f.jobs); err != nil {
			t.Fatal(err)
		}
		if err := f.jobs.Start(t.Context()); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = f.jobs.Shutdown(context.Background()) })

		bg, err := f.svc.RunRule(t.Context(), f.wsID, f.userID, rule.ID, false)
		if err != nil {
			t.Fatal(err)
		}

		for {
			select {
			case j := <-updates:
				if j.Kind == KindRunRule && j.Status == jobs.StatusSucceeded {
					goto exited
				}
				if j.Kind == KindRunRule && j.Status == jobs.StatusFailed {
					t.Fatalf("mail.run_rule failed instead of exiting quietly on mid-run account removal: %v", j.LastError)
				}
			case <-t.Context().Done():
				t.Fatal(t.Context().Err())
			}
		}
	exited:
		runs, err := f.svc.ListRuleRuns(t.Context(), f.wsID)
		if err != nil {
			t.Fatal(err)
		}
		if len(runs) != 0 {
			t.Fatalf("expected zero completed/failed runs after mid-run account removal, got %+v (runID=%s)", runs, bg.RunID)
		}
	})
}

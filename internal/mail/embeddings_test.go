package mail

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type fakeEmbeddingServer struct {
	srv *httptest.Server

	mu     sync.Mutex
	inputs []string
	calls  int
}

func newFakeEmbeddingServer(t *testing.T, dims int) *fakeEmbeddingServer {
	t.Helper()
	f := &fakeEmbeddingServer{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/embeddings" {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Model string   `json:"model"`
			Input []string `json:"input"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		f.mu.Lock()
		f.calls++
		f.inputs = append(f.inputs, req.Input...)
		f.mu.Unlock()

		type datum struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		}
		resp := struct {
			Data []datum `json:"data"`
		}{Data: make([]datum, len(req.Input))}
		for i, text := range req.Input {
			resp.Data[i] = datum{Index: i, Embedding: deterministicTestVector(text, dims)}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeEmbeddingServer) snapshot() (calls int, inputs []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, len(f.inputs))
	copy(out, f.inputs)
	return f.calls, out
}

func (f *fakeEmbeddingServer) reset() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = 0
	f.inputs = nil
}

func deterministicTestVector(text string, dims int) []float32 {
	vec := make([]float32, dims)
	var norm float64
	for i := range dims {
		sum := sha256.Sum256(fmt.Appendf(nil, "%d:%s", i, text))
		u := binary.LittleEndian.Uint32(sum[:4])
		v := float64(u)/float64(math.MaxUint32)*2.0 - 1.0
		vec[i] = float32(v)
		norm += v * v
	}
	if norm == 0 {
		vec[0] = 1
		return vec
	}
	inv := float32(1.0 / math.Sqrt(norm))
	for i := range vec {
		vec[i] *= inv
	}
	return vec
}

func newTestMailEmbeddingsRuntime(
	t *testing.T,
	store *db.Store,
	embedURL string,
	model string,
	batchSize int,
) (*jobs.Manager, *embeddings.Service, <-chan jobs.Job) {
	t.Helper()
	mgr, err := jobs.NewManager(jobs.Options{
		Store:                  store,
		Clock:                  clock.RealClock{},
		MaintenanceConcurrency: 2,
		LeaseDuration:          time.Minute,
	})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	updates := make(chan jobs.Job, 256)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		select {
		case updates <- j:
		default:
		}
	})

	embCfg := config.AIEmbeddingsSettings{
		URL:   embedURL,
		Model: model,
	}
	embSvc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:         store,
		Jobs:       mgr,
		Config:     embCfg,
		Clock:      clock.RealClock{},
		BatchSize:  batchSize,
		DeferDelay: 10 * time.Millisecond,
		Providers:  []embeddings.Provider{NewEmbeddingsProvider(store)},
	})
	if err != nil {
		t.Fatalf("embeddings.NewService: %v", err)
	}
	if err := embSvc.RegisterJobs(mgr); err != nil {
		t.Fatalf("embSvc.RegisterJobs: %v", err)
	}
	if err := embSvc.SyncRuntimeState(t.Context()); err != nil {
		t.Fatalf("embSvc.SyncRuntimeState: %v", err)
	}
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = embSvc.Close(stopCtx)
		_ = mgr.Shutdown(stopCtx)
	})
	if err := embSvc.Start(t.Context()); err != nil {
		t.Fatalf("embSvc.Start: %v", err)
	}
	return mgr, embSvc, updates
}

func waitForJobSucceeded(t *testing.T, updates <-chan jobs.Job, kind string) jobs.Job {
	t.Helper()
	ctx := t.Context()
	for {
		select {
		case j := <-updates:
			if j.Kind == kind && j.Status == jobs.StatusSucceeded {
				return j
			}
			if j.Kind == kind && (j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled) {
				t.Fatalf("job %s ended with status %s: %v", kind, j.Status, j.LastError)
			}
		case <-ctx.Done():
			t.Fatalf("context done waiting for job %s to succeed: %v", kind, ctx.Err())
		}
	}
}

func waitForDirtyMailDrained(t *testing.T, store *db.Store, updates <-chan jobs.Job, embStore *embeddings.Store) {
	t.Helper()
	ctx := t.Context()
	for {
		dirty, err := embStore.ListDirtyItemsByKind(ctx, embeddings.ItemKindMail, 10)
		if err != nil {
			t.Fatalf("ListDirtyItemsByKind: %v", err)
		}
		var activeJobs int
		if err := store.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM jobs WHERE kind = ? AND status IN ('queued', 'running')`,
			embeddings.JobKindDrainDirty,
		).Scan(&activeJobs); err != nil {
			t.Fatalf("count active drain jobs: %v", err)
		}
		if len(dirty) == 0 && activeJobs == 0 {
			return
		}
		select {
		case j := <-updates:
			if j.Kind == embeddings.JobKindDrainDirty && (j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled) {
				t.Fatalf("drain dirty job failed (%s): %v", j.Status, j.LastError)
			}
		case <-ctx.Done():
			t.Fatalf("context done waiting for dirty mail items to drain (dirty=%d activeJobs=%d): %v", len(dirty), activeJobs, ctx.Err())
		}
	}
}

func seedMailMessageRow(
	t *testing.T,
	f *threadFixture,
	ws, acct, folder string,
	subject, textBody, snippet string,
	isDraft int64,
) string {
	t.Helper()
	f.uid++
	msgID := id.MustNew(id.PrefixMessage)
	now := "2026-11-15T12:00:00.000000Z"
	f.exec(`INSERT INTO mail_messages (
		id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		subject, text_body, snippet, is_draft, body_fetched,
		received_at, created_at, updated_at, sort_at
	) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
		msgID, ws, acct, folder, f.uid,
		subject, textBody, snippet, isDraft,
		now, now, now, now,
	)
	return msgID
}

// TestMailEmbeddingTriggersGatedAndSelective verifies that the SQLite triggers
// in 00110_mail_embedding_triggers.sql write zero dirty rows when embeddings
// are disabled, exclude Drafts folders and is_draft=1 rows, ignore empty or
// whitespace-only messages, ignore non-text updates and unchanged re-syncs,
// increment dirty_seq on real subject/text_body/snippet edits, and clean up
// pending dirty rows on delete.
func TestMailEmbeddingTriggersGatedAndSelective(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newThreadFixture(t)
	embStore := embeddings.NewStore(f.store, clock.RealClock{})

	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", RoleInbox)
	archive := f.folder(f.ws, acct, "Archive", RoleArchive)
	drafts := f.folder(f.ws, acct, "Drafts", RoleDrafts)

	countDirty := func() int {
		t.Helper()
		items, err := embStore.ListDirtyItems(ctx, 100)
		if err != nil {
			t.Fatalf("ListDirtyItems: %v", err)
		}
		return len(items)
	}

	// 1. Disabled by default (no row in embedding_runtime_state): zero dirty rows.
	mDisabled := seedMailMessageRow(t, f, f.ws, acct, inbox, "Disabled subject", "Disabled body", "Disabled", 0)
	f.exec(`UPDATE mail_messages SET text_body = 'Changed while disabled', snippet = 'Changed', subject = 'New subj' WHERE id = ?`, mDisabled)
	if got := countDirty(); got != 0 {
		t.Fatalf("dirty count with absent runtime state = %d, want 0", got)
	}

	// Explicit enabled=0: still zero dirty rows.
	if err := embStore.SetEnabled(ctx, false); err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}
	f.exec(`UPDATE mail_messages SET text_body = 'Still disabled' WHERE id = ?`, mDisabled)
	if got := countDirty(); got != 0 {
		t.Fatalf("dirty count with enabled=0 = %d, want 0", got)
	}

	// 2. Enable embeddings.
	if err := embStore.SetEnabled(ctx, true); err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}

	// Drafts folder message and is_draft=1 message in Archive must write ZERO dirty rows.
	mDraftFolder := seedMailMessageRow(t, f, f.ws, acct, drafts, "Draft subject", "Draft body", "Draft", 0)
	mDraftFlag := seedMailMessageRow(t, f, f.ws, acct, archive, "All Mail draft", "Draft body", "Draft", 1)
	f.exec(`UPDATE mail_messages SET text_body = 'Updated draft body', subject = 'Updated draft' WHERE id IN (?, ?)`, mDraftFolder, mDraftFlag)
	if got := countDirty(); got != 0 {
		t.Fatalf("dirty count after draft inserts/updates = %d, want 0", got)
	}

	// Header-only (body_fetched = 0) message with non-empty subject must write
	// ZERO dirty rows on insert, on subject/snippet updates, and on undrafting.
	f.uid++
	mHeaderOnly := id.MustNew(id.PrefixMessage)
	f.exec(`INSERT INTO mail_messages (
		id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		subject, text_body, snippet, is_draft, body_fetched,
		received_at, created_at, updated_at, sort_at
	) VALUES (?, ?, ?, ?, 1, ?, 'Vintage header-only subject', '', '', 0, 0, '2026-11-15T12:00:00.000000Z', '2026-11-15T12:00:00.000000Z', '2026-11-15T12:00:00.000000Z', '2026-11-15T12:00:00.000000Z')`,
		mHeaderOnly, f.ws, acct, inbox, f.uid)
	f.exec(`UPDATE mail_messages SET subject = 'Updated header-only subject', snippet = 'Header snippet' WHERE id = ?`, mHeaderOnly)
	f.exec(`UPDATE mail_messages SET is_draft = 1 WHERE id = ?`, mHeaderOnly)
	f.exec(`UPDATE mail_messages SET is_draft = 0 WHERE id = ?`, mHeaderOnly)
	if got := countDirty(); got != 0 {
		t.Fatalf("dirty count after header-only (body_fetched=0) insert/updates/undraft = %d, want 0", got)
	}

	// Transitioning body_fetched 0 -> 1 on a non-draft message with non-empty
	// text dirties it, whereas transitioning body_fetched 1 -> 0 (such as
	// opt-out purge) MUST NOT write a dirty row!
	f.exec(`UPDATE mail_messages SET body_fetched = 1, text_body = 'Fetched body' WHERE id = ?`, mHeaderOnly)
	if got := countDirty(); got != 1 {
		t.Fatalf("dirty count after body_fetched 0->1 = %d, want 1", got)
	}
	f.exec(`DELETE FROM embedding_dirty_items WHERE item_id = ?`, mHeaderOnly)
	f.exec(`UPDATE mail_messages SET body_fetched = 0, text_body = '', snippet = '' WHERE id = ?`, mHeaderOnly)
	if got := countDirty(); got != 0 {
		t.Fatalf("dirty count after body_fetched 1->0 (opt-out reset) = %d, want 0", got)
	}

	// Empty and whitespace-only messages must write ZERO dirty rows.
	mEmpty := seedMailMessageRow(t, f, f.ws, acct, inbox, "", "", "", 0)
	mWhitespace := seedMailMessageRow(t, f, f.ws, acct, inbox, "  \t ", "\r\n ", "   ", 0)
	// Updating whitespace-only to empty must also not dirty.
	f.exec(`UPDATE mail_messages SET subject = '', text_body = '', snippet = '' WHERE id = ?`, mWhitespace)
	if got := countDirty(); got != 0 {
		t.Fatalf("dirty count after empty/whitespace messages = %d, want 0", got)
	}

	// Populating body on previously empty message dirties it.
	f.exec(`UPDATE mail_messages SET text_body = 'Arrived body', updated_at = '2026-11-15T12:01:00.000000Z' WHERE id = ?`, mEmpty)
	items, err := embStore.ListDirtyItems(ctx, 100)
	if err != nil {
		t.Fatalf("ListDirtyItems: %v", err)
	}
	if len(items) != 1 || items[0].ItemID != mEmpty || items[0].DirtySeq != 1 || items[0].ItemKind != embeddings.ItemKindMail {
		t.Fatalf("dirty items after body update on empty msg = %+v", items)
	}

	// 3. Non-draft message with indexable text.
	m1 := seedMailMessageRow(t, f, f.ws, acct, inbox, "Quarterly plan", "Initial body text", "Initial", 0)
	getSeq := func(msgID string) (int64, bool) {
		t.Helper()
		all, err := embStore.ListDirtyItems(ctx, 100)
		if err != nil {
			t.Fatalf("ListDirtyItems: %v", err)
		}
		for _, it := range all {
			if it.WorkspaceID == f.ws && it.ItemKind == embeddings.ItemKindMail && it.ItemID == msgID {
				return it.DirtySeq, true
			}
		}
		return 0, false
	}

	seq, ok := getSeq(m1)
	if !ok || seq != 1 {
		t.Fatalf("dirty_seq after insert = (%d, %v), want (1, true)", seq, ok)
	}

	// Flag, read, folder move, pinned_at, and modseq updates must NOT increment dirty_seq.
	f.exec(`UPDATE mail_messages SET is_read = 1, is_flagged = 1, flags_json = '["\\Seen","\\Flagged"]', folder_id = ?, pinned_at = '2026-11-15T12:02:00Z', modseq = 42, version = version + 1 WHERE id = ?`, archive, m1)
	seq, ok = getSeq(m1)
	if !ok || seq != 1 {
		t.Fatalf("dirty_seq after flag/folder metadata update = (%d, %v), want unchanged (1, true)", seq, ok)
	}

	// Re-sync updating subject/text_body/snippet to the EXACT same values must NOT increment dirty_seq.
	f.exec(`UPDATE mail_messages SET subject = 'Quarterly plan', text_body = 'Initial body text', snippet = 'Initial', version = version + 1 WHERE id = ?`, m1)
	seq, ok = getSeq(m1)
	if !ok || seq != 1 {
		t.Fatalf("dirty_seq after unchanged text re-sync = (%d, %v), want unchanged (1, true)", seq, ok)
	}

	// Real changes to text_body, snippet, and subject each increment dirty_seq.
	f.exec(`UPDATE mail_messages SET text_body = 'Updated body text' WHERE id = ?`, m1)
	if seq, _ = getSeq(m1); seq != 2 {
		t.Fatalf("dirty_seq after text_body edit = %d, want 2", seq)
	}
	f.exec(`UPDATE mail_messages SET snippet = 'Updated snippet' WHERE id = ?`, m1)
	if seq, _ = getSeq(m1); seq != 3 {
		t.Fatalf("dirty_seq after snippet edit = %d, want 3", seq)
	}
	f.exec(`UPDATE mail_messages SET subject = 'Updated subject' WHERE id = ?`, m1)
	if seq, _ = getSeq(m1); seq != 4 {
		t.Fatalf("dirty_seq after subject edit = %d, want 4", seq)
	}

	// Clearing all indexable text still marks dirty so the worker can purge stale vectors.
	f.exec(`UPDATE mail_messages SET subject = '', text_body = '', snippet = '' WHERE id = ?`, m1)
	if seq, _ = getSeq(m1); seq != 5 {
		t.Fatalf("dirty_seq after clearing all text = %d, want 5", seq)
	}

	// Deleting a message removes its pending dirty row immediately.
	f.exec(`DELETE FROM mail_messages WHERE id = ?`, m1)
	if _, ok = getSeq(m1); ok {
		t.Fatalf("pending dirty row remained after deleting message %s", m1)
	}

	// Disabling embeddings again stops subsequent writes from creating dirty rows.
	if err := embStore.SetEnabled(ctx, false); err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}
	f.exec(`DELETE FROM embedding_dirty_items`)
	seedMailMessageRow(t, f, f.ws, acct, inbox, "After disable", "Body", "Body", 0)
	if got := countDirty(); got != 0 {
		t.Fatalf("dirty count after re-disabling = %d, want 0", got)
	}
}

// TestMailEmbeddingsAllBodyStorePathsAndWorkerWake proves end-to-end that all
// five body-storage paths (IMAP sync, local-copy prefetch, on-demand open,
// POP3 download, and local sent copies) fire the gated SQL triggers, wake the
// embeddings dirty worker, and persist embeddings, while Drafts and disabled
// installs write zero dirty rows.
func TestMailEmbeddingsAllBodyStorePathsAndWorkerWake(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	embedSrv := newFakeEmbeddingServer(t, 4)

	// --- Part A: IMAP sync, local-copy prefetch, on-demand open, and Drafts exclusion ---
	fakeIMAP, err := fakemail.Start(fakemail.Options{
		DisableIdle: true,
		Hostnames:   []string{"imap.example.test"},
	})
	if err != nil {
		t.Fatalf("fakemail.Start (IMAP): %v", err)
	}
	t.Cleanup(func() { _ = fakeIMAP.Close() })

	imapBox, err := fakeIMAP.AddAccount("alice@example.test", "secret")
	if err != nil {
		t.Fatalf("AddAccount (IMAP): %v", err)
	}
	if err := imapBox.CreateMailbox("Drafts"); err != nil {
		t.Fatalf("CreateMailbox(Drafts): %v", err)
	}

	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	oldDate := now.AddDate(0, 0, -60) // outside 30d window so initial sync stores headers only

	// 1. In-window message (downloaded during IMAP sync).
	if _, err := imapBox.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Sam <sam@example.test>",
		To:      []string{"alice@example.test"},
		Subject: "In-window IMAP message",
		Body:    "Steve suggested trying Ripgrep for fast code search.",
		Date:    now.Add(-time.Hour),
	}); err != nil {
		t.Fatalf("DeliverMessage in-window: %v", err)
	}
	// 2. Outside-window message #1 (for local-copy prefetch after widening window).
	if _, err := imapBox.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Pat <pat@example.test>",
		To:      []string{"alice@example.test"},
		Subject: "Prefetch target",
		Body:    "Prefetched quarterly infrastructure notes from October.",
		Date:    oldDate,
	}); err != nil {
		t.Fatalf("DeliverMessage prefetch target: %v", err)
	}
	// 3. Outside-window message #2 (for on-demand open via EnsureMessageBody).
	if _, err := imapBox.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Lee <lee@example.test>",
		To:      []string{"alice@example.test"},
		Subject: "On-demand target",
		Body:    "On-demand downloaded espresso calibration recipe.",
		Date:    oldDate.Add(-2 * time.Hour),
	}); err != nil {
		t.Fatalf("DeliverMessage on-demand target: %v", err)
	}
	// 4. Drafts folder message (must NEVER be embedded or dirtied).
	if _, err := imapBox.DeliverMessage("Drafts", fakemail.SeedMessage{
		From:    "alice@example.test",
		To:      []string{"sam@example.test"},
		Subject: "Unfinished draft",
		Body:    "Secret draft text that must never be embedded.",
		Date:    now.Add(-30 * time.Minute),
	}); err != nil {
		t.Fatalf("DeliverMessage Drafts: %v", err)
	}

	dataDir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir})
	ring, err := crypto.LoadKeyRing("", "", dataDir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	clk := clock.NewFake(now)
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)

	mgr, embSvc, updates := newTestMailEmbeddingsRuntime(t, store, embedSrv.srv.URL, "mail-test-model", 16)
	// Wait for the initial startup backfill (empty DB) to finish so the active index exists.
	waitForJobSucceeded(t, updates, embeddings.JobKindBackfill)

	svc, err := NewService(Options{
		Config:          func() *config.Config { return &config.Config{DataDir: dataDir} },
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Sync:            wsync.NewService(store, clk),
		Jobs:            mgr,
		Embeddings:      embSvc,
		ProviderNetwork: fakeIMAP.ProviderNetwork(true, "imap.example.test"),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	userID := id.MustNew(id.PrefixUser)
	wsID := "wks_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(now)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice", StorageSlug: "alice",
			Status: "active", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: wsID, UserID: userID, CreatedAt: nowStr}); err != nil {
			return err
		}
		return crypt.EnsureUserDEKTx(ctx, q, userID)
	}); err != nil {
		t.Fatalf("seed user/workspace: %v", err)
	}

	acct, err := svc.CreateAccount(ctx, wsID, userID, CreateAccountParams{
		Name:         "Alice IMAP",
		Email:        "alice@example.test",
		IMAPHost:     "imap.example.test",
		IMAPPort:     993,
		IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test",
		IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount (IMAP): %v", err)
	}
	// Narrow local-copy window to 30d so oldDate messages sync headers-only first.
	if _, err := store.Writer().ExecContext(ctx, `UPDATE mail_accounts SET local_copy_window = ? WHERE id = ?`, LocalCopyWindow30Days, acct.ID); err != nil {
		t.Fatalf("set 30d window: %v", err)
	}

	syncIMAP := func() {
		t.Helper()
		row, err := store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: wsID, ID: acct.ID})
		if err != nil {
			t.Fatalf("GetMailAccountForSync: %v", err)
		}
		creds, err := svc.AccountCredentials(ctx, wsID, userID, acct.ID)
		if err != nil {
			t.Fatalf("AccountCredentials: %v", err)
		}
		if _, err := svc.runSyncAccountIMAP(ctx, row, creds); err != nil {
			t.Fatalf("runSyncAccountIMAP: %v", err)
		}
	}

	// Path 1: IMAP sync (in-window body + headers-only messages + Drafts folder).
	syncIMAP()
	waitForDirtyMailDrained(t, store, updates, embSvc.Store())

	activeIdx, ok, err := embSvc.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v)", activeIdx, ok, err)
	}

	findMsgID := func(subject string) (msgID string, bodyFetched int64) {
		t.Helper()
		if err := store.Reader().QueryRowContext(ctx,
			`SELECT id, body_fetched FROM mail_messages WHERE workspace_id = ? AND subject = ?`,
			wsID, subject,
		).Scan(&msgID, &bodyFetched); err != nil {
			t.Fatalf("lookup %q: %v", subject, err)
		}
		return msgID, bodyFetched
	}

	inWindowID, inWindowFetched := findMsgID("In-window IMAP message")
	if inWindowFetched != 1 {
		t.Fatalf("in-window body_fetched = %d, want 1", inWindowFetched)
	}
	prefetchID, prefetchFetched := findMsgID("Prefetch target")
	if prefetchFetched != 0 {
		t.Fatalf("prefetch target initial body_fetched = %d, want 0", prefetchFetched)
	}
	onDemandID, onDemandFetched := findMsgID("On-demand target")
	if onDemandFetched != 0 {
		t.Fatalf("on-demand target initial body_fetched = %d, want 0", onDemandFetched)
	}
	draftID, _ := findMsgID("Unfinished draft")

	inWindowRef, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, wsID, embeddings.ItemKindMail, inWindowID)
	if err != nil || !found {
		t.Fatalf("in-window ref = (%+v, %v, %v), want embedded", inWindowRef, found, err)
	}
	wantInWindowHash := embeddings.ContentHash("In-window IMAP message\n\nSteve suggested trying Ripgrep for fast code search.")
	if inWindowRef.ContentHash != wantInWindowHash {
		t.Fatalf("in-window content_hash = %s, want %s", inWindowRef.ContentHash, wantInWindowHash)
	}

	// Drafts folder message must NOT have an embedding ref.
	if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, wsID, embeddings.ItemKindMail, draftID); err != nil || found {
		t.Fatalf("Drafts message should not be embedded, got found=%v err=%v", found, err)
	}

	// Path 2: On-demand open via EnsureMessageBody.
	// Header-only (body_fetched = 0) messages MUST NOT be embedded by subject alone.
	if onDemandBefore, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, wsID, embeddings.ItemKindMail, onDemandID); err != nil || found {
		t.Fatalf("on-demand headers-only ref = (%+v, %v, %v), want not embedded while body_fetched=0", onDemandBefore, found, err)
	}
	openedMsg, err := svc.EnsureMessageBody(ctx, wsID, onDemandID)
	if err != nil {
		t.Fatalf("EnsureMessageBody: %v", err)
	}
	if openedMsg.BodyFetched != 1 || !strings.Contains(openedMsg.TextBody, "espresso calibration") {
		t.Fatalf("EnsureMessageBody returned unexpected message: fetched=%d body=%q", openedMsg.BodyFetched, openedMsg.TextBody)
	}
	waitForDirtyMailDrained(t, store, updates, embSvc.Store())

	onDemandAfter, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, wsID, embeddings.ItemKindMail, onDemandID)
	if err != nil || !found {
		t.Fatalf("on-demand ref after open = (%+v, %v, %v)", onDemandAfter, found, err)
	}
	wantOnDemandHash := embeddings.ContentHash("On-demand target\n\nOn-demand downloaded espresso calibration recipe.")
	if onDemandAfter.ContentHash != wantOnDemandHash {
		t.Fatalf("on-demand content_hash = %s, want %s", onDemandAfter.ContentHash, wantOnDemandHash)
	}

	// Path 3: Local-copy prefetch (widen window to 'all' and sync -> prefetchBodies runs SetMailMessageBody).
	if prefetchBefore, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, wsID, embeddings.ItemKindMail, prefetchID); err != nil || found {
		t.Fatalf("prefetch target headers-only ref = (%+v, %v, %v), want not embedded while body_fetched=0", prefetchBefore, found, err)
	}
	if _, err := store.Writer().ExecContext(ctx, `UPDATE mail_accounts SET local_copy_window = ? WHERE id = ?`, LocalCopyWindowAll, acct.ID); err != nil {
		t.Fatalf("widen window to all: %v", err)
	}
	syncIMAP()
	waitForDirtyMailDrained(t, store, updates, embSvc.Store())

	prefetchAfter, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, wsID, embeddings.ItemKindMail, prefetchID)
	if err != nil || !found {
		t.Fatalf("prefetch target ref after prefetch = (%+v, %v, %v)", prefetchAfter, found, err)
	}
	wantPrefetchHash := embeddings.ContentHash("Prefetch target\n\nPrefetched quarterly infrastructure notes from October.")
	if prefetchAfter.ContentHash != wantPrefetchHash {
		t.Fatalf("prefetch content_hash = %s, want %s", prefetchAfter.ContentHash, wantPrefetchHash)
	}

	// --- Part B: POP3 download and local sent copy ---
	h := newPOP3Harness(t, pop3HarnessOptions{})
	_, popEmbSvc, popUpdates := newTestMailEmbeddingsRuntime(t, h.store, embedSrv.srv.URL, "mail-test-model", 16)
	waitForJobSucceeded(t, popUpdates, embeddings.JobKindBackfill)
	h.svc.SetEmbeddings(popEmbSvc)

	h.box.DeliverPOP3Message(fakemail.SeedMessage{
		From:    "Morgan <morgan@example.test>",
		To:      []string{"alice@example.test"},
		Subject: "POP3 arrival",
		Body:    "Downloaded through POP3 with pinned local blob.",
		Date:    now,
	})

	// Path 4: POP3 download.
	if _, err := h.sync(); err != nil {
		t.Fatalf("POP3 sync: %v", err)
	}
	waitForDirtyMailDrained(t, h.store, popUpdates, popEmbSvc.Store())

	popActive, ok, err := popEmbSvc.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("POP3 ActiveIndex = (%+v, %v, %v)", popActive, ok, err)
	}
	var popMsgID string
	if err := h.store.Reader().QueryRowContext(ctx,
		`SELECT id FROM mail_messages WHERE workspace_id = ? AND subject = 'POP3 arrival'`, h.ws,
	).Scan(&popMsgID); err != nil {
		t.Fatalf("lookup POP3 message: %v", err)
	}
	popRef, found, err := popEmbSvc.Store().GetItemRef(ctx, popActive.ID, h.ws, embeddings.ItemKindMail, popMsgID)
	if err != nil || !found {
		t.Fatalf("POP3 message ref = (%+v, %v, %v), want embedded", popRef, found, err)
	}
	wantPOP3Hash := embeddings.ContentHash("POP3 arrival\n\nDownloaded through POP3 with pinned local blob.")
	if popRef.ContentHash != wantPOP3Hash {
		t.Fatalf("POP3 content_hash = %s, want %s", popRef.ContentHash, wantPOP3Hash)
	}

	// Path 5: Local sent copy (saveLocalSentCopy).
	popAcctRow, err := h.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: h.ws, ID: h.acctID})
	if err != nil {
		t.Fatalf("GetMailAccountForSync (POP3): %v", err)
	}
	sentRaw := []byte("From: alice@example.test\r\nTo: bob@example.test\r\nSubject: Local sent copy\r\nMessage-ID: <sent-embed-1@example.test>\r\n\r\nFollow-up notes saved locally in Sent.")
	state, err := h.svc.saveLocalSentCopy(ctx, popAcctRow, sqlcgen.MailOutbox{
		MessageIDHeader: "<sent-embed-1@example.test>",
		RawMessage:      sentRaw,
	})
	if err != nil || state != SentCopyAppended {
		t.Fatalf("saveLocalSentCopy = (%q, %v), want (%q, nil)", state, err, SentCopyAppended)
	}
	waitForDirtyMailDrained(t, h.store, popUpdates, popEmbSvc.Store())

	var sentMsgID string
	if err := h.store.Reader().QueryRowContext(ctx,
		`SELECT id FROM mail_messages WHERE workspace_id = ? AND subject = 'Local sent copy'`, h.ws,
	).Scan(&sentMsgID); err != nil {
		t.Fatalf("lookup local sent copy: %v", err)
	}
	sentRef, found, err := popEmbSvc.Store().GetItemRef(ctx, popActive.ID, h.ws, embeddings.ItemKindMail, sentMsgID)
	if err != nil || !found {
		t.Fatalf("local sent copy ref = (%+v, %v, %v), want embedded", sentRef, found, err)
	}
	wantSentHash := embeddings.ContentHash("Local sent copy\n\nFollow-up notes saved locally in Sent.")
	if sentRef.ContentHash != wantSentHash {
		t.Fatalf("local sent copy content_hash = %s, want %s", sentRef.ContentHash, wantSentHash)
	}

	// --- Part C: Disabled POP3 harness writes ZERO dirty rows ---
	hDisabled := newPOP3Harness(t, pop3HarnessOptions{})
	hDisabled.box.DeliverPOP3Message(fakemail.SeedMessage{
		From:    "carol@example.test",
		To:      []string{"alice@example.test"},
		Subject: "Disabled POP3 message",
		Body:    "Should produce zero dirty rows.",
		Date:    now,
	})
	if _, err := hDisabled.sync(); err != nil {
		t.Fatalf("disabled POP3 sync: %v", err)
	}
	disabledDirty, err := embeddings.NewStore(hDisabled.store, clock.RealClock{}).ListDirtyItems(ctx, 100)
	if err != nil {
		t.Fatalf("ListDirtyItems (disabled): %v", err)
	}
	if len(disabledDirty) != 0 {
		t.Fatalf("disabled POP3 sync wrote %d dirty rows, want 0", len(disabledDirty))
	}
}

// TestMailEmbeddingsProviderTextFallbackSanitizationAndBackfill verifies the
// Mail embeddings.Provider contract: subject + text_body formatting, snippet
// fallback when text_body is empty, invalid UTF-8 sanitization, 256 KiB body
// truncation on a valid UTF-8 boundary, drafts exclusion, deterministic keyset
// backfill pagination across Workspaces, HasUnembeddedItems, startup backfill,
// and zero extra embedding calls when re-running backfill on unchanged messages.
func TestMailEmbeddingsProviderTextFallbackSanitizationAndBackfill(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	f := newThreadFixture(t)
	ws1 := f.ws
	ws2 := f.workspace()
	acct1 := f.account(ws1)
	acct2 := f.account(ws2)

	inbox1 := f.folder(ws1, acct1, "INBOX", RoleInbox)
	drafts1 := f.folder(ws1, acct1, "Drafts", RoleDrafts)
	inbox2 := f.folder(ws2, acct2, "INBOX", RoleInbox)

	prov := NewEmbeddingsProvider(f.store)
	if prov.Kind() != embeddings.ItemKindMail {
		t.Fatalf("Kind() = %q, want %q", prov.Kind(), embeddings.ItemKindMail)
	}

	// Only drafts, headers-only (body_fetched=0), empty messages, non-ASCII
	// whitespace-only, and invalid-UTF-8-only messages seeded initially ->
	// HasUnembeddedItems must be false.
	draftFolderID := seedMailMessageRow(t, f, ws1, acct1, drafts1, "Draft in folder", "Draft text", "Draft", 0)
	draftFlagID := seedMailMessageRow(t, f, ws1, acct1, inbox1, "Draft flag", "Draft text", "Draft", 1)
	headerOnlyID := seedMailMessageRow(t, f, ws1, acct1, inbox1, "Header-only subject must not backfill", "", "", 0)
	f.exec(`UPDATE mail_messages SET body_fetched = 0 WHERE id = ?`, headerOnlyID)
	emptyID := seedMailMessageRow(t, f, ws1, acct1, inbox1, "", "  \t\n ", "", 0)
	nbspOnlyID := seedMailMessageRow(t, f, ws1, acct1, inbox1, "\u00a0", "\u00a0\u2003", "", 0)
	invalidUTF8OnlyID := seedMailMessageRow(t, f, ws1, acct1, inbox1, "\xff\xfe", "\x80\x81", "", 0)

	hasUnembedded, err := prov.HasUnembeddedItems(ctx, 0)
	if err != nil {
		t.Fatalf("HasUnembeddedItems(0) with only drafts/empty/header-only: %v", err)
	}
	if hasUnembedded {
		t.Fatal("HasUnembeddedItems(0) = true with only drafts, header-only, empty, NBSP-only, and invalid-UTF-8-only messages, want false")
	}

	// Seed eligible messages covering every text-extraction variant.
	mFull := seedMailMessageRow(t, f, ws1, acct1, inbox1, "Full subject", "Plain body text", "Ignored snippet", 0)
	mHTMLFallback := seedMailMessageRow(t, f, ws1, acct1, inbox1, "HTML newsletter", "", "Extracted HTML preview snippet", 0)
	mSnippetOnly := seedMailMessageRow(t, f, ws1, acct1, inbox1, "", "", "Snippet without subject", 0)
	mInvalidUTF8 := seedMailMessageRow(t, f, ws1, acct1, inbox1, "Subj \xff\xfe ok", "Body \x80\x81 clean", "", 0)
	longBody := strings.Repeat("é", maxMailEmbeddingBodyBytes) // 2 bytes per rune -> > 256 KiB
	mLong := seedMailMessageRow(t, f, ws2, acct2, inbox2, "Long message", longBody, "", 0)

	// FetchText assertions.
	got, ok, err := prov.FetchText(ctx, ws1, mFull)
	if err != nil || !ok || got != "Full subject\n\nPlain body text" {
		t.Fatalf("FetchText(mFull) = (%q, %v, %v)", got, ok, err)
	}
	got, ok, err = prov.FetchText(ctx, ws1, mHTMLFallback)
	if err != nil || !ok || got != "HTML newsletter\n\nExtracted HTML preview snippet" {
		t.Fatalf("FetchText(mHTMLFallback) = (%q, %v, %v)", got, ok, err)
	}
	got, ok, err = prov.FetchText(ctx, ws1, mSnippetOnly)
	if err != nil || !ok || got != "Snippet without subject" {
		t.Fatalf("FetchText(mSnippetOnly) = (%q, %v, %v)", got, ok, err)
	}
	got, ok, err = prov.FetchText(ctx, ws1, mInvalidUTF8)
	if err != nil || !ok || !utf8.ValidString(got) || !strings.Contains(got, "Subj") || !strings.Contains(got, "clean") {
		t.Fatalf("FetchText(mInvalidUTF8) = (%q, %v, %v)", got, ok, err)
	}
	got, ok, err = prov.FetchText(ctx, ws2, mLong)
	if err != nil || !ok || !utf8.ValidString(got) {
		t.Fatalf("FetchText(mLong) valid=%v ok=%v err=%v", utf8.ValidString(got), ok, err)
	}
	if len(got) > len("Long message\n\n")+maxMailEmbeddingBodyBytes {
		t.Fatalf("FetchText(mLong) length = %d, exceeded cap", len(got))
	}

	// Ineligible cases.
	for _, tc := range []struct {
		name string
		ws   string
		id   string
	}{
		{"draft folder", ws1, draftFolderID},
		{"is_draft=1", ws1, draftFlagID},
		{"header-only body_fetched=0", ws1, headerOnlyID},
		{"empty/whitespace", ws1, emptyID},
		{"nbsp-only", ws1, nbspOnlyID},
		{"invalid-utf8-only", ws1, invalidUTF8OnlyID},
		{"wrong workspace", ws2, mFull},
		{"missing id", ws1, "msg_nonexistent"},
	} {
		text, eligible, err := prov.FetchText(ctx, tc.ws, tc.id)
		if err != nil || eligible || text != "" {
			t.Fatalf("FetchText(%s) = (%q, %v, %v), want (\"\", false, nil)", tc.name, text, eligible, err)
		}
	}

	// ListBackfillBatch deterministic keyset pagination across Workspaces.
	var listed []embeddings.BackfillItem
	var cursor embeddings.BackfillCursor
	for {
		page, err := prov.ListBackfillBatch(ctx, 0, cursor, 2)
		if err != nil {
			t.Fatalf("ListBackfillBatch: %v", err)
		}
		if len(page) == 0 {
			break
		}
		listed = append(listed, page...)
		last := page[len(page)-1]
		cursor = embeddings.BackfillCursor{WorkspaceID: last.WorkspaceID, ItemID: last.ItemID}
		if len(page) < 2 {
			break
		}
	}
	// 5 real eligible messages + 2 SQL-prefilter candidates (NBSP-only and
	// invalid-UTF-8-only, which FetchText skips cleanly); drafts and ASCII-empty
	// rows are excluded at SQL level.
	if len(listed) != 7 {
		t.Fatalf("ListBackfillBatch collected %d items (%+v), want 7 candidate rows", len(listed), listed)
	}
	if eligibleCount, cerr := prov.CountEligibleItems(ctx); cerr != nil || eligibleCount != int64(len(listed)) {
		t.Fatalf("CountEligibleItems() = (%d, %v), want (%d, nil)", eligibleCount, cerr, len(listed))
	}
	for _, it := range listed {
		if it.ItemID == draftFolderID || it.ItemID == draftFlagID || it.ItemID == headerOnlyID || it.ItemID == emptyID {
			t.Fatalf("ListBackfillBatch included excluded message %s", it.ItemID)
		}
	}
	for i := 1; i < len(listed); i++ {
		prev, cur := listed[i-1], listed[i]
		if prev.WorkspaceID > cur.WorkspaceID || (prev.WorkspaceID == cur.WorkspaceID && prev.ItemID >= cur.ItemID) {
			t.Fatalf("ListBackfillBatch not strictly ordered at %d: %+v >= %+v", i, prev, cur)
		}
	}

	// End-to-end startup backfill via embeddings.Service (messages seeded while disabled).
	embedSrv := newFakeEmbeddingServer(t, 4)
	_, embSvc, updates := newTestMailEmbeddingsRuntime(t, f.store, embedSrv.srv.URL, "backfill-model", 2)
	waitForJobSucceeded(t, updates, embeddings.JobKindBackfill)

	activeIdx, ok, err := embSvc.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("ActiveIndex after backfill = (%+v, %v, %v)", activeIdx, ok, err)
	}

	// HasUnembeddedItems must now return false (even though drafts, header-only,
	// empty, NBSP-only, and invalid-UTF-8-only rows have no refs).
	for _, skippedID := range []string{draftFolderID, draftFlagID, headerOnlyID, emptyID, nbspOnlyID, invalidUTF8OnlyID} {
		if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws1, embeddings.ItemKindMail, skippedID); err != nil || found {
			t.Fatalf("ineligible message %s should not have embedding ref: found=%v err=%v", skippedID, found, err)
		}
	}
	hasUnembedded, err = prov.HasUnembeddedItems(ctx, activeIdx.ID)
	if err != nil {
		t.Fatalf("HasUnembeddedItems(active): %v", err)
	}
	if hasUnembedded {
		t.Fatal("HasUnembeddedItems(active) = true after complete backfill, want false")
	}

	// Re-running backfill over unchanged messages must issue ZERO embedding HTTP calls.
	embedSrv.reset()
	if err := embSvc.EnqueueBackfill(ctx); err != nil {
		t.Fatalf("EnqueueBackfill (second): %v", err)
	}
	waitForJobSucceeded(t, updates, embeddings.JobKindBackfill)
	calls, inputs := embedSrv.snapshot()
	if calls != 0 || len(inputs) != 0 {
		t.Fatalf("unchanged re-backfill made %d calls (%d inputs), want 0", calls, len(inputs))
	}
}

// TestMailEmbeddingsContentHashDedupeEvictBlobAndCascadeDeletes verifies:
//  1. Workspace content-hash deduplication across multi-folder copies (Gmail All
//     Mail) embeds identical text only once and shares one set of chunks;
//  2. Another Workspace with identical text gets isolated chunks;
//  3. evictBlob removes the cached .eml blob while keeping vectors intact;
//  4. Deleting one copy keeps shared chunks intact for the remaining copy, while
//     deleting the last copy, a folder, a Mail Account, or a Workspace cascades
//     to remove item refs, unreferenced chunks, and vec0 rows cleanly.
func TestMailEmbeddingsContentHashDedupeEvictBlobAndCascadeDeletes(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	dir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dir})
	clk := clock.NewFake(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	svc, err := NewService(Options{
		Config: func() *config.Config { return &config.Config{DataDir: dir} },
		Store:  store,
		Clock:  clk,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	f := &threadFixture{t: t, svc: svc, store: store, at: clk.Now()}
	ws1 := f.workspace()
	ws2 := f.workspace()
	acct1 := f.account(ws1)
	acct1b := f.account(ws1)
	acct2 := f.account(ws2)

	inbox1 := f.folder(ws1, acct1, "INBOX", RoleInbox)
	allMail1 := f.folder(ws1, acct1, "[Gmail]/All Mail", RoleArchive)
	folderDel := f.folder(ws1, acct1, "Projects", "")
	acct1bInbox := f.folder(ws1, acct1b, "INBOX", RoleInbox)
	inbox2 := f.folder(ws2, acct2, "INBOX", RoleInbox)

	embedSrv := newFakeEmbeddingServer(t, 4)
	_, embSvc, updates := newTestMailEmbeddingsRuntime(t, store, embedSrv.srv.URL, "dedupe-model", 16)
	waitForJobSucceeded(t, updates, embeddings.JobKindBackfill)
	svc.SetEmbeddings(embSvc)

	activeIdx, ok, err := embSvc.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v)", activeIdx, ok, err)
	}

	// 1. Multi-folder duplicate in ws1 (Inbox + [Gmail]/All Mail) with identical subject & body.
	sharedSubject := "Architecture Review"
	sharedBody := "We agreed to keep derived vectors inside outpost.db with float32 cosine search."
	mInbox := seedMailMessageRow(t, f, ws1, acct1, inbox1, sharedSubject, sharedBody, sharedBody, 0)
	mAllMail := seedMailMessageRow(t, f, ws1, acct1, allMail1, sharedSubject, sharedBody, sharedBody, 0)

	// Drain dirty items — both copies land in the same batch and share one
	// embedding via in-batch Workspace chunk deduplication.
	embedSrv.reset()
	if err := embSvc.WakeDirtyWorker(ctx); err != nil {
		t.Fatalf("WakeDirtyWorker: %v", err)
	}
	waitForDirtyMailDrained(t, store, updates, embSvc.Store())

	_, inputs := embedSrv.snapshot()
	if len(inputs) != 1 {
		t.Fatalf("multi-folder identical copy embedded %d texts (%v), want 1 (content-hash dedupe)", len(inputs), inputs)
	}

	refInbox, ok1, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws1, embeddings.ItemKindMail, mInbox)
	if err != nil || !ok1 {
		t.Fatalf("GetItemRef(mInbox) = (%+v, %v, %v)", refInbox, ok1, err)
	}
	refAllMail, ok2, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws1, embeddings.ItemKindMail, mAllMail)
	if err != nil || !ok2 {
		t.Fatalf("GetItemRef(mAllMail) = (%+v, %v, %v)", refAllMail, ok2, err)
	}
	if refInbox.ContentHash != refAllMail.ContentHash {
		t.Fatalf("shared copies have different content hashes: %s vs %s", refInbox.ContentHash, refAllMail.ContentHash)
	}

	countChunks := func(wsID, contentHash string) int {
		t.Helper()
		var n int
		if err := store.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ? AND workspace_id = ? AND content_hash = ?`,
			activeIdx.ID, wsID, contentHash,
		).Scan(&n); err != nil {
			t.Fatalf("count chunks: %v", err)
		}
		return n
	}
	countVecs := func(wsID string) int {
		t.Helper()
		var n int
		if err := store.Reader().QueryRowContext(ctx,
			fmt.Sprintf(`SELECT COUNT(*) FROM %s WHERE workspace_id = ?`, activeIdx.VecTableName),
			wsID,
		).Scan(&n); err != nil {
			t.Fatalf("count vec rows: %v", err)
		}
		return n
	}

	if got := countChunks(ws1, refInbox.ContentHash); got != 1 {
		t.Fatalf("shared content_hash chunk count = %d, want 1", got)
	}

	// Cross-batch copy in another folder of ws1 must link via LinkExistingContent with ZERO embedding calls.
	embedSrv.reset()
	mLaterCopy := seedMailMessageRow(t, f, ws1, acct1, folderDel, sharedSubject, sharedBody, sharedBody, 0)
	if err := embSvc.WakeDirtyWorker(ctx); err != nil {
		t.Fatalf("WakeDirtyWorker (later copy): %v", err)
	}
	waitForDirtyMailDrained(t, store, updates, embSvc.Store())
	laterCalls, laterInputs := embedSrv.snapshot()
	if laterCalls != 0 || len(laterInputs) != 0 {
		t.Fatalf("cross-batch identical copy made %d calls (%d inputs), want 0 (LinkExistingContent)", laterCalls, len(laterInputs))
	}
	if refLater, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws1, embeddings.ItemKindMail, mLaterCopy); err != nil || !found || refLater.ContentHash != refInbox.ContentHash {
		t.Fatalf("GetItemRef(mLaterCopy) = (%+v, %v, %v), want hash %s", refLater, found, err, refInbox.ContentHash)
	}
	// Delete the extra copy now so the later 2-copy cascade check exercises exact 2->1->0 transitions.
	f.exec(`DELETE FROM mail_messages WHERE id = ?`, mLaterCopy)

	// Same text in ws2 gets its own workspace-scoped chunk (strict Workspace isolation).
	mWS2 := seedMailMessageRow(t, f, ws2, acct2, inbox2, sharedSubject, sharedBody, sharedBody, 0)
	if err := embSvc.WakeDirtyWorker(ctx); err != nil {
		t.Fatalf("WakeDirtyWorker (ws2): %v", err)
	}
	waitForDirtyMailDrained(t, store, updates, embSvc.Store())
	if got := countChunks(ws2, refInbox.ContentHash); got != 1 {
		t.Fatalf("ws2 chunk count = %d, want 1", got)
	}

	// 2. evictBlob retention: store a real raw .eml blob, embed, evict via evictBlob, verify vectors remain.
	mEvict := seedMailMessageRow(t, f, ws1, acct1, inbox1, "Evictable message", "", "", 0)
	var evictUID int64
	if err := store.Reader().QueryRowContext(ctx, `SELECT uid FROM mail_messages WHERE id = ?`, mEvict).Scan(&evictUID); err != nil {
		t.Fatalf("read uid: %v", err)
	}
	rawEvict := []byte("From: a@example.test\r\nTo: b@example.test\r\nSubject: Evictable message\r\n\r\nBody text whose vectors must survive evictBlob.")
	done, err := svc.storeFetchedBodies(ctx, ws1, acct1, inbox1, []fetchedBody{{
		messageID:   mEvict,
		uidValidity: 1,
		uid:         evictUID,
		raw:         rawEvict,
	}})
	if err != nil {
		t.Fatalf("storeFetchedBodies: %v", err)
	}
	done()
	waitForDirtyMailDrained(t, store, updates, embSvc.Store())

	var evictSHA string
	if err := store.Reader().QueryRowContext(ctx, `SELECT raw_blob_sha256 FROM mail_messages WHERE id = ?`, mEvict).Scan(&evictSHA); err != nil || evictSHA == "" {
		t.Fatalf("raw_blob_sha256 = (%q, %v)", evictSHA, err)
	}
	blobRow, err := store.Queries().GetMailBlob(ctx, sqlcgen.GetMailBlobParams{WorkspaceID: ws1, Sha256: evictSHA})
	if err != nil {
		t.Fatalf("GetMailBlob before evict: %v", err)
	}
	bs, err := svc.BlobStore()
	if err != nil {
		t.Fatalf("BlobStore: %v", err)
	}
	evicted, err := svc.evictBlob(ctx, bs, ws1, evictSHA, blobRow.LastAccessedAt)
	if err != nil || !evicted {
		t.Fatalf("evictBlob = (%v, %v), want (true, nil)", evicted, err)
	}
	// Confirm blob row and file are gone.
	if _, err := store.Queries().GetMailBlob(ctx, sqlcgen.GetMailBlobParams{WorkspaceID: ws1, Sha256: evictSHA}); err == nil {
		t.Fatal("mail_blobs row still exists after evictBlob")
	}
	if _, err := bs.Get(ws1, evictSHA); err == nil {
		t.Fatal("blob file still exists on disk after evictBlob")
	}
	// Vectors and item ref must remain intact and searchable.
	evictRef, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws1, embeddings.ItemKindMail, mEvict)
	if err != nil || !found {
		t.Fatalf("evictBlob removed embedding_item_refs: (%+v, %v, %v)", evictRef, found, err)
	}
	if got := countChunks(ws1, evictRef.ContentHash); got != 1 {
		t.Fatalf("evictBlob removed embedding_chunks: count = %d, want 1", got)
	}
	queryVec := deterministicTestVector("Evictable message\n\nBody text whose vectors must survive evictBlob.", 4)
	floor := -1.0
	hits, err := embSvc.Store().SearchVectors(ctx, embeddings.VectorSearchOptions{
		IndexID:         activeIdx.ID,
		WorkspaceID:     ws1,
		ItemKind:        embeddings.ItemKindMail,
		QueryVector:     queryVec,
		K:               5,
		SimilarityFloor: &floor,
	})
	if err != nil {
		t.Fatalf("SearchVectors after evictBlob: %v", err)
	}
	foundEvictHit := false
	for _, h := range hits {
		if h.ItemID == mEvict {
			foundEvictHit = true
			break
		}
	}
	if !foundEvictHit {
		t.Fatalf("SearchVectors after evictBlob did not return %s; hits=%+v", mEvict, hits)
	}

	// 3. Cascade deletes:
	// 3a. Delete ONE copy of a shared message -> shared chunk MUST survive for the remaining copy.
	f.exec(`DELETE FROM mail_messages WHERE id = ?`, mInbox)
	if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws1, embeddings.ItemKindMail, mInbox); err != nil || found {
		t.Fatalf("deleted mInbox still has ref: found=%v err=%v", found, err)
	}
	if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws1, embeddings.ItemKindMail, mAllMail); err != nil || !found {
		t.Fatalf("remaining mAllMail lost ref after deleting mInbox: found=%v err=%v", found, err)
	}
	if got := countChunks(ws1, refAllMail.ContentHash); got != 1 {
		t.Fatalf("shared chunk removed while mAllMail still references it: count=%d, want 1", got)
	}

	// 3b. Delete the LAST copy -> shared chunk and its vec0 row MUST be removed.
	f.exec(`DELETE FROM mail_messages WHERE id = ?`, mAllMail)
	if got := countChunks(ws1, refAllMail.ContentHash); got != 0 {
		t.Fatalf("unreferenced chunk remained after deleting last copy: count=%d, want 0", got)
	}

	// 3c. Delete a folder -> cascades to remove folder-only message chunks while keeping other folders' chunks.
	mFolderOnly := seedMailMessageRow(t, f, ws1, acct1, folderDel, "Folder unique", "Only inside Projects folder.", "", 0)
	mFolderShared := seedMailMessageRow(t, f, ws1, acct1, folderDel, "Evictable message", "Body text whose vectors must survive evictBlob.", "", 0)
	mAcct1b := seedMailMessageRow(t, f, ws1, acct1b, acct1bInbox, "Second account msg", "Unique body in second mail account.", "", 0)
	if err := embSvc.WakeDirtyWorker(ctx); err != nil {
		t.Fatalf("WakeDirtyWorker (cascade seed): %v", err)
	}
	waitForDirtyMailDrained(t, store, updates, embSvc.Store())

	folderOnlyRef, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws1, embeddings.ItemKindMail, mFolderOnly)
	if err != nil || !found {
		t.Fatalf("mFolderOnly not embedded: found=%v err=%v", found, err)
	}
	if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws1, embeddings.ItemKindMail, mFolderShared); err != nil || !found {
		t.Fatalf("mFolderShared not embedded: found=%v err=%v", found, err)
	}
	acct1bRef, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws1, embeddings.ItemKindMail, mAcct1b)
	if err != nil || !found {
		t.Fatalf("mAcct1b not embedded: found=%v err=%v", found, err)
	}

	f.exec(`DELETE FROM mail_folders WHERE id = ?`, folderDel)
	if got := countChunks(ws1, folderOnlyRef.ContentHash); got != 0 {
		t.Fatalf("folder-only chunk remained after folder delete: count=%d, want 0", got)
	}
	// Shared chunk still referenced by mEvict in inbox1 must survive folderDel deletion.
	if got := countChunks(ws1, evictRef.ContentHash); got != 1 {
		t.Fatalf("shared chunk removed when deleting other folder: count=%d, want 1", got)
	}

	// 3d. Delete a Mail Account -> cascades to remove its message refs and unreferenced chunks.
	f.exec(`DELETE FROM mail_accounts WHERE id = ?`, acct1b)
	if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws1, embeddings.ItemKindMail, mAcct1b); err != nil || found {
		t.Fatalf("mAcct1b ref remained after Mail Account delete: found=%v err=%v", found, err)
	}
	if got := countChunks(ws1, acct1bRef.ContentHash); got != 0 {
		t.Fatalf("acct1b chunk remained after Mail Account delete: count=%d, want 0", got)
	}

	// 3e. Delete a Workspace -> cascades to remove all remaining ws1 refs/chunks/vec0 rows, keeping ws2 intact.
	if got := countVecs(ws1); got == 0 {
		t.Fatal("expected ws1 to still have mEvict vector before Workspace delete")
	}
	f.exec(`DELETE FROM workspaces WHERE id = ?`, ws1)
	if got := countChunks(ws1, evictRef.ContentHash); got != 0 {
		t.Fatalf("ws1 chunks remained after Workspace delete: count=%d, want 0", got)
	}
	if got := countVecs(ws1); got != 0 {
		t.Fatalf("ws1 vec0 rows remained after Workspace delete: count=%d, want 0", got)
	}
	// ws2 must be completely untouched.
	if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws2, embeddings.ItemKindMail, mWS2); err != nil || !found {
		t.Fatalf("ws2 ref affected by ws1 delete: found=%v err=%v", found, err)
	}
	if got := countVecs(ws2); got != 1 {
		t.Fatalf("ws2 vec0 count after ws1 delete = %d, want 1", got)
	}
}

// TestMailEmbeddingsDraftAndFolderRoleTransitions verifies that messages
// transitioning into Drafts (via is_draft=1, moving into a Drafts folder, or
// changing a folder's role to 'drafts') immediately purge their embedding
// references and unreferenced chunks (even when embeddings are disabled) while
// preserving shared chunks referenced by non-draft copies, and transitions out
// of Drafts enqueue dirty items when embeddings are enabled.
func TestMailEmbeddingsDraftAndFolderRoleTransitions(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	f := newThreadFixture(t)
	ws := f.ws
	acct := f.account(ws)
	inbox := f.folder(ws, acct, "INBOX", RoleInbox)
	archive := f.folder(ws, acct, "Archive", RoleArchive)
	drafts := f.folder(ws, acct, "Drafts", RoleDrafts)
	custom := f.folder(ws, acct, "Custom", "")

	embedSrv := newFakeEmbeddingServer(t, 4)
	_, embSvc, updates := newTestMailEmbeddingsRuntime(t, f.store, embedSrv.srv.URL, "draft-transition-model", 16)
	waitForJobSucceeded(t, updates, embeddings.JobKindBackfill)

	activeIdx, ok, err := embSvc.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v)", activeIdx, ok, err)
	}

	countChunks := func(contentHash string) int {
		t.Helper()
		var n int
		if err := f.store.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ? AND workspace_id = ? AND content_hash = ?`,
			activeIdx.ID, ws, contentHash,
		).Scan(&n); err != nil {
			t.Fatalf("count chunks: %v", err)
		}
		return n
	}

	// Seed two messages sharing identical text + two messages with unique text.
	mFlag := seedMailMessageRow(t, f, ws, acct, inbox, "Shared draft test", "Body shared across two copies.", "", 0)
	mSharedSurvivor := seedMailMessageRow(t, f, ws, acct, archive, "Shared draft test", "Body shared across two copies.", "", 0)
	mMove := seedMailMessageRow(t, f, ws, acct, inbox, "Move to drafts", "Unique body moved to Drafts folder.", "", 0)
	mRole := seedMailMessageRow(t, f, ws, acct, custom, "Folder role becomes drafts", "Unique body inside custom folder.", "", 0)

	if err := embSvc.WakeDirtyWorker(ctx); err != nil {
		t.Fatalf("WakeDirtyWorker: %v", err)
	}
	waitForDirtyMailDrained(t, f.store, updates, embSvc.Store())

	sharedRef, ok, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws, embeddings.ItemKindMail, mFlag)
	if err != nil || !ok {
		t.Fatalf("mFlag not embedded: %v %v", ok, err)
	}
	moveRef, ok, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws, embeddings.ItemKindMail, mMove)
	if err != nil || !ok {
		t.Fatalf("mMove not embedded: %v %v", ok, err)
	}
	roleRef, ok, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws, embeddings.ItemKindMail, mRole)
	if err != nil || !ok {
		t.Fatalf("mRole not embedded: %v %v", ok, err)
	}

	// 1. Moving a normal message Inbox -> Archive must NOT dirty it or remove its ref.
	f.exec(`UPDATE mail_messages SET folder_id = ? WHERE id = ?`, archive, mMove)
	if dirty, err := embSvc.Store().ListDirtyItemsByKind(ctx, embeddings.ItemKindMail, 10); err != nil || len(dirty) != 0 {
		t.Fatalf("Inbox -> Archive dirtied %d items (err=%v), want 0", len(dirty), err)
	}
	if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws, embeddings.ItemKindMail, mMove); err != nil || !found {
		t.Fatalf("Inbox -> Archive lost ref: found=%v err=%v", found, err)
	}

	// 2. Flipping is_draft 0 -> 1 purges mFlag's ref immediately while preserving
	// the shared chunk referenced by mSharedSurvivor.
	f.exec(`UPDATE mail_messages SET is_draft = 1 WHERE id = ?`, mFlag)
	if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws, embeddings.ItemKindMail, mFlag); err != nil || found {
		t.Fatalf("mFlag ref remained after is_draft=1: found=%v err=%v", found, err)
	}
	if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws, embeddings.ItemKindMail, mSharedSurvivor); err != nil || !found {
		t.Fatalf("mSharedSurvivor lost ref: found=%v err=%v", found, err)
	}
	if got := countChunks(sharedRef.ContentHash); got != 1 {
		t.Fatalf("shared chunk count = %d, want 1", got)
	}

	// 3. Moving mMove into Drafts folder purges its ref and unreferenced chunk immediately.
	f.exec(`UPDATE mail_messages SET folder_id = ? WHERE id = ?`, drafts, mMove)
	if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws, embeddings.ItemKindMail, mMove); err != nil || found {
		t.Fatalf("mMove ref remained after move to Drafts: found=%v err=%v", found, err)
	}
	if got := countChunks(moveRef.ContentHash); got != 0 {
		t.Fatalf("mMove unreferenced chunk remained after move to Drafts: count=%d, want 0", got)
	}

	// 4. Changing custom folder's role to 'drafts' purges mRole even when embeddings are disabled!
	if err := embSvc.Store().SetEnabled(ctx, false); err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}
	f.exec(`UPDATE mail_folders SET role = 'drafts' WHERE id = ?`, custom)
	if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws, embeddings.ItemKindMail, mRole); err != nil || found {
		t.Fatalf("mRole ref remained after folder role became drafts (disabled): found=%v err=%v", found, err)
	}
	if got := countChunks(roleRef.ContentHash); got != 0 {
		t.Fatalf("mRole unreferenced chunk remained after folder role became drafts: count=%d, want 0", got)
	}
	// Undrafting while disabled must write ZERO dirty rows.
	f.exec(`UPDATE mail_messages SET is_draft = 0 WHERE id = ?`, mFlag)
	if dirty, err := embSvc.Store().ListDirtyItemsByKind(ctx, embeddings.ItemKindMail, 10); err != nil || len(dirty) != 0 {
		t.Fatalf("undraft while disabled wrote %d dirty rows (err=%v), want 0", len(dirty), err)
	}

	// 5. Re-enable embeddings and verify leaving Drafts enqueues dirty rows and re-embeds.
	if err := embSvc.Store().SetEnabled(ctx, true); err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}
	// Flip mFlag back to draft then non-draft, move mMove out of Drafts, and change custom role away from drafts.
	f.exec(`UPDATE mail_messages SET is_draft = 1 WHERE id = ?`, mFlag)
	f.exec(`UPDATE mail_messages SET is_draft = 0 WHERE id = ?`, mFlag)
	f.exec(`UPDATE mail_messages SET folder_id = ? WHERE id = ?`, inbox, mMove)
	f.exec(`UPDATE mail_folders SET role = '' WHERE id = ?`, custom)

	if err := embSvc.WakeDirtyWorker(ctx); err != nil {
		t.Fatalf("WakeDirtyWorker (undraft): %v", err)
	}
	waitForDirtyMailDrained(t, f.store, updates, embSvc.Store())

	for _, idCheck := range []string{mFlag, mMove, mRole} {
		if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws, embeddings.ItemKindMail, idCheck); err != nil || !found {
			t.Fatalf("message %s not re-embedded after leaving Drafts: found=%v err=%v", idCheck, found, err)
		}
	}
}

// TestMailEmbeddingsInFlightWriteRacesWithOptOutPurgeAndDraftsMove proves
// deterministically (without sleeps) that an in-flight Mail embedding call
// racing with:
//   - opt-out purge resetting an archived_text = 1 message to body_fetched = 0,
//   - opt-out purge clearing archive-fetched text_body on an archived_text = 2
//     evicted HTML-only message (where body_fetched stays 1 and snippet remains),
//   - moving a cached message into a Drafts folder
//
// CANNOT write vectors, item refs, or excerpt_text back after the purge/move,
// leaves zero dirty rows behind, and does not miscount concurrently purged
// items as Requeued.
func TestMailEmbeddingsInFlightWriteRacesWithOptOutPurgeAndDraftsMove(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	// Deterministic gate on the fake /v1/embeddings server: once the drain
	// worker sends the real document batch (ignoring the 1-input startup probe),
	// pause the HTTP response until the test finishes running opt-out purge and
	// the Drafts move.
	var (
		gateMu        sync.Mutex
		gateArmed     bool
		embedEntered  = make(chan struct{}, 1)
		releaseEmbed  = make(chan struct{})
		releaseOnce   sync.Once
		releaseServer = func() { releaseOnce.Do(func() { close(releaseEmbed) }) }
	)
	t.Cleanup(releaseServer)

	gatedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/embeddings" {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Model string   `json:"model"`
			Input []string `json:"input"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}

		gateMu.Lock()
		armed := gateArmed
		if armed {
			gateArmed = false
		}
		gateMu.Unlock()
		if armed {
			select {
			case embedEntered <- struct{}{}:
			default:
			}
			select {
			case <-releaseEmbed:
			case <-r.Context().Done():
				return
			}
		}

		type datum struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		}
		resp := struct {
			Data []datum `json:"data"`
		}{Data: make([]datum, len(req.Input))}
		for i, text := range req.Input {
			resp.Data[i] = datum{Index: i, Embedding: deterministicTestVector(text, 4)}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(gatedSrv.Close)

	f := newThreadFixture(t)
	ws := f.ws
	acct := f.account(ws)
	inbox := f.folder(ws, acct, "INBOX", RoleInbox)
	drafts := f.folder(ws, acct, "Drafts", RoleDrafts)

	mgr, embSvc, updates := newTestMailEmbeddingsRuntime(t, f.store, gatedSrv.URL, "race-guard-model", 16)
	waitForJobSucceeded(t, updates, embeddings.JobKindBackfill)

	activeIdx, ok, err := embSvc.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v)", activeIdx, ok, err)
	}

	// Seed three messages while embeddings are enabled (so the gated insert
	// trigger enqueues dirty rows for all three):
	//  1. archived_text = 1 message (will be opt-out purged to body_fetched = 0)
	//  2. archived_text = 2 evicted HTML-only message (will have ONLY text_body cleared while body_fetched stays 1)
	//  3. normal cached message (will be moved into Drafts folder)
	mArch1 := seedMailMessageRow(t, f, ws, acct, inbox, "Archived OptOut One", "Secret archive one text must not revive", "Secret archive one", 0)
	f.exec(`UPDATE mail_messages SET archived_text = 1, raw_blob_sha256 = 'arch-1-sha' WHERE id = ?`, mArch1)

	mArch2 := seedMailMessageRow(t, f, ws, acct, inbox, "Archived Evicted HTML", "Secret archive two html text must not revive", "Original HTML snippet", 0)
	f.exec(`UPDATE mail_messages SET archived_text = 2, has_html = 1, raw_blob_sha256 = 'evicted-html-sha' WHERE id = ?`, mArch2)

	mMoveDraft := seedMailMessageRow(t, f, ws, acct, inbox, "Move To Drafts Race", "Secret draft move body must not revive", "Draft move snippet", 0)

	// Arm the server gate and wake the dirty-item drain worker.
	gateMu.Lock()
	gateArmed = true
	gateMu.Unlock()
	if err := embSvc.WakeDirtyWorker(ctx); err != nil {
		t.Fatalf("WakeDirtyWorker: %v", err)
	}

	// Deterministically wait until the worker has fetched text for all three
	// messages and is blocked inside the /v1/embeddings HTTP call.
	select {
	case <-embedEntered:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for worker to enter /v1/embeddings: %v", ctx.Err())
	}

	// While /v1/embeddings is in flight:
	// (a) Execute the opt-out purge SQL + PurgeItemsTx for mArch1 and mArch2.
	nowStr := "2026-12-10T12:05:00.000000Z"
	if err := f.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, idPurge := range []string{mArch1, mArch2} {
			n, err := q.ClearArchivedMailMessageText(ctx, sqlcgen.ClearArchivedMailMessageTextParams{
				UpdatedAt:     nowStr,
				WorkspaceID:   ws,
				MailAccountID: acct,
				ID:            idPurge,
			})
			if err != nil {
				return err
			}
			if n != 1 {
				return fmt.Errorf("ClearArchivedMailMessageText(%s) affected %d rows, want 1", idPurge, n)
			}
		}
		return embeddings.PurgeItemsTx(ctx, q.DB(), ws, embeddings.ItemKindMail, []string{mArch1, mArch2})
	}); err != nil {
		t.Fatalf("simulate concurrent opt-out purge: %v", err)
	}
	// (b) Move mMoveDraft into Drafts folder (fires cleanup trigger).
	f.exec(`UPDATE mail_messages SET folder_id = ? WHERE id = ?`, drafts, mMoveDraft)

	// Release the in-flight /v1/embeddings response and wait for drain completion.
	releaseServer()
	drainJob := waitForJobSucceeded(t, updates, embeddings.JobKindDrainDirty)
	waitForDirtyMailDrained(t, f.store, updates, embSvc.Store())
	_ = mgr

	// None of the three messages may have embedding refs, chunks, excerpt_text,
	// vec0 rows, or pending dirty rows!
	for _, msgID := range []string{mArch1, mArch2, mMoveDraft} {
		if _, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, ws, embeddings.ItemKindMail, msgID); err != nil || found {
			t.Fatalf("raced message %s revived embedding ref after purge/draft move: found=%v err=%v", msgID, found, err)
		}
	}
	var chunkCount, vecCount, dirtyCount int
	if err := f.store.Reader().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ? AND workspace_id = ?`, activeIdx.ID, ws,
	).Scan(&chunkCount); err != nil {
		t.Fatal(err)
	}
	if err := f.store.Reader().QueryRowContext(ctx,
		fmt.Sprintf(`SELECT COUNT(*) FROM %s WHERE workspace_id = ?`, activeIdx.VecTableName), ws,
	).Scan(&vecCount); err != nil {
		t.Fatal(err)
	}
	if err := f.store.Reader().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = 'mail'`, ws,
	).Scan(&dirtyCount); err != nil {
		t.Fatal(err)
	}
	if chunkCount != 0 || vecCount != 0 || dirtyCount != 0 {
		t.Fatalf("stale embedding state survived race: chunks=%d vec0=%d dirty=%d, want all 0", chunkCount, vecCount, dirtyCount)
	}

	// Verify Fix 6 in the worker too: concurrently purged rows must NOT be
	// counted as Requeued in DrainProgress!
	var prog embeddings.DrainProgress
	if len(drainJob.Progress) > 0 {
		if err := json.Unmarshal(drainJob.Progress, &prog); err != nil {
			t.Fatalf("unmarshal drain progress: %v", err)
		}
		if prog.Requeued != 0 {
			t.Fatalf("DrainProgress.Requeued = %d after concurrent purge, want 0 (progress=%+v)", prog.Requeued, prog)
		}
	}
}

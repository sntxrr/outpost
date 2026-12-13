package mail

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func buildRawHTMLOnlyEmail(from, to, subject, messageID, htmlBody string) []byte {
	return []byte(strings.Join([]string{
		"From: " + from,
		"To: " + to,
		"Subject: " + subject,
		"Date: Wed, 09 Dec 2026 14:30:00 +0000",
		"Message-ID: <" + messageID + ">",
		"MIME-Version: 1.0",
		"Content-Type: text/html; charset=utf-8",
		"",
		htmlBody,
		"",
	}, "\r\n"))
}

// TestHTMLOnlyMailFTS5RulesAndEmbeddings proves end-to-end that syncing an
// HTML-only email (no text/plain part) populates paragraph-aware TextBody,
// matches body words past the 200-character snippet in FTS5, intentionally
// matches Mail Rules ("body contains") on arrival, triggers embedding dirty
// rows and produces vectors when embeddings are enabled, and keeps ReplySeed
// quoting clean.
func TestHTMLOnlyMailFTS5RulesAndEmbeddings(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	f := newRulesSyncIMAPFixture(t, nil)
	// Sync once on the empty INBOX so subsequent arrivals run incremental Mail Rules.
	f.syncOnce()

	embedSrv := newFakeEmbeddingServer(t, 8)
	_, embSvc, embUpdates := newTestMailEmbeddingsRuntime(t, f.store, embedSrv.srv.URL, "html-mail-test-model", 16)
	waitForJobSucceeded(t, embUpdates, embeddings.JobKindBackfill)
	f.svc.SetEmbeddings(embSvc)

	// Create an arrival rule matching a word located past the 200-char snippet.
	const targetToken = "persimmoncalibrationtoken"
	if _, err := f.svc.CreateRule(ctx, f.wsID, f.userID, CreateMailRuleParams{
		Name:      "Star HTML calibration receipts",
		MatchMode: RuleMatchAll,
		Conditions: []MailRuleCondition{
			{Field: RuleFieldBody, Operator: RuleOpContains, Value: targetToken},
		},
		Actions: []MailRuleAction{
			{Type: RuleActionStar},
		},
	}); err != nil {
		t.Fatalf("CreateRule: %v", err)
	}

	introPadding := strings.Repeat("Opening newsletter summary sentence with filler prose. ", 6) // > 300 chars
	htmlBody := `<!DOCTYPE html><html><head><title>HiddenTitle</title><style>body{font-size:14px}</style><script>bad()</script></head>` +
		`<body><h1>Roastery Dispatch</h1>` +
		`<p>` + introPadding + `</p>` +
		`<table><tr><td>Notes</td><td>Use the ` + targetToken + ` setting for light roasts.</td></tr></table>` +
		`</body></html>`
	raw := buildRawHTMLOnlyEmail(
		"Roastery <news@roastery.example>",
		"alice@example.test",
		"Monthly Roastery Dispatch",
		"html-only-1@roastery.example",
		htmlBody,
	)
	if _, err := f.box.Deliver("INBOX", raw, fakemail.WithInternalDate(f.clk.Now().Add(-5*time.Minute))); err != nil {
		t.Fatalf("Deliver HTML-only email: %v", err)
	}

	f.syncOnce()
	waitForDirtyMailDrained(t, f.store, embUpdates, embSvc.Store())

	var (
		msgID     string
		textBody  string
		snippet   string
		hasHTML   int64
		isFlagged int64
	)
	if err := f.store.Reader().QueryRowContext(ctx, `
		SELECT id, text_body, snippet, has_html, is_flagged
		FROM mail_messages
		WHERE workspace_id = ? AND message_id_header = 'html-only-1@roastery.example'
	`, f.wsID).Scan(&msgID, &textBody, &snippet, &hasHTML, &isFlagged); err != nil {
		t.Fatalf("load synced HTML-only message: %v", err)
	}
	if hasHTML != 1 {
		t.Fatalf("has_html = %d, want 1", hasHTML)
	}
	if !strings.Contains(textBody, targetToken) {
		t.Fatalf("text_body lacks body token %q: %q", targetToken, textBody)
	}
	if strings.Contains(snippet, targetToken) {
		t.Fatalf("test setup check failed: snippet already contained %q; expected token past 200-char snippet", targetToken)
	}
	if !strings.Contains(textBody, "\n\n") {
		t.Fatalf("expected paragraph breaks in extracted text_body: %q", textBody)
	}
	for _, forbidden := range []string{"HiddenTitle", "font-size", "bad()", "<table>", "<td>"} {
		if strings.Contains(textBody, forbidden) {
			t.Fatalf("text_body leaked %q: %q", forbidden, textBody)
		}
	}

	// 1. Mail Rules ("body contains") intentionally matched the HTML-only message.
	if isFlagged != 1 {
		t.Fatalf("is_flagged = %d, want 1 (Mail Rule should match HTML-only body)", isFlagged)
	}

	// 2. FTS5 search matches full body text well past the 200-char snippet.
	res, err := f.svc.Search(ctx, f.wsID, SearchParams{Query: targetToken})
	if err != nil {
		t.Fatalf("Search(%q): %v", targetToken, err)
	}
	if len(res.Items) != 1 || res.Items[0].ID != msgID {
		t.Fatalf("FTS5 search hits = %+v, want single hit %s", res.Items, msgID)
	}

	// 3. Embeddings index produced vectors for the extracted HTML body text.
	activeIdx, ok, err := embSvc.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v)", activeIdx, ok, err)
	}
	ref, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, f.wsID, embeddings.ItemKindMail, msgID)
	if err != nil || !found {
		t.Fatalf("GetItemRef = (%+v, %v, %v), want embedded", ref, found, err)
	}
	wantHash := embeddings.ContentHash("Monthly Roastery Dispatch\n\n" + textBody)
	if ref.ContentHash != wantHash {
		t.Fatalf("embedding content_hash = %s, want %s", ref.ContentHash, wantHash)
	}
	var chunkCount int
	if err := f.store.Reader().QueryRowContext(ctx, `
		SELECT COUNT(*) FROM embedding_chunks
		WHERE index_id = ? AND workspace_id = ? AND content_hash = ?
	`, activeIdx.ID, f.wsID, ref.ContentHash).Scan(&chunkCount); err != nil {
		t.Fatalf("count embedding chunks: %v", err)
	}
	if chunkCount == 0 {
		t.Fatal("expected at least one embedding chunk/vector for HTML-only message")
	}

	// 4. ReplySeed preserves clean HTML quoting without duplicating or mangling text.
	seed, err := f.svc.ReplySeed(ctx, f.wsID, msgID, ReplyKindReply, "UTC")
	if err != nil {
		t.Fatalf("ReplySeed: %v", err)
	}
	if !strings.Contains(seed.QuoteHTML, "<blockquote>") || !strings.Contains(seed.QuoteHTML, targetToken) {
		t.Fatalf("ReplySeed QuoteHTML unexpected: %s", seed.QuoteHTML)
	}
	for _, bad := range []string{"<script", "<style", "HiddenTitle"} {
		if strings.Contains(seed.QuoteHTML, bad) {
			t.Fatalf("ReplySeed QuoteHTML leaked %q: %s", bad, seed.QuoteHTML)
		}
	}
}

// TestHTMLTextBackfillCursorRestartImageOnlyAndEmbeddings proves that the
// cursor-backed one-time HTML text backfill:
//   - extracts paragraph-aware text for stored HTML-only blobs (firing mail_fts
//     and the gated embedding dirty trigger + waking the dirty worker),
//   - persists its (received_at, id) cursor across restarts and ties on
//     identical received_at values,
//   - advances past image-only HTML messages and missing/evicted blobs without
//     ever looping forever,
//   - leaves plain-text messages and headers-only rows untouched,
//   - records strictly opaque IDs/counts in jobs.progress_json, and
//   - does not re-enqueue after completion.
func TestHTMLTextBackfillCursorRestartImageOnlyAndEmbeddings(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	f := newThreadFixture(t)
	dataDir := t.TempDir()
	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", RoleInbox)

	bs, err := NewBlobStore(dataDir + "/cache/mail")
	if err != nil {
		t.Fatalf("NewBlobStore: %v", err)
	}
	defer func() { _ = bs.Close() }()

	putBlob := func(raw []byte) string {
		t.Helper()
		meta, err := bs.Put(f.ws, raw)
		if err != nil {
			t.Fatalf("bs.Put: %v", err)
		}
		return meta.SHA256
	}

	seedRow := func(msgID, receivedAt, subject, textBody, snippet string, hasHTML, bodyFetched int64, sha string) {
		t.Helper()
		f.uid++
		now := "2026-12-09T15:00:00.000000Z"
		f.exec(`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
			thread_id, message_id_header, subject, from_name, from_address,
			received_at, sort_at, text_body, snippet, has_html, raw_blob_sha256,
			body_fetched, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 'Sender', 'sender@example.test', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			msgID, f.ws, acct, inbox, f.uid, "thr_"+msgID, msgID+"@example.test",
			subject, receivedAt, receivedAt, textBody, snippet, hasHTML, sha, bodyFetched, now, now)
	}

	pad := strings.Repeat("Lead-in paragraph prose before the searchable payload. ", 6)
	rawAlpha := buildRawHTMLOnlyEmail("News <news@example.test>", "alice@example.test", "SecretSubjectAlpha", "bf-alpha@example.test",
		`<html><body><p>`+pad+`</p><p>Deep token obsidianbackfillalpha lives here.</p></body></html>`)
	rawImageOnly := buildRawHTMLOnlyEmail("Promo <promo@example.test>", "alice@example.test", "SecretSubjectImageOnly", "bf-img@example.test",
		`<html><head><style>img{width:100%}</style></head><body><img src="https://cdn.example/hero.jpg"></body></html>`)
	rawDelta := buildRawHTMLOnlyEmail("Billing <billing@example.test>", "alice@example.test", "SecretSubjectDelta", "bf-delta@example.test",
		`<html><body><table><tr><td>Intro</td><td>`+pad+`</td></tr><tr><td>Receipt</td><td>saffronbackfilldelta</td></tr></table></body></html>`)

	shaAlpha := putBlob(rawAlpha)
	shaImageOnly := putBlob(rawImageOnly)
	shaDelta := putBlob(rawDelta)
	shaMissing := strings.Repeat("a", 64)

	// Deterministic IDs with an explicit timestamp tie between msgB (image-only)
	// and msgC (missing blob) to prove (received_at DESC, id DESC) cursor order.
	const (
		msgAlpha     = "msg_019a0000-0000-7000-8000-000000000004"
		msgImageOnly = "msg_019a0000-0000-7000-8000-000000000003"
		msgMissing   = "msg_019a0000-0000-7000-8000-000000000002"
		msgDelta     = "msg_019a0000-0000-7000-8000-000000000001"
		msgPlainKeep = "msg_019a0000-0000-7000-8000-000000000005"
		msgUnfetched = "msg_019a0000-0000-7000-8000-000000000006"
	)

	seedRow(msgAlpha, "2026-12-09T14:00:00.000000Z", "SecretSubjectAlpha", "   \t\n", "Old preview", 1, 1, shaAlpha)
	seedRow(msgImageOnly, "2026-12-09T13:00:00.000000Z", "SecretSubjectImageOnly", "", "", 1, 1, shaImageOnly)
	seedRow(msgMissing, "2026-12-09T13:00:00.000000Z", "SecretSubjectMissing", "", "Evicted preview", 1, 1, shaMissing)
	seedRow(msgDelta, "2026-12-09T12:00:00.000000Z", "SecretSubjectDelta", "", "Old receipt preview", 1, 1, shaDelta)
	seedRow(msgPlainKeep, "2026-12-09T14:30:00.000000Z", "Already plain", "Original plain text", "Original plain text", 1, 1, shaAlpha)
	seedRow(msgUnfetched, "2026-12-09T14:15:00.000000Z", "Headers only", "", "", 1, 0, "")

	// Simulate an upgraded database whose migration seeded backfill as 'pending'.
	f.exec(`UPDATE mail_html_text_backfill_state
		SET status = 'pending', cursor_received_at = '', cursor_message_id = '',
		    scanned_count = 0, updated_count = 0, skipped_missing_blob_count = 0, skipped_empty_text_count = 0
		WHERE id = 1`)

	// --- Run 1: process exactly one 2-message slice (msgAlpha + msgImageOnly), then simulate restart ---
	clk1 := clock.NewFake(time.Date(2026, 12, 9, 15, 0, 0, 0, time.UTC))
	mgr1, err := jobs.NewManager(jobs.Options{
		Store:                  f.store,
		Clock:                  clk1,
		MaintenanceConcurrency: 1,
	})
	if err != nil {
		t.Fatalf("jobs.NewManager(1): %v", err)
	}
	svc1, err := NewService(Options{
		Store:  f.store,
		Jobs:   mgr1,
		Clock:  clk1,
		Config: func() *config.Config { return &config.Config{DataDir: dataDir} },
	})
	if err != nil {
		t.Fatalf("NewService(1): %v", err)
	}
	svc1.htmlBackfillBatchSize = 2
	svc1.htmlBackfillMaxBatchesPerSlice = 1
	svc1.htmlBackfillDeferDelay = time.Hour // stays deferred on frozen clock until restart
	slice1Done := make(chan htmlTextBackfillProgress, 4)
	svc1.onHTMLBackfillSlice = func(p htmlTextBackfillProgress) {
		slice1Done <- p
	}
	if err := svc1.registerHTMLTextBackfillJobs(mgr1); err != nil {
		t.Fatalf("svc1.registerHTMLTextBackfillJobs: %v", err)
	}
	var stopRun1Once sync.Once
	stopRun1 := func() {
		stopRun1Once.Do(func() {
			stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = mgr1.Shutdown(stopCtx)
			stopCancel()
			_ = svc1.Close()
		})
	}
	t.Cleanup(stopRun1)
	if err := mgr1.Start(context.Background()); err != nil {
		t.Fatalf("mgr1.Start: %v", err)
	}
	if err := svc1.enqueueHTMLTextBackfill(ctx); err != nil {
		t.Fatalf("svc1.enqueueHTMLTextBackfill: %v", err)
	}

	var firstSlice htmlTextBackfillProgress
	select {
	case firstSlice = <-slice1Done:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for slice 1: %v", ctx.Err())
	}
	if firstSlice.Done || firstSlice.Scanned != 2 || firstSlice.Updated != 1 || firstSlice.SkippedEmptyText != 1 || firstSlice.CursorMessageID != msgImageOnly {
		t.Fatalf("unexpected slice 1 progress: %+v", firstSlice)
	}

	// Shut down manager 1 cleanly to simulate process restart mid-backfill.
	stopRun1()

	// Verify durable state persisted in SQLite before restart.
	midState, err := f.store.Queries().GetMailHTMLTextBackfillState(ctx)
	if err != nil {
		t.Fatalf("GetMailHTMLTextBackfillState mid: %v", err)
	}
	if midState.Status != htmlBackfillStatusPending || midState.CursorMessageID != msgImageOnly || midState.CursorReceivedAt != "2026-12-09T13:00:00.000000Z" {
		t.Fatalf("unexpected mid durable state: %+v", midState)
	}

	// --- Run 2 (after restart, with embeddings enabled): resume from durable cursor to completion ---
	embedSrv := newFakeEmbeddingServer(t, 8)
	mgr2, err := jobs.NewManager(jobs.Options{
		Store:                  f.store,
		Clock:                  clock.RealClock{},
		MaintenanceConcurrency: 2,
		LeaseDuration:          time.Minute,
	})
	if err != nil {
		t.Fatalf("jobs.NewManager(2): %v", err)
	}
	updates2 := make(chan jobs.Job, 256)
	mgr2.SetOnAdminJobUpdated(func(j jobs.Job) {
		select {
		case updates2 <- j:
		default:
		}
	})
	embSvc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:         f.store,
		Jobs:       mgr2,
		Config:     config.AIEmbeddingsSettings{URL: embedSrv.srv.URL, Model: "backfill-test-model"},
		Clock:      clock.RealClock{},
		BatchSize:  16,
		DeferDelay: 10 * time.Millisecond,
		Providers:  []embeddings.Provider{NewEmbeddingsProvider(f.store)},
	})
	if err != nil {
		t.Fatalf("embeddings.NewService: %v", err)
	}
	if err := embSvc.RegisterJobs(mgr2); err != nil {
		t.Fatalf("embSvc.RegisterJobs: %v", err)
	}
	if err := embSvc.SyncRuntimeState(ctx); err != nil {
		t.Fatalf("embSvc.SyncRuntimeState: %v", err)
	}

	svc2, err := NewService(Options{
		Store:      f.store,
		Jobs:       mgr2,
		Clock:      clock.RealClock{},
		Embeddings: embSvc,
		Config:     func() *config.Config { return &config.Config{DataDir: dataDir} },
	})
	if err != nil {
		t.Fatalf("NewService(2): %v", err)
	}
	t.Cleanup(func() { _ = svc2.Close() })
	svc2.htmlBackfillBatchSize = 2
	svc2.htmlBackfillMaxBatchesPerSlice = 1
	svc2.htmlBackfillDeferDelay = 10 * time.Millisecond
	if err := svc2.registerHTMLTextBackfillJobs(mgr2); err != nil {
		t.Fatalf("svc2.registerHTMLTextBackfillJobs: %v", err)
	}
	if err := mgr2.Start(context.Background()); err != nil {
		t.Fatalf("mgr2.Start: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = embSvc.Close(stopCtx)
		_ = mgr2.Shutdown(stopCtx)
	})
	if err := embSvc.Start(ctx); err != nil {
		t.Fatalf("embSvc.Start: %v", err)
	}
	if err := svc2.enqueueHTMLTextBackfill(ctx); err != nil {
		t.Fatalf("svc2.enqueueHTMLTextBackfill: %v", err)
	}

	var (
		completedJob      jobs.Job
		htmlBackfillDone  bool
		embedBackfillDone bool
	)
	for !htmlBackfillDone || !embedBackfillDone {
		select {
		case j := <-updates2:
			if j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled {
				if j.Kind == KindHTMLTextBackfill || j.Kind == embeddings.JobKindBackfill || j.Kind == embeddings.JobKindDrainDirty {
					t.Fatalf("job %s ended with status %s: %v", j.Kind, j.Status, j.LastError)
				}
			}
			if j.Status == jobs.StatusSucceeded {
				switch j.Kind {
				case KindHTMLTextBackfill:
					completedJob = j
					htmlBackfillDone = true
				case embeddings.JobKindBackfill:
					embedBackfillDone = true
				}
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for backfills (html=%v embed=%v): %v", htmlBackfillDone, embedBackfillDone, ctx.Err())
		}
	}
	waitForDirtyMailDrained(t, f.store, updates2, embSvc.Store())

	// Durable state must be 'completed' with exact totals (proving msgAlpha and
	// image-only msgImageOnly were NEVER rescanned after restart!).
	finalState, err := f.store.Queries().GetMailHTMLTextBackfillState(ctx)
	if err != nil {
		t.Fatalf("GetMailHTMLTextBackfillState final: %v", err)
	}
	if finalState.Status != htmlBackfillStatusCompleted ||
		finalState.ScannedCount != 4 ||
		finalState.UpdatedCount != 2 ||
		finalState.SkippedEmptyTextCount != 1 ||
		finalState.SkippedMissingBlobCount != 1 {
		t.Fatalf("unexpected final backfill state: %+v", finalState)
	}

	// Admin content privacy: progress_json must contain ONLY IDs and counts (no
	// message timestamps, subjects, addresses, or body text).
	rawProgress := string(completedJob.Progress)
	if rawProgress == "" {
		t.Fatal("expected non-empty progress_json on completed backfill job")
	}
	for _, secret := range []string{"cursor_received_at", "2026-12-09", "SecretSubjectAlpha", "SecretSubjectDelta", "obsidianbackfillalpha", "saffronbackfilldelta", "alice@example.test"} {
		if strings.Contains(rawProgress, secret) {
			t.Fatalf("progress_json leaked disallowed field/content %q: %s", secret, rawProgress)
		}
	}
	var parsedProgress htmlTextBackfillProgress
	if err := json.Unmarshal(completedJob.Progress, &parsedProgress); err != nil {
		t.Fatalf("unmarshal progress_json: %v", err)
	}
	if !parsedProgress.Done || parsedProgress.Scanned != 4 || parsedProgress.Updated != 2 {
		t.Fatalf("unexpected final progress_json: %+v", parsedProgress)
	}
	var deltaVersion int64
	if err := f.store.Reader().QueryRowContext(ctx, `SELECT version FROM mail_messages WHERE id = ?`, msgDelta).Scan(&deltaVersion); err != nil {
		t.Fatal(err)
	}
	if deltaVersion != 2 {
		t.Fatalf("msgDelta version after backfill = %d, want 2", deltaVersion)
	}

	// Verify both backfilled messages match in mail_fts (ranked #1 with FTS
	// highlights; any additional hybrid hits from the synthetic 8-dim vector
	// server have empty highlight spans), and untouched rows stayed intact.
	for _, tc := range []struct {
		query  string
		wantID string
	}{
		{"obsidianbackfillalpha", msgAlpha},
		{"saffronbackfilldelta", msgDelta},
	} {
		res, err := svc2.Search(ctx, f.ws, SearchParams{Query: tc.query})
		if err != nil {
			t.Fatalf("Search(%q): %v", tc.query, err)
		}
		if len(res.Items) == 0 || res.Items[0].ID != tc.wantID {
			t.Fatalf("Search(%q) top hit = %+v, want %s", tc.query, res.Items, tc.wantID)
		}
		if res.Items[0].Excerpt == nil || len(res.Items[0].Excerpt.Spans) == 0 {
			t.Fatalf("Search(%q) top hit %s missing FTS highlight spans: %+v", tc.query, tc.wantID, res.Items[0].Excerpt)
		}
		for _, item := range res.Items[1:] {
			if item.Excerpt != nil && len(item.Excerpt.Spans) > 0 {
				t.Fatalf("Search(%q) unexpected FTS hit %s with spans: %+v", tc.query, item.ID, item.Excerpt)
			}
		}
	}

	var plainKeepBody, unfetchedBody, imgBody, missingBody string
	if err := f.store.Reader().QueryRowContext(ctx, `SELECT text_body FROM mail_messages WHERE id = ?`, msgPlainKeep).Scan(&plainKeepBody); err != nil {
		t.Fatal(err)
	}
	if plainKeepBody != "Original plain text" {
		t.Fatalf("plainKeepBody = %q, want untouched", plainKeepBody)
	}
	if err := f.store.Reader().QueryRowContext(ctx, `SELECT text_body FROM mail_messages WHERE id = ?`, msgUnfetched).Scan(&unfetchedBody); err != nil {
		t.Fatal(err)
	}
	if unfetchedBody != "" {
		t.Fatalf("unfetchedBody = %q, want empty", unfetchedBody)
	}
	if err := f.store.Reader().QueryRowContext(ctx, `SELECT text_body FROM mail_messages WHERE id = ?`, msgImageOnly).Scan(&imgBody); err != nil {
		t.Fatal(err)
	}
	if imgBody != "" {
		t.Fatalf("imgBody = %q, want empty", imgBody)
	}
	if err := f.store.Reader().QueryRowContext(ctx, `SELECT text_body FROM mail_messages WHERE id = ?`, msgMissing).Scan(&missingBody); err != nil {
		t.Fatal(err)
	}
	if missingBody != "" {
		t.Fatalf("missingBody = %q, want empty", missingBody)
	}

	// Verify msgDelta's update fired #814's gated trigger and produced vectors with its extracted body.
	activeIdx, ok, err := embSvc.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v)", activeIdx, ok, err)
	}
	var deltaBody string
	if err := f.store.Reader().QueryRowContext(ctx, `SELECT text_body FROM mail_messages WHERE id = ?`, msgDelta).Scan(&deltaBody); err != nil {
		t.Fatal(err)
	}
	ref, found, err := embSvc.Store().GetItemRef(ctx, activeIdx.ID, f.ws, embeddings.ItemKindMail, msgDelta)
	if err != nil || !found {
		t.Fatalf("msgDelta embedding ref = (%+v, %v, %v), want embedded", ref, found, err)
	}
	if want := embeddings.ContentHash("SecretSubjectDelta\n\n" + deltaBody); ref.ContentHash != want {
		t.Fatalf("msgDelta content_hash = %s, want %s", ref.ContentHash, want)
	}

	// Re-calling enqueueHTMLTextBackfill after completion must NOT enqueue another job.
	var beforeJobs int
	if err := f.store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM jobs WHERE kind = ?`, KindHTMLTextBackfill).Scan(&beforeJobs); err != nil {
		t.Fatal(err)
	}
	if err := svc2.enqueueHTMLTextBackfill(ctx); err != nil {
		t.Fatalf("enqueueHTMLTextBackfill after completion: %v", err)
	}
	var afterJobs int
	if err := f.store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM jobs WHERE kind = ?`, KindHTMLTextBackfill).Scan(&afterJobs); err != nil {
		t.Fatal(err)
	}
	if afterJobs != beforeJobs {
		t.Fatalf("enqueueHTMLTextBackfill after completion added jobs: before=%d after=%d", beforeJobs, afterJobs)
	}
}

// TestHTMLTextBackfillYieldsToMailPollingAndRenewsLease proves that on a
// single-worker maintenance pool:
//   - the backfill yields via jobs.Defer between slices without consuming
//     retry attempts, allowing maintenance.poll_mail_accounts to run immediately
//     while HTML backfill still has remaining work, and
//   - rc.RenewLease is called during processing and stops cleanly on Admin
//     cancellation (jobs.ErrJobCancelled).
func TestHTMLTextBackfillYieldsToMailPollingAndRenewsLease(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	f := newThreadFixture(t)
	dataDir := t.TempDir()
	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", RoleInbox)

	bs, err := NewBlobStore(dataDir + "/cache/mail")
	if err != nil {
		t.Fatalf("NewBlobStore: %v", err)
	}
	defer func() { _ = bs.Close() }()

	for i := 1; i <= 3; i++ {
		msgID := id.MustNew(id.PrefixMessage)
		raw := buildRawHTMLOnlyEmail("News <news@example.test>", "alice@example.test", "Slice msg", msgID+"@example.test",
			`<p>Body content for slice item `+msgID+`</p>`)
		meta, err := bs.Put(f.ws, raw)
		if err != nil {
			t.Fatalf("bs.Put: %v", err)
		}
		recv := time.Date(2026, 12, 9, 10+i, 0, 0, 0, time.UTC)
		recvStr := db.FormatTime(recv)
		f.uid++
		f.exec(`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
			thread_id, message_id_header, subject, from_name, from_address,
			received_at, sort_at, text_body, snippet, has_html, raw_blob_sha256,
			body_fetched, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'Slice msg', 'News', 'news@example.test', ?, ?, '', '', 1, ?, 1, ?, ?)`,
			msgID, f.ws, acct, inbox, f.uid, "thr_"+msgID, msgID+"@example.test", recvStr, recvStr, meta.SHA256, recvStr, recvStr)
	}
	f.exec(`UPDATE mail_html_text_backfill_state SET status = 'pending', cursor_received_at = '', cursor_message_id = '' WHERE id = 1`)

	now := time.Date(2026, 12, 9, 15, 0, 0, 0, time.UTC)
	clk := clock.NewFake(now)
	mgr, err := jobs.NewManager(jobs.Options{
		Store:                  f.store,
		Clock:                  clk,
		MaintenanceConcurrency: 1, // Single maintenance worker to prove zero starvation.
	})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	svc, err := NewService(Options{
		Store:  f.store,
		Jobs:   mgr,
		Clock:  clk,
		Config: func() *config.Config { return &config.Config{DataDir: dataDir} },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	svc.htmlBackfillBatchSize = 1
	svc.htmlBackfillSliceBudget = 25 * time.Second
	svc.htmlBackfillDeferDelay = 10 * time.Second
	// Advance the fake clock on every committed batch so the real time-based
	// slice budget check (s.clock.Now().Sub(sliceStart) >= sliceBudget) triggers
	// jobs.Defer deterministically without any sleep or max-batches override.
	svc.onHTMLBackfillSlice = func(p htmlTextBackfillProgress) {
		if !p.Done {
			clk.Advance(25 * time.Second)
		}
	}

	if err := svc.registerHTMLTextBackfillJobs(mgr); err != nil {
		t.Fatalf("registerHTMLTextBackfillJobs: %v", err)
	}
	pollRan := make(chan struct{}, 1)
	if err := mgr.Register(KindPollAccounts, jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
		select {
		case pollRan <- struct{}{}:
		default:
		}
		return nil
	}); err != nil {
		t.Fatalf("Register(KindPollAccounts): %v", err)
	}

	deferredCh := make(chan jobs.Job, 4)
	succeededCh := make(chan jobs.Job, 4)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		if j.Kind != KindHTMLTextBackfill {
			return
		}
		if j.Status == jobs.StatusQueued && j.RunAt.After(clk.Now()) {
			select {
			case deferredCh <- j:
			default:
			}
		}
		if j.Status == jobs.StatusSucceeded {
			select {
			case succeededCh <- j:
			default:
			}
		}
	})

	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(stopCtx)
	})

	if err := svc.enqueueHTMLTextBackfill(ctx); err != nil {
		t.Fatalf("enqueueHTMLTextBackfill: %v", err)
	}

	// Slice 1 runs 1 message and defers to now + 10s with Attempts == 0 and nil error.
	select {
	case ev := <-deferredCh:
		if ev.Attempts != 0 || ev.LastError != nil {
			t.Fatalf("deferred backfill consumed attempt or error: %+v", ev)
		}
	case <-ctx.Done():
		t.Fatalf("timed out waiting for slice 1 defer: %v", ctx.Err())
	}

	// Enqueue mail polling while 2 backfill messages remain: it MUST run
	// immediately on the single maintenance worker without waiting for backfill.
	if _, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        KindPollAccounts,
		MaxAttempts: 1,
	}); err != nil {
		t.Fatalf("Enqueue(KindPollAccounts): %v", err)
	}
	select {
	case <-pollRan:
	case <-ctx.Done():
		t.Fatalf("mail polling starved while HTML backfill was deferred: %v", ctx.Err())
	}

	// Resume remaining slices deterministically until completion.
	for {
		if err := mgr.RunNowByKind(ctx, "", KindHTMLTextBackfill); err != nil {
			t.Fatalf("RunNowByKind: %v", err)
		}
		select {
		case <-succeededCh:
			goto completed
		case <-deferredCh:
			continue
		case <-ctx.Done():
			t.Fatalf("timed out finishing HTML backfill slices: %v", ctx.Err())
		}
	}

completed:
	state, err := f.store.Queries().GetMailHTMLTextBackfillState(ctx)
	if err != nil {
		t.Fatalf("GetMailHTMLTextBackfillState: %v", err)
	}
	if state.Status != htmlBackfillStatusCompleted || state.UpdatedCount != 3 {
		t.Fatalf("final state = %+v, want completed with 3 updated", state)
	}

	// Verify RenewLease is called and propagates Admin cancellation cleanly.
	f.exec(`UPDATE mail_html_text_backfill_state SET status = 'pending', cursor_received_at = '', cursor_message_id = '' WHERE id = 1`)
	f.exec(`UPDATE mail_messages SET text_body = '' WHERE workspace_id = ?`, f.ws)
	var renewCalls atomic.Int32
	cancelErr := svc.runHTMLTextBackfillJob(ctx, jobs.RunContext{
		RenewLease: func(context.Context) error {
			renewCalls.Add(1)
			return jobs.ErrJobCancelled
		},
	})
	if !errors.Is(cancelErr, jobs.ErrJobCancelled) {
		t.Fatalf("runHTMLTextBackfillJob on cancelled RenewLease = %v, want ErrJobCancelled", cancelErr)
	}
	if renewCalls.Load() != 1 {
		t.Fatalf("RenewLease calls = %d, want 1", renewCalls.Load())
	}
	afterCancel, err := f.store.Queries().GetMailHTMLTextBackfillState(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if afterCancel.Status != htmlBackfillStatusPending {
		t.Fatalf("status after cancel = %q, want pending", afterCancel.Status)
	}
}

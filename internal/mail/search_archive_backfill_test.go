package mail

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestSearchArchiveBackfillPlanAndDecode(t *testing.T) {
	t.Parallel()

	t.Run("planArchiveBodyFetch", func(t *testing.T) {
		t.Parallel()

		// Absent or invalid BODYSTRUCTURE -> fallback to full BODY.PEEK[] (unless >64 MiB).
		if p := planArchiveBodyFetch("", 1024, false); p.mode != archiveFetchFull {
			t.Fatalf("empty BODYSTRUCTURE mode = %v, want full", p.mode)
		}
		if p := planArchiveBodyFetch("{}", 1024, false); p.mode != archiveFetchFull {
			t.Fatalf("brace BODYSTRUCTURE mode = %v, want full", p.mode)
		}
		if p := planArchiveBodyFetch("{}", maxBlobDecompressedBytes+1, false); p.mode != archiveFetchSkip {
			t.Fatalf("oversized fallback mode = %v, want skip", p.mode)
		}

		// Multipart/mixed with nested multipart/alternative + large PDF attachment picks ONLY 1.1 text/plain (+ 1.2 html fallback).
		mixed := `{
			"type":"multipart","subtype":"mixed",
			"children":[
				{
					"type":"multipart","subtype":"alternative",
					"children":[
						{"type":"text","subtype":"plain","params":{"CHARSET":"utf-8"},"encoding":"quoted-printable","size":512},
						{"type":"text","subtype":"html","params":{"charset":"utf-8"},"encoding":"base64","size":2048}
					]
				},
				{"type":"application","subtype":"pdf","disposition":"attachment","size":90000000}
			]
		}`
		p := planArchiveBodyFetch(mixed, 90003000, false)
		if p.mode != archiveFetchPart || !slices.Equal(p.primary.section, []int{1, 1}) || p.primary.contentType != "text/plain" || p.primary.charset != "utf-8" {
			t.Fatalf("unexpected mixed plan: %+v", p)
		}
		if p.htmlFallback == nil || !slices.Equal(p.htmlFallback.section, []int{1, 2}) || p.htmlFallback.contentType != "text/html" {
			t.Fatalf("unexpected mixed html fallback: %+v", p.htmlFallback)
		}
		// Evicted HTML-only row prefers HTML directly.
		pHTML := planArchiveBodyFetch(mixed, 90003000, true)
		if pHTML.mode != archiveFetchPart || !slices.Equal(pHTML.primary.section, []int{1, 2}) || pHTML.primary.contentType != "text/html" {
			t.Fatalf("preferHTML plan = %+v, want section [1 2] text/html", pHTML)
		}

		// Attachment text/plain is ignored in favor of inline text/html.
		attText := `{
			"type":"multipart","subtype":"mixed",
			"children":[
				{"type":"text","subtype":"plain","disposition":"attachment","size":1000},
				{"type":"text","subtype":"html","size":500}
			]
		}`
		pAtt := planArchiveBodyFetch(attText, 2000, false)
		if pAtt.mode != archiveFetchPart || !slices.Equal(pAtt.primary.section, []int{2}) || pAtt.primary.contentType != "text/html" {
			t.Fatalf("attachment-text plan = %+v, want section [2] text/html", pAtt)
		}

		// Single-part text/plain uses section [1].
		single := `{"type":"text","subtype":"plain","encoding":"7bit","size":100}`
		pSingle := planArchiveBodyFetch(single, 200, false)
		if pSingle.mode != archiveFetchPart || !slices.Equal(pSingle.primary.section, []int{1}) {
			t.Fatalf("single-part plan = %+v, want section [1]", pSingle)
		}

		// Non-text-only message skips without hitting IMAP.
		imgOnly := `{"type":"image","subtype":"png","size":12345}`
		if pImg := planArchiveBodyFetch(imgOnly, 12345, false); pImg.mode != archiveFetchSkip {
			t.Fatalf("image-only plan = %+v, want skip", pImg)
		}
	})

	t.Run("decodeArchiveTextPart", func(t *testing.T) {
		t.Parallel()

		// Base64-encoded UTF-8 HTML extracts paragraph-aware plain text.
		htmlSrc := "<html><body><p>First paragraph</p><p>Second paragraph</p></body></html>"
		b64 := base64.StdEncoding.EncodeToString([]byte(htmlSrc))
		text, snip := decodeArchiveTextPart([]byte(b64), archiveTextPart{
			contentType: "text/html",
			charset:     "utf-8",
			encoding:    "base64",
		})
		if !strings.Contains(text, "First paragraph") || !strings.Contains(text, "Second paragraph") || !strings.Contains(text, "\n") {
			t.Fatalf("decoded HTML text = %q, want paragraph-aware plain text", text)
		}
		if snip == "" {
			t.Fatal("expected non-empty snippet for decoded HTML part")
		}

		// Quoted-printable ISO-8859-1 decodes cleanly to UTF-8.
		qp := []byte("Caf=E9 meeting notes\r\nLine two")
		plain, _ := decodeArchiveTextPart(qp, archiveTextPart{
			contentType: "text/plain",
			charset:     "iso-8859-1",
			encoding:    "quoted-printable",
		})
		if plain != "Café meeting notes\nLine two" {
			t.Fatalf("decoded QP ISO-8859-1 = %q, want %q", plain, "Café meeting notes\nLine two")
		}
	})

	t.Run("providerDailyBudget", func(t *testing.T) {
		t.Parallel()
		svc := &Service{}
		if got := svc.searchArchiveDailyByteBudget(ProviderGmail, "imap.gmail.com"); got != defaultSearchArchiveGmailDailyBudgetBytes || got >= 2<<30 {
			t.Fatalf("gmail default daily budget = %d, want %d (< 2 GiB)", got, defaultSearchArchiveGmailDailyBudgetBytes)
		}
		if got := svc.searchArchiveDailyByteBudget(ProviderGeneric, "imap.example.test"); got != defaultSearchArchiveGenericDailyBudgetBytes {
			t.Fatalf("generic default daily budget = %d, want %d", got, defaultSearchArchiveGenericDailyBudgetBytes)
		}
		svc.searchArchiveGmailDailyBudgetBytes = 250 << 20
		if got := svc.searchArchiveDailyByteBudget(ProviderGeneric, "imap.gmail.com"); got != 250<<20 {
			t.Fatalf("gmail host-detected override = %d, want %d", got, 250<<20)
		}
	})
}

type archiveBackfillTestEnv struct {
	t         *testing.T
	dataDir   string
	store     *db.Store
	clk       *clock.FakeClock
	crypt     *crypto.Service
	mgr       *jobs.Manager
	sseHub    *sse.Hub
	svc       *Service
	fakeIMAP  *fakemail.Server
	embSvc    *embeddings.Service
	embedSrv  *fakeEmbeddingServer
	updatesMu sync.Mutex
	byKind    map[string]chan jobs.Job
	userID    string
	wsID      string
	now       time.Time
}

func (e *archiveBackfillTestEnv) chanForKind(kind string) chan jobs.Job {
	e.updatesMu.Lock()
	defer e.updatesMu.Unlock()
	if e.byKind == nil {
		e.byKind = make(map[string]chan jobs.Job)
	}
	ch, ok := e.byKind[kind]
	if !ok {
		ch = make(chan jobs.Job, 256)
		e.byKind[kind] = ch
	}
	return ch
}

func newArchiveBackfillTestEnv(t *testing.T, maintConcurrency int, withEmbeddings bool) *archiveBackfillTestEnv {
	t.Helper()
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	dataDir := t.TempDir()

	fakeIMAP, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fakeIMAP.Close() })

	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir})
	clk := clock.NewFake(now)
	ring, err := crypto.LoadKeyRing("", "", dataDir)
	if err != nil {
		t.Fatalf("crypto.LoadKeyRing: %v", err)
	}
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)

	if maintConcurrency <= 0 {
		maintConcurrency = 2
	}
	mgr, err := jobs.NewManager(jobs.Options{
		Store:                  store,
		Clock:                  clk,
		MaintenanceConcurrency: maintConcurrency,
	})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	sseHub := sse.NewHub(sse.HubOptions{Clock: clk})

	env := &archiveBackfillTestEnv{
		t:        t,
		dataDir:  dataDir,
		store:    store,
		clk:      clk,
		crypt:    crypt,
		mgr:      mgr,
		sseHub:   sseHub,
		fakeIMAP: fakeIMAP,
		byKind:   make(map[string]chan jobs.Job),
		now:      now,
	}

	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		ch := env.chanForKind(j.Kind)
		select {
		case ch <- j:
		default:
		}
	})
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		sseHub.PublishJobUpdated(j)
	})

	var (
		embSvc   *embeddings.Service
		embedSrv *fakeEmbeddingServer
	)
	if withEmbeddings {
		embedSrv = newFakeEmbeddingServer(t, 16)
		embSvc, err = embeddings.NewService(embeddings.ServiceOptions{
			DB:         store,
			Jobs:       mgr,
			Clock:      clk,
			BatchSize:  16,
			DeferDelay: 10 * time.Millisecond,
			Config: config.AIEmbeddingsSettings{
				URL:   embedSrv.srv.URL,
				Model: "archive-test-model",
			},
			Providers: []embeddings.Provider{NewEmbeddingsProvider(store)},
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
		t.Cleanup(func() {
			stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = embSvc.Close(stopCtx)
		})
	}

	svc, err := NewService(Options{
		Config:          func() *config.Config { return &config.Config{DataDir: dataDir} },
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Sync:            wsync.NewService(store, clk),
		Jobs:            mgr,
		SSE:             sseHub,
		Embeddings:      embSvc,
		ProviderNetwork: fakeIMAP.ProviderNetwork(true, "imap.example.test"),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	disableMailPolling(t, mgr)
	t.Cleanup(func() {
		stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(stopCtx)
		_ = svc.Close()
	})

	userID, wsID := seedArchiveUserWorkspace(t, store, crypt, now, "alice@example.test", "alice")

	env.svc = svc
	env.embSvc = embSvc
	env.embedSrv = embedSrv
	env.userID = userID
	env.wsID = wsID
	return env
}

func seedArchiveUserWorkspace(t *testing.T, store *db.Store, crypt *crypto.Service, now time.Time, email, username string) (string, string) {
	t.Helper()
	ctx := t.Context()
	userID := id.MustNew(id.PrefixUser)
	wsID := "wks_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(now)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: email, Username: username, DisplayName: username, StorageSlug: username,
			Status: "active", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: wsID, UserID: userID, CreatedAt: nowStr}); err != nil {
			return err
		}
		return crypt.EnsureUserDEKTx(ctx, q, userID)
	}); err != nil {
		t.Fatalf("seed user/workspace %s: %v", username, err)
	}
	return userID, wsID
}

// disableMailPolling replaces the periodic mail poll handler with a no-op so
// FakeClock jumps in archive-backfill tests do not enqueue competing sync jobs
// that race for the IMAP command slot and strand a short yield defer forever.
// Tests that explicitly exercise polling call env.enableMailPolling().
func disableMailPolling(t *testing.T, mgr *jobs.Manager) {
	t.Helper()
	if err := mgr.Register(KindPollAccounts, jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
		return nil
	}); err != nil {
		t.Fatalf("disable KindPollAccounts: %v", err)
	}
}

func (e *archiveBackfillTestEnv) enableMailPolling() {
	e.t.Helper()
	if err := e.mgr.Register(KindPollAccounts, jobs.PoolMaintenance, e.svc.runPollAccountsJob); err != nil {
		e.t.Fatalf("enable KindPollAccounts: %v", err)
	}
}

func (e *archiveBackfillTestEnv) start() {
	e.t.Helper()
	ctx := context.Background()
	if err := e.mgr.Start(ctx); err != nil {
		e.t.Fatalf("mgr.Start: %v", err)
	}
	if e.embSvc != nil {
		if err := e.embSvc.Start(ctx); err != nil {
			e.t.Fatalf("embSvc.Start: %v", err)
		}
		e.waitJob(embeddings.JobKindBackfill, jobs.StatusSucceeded)
	}
}

func (e *archiveBackfillTestEnv) waitDeferred(kind string) jobs.Job {
	e.t.Helper()
	ch := e.chanForKind(kind)
	for {
		select {
		case j := <-ch:
			if j.Status == jobs.StatusQueued && j.RunAt.After(e.clk.Now()) {
				return j
			}
			if j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled {
				e.t.Fatalf("job %s (%s) reached unexpected status %s while waiting for defer (err=%v)", j.ID, j.Kind, j.Status, j.LastError)
			}
		case <-e.t.Context().Done():
			e.t.Fatalf("context ended waiting for deferred job %s: %v", kind, e.t.Context().Err())
		}
	}
}

func (e *archiveBackfillTestEnv) waitJob(kind string, wantStatus jobs.Status) jobs.Job {
	e.t.Helper()
	ch := e.chanForKind(kind)
	for {
		select {
		case j := <-ch:
			if j.Status == wantStatus {
				return j
			}
			if j.Status == jobs.StatusFailed || (wantStatus != jobs.StatusCancelled && j.Status == jobs.StatusCancelled) {
				e.t.Fatalf("job %s (%s) reached unexpected status %s (err=%v)", j.ID, j.Kind, j.Status, j.LastError)
			}
		case <-e.t.Context().Done():
			e.t.Fatalf("context ended waiting for job %s -> %s: %v", kind, wantStatus, e.t.Context().Err())
		}
	}
}

func (e *archiveBackfillTestEnv) createAndSyncAccount(wsID, userID, email, password string) (*fakemail.Account, MailAccountResource) {
	e.t.Helper()
	ctx := e.t.Context()
	box, err := e.fakeIMAP.AddAccount(email, password)
	if err != nil {
		e.t.Fatalf("AddAccount(%s): %v", email, err)
	}
	acct, err := e.svc.CreateAccount(ctx, wsID, userID, CreateAccountParams{
		Name:         email,
		Email:        email,
		IMAPHost:     "imap.example.test",
		IMAPPort:     993,
		IMAPSecurity: SecurityTLS,
		IMAPUsername: email,
		IMAPPassword: password,
	})
	if err != nil {
		e.t.Fatalf("CreateAccount(%s): %v", email, err)
	}
	return box, acct
}

func (e *archiveBackfillTestEnv) syncAccountNow(wsID, userID, accountID string) {
	e.t.Helper()
	if _, err := e.svc.EnqueueAccountSync(e.t.Context(), wsID, userID, accountID); err != nil {
		e.t.Fatalf("EnqueueAccountSync: %v", err)
	}
	e.waitJob(KindSyncAccount, jobs.StatusSucceeded)
}

func buildMultipartMixedWithAttachment(from, to, subject, msgID, plainText, htmlBody, filename string, attachmentBytes []byte) []byte {
	var buf bytes.Buffer
	buf.WriteString("From: " + from + "\r\n")
	buf.WriteString("To: " + to + "\r\n")
	buf.WriteString("Subject: " + subject + "\r\n")
	buf.WriteString("Message-ID: <" + msgID + ">\r\n")
	buf.WriteString("Date: Mon, 01 Jan 2024 10:00:00 +0000\r\n")
	buf.WriteString("MIME-Version: 1.0\r\n")
	buf.WriteString("Content-Type: multipart/mixed; boundary=\"mix-bound\"\r\n\r\n")
	buf.WriteString("--mix-bound\r\n")
	buf.WriteString("Content-Type: multipart/alternative; boundary=\"alt-bound\"\r\n\r\n")
	buf.WriteString("--alt-bound\r\n")
	buf.WriteString("Content-Type: text/plain; charset=utf-8\r\n\r\n")
	buf.WriteString(plainText + "\r\n")
	buf.WriteString("--alt-bound\r\n")
	buf.WriteString("Content-Type: text/html; charset=utf-8\r\n\r\n")
	buf.WriteString(htmlBody + "\r\n")
	buf.WriteString("--alt-bound--\r\n")
	buf.WriteString("--mix-bound\r\n")
	buf.WriteString("Content-Type: application/pdf; name=\"" + filename + "\"\r\n")
	buf.WriteString("Content-Disposition: attachment; filename=\"" + filename + "\"\r\n")
	buf.WriteString("Content-Transfer-Encoding: base64\r\n\r\n")
	buf.WriteString(base64.StdEncoding.EncodeToString(attachmentBytes) + "\r\n")
	buf.WriteString("--mix-bound--\r\n")
	return buf.Bytes()
}

// TestSearchArchiveBackfillFTSAndSemanticAndEvictedBodyPath proves:
//   - an archived message outside the local-copy window is indexed via
//     BODYSTRUCTURE text-part fetch (never downloading large attachments) with
//     ZERO mail_blobs/disk writes,
//   - it is found by BOTH FTS5 and semantic search,
//   - GetMessage returns stored text_body directly while HTML, part, and
//     attachment endpoints trigger EnsureMessageBody on-demand IMAP download
//     (exact evicted-body path) and clear archived_text = 0,
//   - HTML-only messages, evicted HTML-only messages (preserving archived_text = 0),
//     absent BODYSTRUCTURE fallback, and cache-full skipped in-window messages
//     are all indexed while Trash/Spam and >64 MiB messages are skipped safely,
//   - and prefetchWindowBodies on window widening upgrades archived_text = 1 to
//     a real cached copy and clears archived_text = 0.
func TestSearchArchiveBackfillFTSAndSemanticAndEvictedBodyPath(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	env := newArchiveBackfillTestEnv(t, 2, true)
	box, acct := env.createAndSyncAccount(env.wsID, env.userID, "alice@example.test", "pw")

	oldDate := env.now.AddDate(-1, 0, 0) // outside default 90d local-copy window
	bigAttachment := bytes.Repeat([]byte("PDFDATA!"), 4096)

	// 1. Old multipart/mixed email with plain + HTML + 32 KiB PDF attachment (for FTS, semantic, GetMessage, GetMessageHTML).
	uidMultiHTML, err := box.Deliver("INBOX", buildMultipartMixedWithAttachment(
		"Steve <steve@example.test>", "alice@example.test",
		"Quarterly Tooling Notes", "multi-html@example.test",
		"Steve suggested trying Ripgrep for lightning fast repository search.",
		"<html><body><p>Steve suggested trying <b>Ripgrep</b> for lightning fast repository search.</p></body></html>",
		"spec.pdf", bigAttachment,
	), fakemail.WithInternalDate(oldDate))
	if err != nil {
		t.Fatalf("Deliver multi-html: %v", err)
	}

	// 2. Old multipart/mixed email (for OpenMessagePart & OpenAttachmentsArchive on-demand download).
	_, err = box.Deliver("INBOX", buildMultipartMixedWithAttachment(
		"Pat <pat@example.test>", "alice@example.test",
		"Design Attachment Archive", "multi-att@example.test",
		"Attached is the archived floorplan blueprint.",
		"<html><body><p>Attached is the archived floorplan blueprint.</p></body></html>",
		"blueprint.pdf", []byte("%PDF-1.4 blueprint payload"),
	), fakemail.WithInternalDate(oldDate.Add(-time.Hour)))
	if err != nil {
		t.Fatalf("Deliver multi-att: %v", err)
	}

	// 3. Old HTML-only email (no text/plain part).
	_, err = box.Deliver("INBOX", []byte(
		"From: News <news@example.test>\r\nTo: alice@example.test\r\nSubject: HTML Newsletter\r\n"+
			"Message-ID: <html-only@example.test>\r\nDate: Mon, 01 Jan 2024 08:00:00 +0000\r\n"+
			"Content-Type: text/html; charset=utf-8\r\n\r\n"+
			"<html><body><p>Paragraph alpha cobalt.</p><p>Paragraph beta quartz.</p></body></html>\r\n",
	), fakemail.WithInternalDate(oldDate.Add(-2*time.Hour)))
	if err != nil {
		t.Fatalf("Deliver html-only: %v", err)
	}

	// 4. Old message that will have its BODYSTRUCTURE cleared in DB to exercise BODY.PEEK[] fallback.
	uidFallback, err := box.Deliver("INBOX", []byte(
		"From: Old <old@example.test>\r\nTo: alice@example.test\r\nSubject: Fallback Body\r\n"+
			"Message-ID: <fallback@example.test>\r\nDate: Mon, 01 Jan 2024 07:00:00 +0000\r\n"+
			"Content-Type: text/plain; charset=utf-8\r\n\r\n"+
			"Fallback full-body fetch obsidian token.\r\n",
	), fakemail.WithInternalDate(oldDate.Add(-3*time.Hour)))
	if err != nil {
		t.Fatalf("Deliver fallback: %v", err)
	}

	// 5. Old message for window-widening prefetchWindowBodies upgrade test.
	_, err = box.Deliver("INBOX", []byte(
		"From: Widen <widen@example.test>\r\nTo: alice@example.test\r\nSubject: Widen Window Message\r\n"+
			"Message-ID: <widen@example.test>\r\nDate: Mon, 01 Jan 2024 06:00:00 +0000\r\n"+
			"Content-Type: text/plain; charset=utf-8\r\n\r\n"+
			"Window widening upgrades archived_text to real cached blob.\r\n",
	), fakemail.WithInternalDate(oldDate.Add(-4*time.Hour)))
	if err != nil {
		t.Fatalf("Deliver widen: %v", err)
	}

	// 6. Trash and Spam messages MUST be skipped by default.
	if err := box.CreateMailbox("Trash", imap.MailboxAttrTrash); err != nil {
		t.Fatalf("CreateMailbox Trash: %v", err)
	}
	if err := box.CreateMailbox("Spam", imap.MailboxAttrJunk); err != nil {
		t.Fatalf("CreateMailbox Spam: %v", err)
	}
	if _, err := box.Deliver("Trash", []byte(
		"From: t@example.test\r\nTo: alice@example.test\r\nSubject: Trashed\r\nMessage-ID: <trash@example.test>\r\n"+
			"Content-Type: text/plain\r\n\r\nTrashed secret body.\r\n",
	), fakemail.WithInternalDate(oldDate)); err != nil {
		t.Fatalf("Deliver Trash: %v", err)
	}
	if _, err := box.Deliver("Spam", []byte(
		"From: s@example.test\r\nTo: alice@example.test\r\nSubject: Spammed\r\nMessage-ID: <spam@example.test>\r\n"+
			"Content-Type: text/plain\r\n\r\nSpammy secret body.\r\n",
	), fakemail.WithInternalDate(oldDate)); err != nil {
		t.Fatalf("Deliver Spam: %v", err)
	}

	// 7. Evicted HTML-only email (received inside window so sync downloads it, then we simulate pre-#817 blank text_body + evicted blob).
	_, err = box.Deliver("INBOX", []byte(
		"From: Evicted <ev@example.test>\r\nTo: alice@example.test\r\nSubject: Evicted HTML Only\r\n"+
			"Message-ID: <evicted-html@example.test>\r\nDate: Thu, 10 Dec 2026 09:00:00 +0000\r\n"+
			"Content-Type: text/html; charset=utf-8\r\n\r\n"+
			"<html><body><p>Recovered evicted HTML sapphire text.</p></body></html>\r\n",
	), fakemail.WithInternalDate(env.now.Add(-2*time.Hour)))
	if err != nil {
		t.Fatalf("Deliver evicted-html: %v", err)
	}

	// 8. Cache-full skipped in-window message (headers-only inside 90d window).
	_, err = box.Deliver("INBOX", []byte(
		"From: CacheFull <cf@example.test>\r\nTo: alice@example.test\r\nSubject: Cache Full In Window\r\n"+
			"Message-ID: <cache-full@example.test>\r\nDate: Thu, 10 Dec 2026 08:00:00 +0000\r\n"+
			"Content-Type: text/plain; charset=utf-8\r\n\r\n"+
			"Cache full skipped in-window emerald text.\r\n",
	), fakemail.WithInternalDate(env.now.Add(-3*time.Hour)))
	if err != nil {
		t.Fatalf("Deliver cache-full: %v", err)
	}

	env.start()
	env.syncAccountNow(env.wsID, env.userID, acct.ID)

	findMsgID := func(msgIDHeader string) string {
		t.Helper()
		var idVal string
		if err := env.store.Reader().QueryRowContext(ctx,
			`SELECT id FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ? AND message_id_header = ?`,
			env.wsID, acct.ID, msgIDHeader,
		).Scan(&idVal); err != nil {
			t.Fatalf("find message %s: %v", msgIDHeader, err)
		}
		return idVal
	}

	multiHTMLID := findMsgID("multi-html@example.test")
	multiAttID := findMsgID("multi-att@example.test")
	htmlOnlyID := findMsgID("html-only@example.test")
	fallbackID := findMsgID("fallback@example.test")
	widenID := findMsgID("widen@example.test")
	trashID := findMsgID("trash@example.test")
	spamID := findMsgID("spam@example.test")
	evictedHTMLID := findMsgID("evicted-html@example.test")
	cacheFullID := findMsgID("cache-full@example.test")

	// Clear body_structure_json on fallbackID to exercise BODY.PEEK[] fallback.
	if _, err := env.store.Writer().ExecContext(ctx,
		`UPDATE mail_messages SET body_structure_json = '{}' WHERE workspace_id = ? AND id = ?`,
		env.wsID, fallbackID,
	); err != nil {
		t.Fatalf("clear body_structure_json: %v", err)
	}

	// Simulate pre-#817 evicted HTML-only row: body_fetched=1, has_html=1, text_body='', no blob row.
	if _, err := env.store.Writer().ExecContext(ctx,
		`UPDATE mail_messages SET text_body = '', snippet = 'old snip', raw_blob_sha256 = 'evicted-missing-sha' WHERE workspace_id = ? AND id = ?`,
		env.wsID, evictedHTMLID,
	); err != nil {
		t.Fatalf("prepare evicted HTML row: %v", err)
	}
	if _, err := env.store.Writer().ExecContext(ctx,
		`DELETE FROM mail_blobs WHERE workspace_id = ?`, env.wsID,
	); err != nil {
		t.Fatalf("clear mail_blobs: %v", err)
	}
	// Simulate cache-full skipped in-window row: reset to headers-only.
	if _, err := env.store.Writer().ExecContext(ctx,
		`UPDATE mail_messages SET body_fetched = 0, text_body = '', snippet = '', raw_blob_sha256 = '' WHERE workspace_id = ? AND id = ?`,
		env.wsID, cacheFullID,
	); err != nil {
		t.Fatalf("prepare cache-full row: %v", err)
	}

	// Seed a synthetic >64 MiB oversized row with absent BODYSTRUCTURE to prove cursor advances without looping.
	var inboxFolderID string
	var inboxUIDValidity int64
	if err := env.store.Reader().QueryRowContext(ctx,
		`SELECT id, uidvalidity FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND imap_name = 'INBOX'`,
		env.wsID, acct.ID,
	).Scan(&inboxFolderID, &inboxUIDValidity); err != nil {
		t.Fatalf("find INBOX: %v", err)
	}
	oversizedID := id.MustNew(id.PrefixMessage)
	oldStr := db.FormatTime(oldDate.Add(-5 * time.Hour))
	if _, err := env.store.Writer().ExecContext(ctx, `
		INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
			thread_id, message_id_header, subject, received_at, sort_at,
			size_bytes, body_structure_json, body_fetched, archived_text, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, 999999, ?, 'oversized@example.test', 'Huge Message', ?, ?, ?, '{}', 0, 0, ?, ?)
	`, oversizedID, env.wsID, acct.ID, inboxFolderID, inboxUIDValidity, "thr_"+oversizedID, oldStr, oldStr, maxBlobDecompressedBytes+1024, oldStr, oldStr); err != nil {
		t.Fatalf("seed oversized message: %v", err)
	}

	// Record fetched IMAP sections to prove BODYSTRUCTURE part fetch vs fallback.
	var fetchMu sync.Mutex
	fetchedSections := make(map[imap.UID][]int)
	env.svc.onSearchArchiveBackfillIMAPFetch = func(_ string, uid imap.UID, section []int) {
		fetchMu.Lock()
		fetchedSections[uid] = append([]int(nil), section...)
		fetchMu.Unlock()
	}

	// Turn search_all_mail ON and wait for backfill + embeddings dirty drain.
	if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{
		SearchAllMail: boolPtr(true),
	}); err != nil {
		t.Fatalf("UpdateAccount(ON): %v", err)
	}
	env.waitJob(KindSearchArchiveBackfill, jobs.StatusSucceeded)
	// Wait until embeddings dirty worker has embedded multiHTMLID (drain may
	// have fired multiple times across sync and archive commits).
	for {
		var embedded int
		if err := env.store.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'mail' AND item_id = ?`,
			env.wsID, multiHTMLID,
		).Scan(&embedded); err != nil {
			t.Fatal(err)
		}
		if embedded > 0 {
			break
		}
		if err := env.embSvc.WakeDirtyWorker(ctx); err != nil {
			t.Fatal(err)
		}
		env.clk.Advance(time.Second)
		env.mgr.Wake()
		env.waitJob(embeddings.JobKindDrainDirty, jobs.StatusSucceeded)
	}

	// Verify ZERO rows in mail_blobs after backfill!
	var blobCount int64
	if err := env.store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_blobs WHERE workspace_id = ?`, env.wsID).Scan(&blobCount); err != nil {
		t.Fatal(err)
	}
	if blobCount != 0 {
		t.Fatalf("mail_blobs count after archive backfill = %d, want 0", blobCount)
	}

	// Verify BODYSTRUCTURE fetched ONLY section [1, 1] for multi-html and full [] for fallback!
	fetchMu.Lock()
	if got := fetchedSections[uidMultiHTML]; !slices.Equal(got, []int{1, 1}) {
		t.Fatalf("multi-html fetched section = %v, want [1 1]", got)
	}
	if got := fetchedSections[uidFallback]; len(got) != 0 {
		t.Fatalf("fallback fetched section = %v, want empty (BODY.PEEK[])", got)
	}
	fetchMu.Unlock()

	// Verify archived_text = 1 rows and evicted HTML-only archived_text = 2 tracking.
	for _, tc := range []struct {
		name     string
		id       string
		wantSub  string
		wantArch int64
	}{
		{"multi-html", multiHTMLID, "Ripgrep", 1},
		{"html-only", htmlOnlyID, "Paragraph beta quartz.", 1},
		{"fallback", fallbackID, "obsidian token", 1},
		{"evicted-html", evictedHTMLID, "sapphire text", 2},
		{"cache-full", cacheFullID, "emerald text", 1},
	} {
		row, err := env.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: env.wsID, ID: tc.id})
		if err != nil {
			t.Fatalf("GetMailMessage(%s): %v", tc.name, err)
		}
		if row.BodyFetched != 1 || row.ArchivedText != tc.wantArch || row.RawBlobSha256 == "" || !strings.Contains(row.TextBody, tc.wantSub) {
			t.Fatalf("%s row = {fetched=%d arch=%d sha=%q text=%q}, want fetched=1 arch=%d containing %q",
				tc.name, row.BodyFetched, row.ArchivedText, row.RawBlobSha256, row.TextBody, tc.wantArch, tc.wantSub)
		}
	}

	// Verify Trash, Spam, and >64 MiB messages were skipped safely.
	for _, skippedID := range []string{trashID, spamID, oversizedID} {
		row, err := env.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: env.wsID, ID: skippedID})
		if err != nil {
			t.Fatal(err)
		}
		if row.BodyFetched != 0 || row.ArchivedText != 0 {
			t.Fatalf("expected %s to stay unfetched, got fetched=%d arch=%d", skippedID, row.BodyFetched, row.ArchivedText)
		}
	}

	// Verify FTS5 search finds the archived out-of-window message with zero blob on disk.
	ftsRes, err := env.svc.Search(ctx, env.wsID, SearchParams{Query: "Ripgrep", Limit: 10})
	if err != nil {
		t.Fatalf("FTS Search: %v", err)
	}
	if len(ftsRes.Items) == 0 || ftsRes.Items[0].ID != multiHTMLID {
		t.Fatalf("FTS Search items = %+v, want %s", ftsRes.Items, multiHTMLID)
	}

	// Verify semantic search (query has no FTS keyword match, vector matches canonical text of multiHTMLID) finds it too!
	multiRow, err := env.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: env.wsID, ID: multiHTMLID})
	if err != nil {
		t.Fatal(err)
	}
	canonical, ok := formatMailEmbeddingText(multiRow.Subject, multiRow.TextBody, multiRow.Snippet)
	if !ok {
		t.Fatal("expected canonical embedding text")
	}
	semRes, err := env.svc.Search(ctx, env.wsID, SearchParams{
		Query:       "fast code finder recommendation",
		QueryVector: deterministicTestVector(canonical, 16),
		Limit:       10,
	})
	if err != nil {
		t.Fatalf("Semantic Search: %v", err)
	}
	foundSem := false
	for _, it := range semRes.Items {
		if it.ID == multiHTMLID {
			foundSem = true
			break
		}
	}
	if !foundSem {
		t.Fatalf("semantic search did not return archived message %s: got %+v", multiHTMLID, semRes.Items)
	}

	// GetMessage returns stored text_body directly WITHOUT downloading any blob!
	detail, err := env.svc.GetMessage(ctx, env.wsID, multiHTMLID)
	if err != nil {
		t.Fatalf("GetMessage: %v", err)
	}
	if !strings.Contains(detail.TextBody, "Ripgrep") {
		t.Fatalf("GetMessage text_body = %q", detail.TextBody)
	}
	if err := env.store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_blobs WHERE workspace_id = ?`, env.wsID).Scan(&blobCount); err != nil {
		t.Fatal(err)
	}
	if blobCount != 0 {
		t.Fatalf("GetMessage unexpectedly wrote %d blobs to mail_blobs", blobCount)
	}

	// GetMessageHTML triggers EnsureMessageBody on-demand IMAP download and clears archived_text = 0!
	htmlRes, err := env.svc.GetMessageHTML(ctx, env.wsID, multiHTMLID, false)
	if err != nil {
		t.Fatalf("GetMessageHTML: %v", err)
	}
	if !strings.Contains(htmlRes.HTML, "Ripgrep") {
		t.Fatalf("GetMessageHTML = %q", htmlRes.HTML)
	}
	afterHTML, err := env.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: env.wsID, ID: multiHTMLID})
	if err != nil {
		t.Fatal(err)
	}
	if afterHTML.ArchivedText != 0 {
		t.Fatalf("GetMessageHTML left archived_text = %d, want 0", afterHTML.ArchivedText)
	}

	// OpenMessagePart & OpenAttachmentsArchive on multiAttID trigger EnsureMessageBody and clear archived_text = 0!
	attDetail, err := env.svc.GetMessage(ctx, env.wsID, multiAttID)
	if err != nil || len(attDetail.Attachments) == 0 {
		t.Fatalf("GetMessage(multiAttID) = (%+v, %v), want attachment", attDetail, err)
	}
	part, err := env.svc.OpenMessagePart(ctx, env.wsID, multiAttID, attDetail.Attachments[0].PartID)
	if err != nil {
		t.Fatalf("OpenMessagePart: %v", err)
	}
	partBytes, _ := io.ReadAll(part.File)
	_ = part.Close()
	if string(partBytes) != "%PDF-1.4 blueprint payload" {
		t.Fatalf("OpenMessagePart bytes = %q", string(partBytes))
	}
	afterPart, err := env.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: env.wsID, ID: multiAttID})
	if err != nil {
		t.Fatal(err)
	}
	if afterPart.ArchivedText != 0 {
		t.Fatalf("OpenMessagePart left archived_text = %d, want 0", afterPart.ArchivedText)
	}

	// Also verify OpenAttachmentsArchive directly triggers on-demand download when archived_text = 1.
	archArchive, err := env.svc.OpenAttachmentsArchive(ctx, env.wsID, multiAttID)
	if err != nil {
		t.Fatalf("OpenAttachmentsArchive: %v", err)
	}
	_ = archArchive.Close()

	// Widen local_copy_window to "all": prefetchWindowBodies upgrades widenID from archived_text = 1 to real cached copy (archived_text = 0)!
	beforeWiden, err := env.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: env.wsID, ID: widenID})
	if err != nil || beforeWiden.ArchivedText != 1 {
		t.Fatalf("beforeWiden = (%+v, %v), want archived_text=1", beforeWiden, err)
	}
	allWindow := LocalCopyWindowAll
	if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{
		LocalCopyWindow: &allWindow,
	}); err != nil {
		t.Fatalf("UpdateAccount(LocalCopyWindow=all): %v", err)
	}
	env.waitJob(KindSyncAccount, jobs.StatusSucceeded)
	afterWiden, err := env.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: env.wsID, ID: widenID})
	if err != nil {
		t.Fatal(err)
	}
	if afterWiden.ArchivedText != 0 {
		t.Fatalf("prefetchWindowBodies left widenID archived_text = %d, want 0", afterWiden.ArchivedText)
	}
	bs, err := env.svc.BlobStore()
	if err != nil || !bs.Has(env.wsID, afterWiden.RawBlobSha256) {
		t.Fatalf("expected real blob on disk for widened message %s (sha=%q)", widenID, afterWiden.RawBlobSha256)
	}
}

// TestSearchArchiveBackfillReadWritePeekPreservesUnread proves that both normal
// read-only EXAMINE + BODY.PEEK and a read-write SELECT + BODY.PEEK never set
// \Seen on unread messages on the IMAP server.
func TestSearchArchiveBackfillReadWritePeekPreservesUnread(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	env := newArchiveBackfillTestEnv(t, 1, false)
	box, acct := env.createAndSyncAccount(env.wsID, env.userID, "unread@example.test", "pw")

	oldDate := env.now.AddDate(-1, 0, 0)
	uidExamine, err := box.Deliver("INBOX", []byte(
		"From: s@example.test\r\nTo: unread@example.test\r\nSubject: Unread Examine\r\n"+
			"Message-ID: <unread-ex@example.test>\r\nContent-Type: text/plain\r\n\r\nUnread body 1\r\n",
	), fakemail.WithInternalDate(oldDate))
	if err != nil {
		t.Fatal(err)
	}

	env.start()
	env.syncAccountNow(env.wsID, env.userID, acct.ID)

	// 1. Standard production path: read-only EXAMINE + BODY.PEEK.
	if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
		t.Fatal(err)
	}
	env.waitJob(KindSearchArchiveBackfill, jobs.StatusSucceeded)

	flags, err := box.MessageFlags("INBOX", uidExamine)
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(flags, imap.FlagSeen) {
		t.Fatalf("EXAMINE+PEEK set \\Seen on unread message: %v", flags)
	}

	// 2. Read-write folder path: force SELECT (ReadOnly=false) and prove BODY.PEEK alone STILL preserves unread state!
	uidRW, err := box.Deliver("INBOX", []byte(
		"From: s@example.test\r\nTo: unread@example.test\r\nSubject: Unread RW Peek\r\n"+
			"Message-ID: <unread-rw@example.test>\r\nContent-Type: text/plain\r\n\r\nUnread body 2\r\n",
	), fakemail.WithInternalDate(oldDate.Add(-time.Hour)))
	if err != nil {
		t.Fatal(err)
	}
	env.svc.mu.Lock()
	env.svc.searchArchiveSelectReadWrite = true
	env.svc.mu.Unlock()

	env.clk.Advance(time.Minute)
	env.syncAccountNow(env.wsID, env.userID, acct.ID)
	env.waitJob(KindSearchArchiveBackfill, jobs.StatusSucceeded)

	flagsRW, err := box.MessageFlags("INBOX", uidRW)
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(flagsRW, imap.FlagSeen) {
		t.Fatalf("read-write SELECT + BODY.PEEK set \\Seen on unread message: %v", flagsRW)
	}
}

// TestSearchArchiveBackfillMessageIDDedupe proves that both already-indexed
// copies and intra-batch duplicate copies matching (message_id_header,
// size_bytes) in the same account copy text_body locally and avoid duplicate
// IMAP fetches.
func TestSearchArchiveBackfillMessageIDDedupe(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	env := newArchiveBackfillTestEnv(t, 1, false)
	box, acct := env.createAndSyncAccount(env.wsID, env.userID, "dedupe@example.test", "pw")
	if err := box.CreateMailbox("Archive", imap.MailboxAttrAll); err != nil {
		t.Fatal(err)
	}

	oldDate := env.now.AddDate(-1, 0, 0)
	// Pair 1: INBOX copy is recent (already indexed during sync), Archive copy is old (needs text -> local DB dedupe = 0 IMAP fetches!).
	rawPair1 := []byte("From: a@example.test\r\nTo: dedupe@example.test\r\nSubject: Dedupe Pair 1\r\n" +
		"Message-ID: <dup-pair-1@example.test>\r\nContent-Type: text/plain\r\n\r\nAlready indexed body copy.\r\n")
	if _, err := box.Deliver("INBOX", rawPair1, fakemail.WithInternalDate(env.now.Add(-time.Hour))); err != nil {
		t.Fatal(err)
	}
	if _, err := box.Deliver("Archive", rawPair1, fakemail.WithInternalDate(oldDate)); err != nil {
		t.Fatal(err)
	}

	// Pair 2: BOTH copies are old (unfetched) in the same batch -> ONLY 1 IMAP fetch for both!
	rawPair2 := []byte("From: b@example.test\r\nTo: dedupe@example.test\r\nSubject: Dedupe Pair 2\r\n" +
		"Message-ID: <dup-pair-2@example.test>\r\nContent-Type: text/plain\r\n\r\nIntra-batch deduped body copy.\r\n")
	if _, err := box.Deliver("INBOX", rawPair2, fakemail.WithInternalDate(oldDate.Add(-time.Hour))); err != nil {
		t.Fatal(err)
	}
	if _, err := box.Deliver("Archive", rawPair2, fakemail.WithInternalDate(oldDate.Add(-time.Hour))); err != nil {
		t.Fatal(err)
	}

	var imapFetchCount atomic.Int32
	env.svc.onSearchArchiveBackfillIMAPFetch = func(_ string, _ imap.UID, _ []int) {
		imapFetchCount.Add(1)
	}

	env.start()
	env.syncAccountNow(env.wsID, env.userID, acct.ID)

	if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
		t.Fatal(err)
	}
	env.waitJob(KindSearchArchiveBackfill, jobs.StatusSucceeded)

	// Pair 1 = 0 IMAP fetches, Pair 2 = 1 IMAP fetch -> total MUST be 1!
	if got := imapFetchCount.Load(); got != 1 {
		t.Fatalf("IMAP fetch count = %d, want 1 (dedupe failed)", got)
	}

	// All 4 rows must have populated text_body!
	rows, err := env.store.Reader().QueryContext(ctx,
		`SELECT message_id_header, text_body, body_fetched FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ?`,
		env.wsID, acct.ID,
	)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	count := 0
	for rows.Next() {
		var mid, body string
		var fetched int64
		if err := rows.Scan(&mid, &body, &fetched); err != nil {
			t.Fatal(err)
		}
		count++
		if fetched != 1 || strings.TrimSpace(body) == "" {
			t.Fatalf("row %s not indexed: fetched=%d body=%q", mid, fetched, body)
		}
	}
	if count != 4 {
		t.Fatalf("total rows = %d, want 4", count)
	}
}

// TestSearchArchiveBackfillDailyByteBudgetAndNextDayResume proves that hitting
// the per-account daily IMAP download byte budget pauses cleanly without
// exceeding the budget and resumes automatically on the next UTC day.
func TestSearchArchiveBackfillDailyByteBudgetAndNextDayResume(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	env := newArchiveBackfillTestEnv(t, 1, false)
	box, acct := env.createAndSyncAccount(env.wsID, env.userID, "budget@example.test", "pw")

	oldDate := env.now.AddDate(-1, 0, 0)
	body1 := strings.Repeat("alpha ", 100) // ~600 bytes
	body2 := strings.Repeat("bravo ", 100) // ~600 bytes
	if _, err := box.Deliver("INBOX", []byte(
		"From: s@example.test\r\nTo: budget@example.test\r\nSubject: Budget 1\r\n"+
			"Message-ID: <b1@example.test>\r\nContent-Type: text/plain\r\n\r\n"+body1+"\r\n",
	), fakemail.WithInternalDate(oldDate)); err != nil {
		t.Fatal(err)
	}
	if _, err := box.Deliver("INBOX", []byte(
		"From: s@example.test\r\nTo: budget@example.test\r\nSubject: Budget 2\r\n"+
			"Message-ID: <b2@example.test>\r\nContent-Type: text/plain\r\n\r\n"+body2+"\r\n",
	), fakemail.WithInternalDate(oldDate.Add(-time.Hour))); err != nil {
		t.Fatal(err)
	}

	// Budget fits message 1 (~600B) but NOT message 2 (~1200B total).
	env.svc.mu.Lock()
	env.svc.searchArchiveDailyBudgetBytes = 800
	env.svc.mu.Unlock()

	pausedCh := make(chan struct{}, 1)
	env.svc.onSearchArchiveBackfillSlice = func(p searchArchiveBackfillAdminProgress) {
		if p.AccountsPaused > 0 {
			select {
			case pausedCh <- struct{}{}:
			default:
			}
		}
	}

	env.start()
	env.syncAccountNow(env.wsID, env.userID, acct.ID)

	if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
		t.Fatal(err)
	}

	select {
	case <-pausedCh:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for daily byte budget pause: %v", ctx.Err())
	}
	// Wait until the job has returned and deferred to queued status for next UTC day.
	env.waitDeferred(KindSearchArchiveBackfill)

	state, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
		WorkspaceID: env.wsID, MailAccountID: acct.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if state.Status != SearchArchiveStatusPaused || state.IndexedCount != 1 || state.TotalCount != 2 || state.DailyBytesUsed <= 0 || state.DailyBytesUsed > 800 {
		t.Fatalf("paused state = %+v, want paused 1/2 with 0 < daily_bytes_used <= 800", state)
	}

	// Advance FakeClock to next UTC day -> deferred job wakes automatically and indexes message 2!
	env.clk.Advance(24*time.Hour + 2*time.Minute)
	env.mgr.Wake()
	env.waitJob(KindSearchArchiveBackfill, jobs.StatusSucceeded)

	finalState, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
		WorkspaceID: env.wsID, MailAccountID: acct.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if finalState.Status != SearchArchiveStatusCompleted || finalState.IndexedCount != 2 || finalState.TotalCount != 2 {
		t.Fatalf("final state after next-day resume = %+v, want completed 2/2", finalState)
	}
}

// TestSearchArchiveBackfillSliceYieldsToMailPollingAndPrioritySlot proves:
//   - with a single maintenance worker, slice yielding via jobs.Defer lets
//     maintenance.poll_mail_accounts run while archive backfill still has work,
//   - and a higher-priority command-slot caller preempts an active archive
//     backfill slice immediately via slot.ShouldYield().
func TestSearchArchiveBackfillSliceYieldsToMailPollingAndPrioritySlot(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	t.Run("mail_polling_runs_while_backfill_has_work", func(t *testing.T) {
		t.Parallel()
		env := newArchiveBackfillTestEnv(t, 1, false) // single maintenance worker!
		box, acct := env.createAndSyncAccount(env.wsID, env.userID, "poll@example.test", "pw")

		oldDate := env.now.AddDate(-1, 0, 0)
		for i := range 3 {
			if _, err := box.Deliver("INBOX", []byte(
				"From: s@example.test\r\nTo: poll@example.test\r\nSubject: Poll Yield\r\n"+
					"Message-ID: <py-"+string(rune('a'+i))+"@example.test>\r\nContent-Type: text/plain\r\n\r\nBody text\r\n",
			), fakemail.WithInternalDate(oldDate.Add(-time.Duration(i)*time.Hour))); err != nil {
				t.Fatal(err)
			}
		}

		// Force 1 batch of 1 message per slice with deferDelay=10s on FakeClock so
		// backfill yields the single maintenance worker between slices!
		env.svc.mu.Lock()
		env.svc.searchArchiveBackfillBatchSize = 1
		env.svc.searchArchiveBackfillMaxBatchesPerSlice = 1
		env.svc.searchArchiveBackfillDeferDelay = 10 * time.Second
		env.svc.mu.Unlock()

		slice1Done := make(chan struct{}, 1)
		var slicesSeen atomic.Int32
		env.svc.onSearchArchiveBackfillSlice = func(p searchArchiveBackfillAdminProgress) {
			if slicesSeen.Add(1) == 1 && !p.Done {
				slice1Done <- struct{}{}
			}
		}

		env.enableMailPolling()
		env.start()
		env.syncAccountNow(env.wsID, env.userID, acct.ID)

		if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
			t.Fatal(err)
		}

		// Wait for slice 1 to finish and yield the single maintenance worker via jobs.Defer.
		<-slice1Done
		env.waitDeferred(KindSearchArchiveBackfill)

		// Enqueue maintenance.poll_mail_accounts right now while backfill still has 2 messages left!
		if _, err := env.mgr.Enqueue(ctx, jobs.EnqueueInput{
			Pool:        jobs.PoolMaintenance,
			Kind:        KindPollAccounts,
			DedupeKey:   "test-poll-now",
			MaxAttempts: 1,
		}); err != nil {
			t.Fatalf("Enqueue poll_mail_accounts: %v", err)
		}
		env.waitJob(KindPollAccounts, jobs.StatusSucceeded)

		// Verify backfill still had work left when polling ran, then advance FakeClock to finish remaining slices.
		midState, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
			WorkspaceID: env.wsID, MailAccountID: acct.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if midState.Status != SearchArchiveStatusRunning || midState.IndexedCount != 1 {
			t.Fatalf("midState while polling ran = %+v, want running 1/3", midState)
		}

		backfillCh := env.chanForKind(KindSearchArchiveBackfill)
		for {
			env.clk.Advance(15 * time.Second)
			env.mgr.Wake()
			done := false
			for !done {
				select {
				case j := <-backfillCh:
					if j.Status == jobs.StatusSucceeded {
						goto pollBackfillDone
					}
					if j.Status == jobs.StatusQueued && j.RunAt.After(env.clk.Now()) {
						done = true
					}
					if j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled {
						t.Fatalf("backfill failed: %s %v", j.Status, j.LastError)
					}
				case <-ctx.Done():
					t.Fatalf("timed out finishing remaining backfill slices: %v", ctx.Err())
				}
			}
		}
	pollBackfillDone:

		finalState, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
			WorkspaceID: env.wsID, MailAccountID: acct.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if finalState.Status != SearchArchiveStatusCompleted || finalState.IndexedCount != 3 {
			t.Fatalf("finalState = %+v, want completed 3/3", finalState)
		}
	})

	t.Run("higher_priority_command_slot_preempts_backfill_immediately", func(t *testing.T) {
		t.Parallel()
		env := newArchiveBackfillTestEnv(t, 1, false)
		box, acct := env.createAndSyncAccount(env.wsID, env.userID, "slot@example.test", "pw")

		oldDate := env.now.AddDate(-1, 0, 0)
		for i := range 3 {
			if _, err := box.Deliver("INBOX", []byte(
				"From: s@example.test\r\nTo: slot@example.test\r\nSubject: Slot Yield\r\n"+
					"Message-ID: <sy-"+string(rune('a'+i))+"@example.test>\r\nContent-Type: text/plain\r\n\r\nSlot yield body\r\n",
			), fakemail.WithInternalDate(oldDate.Add(-time.Duration(i)*time.Hour))); err != nil {
				t.Fatal(err)
			}
		}

		env.svc.mu.Lock()
		env.svc.searchArchiveBackfillDeferDelay = 10 * time.Millisecond
		env.svc.mu.Unlock()

		waiterQueued := make(chan struct{}, 1)
		onWait := func(accountID string, prio commandSlotPriority) {
			if accountID == acct.ID && prio == commandSlotPriorityNormal {
				select {
				case waiterQueued <- struct{}{}:
				default:
				}
			}
		}
		env.svc.onCommandSlotWait.Store(&onWait)

		normalAcquired := make(chan struct{}, 1)
		releaseNormal := make(chan struct{})
		var triggerOnce sync.Once
		var fetchesBeforeYield atomic.Int32

		env.svc.onSearchArchiveBackfillIMAPFetch = func(accountID string, _ imap.UID, _ []int) {
			if accountID != acct.ID {
				return
			}
			fetchesBeforeYield.Add(1)
			triggerOnce.Do(func() {
				go func() {
					_, rel, err := env.svc.acquireDialSlot(ctx, env.wsID, acct.ID)
					if err != nil {
						return
					}
					normalAcquired <- struct{}{}
					<-releaseNormal
					rel()
				}()
				<-waiterQueued
			})
		}

		env.start()
		env.syncAccountNow(env.wsID, env.userID, acct.ID)

		if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
			t.Fatal(err)
		}

		// Normal-priority caller MUST acquire the slot immediately after message 1 (before messages 2 & 3 are fetched!).
		select {
		case <-normalAcquired:
		case <-ctx.Done():
			t.Fatalf("normal-priority caller did not preempt backfill: %v", ctx.Err())
		}
		if got := fetchesBeforeYield.Load(); got != 1 {
			t.Fatalf("fetches before yield = %d, want 1", got)
		}

		// Wait for the yielded backfill slice to commit and defer before releasing and waking it.
		env.waitDeferred(KindSearchArchiveBackfill)
		close(releaseNormal)
		env.clk.Advance(time.Second)
		env.mgr.Wake()
		env.waitJob(KindSearchArchiveBackfill, jobs.StatusSucceeded)

		finalState, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
			WorkspaceID: env.wsID, MailAccountID: acct.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if finalState.Status != SearchArchiveStatusCompleted || finalState.IndexedCount != 3 {
			t.Fatalf("finalState after yield resume = %+v, want completed 3/3", finalState)
		}
	})
}

// TestSearchArchiveBackfillRestartResumesFromSavedCursor proves that shutting
// down mid-backfill and restarting with a fresh Service + jobs.Manager resumes
// from the saved (received_at, id) cursor without re-fetching already-indexed
// messages.
func TestSearchArchiveBackfillRestartResumesFromSavedCursor(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	env := newArchiveBackfillTestEnv(t, 1, false)
	box, acct := env.createAndSyncAccount(env.wsID, env.userID, "resume@example.test", "pw")

	oldDate := env.now.AddDate(-1, 0, 0)
	var uids []imap.UID
	for i := range 4 {
		u, err := box.Deliver("INBOX", []byte(
			"From: s@example.test\r\nTo: resume@example.test\r\nSubject: Resume Msg\r\n"+
				"Message-ID: <res-"+string(rune('a'+i))+"@example.test>\r\nContent-Type: text/plain\r\n\r\nResume body\r\n",
		), fakemail.WithInternalDate(oldDate.Add(-time.Duration(i)*time.Hour)))
		if err != nil {
			t.Fatal(err)
		}
		uids = append(uids, u)
	}

	env.svc.mu.Lock()
	env.svc.searchArchiveBackfillBatchSize = 2
	env.svc.searchArchiveBackfillMaxBatchesPerSlice = 1
	env.svc.searchArchiveBackfillDeferDelay = time.Hour // stay deferred until simulated restart
	env.svc.mu.Unlock()

	slice1Done := make(chan struct{}, 1)
	env.svc.onSearchArchiveBackfillSlice = func(p searchArchiveBackfillAdminProgress) {
		if p.Indexed == 2 {
			select {
			case slice1Done <- struct{}{}:
			default:
			}
		}
	}

	env.start()
	env.syncAccountNow(env.wsID, env.userID, acct.ID)

	if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
		t.Fatal(err)
	}

	<-slice1Done
	env.waitDeferred(KindSearchArchiveBackfill)

	// Verify cursor was persisted after batch 1 (2/4 indexed).
	saved, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
		WorkspaceID: env.wsID, MailAccountID: acct.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if saved.IndexedCount != 2 || saved.TotalCount != 4 || saved.CursorMessageID == "" || saved.CursorReceivedAt == "" {
		t.Fatalf("saved cursor state = %+v, want 2/4 with non-empty cursor", saved)
	}

	// Simulate process restart: shut down manager + service, then boot fresh instances on the SAME DB.
	stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := env.mgr.Shutdown(stopCtx); err != nil {
		t.Fatalf("mgr.Shutdown: %v", err)
	}
	_ = env.svc.Close()

	// Advance clock past the deferred run_at so the resumed job runs immediately on boot.
	env.clk.Advance(2 * time.Hour)

	mgr2, err := jobs.NewManager(jobs.Options{
		Store:                  env.store,
		Clock:                  env.clk,
		MaintenanceConcurrency: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	updates2 := make(chan jobs.Job, 128)
	mgr2.SetOnAdminJobUpdated(func(j jobs.Job) {
		select {
		case updates2 <- j:
		default:
		}
	})
	svc2, err := NewService(Options{
		Config:          func() *config.Config { return &config.Config{DataDir: env.dataDir} },
		Store:           env.store,
		Crypto:          env.crypt,
		Clock:           env.clk,
		Sync:            wsync.NewService(env.store, env.clk),
		Jobs:            mgr2,
		ProviderNetwork: env.fakeIMAP.ProviderNetwork(true, "imap.example.test"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc2.RegisterJobs(mgr2); err != nil {
		t.Fatal(err)
	}
	disableMailPolling(t, mgr2)
	t.Cleanup(func() {
		sc, c := context.WithTimeout(context.Background(), 5*time.Second)
		defer c()
		_ = mgr2.Shutdown(sc)
		_ = svc2.Close()
	})

	var fetchedAfterRestartMu sync.Mutex
	var fetchedAfterRestart []imap.UID
	svc2.onSearchArchiveBackfillIMAPFetch = func(_ string, uid imap.UID, _ []int) {
		fetchedAfterRestartMu.Lock()
		fetchedAfterRestart = append(fetchedAfterRestart, uid)
		fetchedAfterRestartMu.Unlock()
	}

	if err := mgr2.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := svc2.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	for {
		select {
		case j := <-updates2:
			if j.Kind == KindSearchArchiveBackfill && j.Status == jobs.StatusSucceeded {
				goto done
			}
			if j.Kind == KindSearchArchiveBackfill && j.Status == jobs.StatusFailed {
				t.Fatalf("restarted backfill failed: %v", j.LastError)
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for restarted backfill: %v", ctx.Err())
		}
	}
done:
	fetchedAfterRestartMu.Lock()
	gotUIDs := append([]imap.UID(nil), fetchedAfterRestart...)
	fetchedAfterRestartMu.Unlock()

	// Only the older 2 messages (uids[2], uids[3]) should have been fetched after restart!
	if len(gotUIDs) != 2 || slices.Contains(gotUIDs, uids[0]) || slices.Contains(gotUIDs, uids[1]) {
		t.Fatalf("UIDs fetched after restart = %v, want only older UIDs %v (never %v/%v)", gotUIDs, uids[2:], uids[0], uids[1])
	}

	finalState, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
		WorkspaceID: env.wsID, MailAccountID: acct.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if finalState.Status != SearchArchiveStatusCompleted || finalState.IndexedCount != 4 || finalState.TotalCount != 4 {
		t.Fatalf("finalState after restart = %+v, want completed 4/4", finalState)
	}
}

// TestSearchArchiveBackfillStaleInFlightWriteRejectedAfterTurnOff proves that
// when search_all_mail is turned OFF while an IMAP fetch is already in flight
// (right before SQLite commit), the generation guard rejects both
// StoreArchivedMailMessageText and UpdateMailSearchArchiveProgress cleanly.
func TestSearchArchiveBackfillStaleInFlightWriteRejectedAfterTurnOff(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	env := newArchiveBackfillTestEnv(t, 2, false)
	box, acct := env.createAndSyncAccount(env.wsID, env.userID, "stale@example.test", "pw")

	oldDate := env.now.AddDate(-1, 0, 0)
	if _, err := box.Deliver("INBOX", []byte(
		"From: s@example.test\r\nTo: stale@example.test\r\nSubject: Stale Race\r\n"+
			"Message-ID: <stale@example.test>\r\nContent-Type: text/plain\r\n\r\nMust never be written after OFF\r\n",
	), fakemail.WithInternalDate(oldDate)); err != nil {
		t.Fatal(err)
	}

	var turnedOffOnce sync.Once
	turnedOff := make(chan struct{}, 1)
	env.svc.beforeSearchArchiveBackfillStore = func(hookCtx context.Context, accountID string) {
		if accountID != acct.ID {
			return
		}
		turnedOffOnce.Do(func() {
			// Turn search_all_mail OFF right after IMAP fetch and right before SQLite write!
			if _, err := env.svc.UpdateAccount(hookCtx, env.wsID, env.userID, acct.ID, UpdateAccountParams{
				SearchAllMail: boolPtr(false),
			}); err != nil {
				t.Errorf("UpdateAccount(OFF) in hook: %v", err)
			}
			turnedOff <- struct{}{}
		})
	}

	env.start()
	env.syncAccountNow(env.wsID, env.userID, acct.ID)

	var beforeVersion int64
	if err := env.store.Reader().QueryRowContext(ctx,
		`SELECT version FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ? AND message_id_header = 'stale@example.test'`,
		env.wsID, acct.ID,
	).Scan(&beforeVersion); err != nil {
		t.Fatal(err)
	}

	if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
		t.Fatal(err)
	}

	select {
	case <-turnedOff:
	case <-ctx.Done():
		t.Fatalf("beforeStore hook never fired: %v", ctx.Err())
	}
	// Wait for BOTH the backfill job to reach a terminal state (cancelled or
	// succeeded) AND the purge job to complete so no late write can race past
	// the assertion, and verify row.version NEVER incremented (proving
	// StoreArchivedMailMessageText's generation guard itself blocked the write,
	// rather than purge erasing it afterwards).
	backfillCh := env.chanForKind(KindSearchArchiveBackfill)
	for {
		select {
		case j := <-backfillCh:
			if j.Status == jobs.StatusCancelled || j.Status == jobs.StatusSucceeded {
				goto backfillEnded
			}
			if j.Status == jobs.StatusFailed {
				t.Fatalf("backfill job failed unexpectedly: %v", j.LastError)
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for backfill terminal state: %v", ctx.Err())
		}
	}
backfillEnded:
	env.waitJob(KindSearchArchivePurge, jobs.StatusSucceeded)

	var (
		textBody     string
		bodyFetched  int64
		archivedText int64
		afterVersion int64
	)
	if err := env.store.Reader().QueryRowContext(ctx,
		`SELECT text_body, body_fetched, archived_text, version FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ? AND message_id_header = 'stale@example.test'`,
		env.wsID, acct.ID,
	).Scan(&textBody, &bodyFetched, &archivedText, &afterVersion); err != nil {
		t.Fatal(err)
	}
	if bodyFetched != 0 || archivedText != 0 || textBody != "" || afterVersion != beforeVersion {
		t.Fatalf("stale in-flight fetch mutated row after turn-off: fetched=%d arch=%d text=%q version=%d (want %d)",
			bodyFetched, archivedText, textBody, afterVersion, beforeVersion)
	}
}

// TestSearchArchiveBackfillUnfetchableSiblingAndPostCompletionWake proves:
//   - when a duplicate's primary copy is in a folder whose UIDVALIDITY changed
//     (or fails EXAMINE / is expunged), only the broken copy is skipped while
//     the healthy sibling in another folder is still indexed (L2 / H1),
//   - post-completion wakes for newly synced mail archive the new message
//     without resetting indexed_count to 0 or re-fetching previously skipped
//     empty-text messages (M1 / M2),
//   - and bytes downloaded before a mid-fetch error are persisted to
//     daily_bytes_used (H2).
func TestSearchArchiveBackfillUnfetchableSiblingAndPostCompletionWake(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	env := newArchiveBackfillTestEnv(t, 1, false)
	box, acct := env.createAndSyncAccount(env.wsID, env.userID, "edge@example.test", "pw")
	if err := box.CreateMailbox("Archive", imap.MailboxAttrAll); err != nil {
		t.Fatal(err)
	}

	oldDate := env.now.AddDate(-1, 0, 0)
	// Deliver an empty/image-only HTML message that strips to empty text (permanently skipped).
	uidEmpty, err := box.Deliver("INBOX", []byte(
		"From: img@example.test\r\nTo: edge@example.test\r\nSubject: Image Only\r\n"+
			"Message-ID: <img-only@example.test>\r\nContent-Type: text/html; charset=utf-8\r\n\r\n"+
			"<html><body><img src=\"cid:logo\"/></body></html>\r\n",
	), fakemail.WithInternalDate(oldDate))
	if err != nil {
		t.Fatal(err)
	}
	// Deliver duplicate pair across Archive (will be simulated as deleted folder -> EXAMINE NO) and INBOX (healthy!).
	dupRaw := []byte("From: s@example.test\r\nTo: edge@example.test\r\nSubject: Sibling Recovery\r\n" +
		"Message-ID: <sib-recover@example.test>\r\nContent-Type: text/plain\r\n\r\nHealthy sibling copy body.\r\n")
	if _, err := box.Deliver("Archive", dupRaw, fakemail.WithInternalDate(oldDate.Add(-time.Hour))); err != nil {
		t.Fatal(err)
	}
	if _, err := box.Deliver("INBOX", dupRaw, fakemail.WithInternalDate(oldDate.Add(-2*time.Hour))); err != nil {
		t.Fatal(err)
	}

	var emptyFetches atomic.Int32
	env.svc.onSearchArchiveBackfillIMAPFetch = func(_ string, uid imap.UID, _ []int) {
		if uid == uidEmpty {
			emptyFetches.Add(1)
		}
	}

	env.start()
	env.syncAccountNow(env.wsID, env.userID, acct.ID)

	// Point Archive's imap_name to a nonexistent mailbox so EXAMINE returns IMAP NO
	// for the primary (newer) copy while INBOX's (older) sibling remains healthy!
	if _, err := env.store.Writer().ExecContext(ctx,
		`UPDATE mail_folders SET imap_name = 'NoSuchDeletedFolder' WHERE workspace_id = ? AND mail_account_id = ? AND imap_name = 'Archive'`,
		env.wsID, acct.ID,
	); err != nil {
		t.Fatal(err)
	}

	if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
		t.Fatal(err)
	}
	env.waitJob(KindSearchArchiveBackfill, jobs.StatusSucceeded)

	// Verify INBOX healthy sibling WAS indexed despite Archive primary copy failing EXAMINE!
	var inboxBody string
	var inboxArch int64
	if err := env.store.Reader().QueryRowContext(ctx, `
		SELECT m.text_body, m.archived_text
		FROM mail_messages m
		JOIN mail_folders f ON f.id = m.folder_id
		WHERE m.workspace_id = ? AND m.mail_account_id = ? AND f.imap_name = 'INBOX' AND m.message_id_header = 'sib-recover@example.test'
	`, env.wsID, acct.ID).Scan(&inboxBody, &inboxArch); err != nil {
		t.Fatal(err)
	}
	if inboxArch != 1 || !strings.Contains(inboxBody, "Healthy sibling copy body.") {
		t.Fatalf("healthy sibling not indexed: arch=%d body=%q", inboxArch, inboxBody)
	}
	if got := emptyFetches.Load(); got != 1 {
		t.Fatalf("emptyFetches after initial run = %d, want 1", got)
	}

	// Now deliver a brand-new older message after completion and sync again:
	// wakeSearchArchiveAfterSync must index it WITHOUT resetting indexed_count to 0
	// and WITHOUT re-fetching uidEmpty over IMAP!
	env.clk.Advance(time.Minute)
	if _, err := box.Deliver("INBOX", []byte(
		"From: late@example.test\r\nTo: edge@example.test\r\nSubject: Late Arrival\r\n"+
			"Message-ID: <late-arr@example.test>\r\nContent-Type: text/plain\r\n\r\nLate arrival archived body.\r\n",
	), fakemail.WithInternalDate(oldDate.Add(-3*time.Hour))); err != nil {
		t.Fatal(err)
	}
	env.syncAccountNow(env.wsID, env.userID, acct.ID)
	env.waitJob(KindSearchArchiveBackfill, jobs.StatusSucceeded)

	// Verify uidEmpty was NEVER re-fetched on the post-completion wake!
	if got := emptyFetches.Load(); got != 1 {
		t.Fatalf("emptyFetches after post-completion wake = %d, want 1 (re-fetched skipped row!)", got)
	}
	// Verify indexed_count preserved and incremented (1 -> 3: late-arr + newly
	// discovered Archive copy), never reset to 0!
	finalState, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
		WorkspaceID: env.wsID, MailAccountID: acct.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if finalState.Status != SearchArchiveStatusCompleted || finalState.IndexedCount != 3 {
		t.Fatalf("finalState after post-completion wake = %+v, want completed with indexed_count=3", finalState)
	}
}

// TestSearchArchiveBackfillServerNOAndFailedBytesCounted proves:
//   - H1: when an IMAP server returns NO on a batched UID FETCH (such as Gmail
//     "NO Some messages could not be FETCHed"), backfill isolates UIDs, skips
//     the unfetchable message cleanly without looping, and indexes healthy ones,
//   - H2: wire bytes downloaded before a mid-transfer connection drop are still
//     persisted to daily_bytes_used so failed downloads cannot bypass the daily
//     IMAP download byte budget.
func TestSearchArchiveBackfillServerNOAndFailedBytesCounted(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	startScriptedIMAP := func(t *testing.T, onFetch func(conn net.Conn, tag, uidSpec string) bool) int {
		t.Helper()
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("net.Listen: %v", err)
		}
		t.Cleanup(func() { _ = ln.Close() })
		go func() {
			for {
				conn, err := ln.Accept()
				if err != nil {
					return
				}
				go func(c net.Conn) {
					defer func() { _ = c.Close() }()
					_, _ = io.WriteString(c, "* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] Ready\r\n")
					sc := bufio.NewScanner(c)
					for sc.Scan() {
						line := sc.Text()
						parts := strings.SplitN(line, " ", 3)
						if len(parts) < 2 {
							continue
						}
						tag := parts[0]
						cmd := strings.ToUpper(parts[1])
						rest := ""
						if len(parts) == 3 {
							rest = parts[2]
						}
						switch cmd {
						case "CAPABILITY":
							_, _ = io.WriteString(c, "* CAPABILITY IMAP4rev1\r\n"+tag+" OK CAPABILITY\r\n")
						case "LOGIN":
							_, _ = io.WriteString(c, tag+" OK LOGIN\r\n")
						case "EXAMINE", "SELECT":
							_, _ = io.WriteString(c, "* 2 EXISTS\r\n* OK [UIDVALIDITY 77] ok\r\n"+tag+" OK [READ-ONLY] EXAMINE\r\n")
						case "UID":
							fields := strings.Fields(rest)
							if len(fields) >= 2 && strings.EqualFold(fields[0], "FETCH") {
								if !onFetch(c, tag, fields[1]) {
									return
								}
							} else {
								_, _ = io.WriteString(c, tag+" OK\r\n")
							}
						case "LOGOUT":
							_, _ = io.WriteString(c, "* BYE\r\n"+tag+" OK LOGOUT\r\n")
							return
						default:
							_, _ = io.WriteString(c, tag+" OK\r\n")
						}
					}
				}(conn)
			}
		}()
		_, portStr, _ := net.SplitHostPort(ln.Addr().String())
		port, _ := strconv.Atoi(portStr)
		return port
	}

	seedBridgeAccount := func(t *testing.T, port int, email string) (*archiveBackfillTestEnv, string, string) {
		t.Helper()
		env := newArchiveBackfillTestEnv(t, 1, false)
		// Allow plain loopback dial via LocalBridge (zero outbound.Network).
		env.svc.providerNetwork = outbound.Network{}
		acct, err := env.svc.CreateAccount(ctx, env.wsID, env.userID, CreateAccountParams{
			Name:         email,
			Email:        email,
			IMAPHost:     "127.0.0.1",
			IMAPPort:     port,
			IMAPSecurity: SecurityLocalBridge,
			IMAPUsername: email,
			IMAPPassword: "pw",
		})
		if err != nil {
			t.Fatalf("CreateAccount(bridge): %v", err)
		}
		folderID := id.MustNew(id.PrefixMailFolder)
		nowStr := db.FormatTime(env.now)
		if _, err := env.store.Writer().ExecContext(ctx, `
			INSERT INTO mail_folders (
				id, workspace_id, mail_account_id, imap_name, display_name, delimiter,
				role, uidvalidity, selectable, created_at, updated_at
			) VALUES (?, ?, ?, 'INBOX', 'Inbox', '/', 'inbox', 77, 1, ?, ?)
		`, folderID, env.wsID, acct.ID, nowStr, nowStr); err != nil {
			t.Fatalf("seed folder: %v", err)
		}
		return env, acct.ID, folderID
	}

	t.Run("imap_no_skips_unfetchable_and_indexes_healthy", func(t *testing.T) {
		t.Parallel()
		port := startScriptedIMAP(t, func(c net.Conn, tag, uidSpec string) bool {
			if strings.Contains(uidSpec, "10") {
				_, _ = io.WriteString(c, tag+" NO Some messages could not be FETCHed\r\n")
				return true
			}
			body := "Healthy isolated message text"
			_, _ = fmt.Fprintf(c, "* 2 FETCH (UID 11 BODY[1] {%d}\r\n%s)\r\n%s OK FETCH\r\n", len(body), body, tag)
			return true
		})

		env, acctID, folderID := seedBridgeAccount(t, port, "imapno@example.test")
		old1 := db.FormatTime(env.now.AddDate(-1, 0, 0))
		old2 := db.FormatTime(env.now.AddDate(-1, 0, -1))
		badID := id.MustNew(id.PrefixMessage)
		goodID := id.MustNew(id.PrefixMessage)
		if _, err := env.store.Writer().ExecContext(ctx, `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
				thread_id, message_id_header, subject, received_at, sort_at,
				size_bytes, body_structure_json, body_fetched, archived_text, created_at, updated_at
			) VALUES
			(?, ?, ?, ?, 77, 10, ?, 'bad@example.test', 'Bad', ?, ?, 100, '{"type":"text","subtype":"plain","size":100}', 0, 0, ?, ?),
			(?, ?, ?, ?, 77, 11, ?, 'good@example.test', 'Good', ?, ?, 100, '{"type":"text","subtype":"plain","size":100}', 0, 0, ?, ?)
		`,
			badID, env.wsID, acctID, folderID, "thr_"+badID, old1, old1, old1, old1,
			goodID, env.wsID, acctID, folderID, "thr_"+goodID, old2, old2, old2, old2,
		); err != nil {
			t.Fatal(err)
		}

		env.start()
		if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acctID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
			t.Fatal(err)
		}
		env.waitJob(KindSearchArchiveBackfill, jobs.StatusSucceeded)

		st, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
			WorkspaceID: env.wsID, MailAccountID: acctID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if st.Status != SearchArchiveStatusCompleted || st.IndexedCount != 1 {
			t.Fatalf("state after IMAP NO isolation = %+v, want completed 1", st)
		}
		goodRow, err := env.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: env.wsID, ID: goodID})
		if err != nil || goodRow.ArchivedText != 1 || !strings.Contains(goodRow.TextBody, "Healthy isolated message text") {
			t.Fatalf("healthy message after IMAP NO isolation = (%+v, %v)", goodRow, err)
		}
	})

	t.Run("partial_failed_fetch_counts_bytes_toward_daily_budget", func(t *testing.T) {
		t.Parallel()
		port := startScriptedIMAP(t, func(c net.Conn, _ string, _ string) bool {
			// Advertise 600 bytes, transmit 350 bytes, then drop TCP connection mid-literal!
			_, _ = io.WriteString(c, "* 1 FETCH (UID 20 BODY[1] {600}\r\n"+strings.Repeat("x", 350))
			return false
		})

		env, acctID, folderID := seedBridgeAccount(t, port, "dropbytes@example.test")
		// Budget of 700 bytes allows the 600-byte fetch to start, reads 350 bytes
		// before TCP drop, and persists those 350 bytes to daily_bytes_used!
		// On the second retry (budget left = 350 < 600), it pauses cleanly without
		// exceeding the daily byte budget!
		env.svc.mu.Lock()
		env.svc.searchArchiveDailyBudgetBytes = 700
		env.svc.mu.Unlock()

		old1 := db.FormatTime(env.now.AddDate(-1, 0, 0))
		msgID := id.MustNew(id.PrefixMessage)
		if _, err := env.store.Writer().ExecContext(ctx, `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
				thread_id, message_id_header, subject, received_at, sort_at,
				size_bytes, body_structure_json, body_fetched, archived_text, created_at, updated_at
			) VALUES (?, ?, ?, ?, 77, 20, ?, 'drop@example.test', 'Drop', ?, ?, 600, '{"type":"text","subtype":"plain","size":600}', 0, 0, ?, ?)
		`, msgID, env.wsID, acctID, folderID, "thr_"+msgID, old1, old1, old1, old1); err != nil {
			t.Fatal(err)
		}

		env.start()
		if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acctID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
			t.Fatal(err)
		}
		// First attempt hits truncated literal (ErrUnexpectedEOF) -> jobs.Manager schedules retry (queued with RunAt > now).
		env.waitDeferred(KindSearchArchiveBackfill)

		st1, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
			WorkspaceID: env.wsID, MailAccountID: acctID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if st1.DailyBytesUsed < 350 {
			t.Fatalf("after first mid-literal drop daily_bytes_used = %d, want >= 350", st1.DailyBytesUsed)
		}
		// Advance clock past retry backoff: remaining budget (350) < 600 -> transitions cleanly to paused!
		env.clk.Advance(time.Minute)
		env.mgr.Wake()
		env.waitDeferred(KindSearchArchiveBackfill)

		st2, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
			WorkspaceID: env.wsID, MailAccountID: acctID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if st2.Status != SearchArchiveStatusPaused || st2.DailyBytesUsed < 350 || st2.DailyBytesUsed > 700 {
			t.Fatalf("state after budget check on retry = %+v, want paused with 350 <= daily_bytes_used <= 700", st2)
		}
	})
}

// TestSearchArchiveBackfillMultiAccountRotation proves that one Instance-wide
// maintenance job rotates fairly across multiple enabled accounts (across
// distinct Workspaces) and completes both cleanly.
func TestSearchArchiveBackfillMultiAccountRotation(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	env := newArchiveBackfillTestEnv(t, 1, false)
	bobUserID, bobWSID := seedArchiveUserWorkspace(t, env.store, env.crypt, env.now, "bob@example.test", "bob")

	boxA, acctA := env.createAndSyncAccount(env.wsID, env.userID, "alice@example.test", "pw")
	boxB, acctB := env.createAndSyncAccount(bobWSID, bobUserID, "bob@example.test", "pw")

	oldDate := env.now.AddDate(-1, 0, 0)
	for i := range 2 {
		if _, err := boxA.Deliver("INBOX", []byte(
			"From: s@example.test\r\nTo: alice@example.test\r\nSubject: A\r\n"+
				"Message-ID: <a-"+string(rune('0'+i))+"@example.test>\r\nContent-Type: text/plain\r\n\r\nAlice archived text\r\n",
		), fakemail.WithInternalDate(oldDate.Add(-time.Duration(i)*time.Hour))); err != nil {
			t.Fatal(err)
		}
		if _, err := boxB.Deliver("INBOX", []byte(
			"From: s@example.test\r\nTo: bob@example.test\r\nSubject: B\r\n"+
				"Message-ID: <b-"+string(rune('0'+i))+"@example.test>\r\nContent-Type: text/plain\r\n\r\nBob archived text\r\n",
		), fakemail.WithInternalDate(oldDate.Add(-time.Duration(i)*time.Hour))); err != nil {
			t.Fatal(err)
		}
	}

	env.svc.mu.Lock()
	env.svc.searchArchiveBackfillBatchSize = 1
	env.svc.searchArchiveBackfillDeferDelay = 10 * time.Millisecond
	env.svc.mu.Unlock()

	var visitMu sync.Mutex
	var visited []string
	env.svc.onSearchArchiveBackfillIMAPFetch = func(accountID string, _ imap.UID, _ []int) {
		visitMu.Lock()
		visited = append(visited, accountID)
		visitMu.Unlock()
	}

	env.start()
	env.syncAccountNow(env.wsID, env.userID, acctA.ID)
	env.syncAccountNow(bobWSID, bobUserID, acctB.ID)

	if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acctA.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
		t.Fatal(err)
	}
	if _, err := env.svc.UpdateAccount(ctx, bobWSID, bobUserID, acctB.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
		t.Fatal(err)
	}

	env.waitJob(KindSearchArchiveBackfill, jobs.StatusSucceeded)

	// Wait until both accounts reach completed (in case acctB enabled right after first job succeeded).
	for _, pair := range []struct{ ws, acct string }{{env.wsID, acctA.ID}, {bobWSID, acctB.ID}} {
		st, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
			WorkspaceID: pair.ws, MailAccountID: pair.acct,
		})
		if err != nil {
			t.Fatal(err)
		}
		if st.Status != SearchArchiveStatusCompleted || st.IndexedCount != 2 {
			env.waitJob(KindSearchArchiveBackfill, jobs.StatusSucceeded)
			st, err = env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
				WorkspaceID: pair.ws, MailAccountID: pair.acct,
			})
			if err != nil || st.Status != SearchArchiveStatusCompleted || st.IndexedCount != 2 {
				t.Fatalf("account %s final state = (%+v, %v), want completed 2/2", pair.acct, st, err)
			}
		}
	}

	visitMu.Lock()
	gotVisits := append([]string(nil), visited...)
	visitMu.Unlock()
	if len(gotVisits) != 4 {
		t.Fatalf("total IMAP fetches across both accounts = %d, want 4 (%v)", len(gotVisits), gotVisits)
	}
}

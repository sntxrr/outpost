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
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

func boolPtr(v bool) *bool { return &v }

// newSearchArchiveTestEnv builds a self-contained Mail Service + Jobs Manager
// + Crypto Service + BlobStore backed by threadFixture's migrated SQLite DB.
type searchArchiveTestEnv struct {
	f       *threadFixture
	userID  string
	clk     *clock.FakeClock
	mgr     *jobs.Manager
	svc     *Service
	emb     *embeddings.Store
	dataDir string
	bs      *BlobStore
	updates chan jobs.Job
}

func newSearchArchiveTestEnv(t *testing.T, maintConcurrency int) *searchArchiveTestEnv {
	t.Helper()
	f := newThreadFixture(t)
	userID := "usr_" + strings.TrimPrefix(f.ws, "wks_")
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	clk := clock.NewFake(now)
	dataDir := t.TempDir()

	bs, err := NewBlobStore(dataDir + "/cache/mail")
	if err != nil {
		t.Fatalf("NewBlobStore: %v", err)
	}
	t.Cleanup(func() { _ = bs.Close() })

	ring, err := crypto.LoadKeyRing("", "", dataDir)
	if err != nil {
		t.Fatalf("crypto.LoadKeyRing: %v", err)
	}
	cryptoSvc, err := crypto.NewService(f.store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if maintConcurrency <= 0 {
		maintConcurrency = 1
	}
	mgr, err := jobs.NewManager(jobs.Options{
		Store:                  f.store,
		Clock:                  clk,
		MaintenanceConcurrency: maintConcurrency,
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

	svc, err := NewService(Options{
		Store:  f.store,
		Crypto: cryptoSvc,
		Jobs:   mgr,
		Clock:  clk,
		Config: func() *config.Config { return &config.Config{DataDir: dataDir} },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if err := svc.registerSearchArchivePurgeJobs(mgr); err != nil {
		t.Fatalf("registerSearchArchivePurgeJobs: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(stopCtx)
		_ = svc.Close()
	})

	return &searchArchiveTestEnv{
		f:       f,
		userID:  userID,
		clk:     clk,
		mgr:     mgr,
		svc:     svc,
		emb:     embeddings.NewStore(f.store, clk),
		dataDir: dataDir,
		bs:      bs,
		updates: updates,
	}
}

func (e *searchArchiveTestEnv) start(t *testing.T) {
	t.Helper()
	if err := e.mgr.Start(context.Background()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
}

func (e *searchArchiveTestEnv) waitPurgeSucceeded(t *testing.T) jobs.Job {
	t.Helper()
	for {
		select {
		case j := <-e.updates:
			if j.Kind != KindSearchArchivePurge {
				continue
			}
			switch j.Status {
			case jobs.StatusSucceeded:
				return j
			case jobs.StatusFailed, jobs.StatusCancelled:
				t.Fatalf("purge job %s ended with status %s: %v", j.ID, j.Status, j.LastError)
			}
		case <-t.Context().Done():
			t.Fatalf("context ended waiting for purge job: %v", t.Context().Err())
		}
	}
}

func (e *searchArchiveTestEnv) seedMessage(
	t *testing.T,
	wsID, acctID, folderID, msgID, subject, textBody, snippet, sha string,
	bodyFetched, archivedText, isRead, isFlagged int64,
	threadID, receivedAt string,
) {
	t.Helper()
	e.f.uid++
	e.f.exec(`INSERT INTO mail_messages (
		id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		thread_id, message_id_header, subject, from_name, from_address,
		received_at, sort_at, text_body, snippet, raw_blob_sha256,
		body_fetched, archived_text, is_read, is_flagged, created_at, updated_at
	) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 'Correspondent', 'correspondent@example.test', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		msgID, wsID, acctID, folderID, e.f.uid,
		threadID, msgID+"@example.test", subject,
		receivedAt, receivedAt, textBody, snippet, sha,
		bodyFetched, archivedText, isRead, isFlagged, receivedAt, receivedAt,
	)
}

func (e *searchArchiveTestEnv) seedEmbeddingForMessage(t *testing.T, indexID int64, wsID, msgID, canonicalText string, markDirty bool) string {
	t.Helper()
	ctx := t.Context()
	contentHash := embeddings.ContentHash(canonicalText)
	exists, err := e.emb.HasContentChunks(ctx, indexID, wsID, contentHash)
	if err != nil {
		t.Fatalf("HasContentChunks: %v", err)
	}
	if exists {
		linked, err := e.emb.LinkExistingContent(ctx, indexID, wsID, embeddings.ItemKindMail, msgID, contentHash)
		if err != nil || !linked {
			t.Fatalf("LinkExistingContent = (%v, %v)", linked, err)
		}
	} else {
		vec := deterministicTestVector(canonicalText, 8)
		if err := e.emb.UpsertItemChunks(ctx, indexID, wsID, embeddings.ItemKindMail, msgID, contentHash, []embeddings.ChunkInput{
			{
				ChunkIndex:  0,
				ChunkHash:   contentHash,
				ExcerptText: canonicalText,
				Vector:      vec,
			},
		}); err != nil {
			t.Fatalf("UpsertItemChunks: %v", err)
		}
	}
	if markDirty {
		if _, err := e.emb.MarkDirty(ctx, wsID, embeddings.ItemKindMail, msgID); err != nil {
			t.Fatalf("MarkDirty: %v", err)
		}
	}
	return contentHash
}

// TestSearchArchiveSelectivePurgeAndSharedEmbeddings proves that turning
// search_all_mail off clears ONLY archived_text = 1 rows for that account
// (resetting text_body, snippet, body_fetched, raw_blob_sha256, archived_text
// while keeping headers/flags/folders/dates/threading intact), preserves
// naturally aged-out (evicted-blob), User-opened, and other-account mail, and
// purges embedding_item_refs, pending embedding_dirty_items, and unreferenced
// embedding_chunks/vec0 rows regardless of whether embeddings are enabled —
// while preserving shared chunks referenced by another Gmail All Mail copy.
func TestSearchArchiveSelectivePurgeAndSharedEmbeddings(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name              string
		embeddingsEnabled bool
	}{
		{name: "embeddings_disabled", embeddingsEnabled: false},
		{name: "embeddings_enabled", embeddingsEnabled: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := t.Context()
			env := newSearchArchiveTestEnv(t, 1)
			env.svc.searchArchivePurgeBatchSize = 1 // force multi-batch purge
			env.start(t)

			acctA := env.f.account(env.f.ws)
			acctB := env.f.account(env.f.ws)
			inboxA := env.f.folder(env.f.ws, acctA, "INBOX", RoleInbox)
			allMailA := env.f.folder(env.f.ws, acctA, "[Gmail]/All Mail", RoleArchive)
			inboxB := env.f.folder(env.f.ws, acctB, "INBOX", RoleInbox)

			// Enable search_all_mail on acctA (generation 0 -> 1) and seed daily budget counters.
			updated, err := env.svc.UpdateAccount(ctx, env.f.ws, env.userID, acctA, UpdateAccountParams{
				SearchAllMail: boolPtr(true),
			})
			if err != nil {
				t.Fatalf("UpdateAccount(ON): %v", err)
			}
			if !updated.SearchAllMail || updated.SearchArchive == nil || updated.SearchArchive.Status != SearchArchiveStatusRunning {
				t.Fatalf("unexpected account after ON: %+v", updated)
			}
			env.f.exec(`UPDATE mail_search_archive_state
				SET daily_bytes_used = 123456, daily_budget_day = '2026-12-10', indexed_count = 3, total_count = 10
				WHERE workspace_id = ? AND mail_account_id = ?`, env.f.ws, acctA)

			// Create an active embeddings index and set runtime enabled flag per case.
			idx, _, err := env.emb.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
				Model:           "purge-test-model",
				Dimensions:      8,
				SimilarityFloor: 0.30,
			})
			if err != nil {
				t.Fatalf("EnsureBuildingIndex: %v", err)
			}
			if _, err := env.emb.PromoteIndex(ctx, idx.ID); err != nil {
				t.Fatalf("PromoteIndex: %v", err)
			}
			if err := env.emb.SetEnabled(ctx, tc.embeddingsEnabled); err != nil {
				t.Fatalf("SetEnabled(%v): %v", tc.embeddingsEnabled, err)
			}

			// 1. Archived-only unique message on acctA (MUST be purged).
			msgArchivedUnique := id.MustNew(id.PrefixMessage)
			env.seedMessage(t, env.f.ws, acctA, allMailA, msgArchivedUnique,
				"Archived Unique Subject", "Unique vintage archive body cobaltpurgeunique", "Unique vintage snippet",
				"archive-digest-unique", 1, 1, 1, 1, "thr_unique", "2024-03-01T10:00:00.000000Z")
			hashUnique := env.seedEmbeddingForMessage(t, idx.ID, env.f.ws, msgArchivedUnique,
				"Archived Unique Subject\n\nUnique vintage archive body cobaltpurgeunique", true)

			// 2. Archived Gmail All Mail copy on acctA sharing content hash with cached Inbox copy (row cleared, shared chunks preserved!).
			msgArchivedShared := id.MustNew(id.PrefixMessage)
			env.seedMessage(t, env.f.ws, acctA, allMailA, msgArchivedShared,
				"Shared Gmail Subject", "Shared Gmail All Mail body amberSharedToken", "Shared Gmail snippet",
				"archive-digest-shared", 1, 1, 0, 1, "thr_shared", "2024-04-01T10:00:00.000000Z")
			hashShared := env.seedEmbeddingForMessage(t, idx.ID, env.f.ws, msgArchivedShared,
				"Shared Gmail Subject\n\nShared Gmail All Mail body amberSharedToken", true)

			// 3. Cached Inbox copy on acctA sharing hashShared (MUST stay intact!).
			rawCached := []byte("From: a@example.test\r\nSubject: Shared Gmail Subject\r\n\r\nShared Gmail All Mail body amberSharedToken\r\n")
			metaCached, err := env.bs.Put(env.f.ws, rawCached)
			if err != nil {
				t.Fatalf("bs.Put: %v", err)
			}
			msgCachedShared := id.MustNew(id.PrefixMessage)
			env.seedMessage(t, env.f.ws, acctA, inboxA, msgCachedShared,
				"Shared Gmail Subject", "Shared Gmail All Mail body amberSharedToken", "Shared Gmail snippet",
				metaCached.SHA256, 1, 0, 1, 0, "thr_shared", "2026-12-01T10:00:00.000000Z")
			env.seedEmbeddingForMessage(t, idx.ID, env.f.ws, msgCachedShared,
				"Shared Gmail Subject\n\nShared Gmail All Mail body amberSharedToken", false)

			// 4. Naturally aged-out / evicted-blob message on acctA (archived_text = 0, NO blob on disk — MUST stay intact!).
			msgAgedOut := id.MustNew(id.PrefixMessage)
			env.seedMessage(t, env.f.ws, acctA, inboxA, msgAgedOut,
				"Aged Out Subject", "Naturally aged out body saffronAgedOutToken", "Naturally aged snippet",
				"evicted-blob-sha", 1, 0, 1, 0, "thr_aged", "2025-01-01T10:00:00.000000Z")
			hashAgedOut := env.seedEmbeddingForMessage(t, idx.ID, env.f.ws, msgAgedOut,
				"Aged Out Subject\n\nNaturally aged out body saffronAgedOutToken", false)

			// 4b. Evicted HTML-only aged-out message (body_fetched = 1, has_html = 1,
			// blank text_body, existing snippet, no blob on disk) backfilled via
			// StoreArchivedMailMessageText MUST be marked archived_text = 2 so
			// opt-out purge clears ONLY its archive-fetched text_body and
			// embeddings while preserving original snippet, raw_blob_sha256,
			// body_fetched = 1, and headers intact!
			msgEvictedHTML := id.MustNew(id.PrefixMessage)
			env.seedMessage(t, env.f.ws, acctA, inboxA, msgEvictedHTML,
				"Evicted HTML Subject", "", "Original HTML preview",
				"evicted-html-sha", 1, 0, 1, 0, "thr_html_aged", "2025-02-01T10:00:00.000000Z")
			env.f.exec(`UPDATE mail_messages SET has_html = 1 WHERE id = ?`, msgEvictedHTML)
			evictedN, err := env.f.store.WriteQueries().StoreArchivedMailMessageText(ctx, sqlcgen.StoreArchivedMailMessageTextParams{
				TextBody:           "Backfilled HTML text jasperEvictedHTMLToken",
				Snippet:            "Replacement snippet that must not overwrite",
				RawBlobSha256:      "archive-digest-ignored",
				UpdatedAt:          db.FormatTime(env.clk.Now()),
				WorkspaceID:        env.f.ws,
				MailAccountID:      acctA,
				ID:                 msgEvictedHTML,
				ExpectedGeneration: 1,
			})
			if err != nil || evictedN != 1 {
				t.Fatalf("StoreArchivedMailMessageText(evicted HTML) = (%d, %v), want (1, nil)", evictedN, err)
			}
			beforeEvictedRow, err := env.f.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
				WorkspaceID: env.f.ws, ID: msgEvictedHTML,
			})
			if err != nil || beforeEvictedRow.ArchivedText != 2 {
				t.Fatalf("before purge msgEvictedHTML = (%+v, %v), want archived_text = 2", beforeEvictedRow, err)
			}
			hashEvictedHTML := env.seedEmbeddingForMessage(t, idx.ID, env.f.ws, msgEvictedHTML,
				"Evicted HTML Subject\n\nBackfilled HTML text jasperEvictedHTMLToken", true)

			// 5. Previously archived message that the User opened (blob exists on disk -> EnsureMessageBody clears archived_text = 0 -> MUST stay intact!).
			rawOpened := []byte("From: a@example.test\r\nSubject: User Opened Subject\r\n\r\nUser opened body emeraldOpenedToken\r\n")
			metaOpened, err := env.bs.Put(env.f.ws, rawOpened)
			if err != nil {
				t.Fatalf("bs.Put(opened): %v", err)
			}
			msgUserOpened := id.MustNew(id.PrefixMessage)
			env.seedMessage(t, env.f.ws, acctA, allMailA, msgUserOpened,
				"User Opened Subject", "User opened body emeraldOpenedToken", "User opened snippet",
				metaOpened.SHA256, 1, 1, 1, 0, "thr_opened", "2024-06-01T10:00:00.000000Z")
			upgradedRow, err := env.svc.EnsureMessageBody(ctx, env.f.ws, msgUserOpened)
			if err != nil {
				t.Fatalf("EnsureMessageBody(msgUserOpened): %v", err)
			}
			if upgradedRow.ArchivedText != 0 {
				t.Fatalf("EnsureMessageBody did not clear archived_text: got %d", upgradedRow.ArchivedText)
			}

			// 6. Another account's archived_text = 1 message (MUST stay intact!).
			msgOtherAcct := id.MustNew(id.PrefixMessage)
			env.seedMessage(t, env.f.ws, acctB, inboxB, msgOtherAcct,
				"Other Account Archived", "Other account body crimsonOtherAcctToken", "Other snippet",
				"archive-digest-other", 1, 1, 0, 0, "thr_other", "2024-02-01T10:00:00.000000Z")

			// Turn search_all_mail OFF on acctA.
			afterOff, err := env.svc.UpdateAccount(ctx, env.f.ws, env.userID, acctA, UpdateAccountParams{
				SearchAllMail: boolPtr(false),
			})
			if err != nil {
				t.Fatalf("UpdateAccount(OFF): %v", err)
			}
			if afterOff.SearchAllMail {
				t.Fatal("expected search_all_mail = false after OFF")
			}
			if afterOff.SearchArchive == nil || afterOff.SearchArchive.Status != SearchArchiveStatusPurging {
				t.Fatalf("expected search_archive.status = purging immediately after OFF, got %+v", afterOff.SearchArchive)
			}

			completed := env.waitPurgeSucceeded(t)

			// Verify Admin content privacy on job progress_json: opaque IDs & counts only.
			rawProgress := string(completed.Progress)
			for _, forbidden := range []string{
				"Archived Unique Subject", "cobaltpurgeunique", "amberSharedToken",
				"correspondent@example.test", "2024-03-01",
			} {
				if strings.Contains(rawProgress, forbidden) {
					t.Fatalf("purge progress_json leaked %q: %s", forbidden, rawProgress)
				}
			}
			var prog searchArchivePurgeProgress
			if err := json.Unmarshal(completed.Progress, &prog); err != nil {
				t.Fatalf("unmarshal progress: %v", err)
			}
			if !prog.Done || prog.AccountID != acctA || prog.Purged != 3 || prog.Batches != 3 {
				t.Fatalf("unexpected purge progress: %+v", prog)
			}

			// Verify purged rows cleared body/snippet/body_fetched/raw_blob_sha256/archived_text
			// while keeping headers, flags, folders, dates, and threading intact.
			for _, tcMsg := range []struct {
				id       string
				subject  string
				folderID string
				threadID string
				recv     string
				isRead   int64
				isFlag   int64
			}{
				{msgArchivedUnique, "Archived Unique Subject", allMailA, "thr_unique", "2024-03-01T10:00:00.000000Z", 1, 1},
				{msgArchivedShared, "Shared Gmail Subject", allMailA, "thr_shared", "2024-04-01T10:00:00.000000Z", 0, 1},
			} {
				row, err := env.f.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
					WorkspaceID: env.f.ws, ID: tcMsg.id,
				})
				if err != nil {
					t.Fatalf("GetMailMessage(%s): %v", tcMsg.id, err)
				}
				if row.TextBody != "" || row.Snippet != "" || row.BodyFetched != 0 || row.RawBlobSha256 != "" || row.ArchivedText != 0 {
					t.Fatalf("purged row %s not fully reset: text=%q snippet=%q fetched=%d sha=%q archived=%d",
						tcMsg.id, row.TextBody, row.Snippet, row.BodyFetched, row.RawBlobSha256, row.ArchivedText)
				}
				if row.Subject != tcMsg.subject || row.FolderID != tcMsg.folderID || row.ThreadID != tcMsg.threadID ||
					row.ReceivedAt != tcMsg.recv || row.IsRead != tcMsg.isRead || row.IsFlagged != tcMsg.isFlag ||
					row.FromAddress != "correspondent@example.test" {
					t.Fatalf("purged row %s lost header/flag/thread metadata: %+v", tcMsg.id, row)
				}
			}

			// Verify FTS5 no longer matches purged unique body or cleared archived
			// evicted HTML body, still matches their subjects, and still matches
			// naturally aged-out / cached / opened / other-account bodies.
			if res, err := env.svc.Search(ctx, env.f.ws, SearchParams{Query: "cobaltpurgeunique"}); err != nil || len(res.Items) != 0 {
				t.Fatalf("Search(purged unique body) = (%d hits, %v), want 0", len(res.Items), err)
			}
			if res, err := env.svc.Search(ctx, env.f.ws, SearchParams{Query: "jasperEvictedHTMLToken"}); err != nil || len(res.Items) != 0 {
				t.Fatalf("Search(purged evicted HTML body) = (%d hits, %v), want 0", len(res.Items), err)
			}
			if res, err := env.svc.Search(ctx, env.f.ws, SearchParams{Query: "Archived Unique Subject"}); err != nil || len(res.Items) != 1 || res.Items[0].ID != msgArchivedUnique {
				t.Fatalf("Search(purged unique subject) = (%+v, %v), want [%s]", res.Items, err, msgArchivedUnique)
			}
			if res, err := env.svc.Search(ctx, env.f.ws, SearchParams{Query: "Evicted HTML Subject"}); err != nil || len(res.Items) != 1 || res.Items[0].ID != msgEvictedHTML {
				t.Fatalf("Search(purged evicted HTML subject) = (%+v, %v), want [%s]", res.Items, err, msgEvictedHTML)
			}
			for _, want := range []struct {
				q  string
				id string
			}{
				{"saffronAgedOutToken", msgAgedOut},
				{"emeraldOpenedToken", msgUserOpened},
				{"crimsonOtherAcctToken", msgOtherAcct},
				{"amberSharedToken", msgCachedShared},
			} {
				res, err := env.svc.Search(ctx, env.f.ws, SearchParams{Query: want.q})
				if err != nil || len(res.Items) != 1 || res.Items[0].ID != want.id {
					t.Fatalf("Search(%q) = (%+v, %v), want [%s]", want.q, res.Items, err, want.id)
				}
			}

			// Verify archive-fetched evicted HTML-only message (archived_text = 2)
			// cleared ONLY its archive-fetched text_body and embeddings while
			// preserving its original snippet, raw_blob_sha256, body_fetched = 1,
			// and headers intact!
			evictedHTMLRow, err := env.f.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
				WorkspaceID: env.f.ws, ID: msgEvictedHTML,
			})
			if err != nil {
				t.Fatalf("GetMailMessage(msgEvictedHTML): %v", err)
			}
			if evictedHTMLRow.ArchivedText != 0 || evictedHTMLRow.BodyFetched != 1 ||
				evictedHTMLRow.Snippet != "Original HTML preview" ||
				evictedHTMLRow.RawBlobSha256 != "evicted-html-sha" ||
				evictedHTMLRow.TextBody != "" ||
				evictedHTMLRow.Subject != "Evicted HTML Subject" ||
				evictedHTMLRow.FromAddress != "correspondent@example.test" {
				t.Fatalf("evicted HTML-only message after purge unexpected: %+v", evictedHTMLRow)
			}
			if _, found, err := env.emb.GetItemRef(ctx, idx.ID, env.f.ws, embeddings.ItemKindMail, msgEvictedHTML); err != nil || found {
				t.Fatalf("msgEvictedHTML embedding ref survived purge: found=%v err=%v", found, err)
			}
			if hasEvictedChunks, err := env.emb.HasContentChunks(ctx, idx.ID, env.f.ws, hashEvictedHTML); err != nil || hasEvictedChunks {
				t.Fatalf("msgEvictedHTML chunks survived purge: has=%v err=%v", hasEvictedChunks, err)
			}

			// Verify embedding cleanup:
			// - msgArchivedUnique: ref gone, dirty row gone, chunks & vec0 gone!
			if _, found, err := env.emb.GetItemRef(ctx, idx.ID, env.f.ws, embeddings.ItemKindMail, msgArchivedUnique); err != nil || found {
				t.Fatalf("msgArchivedUnique embedding ref still exists: found=%v err=%v", found, err)
			}
			var dirtyCount int
			if err := env.f.store.Reader().QueryRowContext(ctx,
				`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = 'mail' AND item_id IN (?, ?, ?)`,
				env.f.ws, msgArchivedUnique, msgArchivedShared, msgEvictedHTML,
			).Scan(&dirtyCount); err != nil {
				t.Fatal(err)
			}
			if dirtyCount != 0 {
				t.Fatalf("dirty rows left after purge = %d, want 0", dirtyCount)
			}
			if hasUniqueChunks, err := env.emb.HasContentChunks(ctx, idx.ID, env.f.ws, hashUnique); err != nil || hasUniqueChunks {
				t.Fatalf("unreferenced unique chunks survived purge: has=%v err=%v", hasUniqueChunks, err)
			}
			// Check vec0 row count: only hashShared + hashAgedOut (2 rows) must remain.
			var vecRows int
			if err := env.f.store.Reader().QueryRowContext(ctx,
				`SELECT COUNT(*) FROM `+idx.VecTableName+` WHERE workspace_id = ?`, env.f.ws,
			).Scan(&vecRows); err != nil {
				t.Fatal(err)
			}
			if vecRows != 2 {
				t.Fatalf("vec0 rows = %d, want 2 (shared Gmail copy + aged-out message)", vecRows)
			}
			// - msgArchivedShared ref gone, but msgCachedShared ref & shared chunks preserved!
			if _, found, err := env.emb.GetItemRef(ctx, idx.ID, env.f.ws, embeddings.ItemKindMail, msgArchivedShared); err != nil || found {
				t.Fatalf("msgArchivedShared ref survived purge: found=%v err=%v", found, err)
			}
			if _, found, err := env.emb.GetItemRef(ctx, idx.ID, env.f.ws, embeddings.ItemKindMail, msgCachedShared); err != nil || !found {
				t.Fatalf("msgCachedShared ref lost during purge: found=%v err=%v", found, err)
			}
			if hasSharedChunks, err := env.emb.HasContentChunks(ctx, idx.ID, env.f.ws, hashShared); err != nil || !hasSharedChunks {
				t.Fatalf("shared Gmail All Mail chunks lost during purge: has=%v err=%v", hasSharedChunks, err)
			}
			// - msgAgedOut ref & chunks preserved!
			if _, found, err := env.emb.GetItemRef(ctx, idx.ID, env.f.ws, embeddings.ItemKindMail, msgAgedOut); err != nil || !found {
				t.Fatalf("msgAgedOut ref lost during purge: found=%v err=%v", found, err)
			}
			if hasAgedChunks, err := env.emb.HasContentChunks(ctx, idx.ID, env.f.ws, hashAgedOut); err != nil || !hasAgedChunks {
				t.Fatalf("msgAgedOut chunks lost during purge: has=%v err=%v", hasAgedChunks, err)
			}

			// Verify final account resource & preserved daily byte budget.
			finalAcct, err := env.svc.GetAccount(ctx, env.f.ws, acctA)
			if err != nil {
				t.Fatalf("GetAccount final: %v", err)
			}
			if finalAcct.SearchAllMail || finalAcct.SearchArchive == nil ||
				finalAcct.SearchArchive.Status != SearchArchiveStatusIdle ||
				finalAcct.SearchArchive.IndexedCount != 0 || finalAcct.SearchArchive.TotalCount != 0 {
				t.Fatalf("unexpected final account archive state: %+v", finalAcct)
			}
			finalState, err := env.f.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
				WorkspaceID: env.f.ws, MailAccountID: acctA,
			})
			if err != nil {
				t.Fatalf("GetMailSearchArchiveState final: %v", err)
			}
			if finalState.DailyBytesUsed != 123456 || finalState.DailyBudgetDay != "2026-12-10" || finalState.PendingRebackfill != 0 {
				t.Fatalf("daily budget or pending_rebackfill unexpected after purge: %+v", finalState)
			}
		})
	}
}

// TestSearchArchiveToggleCancelAndQuickOnOffOnRace proves:
//   - turning search_all_mail off cancels active in-memory and queued/running
//     backfill jobs for that account (while keeping an Instance-wide backfill
//     alive when another account still has search_all_mail enabled),
//   - monotonic search_all_mail_generation rejects stale in-flight archived
//     text writes and progress updates across OFF and ON -> OFF -> ON, and
//   - a quick ON -> OFF -> ON sequence while purge is mid-flight waits for the
//     prior purge to finish before starting a new backfill.
func TestSearchArchiveToggleCancelAndQuickOnOffOnRace(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	env := newSearchArchiveTestEnv(t, 1)
	env.svc.searchArchivePurgeBatchSize = 1

	var backfillEnqueues atomic.Int32
	backfillStarted := make(chan string, 8)
	env.svc.onEnqueueSearchArchiveBackfill = func(_ context.Context, _ *sqlcgen.Queries, _, accountID string) error {
		backfillEnqueues.Add(1)
		backfillStarted <- accountID
		return nil
	}

	// Deterministic gate to hold the purge job right after batch 1 completes.
	batch1Done := make(chan struct{}, 1)
	releaseBatch2 := make(chan struct{})
	var releaseOnce sync.Once
	releasePurge := func() {
		releaseOnce.Do(func() { close(releaseBatch2) })
	}
	t.Cleanup(releasePurge)
	var sliceCount atomic.Int32
	env.svc.onSearchArchivePurgeSlice = func(p searchArchivePurgeProgress) {
		if sliceCount.Add(1) == 1 && !p.Done {
			batch1Done <- struct{}{}
			<-releaseBatch2
		}
	}

	env.start(t)

	acctA := env.f.account(env.f.ws)
	acctB := env.f.account(env.f.ws)
	inboxA := env.f.folder(env.f.ws, acctA, "INBOX", RoleInbox)

	// Enable ON on acctA (gen = 1) and acctB (gen = 1).
	if _, err := env.svc.UpdateAccount(ctx, env.f.ws, env.userID, acctA, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
		t.Fatalf("ON acctA: %v", err)
	}
	if got := <-backfillStarted; got != acctA {
		t.Fatalf("backfillStarted = %q, want %q", got, acctA)
	}
	if _, err := env.svc.UpdateAccount(ctx, env.f.ws, env.userID, acctB, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
		t.Fatalf("ON acctB: %v", err)
	}
	if got := <-backfillStarted; got != acctB {
		t.Fatalf("backfillStarted = %q, want %q", got, acctB)
	}

	// Seed daily byte budget on acctA and two archived_text = 1 messages (so purge takes 2 batches)
	// plus one unfetched message to test generation-counter stale-write rejection.
	env.f.exec(`UPDATE mail_search_archive_state SET daily_bytes_used = 7777, daily_budget_day = '2026-12-10' WHERE mail_account_id = ?`, acctA)
	msg1 := id.MustNew(id.PrefixMessage)
	msg2 := id.MustNew(id.PrefixMessage)
	msgUnfetched := id.MustNew(id.PrefixMessage)
	env.seedMessage(t, env.f.ws, acctA, inboxA, msg1, "Old 1", "Body 1", "Snip 1", "arch-1", 1, 1, 0, 0, "thr1", "2024-01-01T00:00:00.000000Z")
	env.seedMessage(t, env.f.ws, acctA, inboxA, msg2, "Old 2", "Body 2", "Snip 2", "arch-2", 1, 1, 0, 0, "thr2", "2024-01-02T00:00:00.000000Z")
	env.seedMessage(t, env.f.ws, acctA, inboxA, msgUnfetched, "Unfetched", "", "", "", 0, 0, 0, 0, "thr3", "2024-01-03T00:00:00.000000Z")

	// Register a tracked in-memory backfill slice for acctA AND enqueue both a
	// per-account backfill job for acctA and an Instance-wide backfill job.
	opCtxA, stopOpA := env.svc.trackSearchArchiveOp(ctx, acctA)
	defer stopOpA()
	opCtxB, stopOpB := env.svc.trackSearchArchiveOp(ctx, acctB)
	defer stopOpB()

	perAcctJob, err := env.mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: env.f.ws,
		Pool:        jobs.PoolMaintenance,
		Kind:        KindSearchArchiveBackfill,
		DedupeKey:   searchArchiveBackfillAccountDedupeKey(acctA),
		RunAt:       env.clk.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatalf("Enqueue per-acct backfill: %v", err)
	}
	instJob, err := env.mgr.Enqueue(ctx, jobs.EnqueueInput{
		Pool:      jobs.PoolMaintenance,
		Kind:      KindSearchArchiveBackfill,
		DedupeKey: KindSearchArchiveBackfill,
		RunAt:     env.clk.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatalf("Enqueue instance backfill: %v", err)
	}

	// Turn OFF acctA (gen 1 -> 2):
	// - opCtxA MUST be cancelled immediately; opCtxB MUST remain active
	// - perAcctJob MUST be cancelled; instJob MUST remain queued because acctB is still ON!
	if _, err := env.svc.UpdateAccount(ctx, env.f.ws, env.userID, acctA, UpdateAccountParams{SearchAllMail: boolPtr(false)}); err != nil {
		t.Fatalf("OFF acctA: %v", err)
	}
	if opCtxA.Err() == nil {
		t.Fatal("expected in-memory backfill opCtxA to be cancelled on OFF")
	}
	if opCtxB.Err() != nil {
		t.Fatalf("unexpected cancellation of other account opCtxB: %v", opCtxB.Err())
	}
	if j, err := env.mgr.GetJob(ctx, perAcctJob.ID); err != nil || j.Status != jobs.StatusCancelled {
		t.Fatalf("per-account backfill job status = (%s, %v), want cancelled", j.Status, err)
	}
	if j, err := env.mgr.GetJob(ctx, instJob.ID); err != nil || j.Status != jobs.StatusQueued {
		t.Fatalf("instance-wide backfill job should stay queued while acctB is ON, got (%s, %v)", j.Status, err)
	}

	// Wait until purge batch 1 has committed and purge is paused mid-flight.
	select {
	case <-batch1Done:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for purge batch 1: %v", ctx.Err())
	}

	// Stale in-flight write from gen 1 while OFF (gen 2) MUST affect 0 rows!
	staleN, err := env.f.store.WriteQueries().StoreArchivedMailMessageText(ctx, sqlcgen.StoreArchivedMailMessageTextParams{
		TextBody:           "stale text from gen 1",
		Snippet:            "stale snippet",
		RawBlobSha256:      "stale-sha",
		UpdatedAt:          db.FormatTime(env.clk.Now()),
		WorkspaceID:        env.f.ws,
		MailAccountID:      acctA,
		ID:                 msgUnfetched,
		ExpectedGeneration: 1,
	})
	if err != nil {
		t.Fatalf("StoreArchivedMailMessageText stale(OFF): %v", err)
	}
	if staleN != 0 {
		t.Fatalf("stale write during OFF updated %d rows, want 0", staleN)
	}
	staleProgN, err := env.f.store.WriteQueries().UpdateMailSearchArchiveProgress(ctx, sqlcgen.UpdateMailSearchArchiveProgressParams{
		Status:             SearchArchiveStatusRunning,
		IndexedCount:       99,
		TotalCount:         100,
		CursorReceivedAt:   "2024-01-01T00:00:00.000000Z",
		CursorMessageID:    msg1,
		DailyBytesUsed:     0,
		DailyBudgetDay:     "2026-12-10",
		UpdatedAt:          db.FormatTime(env.clk.Now()),
		WorkspaceID:        env.f.ws,
		MailAccountID:      acctA,
		ExpectedGeneration: 1,
	})
	if err != nil {
		t.Fatalf("UpdateMailSearchArchiveProgress stale: %v", err)
	}
	if staleProgN != 0 {
		t.Fatalf("stale progress update updated %d rows, want 0", staleProgN)
	}

	// Quick ON while purge is STILL running (gen 2 -> 3):
	// MUST NOT enqueue a new backfill yet; status stays 'purging' with pending_rebackfill = 1!
	beforeReOnCount := backfillEnqueues.Load()
	reOn, err := env.svc.UpdateAccount(ctx, env.f.ws, env.userID, acctA, UpdateAccountParams{SearchAllMail: boolPtr(true)})
	if err != nil {
		t.Fatalf("quick ON while purging: %v", err)
	}
	if !reOn.SearchAllMail || reOn.SearchArchive == nil || reOn.SearchArchive.Status != SearchArchiveStatusPurging {
		t.Fatalf("expected search_all_mail=true and status=purging while purge active, got %+v", reOn)
	}
	if backfillEnqueues.Load() != beforeReOnCount {
		t.Fatalf("backfill enqueued prematurely before prior purge finished! before=%d after=%d", beforeReOnCount, backfillEnqueues.Load())
	}

	// Even now that search_all_mail is back ON (gen = 3), a stale write carrying
	// gen = 1 MUST STILL affect 0 rows!
	staleAfterReOn, err := env.f.store.WriteQueries().StoreArchivedMailMessageText(ctx, sqlcgen.StoreArchivedMailMessageTextParams{
		TextBody:           "stale gen 1 after re-on",
		Snippet:            "stale",
		RawBlobSha256:      "stale-sha-2",
		UpdatedAt:          db.FormatTime(env.clk.Now()),
		WorkspaceID:        env.f.ws,
		MailAccountID:      acctA,
		ID:                 msgUnfetched,
		ExpectedGeneration: 1,
	})
	if err != nil || staleAfterReOn != 0 {
		t.Fatalf("stale gen 1 write after ON->OFF->ON = (%d, %v), want (0, nil)", staleAfterReOn, err)
	}

	// Release batch 2 so the purge finishes -> must atomically flip status to
	// 'running', clear pending_rebackfill, and trigger the new backfill!
	releasePurge()
	env.waitPurgeSucceeded(t)

	select {
	case got := <-backfillStarted:
		if got != acctA {
			t.Fatalf("re-backfill started for %q, want %q", got, acctA)
		}
	case <-ctx.Done():
		t.Fatalf("timed out waiting for deferred re-backfill after purge: %v", ctx.Err())
	}

	finalAcct, err := env.svc.GetAccount(ctx, env.f.ws, acctA)
	if err != nil {
		t.Fatalf("GetAccount after re-backfill handoff: %v", err)
	}
	if !finalAcct.SearchAllMail || finalAcct.SearchArchive == nil || finalAcct.SearchArchive.Status != SearchArchiveStatusRunning {
		t.Fatalf("expected search_all_mail=true and status=running after purge completed, got %+v", finalAcct)
	}
	finalState, err := env.f.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
		WorkspaceID: env.f.ws, MailAccountID: acctA,
	})
	if err != nil {
		t.Fatal(err)
	}
	if finalState.PendingRebackfill != 0 || finalState.DailyBytesUsed != 7777 || finalState.DailyBudgetDay != "2026-12-10" {
		t.Fatalf("unexpected state after ON->OFF->ON handoff: %+v", finalState)
	}

	// Verify current generation (3) CAN write archived text cleanly.
	freshN, err := env.f.store.WriteQueries().StoreArchivedMailMessageText(ctx, sqlcgen.StoreArchivedMailMessageTextParams{
		TextBody:           "fresh gen 3 archived text",
		Snippet:            "fresh gen 3",
		RawBlobSha256:      "fresh-sha-3",
		UpdatedAt:          db.FormatTime(env.clk.Now()),
		WorkspaceID:        env.f.ws,
		MailAccountID:      acctA,
		ID:                 msgUnfetched,
		ExpectedGeneration: 3,
	})
	if err != nil || freshN != 1 {
		t.Fatalf("fresh gen 3 StoreArchivedMailMessageText = (%d, %v), want (1, nil)", freshN, err)
	}

	// Turning OFF both accounts cancels the Instance-wide backfill job!
	if _, err := env.svc.UpdateAccount(ctx, env.f.ws, env.userID, acctA, UpdateAccountParams{SearchAllMail: boolPtr(false)}); err != nil {
		t.Fatalf("OFF acctA (2): %v", err)
	}
	if _, err := env.svc.UpdateAccount(ctx, env.f.ws, env.userID, acctB, UpdateAccountParams{SearchAllMail: boolPtr(false)}); err != nil {
		t.Fatalf("OFF acctB: %v", err)
	}
	if j, err := env.mgr.GetJob(ctx, instJob.ID); err != nil || j.Status != jobs.StatusCancelled {
		t.Fatalf("instance-wide backfill job after last account turned OFF = (%s, %v), want cancelled", j.Status, err)
	}
}

// TestSearchArchivePurgeYieldsRenewsLeaseAndRecoversOnStart proves that on a
// single-worker maintenance pool:
//   - purge yields via jobs.Defer between slices without consuming attempts or
//     recording errors, letting maintenance.poll_mail_accounts run immediately,
//   - rc.RenewLease is called and propagates Admin cancellation cleanly, and
//   - Service.Start re-enqueues an interrupted 'purging' account on restart.
func TestSearchArchivePurgeYieldsRenewsLeaseAndRecoversOnStart(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	env := newSearchArchiveTestEnv(t, 1)
	acct := env.f.account(env.f.ws)
	inbox := env.f.folder(env.f.ws, acct, "INBOX", RoleInbox)

	for i := 0; i < 3; i++ {
		msgID := id.MustNew(id.PrefixMessage)
		env.seedMessage(t, env.f.ws, acct, inbox, msgID, "Purge Slice", "Body", "Snip", "sha-slice", 1, 1, 0, 0, "thr", "2024-05-01T00:00:00.000000Z")
	}

	env.svc.searchArchivePurgeBatchSize = 1
	env.svc.searchArchivePurgeSliceBudget = 20 * time.Second
	env.svc.searchArchivePurgeDeferDelay = 10 * time.Second
	env.svc.onSearchArchivePurgeSlice = func(p searchArchivePurgeProgress) {
		if !p.Done {
			env.clk.Advance(20 * time.Second)
		}
	}

	pollRan := make(chan struct{}, 1)
	if err := env.mgr.Register(KindPollAccounts, jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
		select {
		case pollRan <- struct{}{}:
		default:
		}
		return nil
	}); err != nil {
		t.Fatalf("Register(KindPollAccounts): %v", err)
	}

	deferredCh := make(chan jobs.Job, 8)
	succeededCh := make(chan jobs.Job, 4)
	env.mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		if j.Kind != KindSearchArchivePurge {
			return
		}
		if j.Status == jobs.StatusQueued && j.RunAt.After(env.clk.Now()) {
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

	env.start(t)

	if _, err := env.svc.UpdateAccount(ctx, env.f.ws, env.userID, acct, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
		t.Fatalf("ON: %v", err)
	}
	if _, err := env.svc.UpdateAccount(ctx, env.f.ws, env.userID, acct, UpdateAccountParams{SearchAllMail: boolPtr(false)}); err != nil {
		t.Fatalf("OFF: %v", err)
	}

	// Slice 1 purges 1 message and defers without consuming an attempt or error.
	select {
	case ev := <-deferredCh:
		if ev.Attempts != 0 || ev.LastError != nil {
			t.Fatalf("deferred purge consumed attempt or error: %+v", ev)
		}
	case <-ctx.Done():
		t.Fatalf("timed out waiting for slice 1 defer: %v", ctx.Err())
	}

	// Mail polling MUST run immediately on the single maintenance worker.
	if _, err := env.mgr.Enqueue(ctx, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        KindPollAccounts,
		MaxAttempts: 1,
	}); err != nil {
		t.Fatalf("Enqueue(KindPollAccounts): %v", err)
	}
	select {
	case <-pollRan:
	case <-ctx.Done():
		t.Fatalf("mail polling starved while purge was deferred: %v", ctx.Err())
	}

	// Resume remaining slices deterministically until completion.
	for {
		if err := env.mgr.RunNowByKind(ctx, env.f.ws, KindSearchArchivePurge); err != nil {
			t.Fatalf("RunNowByKind: %v", err)
		}
		select {
		case <-succeededCh:
			goto done
		case <-deferredCh:
			continue
		case <-ctx.Done():
			t.Fatalf("timed out completing purge slices: %v", ctx.Err())
		}
	}

done:
	var remaining int
	if err := env.f.store.Reader().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM mail_messages WHERE mail_account_id = ? AND archived_text = 1`, acct,
	).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 0 {
		t.Fatalf("remaining archived_text = 1 rows = %d, want 0", remaining)
	}

	// Verify RenewLease is invoked and propagates Admin cancellation cleanly,
	// leaving status = 'purging', and enqueuePendingSearchArchivePurges recovers it.
	msgCancel := id.MustNew(id.PrefixMessage)
	env.seedMessage(t, env.f.ws, acct, inbox, msgCancel, "Recover", "Body", "Snip", "sha-rec", 1, 1, 0, 0, "thr-rec", "2024-06-01T00:00:00.000000Z")
	env.f.exec(`UPDATE mail_search_archive_state SET status = 'purging' WHERE workspace_id = ? AND mail_account_id = ?`, env.f.ws, acct)
	payload, _ := json.Marshal(searchArchivePurgePayload{AccountID: acct})
	var renewCalls atomic.Int32
	cancelErr := env.svc.runSearchArchivePurgeJob(ctx, jobs.RunContext{
		Job: jobs.Job{WorkspaceID: env.f.ws, Payload: payload},
		RenewLease: func(context.Context) error {
			renewCalls.Add(1)
			return jobs.ErrJobCancelled
		},
	})
	if !errors.Is(cancelErr, jobs.ErrJobCancelled) {
		t.Fatalf("runSearchArchivePurgeJob on cancelled RenewLease = %v, want ErrJobCancelled", cancelErr)
	}
	if renewCalls.Load() != 1 {
		t.Fatalf("RenewLease calls = %d, want 1", renewCalls.Load())
	}

	// Verify onSearchArchivePurgeFailedTx respects Admin cancel (no re-enqueue)
	// and schedules a delayed retry on non-cancelled terminal failure so an
	// account never gets stuck indefinitely in 'purging'.
	failedJobSample := jobs.Job{WorkspaceID: env.f.ws, Kind: KindSearchArchivePurge, Payload: payload}
	if err := env.f.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return env.svc.onSearchArchivePurgeFailedTx(ctx, q, failedJobSample, jobs.ErrJobCancelled)
	}); err != nil {
		t.Fatalf("onSearchArchivePurgeFailedTx(cancel): %v", err)
	}
	var queuedAfterCancel int
	if err := env.f.store.Reader().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'queued'`,
		env.f.ws, KindSearchArchivePurge,
	).Scan(&queuedAfterCancel); err != nil {
		t.Fatal(err)
	}
	if queuedAfterCancel != 0 {
		t.Fatalf("Admin cancel unexpectedly re-enqueued %d purge jobs", queuedAfterCancel)
	}

	if err := env.f.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return env.svc.onSearchArchivePurgeFailedTx(ctx, q, failedJobSample, errors.New("transient failure"))
	}); err != nil {
		t.Fatalf("onSearchArchivePurgeFailedTx(transient): %v", err)
	}
	var queuedAfterFail int
	if err := env.f.store.Reader().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'queued'`,
		env.f.ws, KindSearchArchivePurge,
	).Scan(&queuedAfterFail); err != nil {
		t.Fatal(err)
	}
	if queuedAfterFail != 1 {
		t.Fatalf("non-cancelled purge failure queued %d delayed retry jobs, want 1", queuedAfterFail)
	}
	// Cancel that delayed retry so we can also test startup recovery cleanly.
	env.f.exec(`UPDATE jobs SET status = 'cancelled' WHERE workspace_id = ? AND kind = ? AND status = 'queued'`, env.f.ws, KindSearchArchivePurge)

	// Startup recovery re-enqueues and finishes the interrupted purge.
	env.svc.mu.Lock()
	env.svc.onSearchArchivePurgeSlice = nil
	env.svc.mu.Unlock()
	if err := env.svc.enqueuePendingSearchArchivePurges(ctx); err != nil {
		t.Fatalf("enqueuePendingSearchArchivePurges: %v", err)
	}
	select {
	case <-succeededCh:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for recovered purge: %v", ctx.Err())
	}
	st, err := env.f.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
		WorkspaceID: env.f.ws, MailAccountID: acct,
	})
	if err != nil {
		t.Fatal(err)
	}
	if st.Status != SearchArchiveStatusIdle {
		t.Fatalf("status after startup purge recovery = %q, want idle", st.Status)
	}
}

// TestSearchArchiveSetMailMessageBodyClearsArchivedText verifies that
// SetMailMessageBody (used by EnsureMessageBody and prefetchWindowBodies) and
// body-bearing UpsertMailMessage clear archived_text = 0, while a headers-only
// UpsertMailMessage preserves archived_text = 1.
func TestSearchArchiveSetMailMessageBodyClearsArchivedText(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	f := newThreadFixture(t)
	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", RoleInbox)
	msgID := id.MustNew(id.PrefixMessage)
	now := "2026-12-10T12:00:00.000000Z"

	f.exec(`INSERT INTO mail_messages (
		id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		thread_id, message_id_header, subject, from_name, from_address,
		received_at, sort_at, text_body, snippet, raw_blob_sha256,
		body_fetched, archived_text, created_at, updated_at
	) VALUES (?, ?, ?, ?, 1, 42, 'thr_1', 'm42@example.test', 'Subj', 'A', 'a@example.test', ?, ?, 'Archived text', 'Archived', 'arch-sha', 1, 1, ?, ?)`,
		msgID, f.ws, acct, inbox, now, now, now, now)

	// 1. Headers-only UpsertMailMessage (body_fetched = 0) MUST preserve archived_text = 1.
	row, err := f.store.WriteQueries().UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
		ID: msgID, WorkspaceID: f.ws, MailAccountID: acct, FolderID: inbox,
		Uidvalidity: 1, Uid: 42, ThreadID: "thr_1", MessageIDHeader: "m42@example.test",
		ReferencesJson: "[]", Subject: "Subj", FromName: "A", FromAddress: "a@example.test",
		FromJson: "[]", ToJson: "[]", CcJson: "[]", BccJson: "[]", ReplyToJson: "[]",
		SentAt: now, ReceivedAt: now, SizeBytes: 100, FlagsJson: "[]",
		BodyStructureJson: "{}", AttachmentsJson: "[]",
		BodyFetched: 0, CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatalf("UpsertMailMessage(headers only): %v", err)
	}
	if row.ArchivedText != 1 {
		t.Fatalf("headers-only UpsertMailMessage cleared archived_text: got %d, want 1", row.ArchivedText)
	}

	// 2. SetMailMessageBody (real raw copy stored) MUST clear archived_text = 0.
	n, err := f.store.WriteQueries().SetMailMessageBody(ctx, sqlcgen.SetMailMessageBodyParams{
		Snippet: "Full body", TextBody: "Full body text", HasHtml: 0, HasAttachments: 0,
		AttachmentsJson: "[]", RawBlobSha256: "real-raw-sha", UpdatedAt: now,
		WorkspaceID: f.ws, ID: msgID, Uidvalidity: 1, Uid: 42,
	})
	if err != nil || n != 1 {
		t.Fatalf("SetMailMessageBody = (%d, %v), want (1, nil)", n, err)
	}
	afterSet, err := f.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: f.ws, ID: msgID})
	if err != nil {
		t.Fatal(err)
	}
	if afterSet.ArchivedText != 0 {
		t.Fatalf("SetMailMessageBody left archived_text = %d, want 0", afterSet.ArchivedText)
	}

	// 3. Body-bearing UpsertMailMessage (body_fetched = 1) MUST also clear archived_text = 0.
	f.exec(`UPDATE mail_messages SET archived_text = 1 WHERE id = ?`, msgID)
	afterUpsertBody, err := f.store.WriteQueries().UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
		ID: msgID, WorkspaceID: f.ws, MailAccountID: acct, FolderID: inbox,
		Uidvalidity: 1, Uid: 42, ThreadID: "thr_1", MessageIDHeader: "m42@example.test",
		ReferencesJson: "[]", Subject: "Subj", FromName: "A", FromAddress: "a@example.test",
		FromJson: "[]", ToJson: "[]", CcJson: "[]", BccJson: "[]", ReplyToJson: "[]",
		SentAt: now, ReceivedAt: now, SizeBytes: 100, FlagsJson: "[]",
		BodyStructureJson: "{}", AttachmentsJson: "[]",
		Snippet: "Synced body", TextBody: "Synced full body", RawBlobSha256: "synced-raw-sha",
		BodyFetched: 1, CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatalf("UpsertMailMessage(with body): %v", err)
	}
	if afterUpsertBody.ArchivedText != 0 {
		t.Fatalf("body-bearing UpsertMailMessage left archived_text = %d, want 0", afterUpsertBody.ArchivedText)
	}
}

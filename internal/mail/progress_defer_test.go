package mail

import (
	"context"
	"errors"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func TestMailResumableJobsProgressAwareDefer(t *testing.T) {
	t.Parallel()

	t.Run("html_backfill_resets_attempts_after_completed_slice", func(t *testing.T) {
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

		for i := 1; i <= 2; i++ {
			msgID := id.MustNew(id.PrefixMessage)
			raw := buildRawHTMLOnlyEmail("News <news@example.test>", "alice@example.test", "HTML slice", msgID+"@example.test",
				`<p>Slice body `+msgID+`</p>`)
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
			) VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'HTML slice', 'News', 'news@example.test', ?, ?, '', '', 1, ?, 1, ?, ?)`,
				msgID, f.ws, acct, inbox, f.uid, "thr_"+msgID, msgID+"@example.test", recvStr, recvStr, meta.SHA256, recvStr, recvStr)
		}
		f.exec(`UPDATE mail_html_text_backfill_state SET status = 'pending', cursor_received_at = '', cursor_message_id = '' WHERE id = 1`)

		now := time.Date(2026, 12, 9, 15, 0, 0, 0, time.UTC)
		clk := clock.NewFake(now)
		mgr, err := jobs.NewManager(jobs.Options{
			Store:                  f.store,
			Clock:                  clk,
			MaintenanceConcurrency: 1,
		})
		if err != nil {
			t.Fatalf("jobs.NewManager: %v", err)
		}
		t.Cleanup(func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = mgr.Shutdown(shutdownCtx)
		})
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
		svc.htmlBackfillMaxBatchesPerSlice = 1
		svc.htmlBackfillDeferDelay = 10 * time.Second

		if err := svc.registerHTMLTextBackfillJobs(mgr); err != nil {
			t.Fatalf("registerHTMLTextBackfillJobs: %v", err)
		}

		// Enqueue before Start and seed prior failure attempts=2, last_error='prior transient'.
		j, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
			Pool:        jobs.PoolMaintenance,
			Kind:        KindHTMLTextBackfill,
			DedupeKey:   KindHTMLTextBackfill,
			MaxAttempts: 5,
		})
		if err != nil {
			t.Fatalf("Enqueue: %v", err)
		}
		f.exec(`UPDATE jobs SET attempts = 2, last_error = 'prior transient' WHERE id = ?`, j.ID)

		deferredCh := make(chan jobs.Job, 4)
		mgr.SetOnAdminJobUpdated(func(upd jobs.Job) {
			if upd.Kind == KindHTMLTextBackfill && upd.Status == jobs.StatusQueued && upd.RunAt.After(clk.Now()) {
				select {
				case deferredCh <- upd:
				default:
				}
			}
		})

		if err := mgr.Start(ctx); err != nil {
			t.Fatalf("mgr.Start: %v", err)
		}

		select {
		case upd := <-deferredCh:
			if upd.Attempts != 0 || upd.LastError != nil {
				t.Fatalf("html_backfill after completed slice = (attempts=%d last_error=%v), want (0, nil)", upd.Attempts, upd.LastError)
			}
			persisted, gerr := mgr.GetJob(ctx, j.ID)
			if gerr != nil {
				t.Fatalf("GetJob: %v", gerr)
			}
			if persisted.Attempts != 0 || persisted.LastError != nil {
				t.Fatalf("persisted html_backfill job = (attempts=%d last_error=%v), want (0, nil)", persisted.Attempts, persisted.LastError)
			}
		case <-ctx.Done():
			t.Fatal("timed out waiting for html_backfill slice defer")
		}
	})

	t.Run("search_archive_purge_resets_attempts_after_completed_slice", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		env := newSearchArchiveTestEnv(t, 1)
		acct := env.f.account(env.f.ws)
		inbox := env.f.folder(env.f.ws, acct, "INBOX", RoleInbox)

		for i := 0; i < 2; i++ {
			msgID := id.MustNew(id.PrefixMessage)
			env.seedMessage(t, env.f.ws, acct, inbox, msgID, "Purge Slice", "Body", "Snip", "sha-slice", 1, 1, 0, 0, "thr", "2024-05-01T00:00:00.000000Z")
		}

		env.svc.searchArchivePurgeBatchSize = 1
		env.svc.searchArchivePurgeMaxBatchesPerSlice = 1
		env.svc.searchArchivePurgeDeferDelay = 10 * time.Second

		// Enable then disable before mgr.Start so we can seed prior failure attempts on the queued purge job.
		if _, err := env.svc.UpdateAccount(ctx, env.f.ws, env.userID, acct, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
			t.Fatalf("ON: %v", err)
		}
		if _, err := env.svc.UpdateAccount(ctx, env.f.ws, env.userID, acct, UpdateAccountParams{SearchAllMail: boolPtr(false)}); err != nil {
			t.Fatalf("OFF: %v", err)
		}

		var purgeJobID string
		if err := env.f.store.Reader().QueryRowContext(ctx,
			`SELECT id FROM jobs WHERE kind = ? AND status = 'queued' LIMIT 1`,
			KindSearchArchivePurge,
		).Scan(&purgeJobID); err != nil {
			t.Fatalf("find purge job: %v", err)
		}
		env.f.exec(`UPDATE jobs SET attempts = 3, last_error = 'prior purge transient' WHERE id = ?`, purgeJobID)

		deferredCh := make(chan jobs.Job, 4)
		env.mgr.SetOnAdminJobUpdated(func(upd jobs.Job) {
			if upd.Kind == KindSearchArchivePurge && upd.Status == jobs.StatusQueued && upd.RunAt.After(env.clk.Now()) {
				select {
				case deferredCh <- upd:
				default:
				}
			}
		})

		env.start(t)

		select {
		case upd := <-deferredCh:
			if upd.Attempts != 0 || upd.LastError != nil {
				t.Fatalf("search_archive_purge after completed slice = (attempts=%d last_error=%v), want (0, nil)", upd.Attempts, upd.LastError)
			}
			persisted, gerr := env.mgr.GetJob(ctx, purgeJobID)
			if gerr != nil {
				t.Fatalf("GetJob: %v", gerr)
			}
			if persisted.Attempts != 0 || persisted.LastError != nil {
				t.Fatalf("persisted purge job = (attempts=%d last_error=%v), want (0, nil)", persisted.Attempts, persisted.LastError)
			}
		case <-ctx.Done():
			t.Fatal("timed out waiting for search_archive_purge slice defer")
		}
	})

	t.Run("search_archive_backfill_resets_attempts_on_progress_and_preserves_on_budget_pause", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		env := newArchiveBackfillTestEnv(t, 1, false)
		box, acct := env.createAndSyncAccount(env.wsID, env.userID, "pdefer@example.test", "pw")

		oldDate := env.now.AddDate(-1, 0, 0)
		for i := range 3 {
			if _, err := box.Deliver("INBOX", []byte(
				"From: s@example.test\r\nTo: pdefer@example.test\r\nSubject: Progress Defer\r\n"+
					"Message-ID: <pd-"+string(rune('a'+i))+"@example.test>\r\nContent-Type: text/plain\r\n\r\nArchived body text\r\n",
			), fakemail.WithInternalDate(oldDate.Add(-time.Duration(i)*time.Hour))); err != nil {
				t.Fatal(err)
			}
		}

		env.svc.mu.Lock()
		env.svc.searchArchiveBackfillBatchSize = 1
		env.svc.searchArchiveBackfillMaxBatchesPerSlice = 1
		env.svc.searchArchiveBackfillDeferDelay = 10 * time.Second
		env.svc.mu.Unlock()

		env.start()
		env.syncAccountNow(env.wsID, env.userID, acct.ID)

		if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
			t.Fatal(err)
		}

		// Wait for slice 1 (1/3 indexed) to defer cleanly on FakeClock (10s defer delay).
		deferred1 := env.waitDeferred(KindSearchArchiveBackfill)
		backfillJobID := deferred1.ID

		// 1. Seed prior failure attempts=3, last_error='imap transient' on the queued
		// backfill job, then advance FakeClock to run slice 2 (2/3 indexed) ->
		// DeferWithProgress must reset attempts to 0 and clear last_error.
		if _, err := env.store.Writer().ExecContext(ctx,
			`UPDATE jobs SET attempts = 3, last_error = 'imap transient' WHERE id = ?`,
			backfillJobID,
		); err != nil {
			t.Fatalf("seed attempts: %v", err)
		}
		env.clk.Advance(15 * time.Second)
		env.mgr.Wake()

		deferred2 := env.waitDeferred(KindSearchArchiveBackfill)
		if deferred2.Attempts != 0 || deferred2.LastError != nil {
			t.Fatalf("backfill after progress slice = (attempts=%d last_error=%v), want (0, nil)", deferred2.Attempts, deferred2.LastError)
		}
		persisted1, err := env.mgr.GetJob(ctx, backfillJobID)
		if err != nil {
			t.Fatalf("GetJob(1): %v", err)
		}
		if persisted1.Attempts != 0 || persisted1.LastError != nil {
			t.Fatalf("persisted backfill after progress slice = (attempts=%d last_error=%v), want (0, nil)", persisted1.Attempts, persisted1.LastError)
		}

		// 2. Mark the account as daily-budget-paused for today and seed attempts=2, last_error='prior error',
		// then wake the job -> wait-only budget pause until UTC midnight must PRESERVE attempts=2 and last_error!
		today := env.clk.Now().UTC().Format("2006-01-02")
		if _, err := env.store.Writer().ExecContext(ctx,
			`UPDATE mail_search_archive_state SET status = ?, daily_budget_day = ?, daily_bytes_used = 999999999 WHERE workspace_id = ? AND mail_account_id = ?`,
			SearchArchiveStatusPaused, today, env.wsID, acct.ID,
		); err != nil {
			t.Fatalf("pause account for budget test: %v", err)
		}
		if _, err := env.store.Writer().ExecContext(ctx,
			`UPDATE jobs SET attempts = 2, last_error = 'prior error' WHERE id = ?`,
			backfillJobID,
		); err != nil {
			t.Fatalf("seed budget-pause attempts: %v", err)
		}
		if err := env.mgr.RunNowByKind(ctx, "", KindSearchArchiveBackfill); err != nil {
			t.Fatalf("RunNowByKind: %v", err)
		}

		deferred3 := env.waitDeferred(KindSearchArchiveBackfill)
		if deferred3.Attempts != 2 || deferred3.LastError == nil || *deferred3.LastError != "prior error" {
			t.Fatalf("backfill after budget pause = (attempts=%d last_error=%v), want (2, 'prior error')", deferred3.Attempts, deferred3.LastError)
		}
		persisted2, err := env.mgr.GetJob(ctx, backfillJobID)
		if err != nil {
			t.Fatalf("GetJob(2): %v", err)
		}
		if persisted2.Attempts != 2 || persisted2.LastError == nil || *persisted2.LastError != "prior error" {
			t.Fatalf("persisted backfill after budget pause = (attempts=%d last_error=%v), want (2, 'prior error')", persisted2.Attempts, persisted2.LastError)
		}

		// Sanity check account state stayed paused with 2 indexed messages.
		st, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
			WorkspaceID: env.wsID, MailAccountID: acct.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if st.Status != SearchArchiveStatusPaused || st.IndexedCount != 2 {
			t.Fatalf("archive state = %+v, want paused 2/3", st)
		}
	})

	t.Run("search_archive_backfill_survives_more_than_5_non_consecutive_imap_errors_including_mid_slice", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		env := newArchiveBackfillTestEnv(t, 1, false)
		box, acct := env.createAndSyncAccount(env.wsID, env.userID, "flaky@example.test", "pw")

		oldDate := env.now.AddDate(-1, 0, 0)
		const totalMsgs = 4
		for i := range totalMsgs {
			if _, err := box.Deliver("INBOX", []byte(
				"From: s@example.test\r\nTo: flaky@example.test\r\nSubject: Flaky IMAP\r\n"+
					"Message-ID: <flaky-"+string(rune('a'+i))+"@example.test>\r\nContent-Type: text/plain\r\n\r\nArchived body text\r\n",
			), fakemail.WithInternalDate(oldDate.Add(-time.Duration(i)*time.Hour))); err != nil {
				t.Fatal(err)
			}
		}

		// BatchSize=1 with unlimited batches per slice so pass 1 saves 1 message and loops
		// into pass 2 within the same slice — exercising the sliceMadeProgress guard when
		// pass 2 hits a transient IMAP dial failure.
		env.svc.mu.Lock()
		env.svc.searchArchiveBackfillBatchSize = 1
		env.svc.searchArchiveBackfillMaxBatchesPerSlice = 0
		env.svc.searchArchiveBackfillDeferDelay = 10 * time.Second
		env.svc.mu.Unlock()

		env.start()
		env.syncAccountNow(env.wsID, env.userID, acct.ID)

		// Inject a deterministic transient IMAP dial error pattern after initial sync:
		// dial 1: fail, dial 2: fail, dial 3: succeed (pass 1 indexes 1 msg),
		// dial 4: fail (pass 2 of same slice hits transientErr while sliceMadeProgress=true!).
		// Across 4 messages this injects 9+ transient errors (> 5 MaxAttempts).
		origDial := env.svc.providerNetwork.Dial
		var (
			dialStep    atomic.Int64
			totalErrors atomic.Int64
		)
		env.svc.providerNetwork.Dial = func(dctx context.Context, network, addr string) (net.Conn, error) {
			step := (dialStep.Add(1) - 1) % 4
			if step == 0 || step == 1 || step == 3 {
				totalErrors.Add(1)
				return nil, errors.New("simulated transient imap dial error")
			}
			return origDial(dctx, network, addr)
		}

		if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
			t.Fatal(err)
		}

		backfillCh := env.chanForKind(KindSearchArchiveBackfill)
		for {
			select {
			case j := <-backfillCh:
				if j.Status == jobs.StatusSucceeded {
					goto flakyDone
				}
				if j.Status == jobs.StatusFailed {
					t.Fatalf("archive backfill failed after non-consecutive transient IMAP errors (attempts=%d err=%v)", j.Attempts, j.LastError)
				}
				if j.Status == jobs.StatusQueued && j.RunAt.After(env.clk.Now()) {
					env.clk.Advance(j.RunAt.Sub(env.clk.Now()) + time.Second)
					env.mgr.Wake()
				}
			case <-ctx.Done():
				t.Fatalf("timed out waiting for flaky archive backfill to succeed: %v", ctx.Err())
			}
		}
	flakyDone:
		if gotErrs := totalErrors.Load(); gotErrs < 6 {
			t.Fatalf("total transient IMAP errors = %d, want >= 6 (> 5 MaxAttempts)", gotErrs)
		}
		st, err := env.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
			WorkspaceID: env.wsID, MailAccountID: acct.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if st.Status != SearchArchiveStatusCompleted || st.IndexedCount != totalMsgs {
			t.Fatalf("final archive state = %+v, want completed %d/%d", st, totalMsgs, totalMsgs)
		}
	})

	t.Run("search_archive_backfill_five_consecutive_imap_failures_fail_at_5_of_5", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		env := newArchiveBackfillTestEnv(t, 1, false)
		box, acct := env.createAndSyncAccount(env.wsID, env.userID, "stuck@example.test", "pw")

		oldDate := env.now.AddDate(-1, 0, 0)
		if _, err := box.Deliver("INBOX", []byte(
			"From: s@example.test\r\nTo: stuck@example.test\r\nSubject: Stuck IMAP\r\n"+
				"Message-ID: <stuck-a@example.test>\r\nContent-Type: text/plain\r\n\r\nArchived body text\r\n",
		), fakemail.WithInternalDate(oldDate)); err != nil {
			t.Fatal(err)
		}

		env.svc.mu.Lock()
		env.svc.searchArchiveBackfillBatchSize = 1
		env.svc.searchArchiveBackfillDeferDelay = 10 * time.Second
		env.svc.mu.Unlock()

		env.start()
		env.syncAccountNow(env.wsID, env.userID, acct.ID)

		// Fail every subsequent IMAP dial so the archive backfill is stuck on slice 1.
		env.svc.providerNetwork.Dial = func(context.Context, string, string) (net.Conn, error) {
			return nil, errors.New("permanent simulated imap outage")
		}

		if _, err := env.svc.UpdateAccount(ctx, env.wsID, env.userID, acct.ID, UpdateAccountParams{SearchAllMail: boolPtr(true)}); err != nil {
			t.Fatal(err)
		}

		backfillCh := env.chanForKind(KindSearchArchiveBackfill)
		for {
			select {
			case j := <-backfillCh:
				if j.Status == jobs.StatusFailed {
					if j.Attempts != 5 {
						t.Fatalf("stuck archive backfill failed at attempts = %d, want 5", j.Attempts)
					}
					return
				}
				if j.Status == jobs.StatusSucceeded {
					t.Fatal("stuck archive backfill unexpectedly succeeded")
				}
				if j.Status == jobs.StatusQueued && j.RunAt.After(env.clk.Now()) {
					env.clk.Advance(j.RunAt.Sub(env.clk.Now()) + time.Second)
					env.mgr.Wake()
				}
			case <-ctx.Done():
				t.Fatalf("timed out waiting for stuck archive backfill to fail: %v", ctx.Err())
			}
		}
	})
}

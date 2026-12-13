package jobs_test

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

func openTestJobsEnv(t *testing.T, clk clock.Clock) (*db.Store, *jobs.Manager) {
	t.Helper()
	store := dbtest.Open(t, db.OpenOptions{
		DataDir: filepath.Join(t.TempDir(), "data"),
		Clock:   clk,
	})
	mgr, err := jobs.NewManager(jobs.Options{
		Store:         store,
		Clock:         clk,
		LeaseDuration: 30 * time.Second,
		BaseBackoff:   5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	return store, mgr
}

func TestRedactErrorSummary(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name           string
		raw            string
		mustNotContain []string
		mustContain    []string
	}{
		{
			name:        "preserves media tool not found diagnosis",
			raw:         "poppler binary not found on PATH for PDF preview",
			mustContain: []string{"poppler", "not found on PATH"},
		},
		{
			name:           "redacts bare unquoted IMAP mailbox names on timeout",
			raw:            "uid search Clients/Acme Merger: i/o timeout",
			mustNotContain: []string{"Clients", "Acme", "Merger"},
			mustContain:    []string{"IMAP error", "timed out", "[REDACTED]"},
		},
		{
			name:           "redacts bare unquoted IMAP folder names with response code",
			raw:            "examine Q3 Layoffs: NO [NONEXISTENT] Unknown Mailbox",
			mustNotContain: []string{"Q3", "Layoffs"},
			mustContain:    []string{"IMAP error", "[NONEXISTENT]", "[REDACTED]"},
		},
		{
			name:           "redacts bare unquoted IMAP folder on EOF",
			raw:            "select Medical: EOF",
			mustNotContain: []string{"Medical"},
			mustContain:    []string{"IMAP error", "unexpected EOF", "[REDACTED]"},
		},
		{
			name:           "redacts bearer and basic credentials",
			raw:            "upstream rejected Authorization: Bearer eySecretToken123 and Basic dXNlcjpwYXNz",
			mustNotContain: []string{"eySecretToken123", "dXNlcjpwYXNz"},
			mustContain:    []string{"[REDACTED]"},
		},
		{
			name:           "redacts outpost tokens and auth failures",
			raw:            "auth failed token=my-secret-tok password=hunter2 op_dav_secret999 api_key:abc123",
			mustNotContain: []string{"my-secret-tok", "hunter2", "op_dav_secret999", "abc123"},
			mustContain:    []string{"authentication failed", "[REDACTED]"},
		},
		{
			name:           "redacts URLs and preserves HTTP status",
			raw:            "GET https://alice:pass@s3.private.example/users/alice/budget.pdf?X-Amz-Signature=deadbeef failed: 502",
			mustNotContain: []string{"alice", "pass", "s3.private.example", "budget.pdf", "deadbeef"},
			mustContain:    []string{"HTTP 502", "[REDACTED]"},
		},
		{
			name:           "redacts dns lookup hostnames and emails",
			raw:            "dial tcp: lookup imap.private-mailbox-9f3a6c.invalid: no such host for admin-privacy-addr-9f3a6c@private-mailbox-9f3a6c.invalid",
			mustNotContain: []string{"imap.private-mailbox-9f3a6c.invalid", "private-mailbox-9f3a6c.invalid", "admin-privacy-addr-9f3a6c"},
			mustContain:    []string{"DNS lookup failed", "[REDACTED]"},
		},
		{
			name:           "redacts file paths and arbitrary unknown content",
			raw:            `open /var/lib/outpost/storage/users/alice/Files/admin-privacy-file-7c2f9e.txt: permission denied on folder "admin-privacy-folder-3a9c1e"`,
			mustNotContain: []string{"admin-privacy-file-7c2f9e.txt", "admin-privacy-folder-3a9c1e", "/var/lib/outpost"},
			mustContain:    []string{"permission denied", "[REDACTED]"},
		},
		{
			name:           "falls back safely on unrecognized freeform errors",
			raw:            "unexpected error processing SecretProjectProposal",
			mustNotContain: []string{"SecretProjectProposal"},
			mustContain:    []string{"job execution failed", "[REDACTED]"},
		},
		{
			name:        "preserves lease expiry message",
			raw:         "job lease expired after max attempts",
			mustContain: []string{"job lease expired after max attempts"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := jobs.RedactErrorSummary(tc.raw)
			for _, bad := range tc.mustNotContain {
				if strings.Contains(strings.ToLower(got), strings.ToLower(bad)) {
					t.Fatalf("RedactErrorSummary(%q) = %q, leaked %q", tc.raw, got, bad)
				}
			}
			for _, want := range tc.mustContain {
				if !strings.Contains(got, want) {
					t.Fatalf("RedactErrorSummary(%q) = %q, missing %q", tc.raw, got, want)
				}
			}
			if len([]rune(got)) > 300 {
				t.Fatalf("RedactErrorSummary length = %d runes, want <= 300", len([]rune(got)))
			}
		})
	}
}

func TestAdminRetryCancelCountsAndListing(t *testing.T) {
	t.Parallel()

	clk := clock.NewFake(time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC))
	store, mgr := openTestJobsEnv(t, clk)

	var shouldFail atomic.Bool
	shouldFail.Store(true)

	updates := make(chan jobs.Job, 64)
	wsUpdates := make(chan jobs.Job, 64)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		updates <- j
	})
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		wsUpdates <- j
	})

	if err := mgr.Register("test.flaky_admin", jobs.PoolIO, func(_ context.Context, _ jobs.RunContext) error {
		if shouldFail.Load() {
			return jobs.Permanent(errors.New("dial tcp: lookup secret.private.invalid: no such host"))
		}
		return nil
	}); err != nil {
		t.Fatalf("Register flaky: %v", err)
	}
	if err := mgr.Register("test.maint_noop", jobs.PoolMaintenance, func(_ context.Context, _ jobs.RunContext) error {
		return nil
	}); err != nil {
		t.Fatalf("Register maint: %v", err)
	}
	if err := mgr.Register("test.settled_send", jobs.PoolIO, func(_ context.Context, _ jobs.RunContext) error {
		return jobs.Permanent(errors.New("SMTP 550 rejected"))
	}); err != nil {
		t.Fatalf("Register settled_send: %v", err)
	}
	var settledFailCauses []error
	var settledMu sync.Mutex
	if err := mgr.RegisterOnFailed("test.settled_send", func(_ context.Context, _ *sqlcgen.Queries, _ jobs.Job, cause error) error {
		settledMu.Lock()
		settledFailCauses = append(settledFailCauses, cause)
		settledMu.Unlock()
		return nil
	}); err != nil {
		t.Fatalf("RegisterOnFailed settled_send: %v", err)
	}

	// Register a periodic job so we can verify cancelling a periodic job
	// reschedules its next cycle instead of stopping it until restart.
	if err := mgr.Register("test.periodic_maint", jobs.PoolMaintenance, func(_ context.Context, _ jobs.RunContext) error {
		return nil
	}); err != nil {
		t.Fatalf("Register periodic_maint: %v", err)
	}
	if err := mgr.SchedulePeriodic(jobs.PeriodicSpec{
		Kind:        "test.periodic_maint",
		Pool:        jobs.PoolMaintenance,
		Interval:    time.Hour,
		DedupeKey:   "periodic:test.periodic_maint",
		MaxAttempts: 3,
	}); err != nil {
		t.Fatalf("SchedulePeriodic: %v", err)
	}

	if err := mgr.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(ctx)
	})

	waitAdminStatus := func(jobID string, want jobs.Status) jobs.Job {
		t.Helper()
		for j := range updates {
			if j.ID == jobID && j.Status == want {
				return j
			}
		}
		t.Fatalf("channel closed waiting for %s -> %s", jobID, want)
		return jobs.Job{}
	}

	// Enqueue an Instance-wide failing job (WorkspaceID == "") to prove Admin
	// stream receives updates for Instance-wide jobs while per-User onJobUpdated does not.
	failedJob, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:        jobs.PoolIO,
		Kind:        "test.flaky_admin",
		DedupeKey:   "retry-dedupe-key",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("Enqueue failedJob: %v", err)
	}
	waitAdminStatus(failedJob.ID, jobs.StatusFailed)

	select {
	case leaked := <-wsUpdates:
		t.Fatalf("Instance-wide job unexpectedly fired Workspace onJobUpdated: %+v", leaked)
	default:
	}

	// Enqueue a job whose kind has RegisterOnFailed: Admin retry must refuse it
	// (ErrJobNotRetryable), and cancelling a queued instance must invoke OnFailed
	// with ErrJobCancelled so owning records (such as Outbox) never stay stuck.
	settledFailed, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:        jobs.PoolIO,
		Kind:        "test.settled_send",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("Enqueue settledFailed: %v", err)
	}
	waitAdminStatus(settledFailed.ID, jobs.StatusFailed)

	err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, rerr := mgr.RetryJobTx(ctx, q, settledFailed.ID)
		return rerr
	})
	if !errors.Is(err, jobs.ErrJobNotRetryable) {
		t.Fatalf("RetryJobTx on OnFailed-settled kind err = %v, want ErrJobNotRetryable", err)
	}

	settledQueued, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:  jobs.PoolIO,
		Kind:  "test.settled_send",
		RunAt: clk.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatalf("Enqueue settledQueued: %v", err)
	}
	err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, _, cerr := mgr.CancelJobTx(ctx, q, settledQueued.ID)
		return cerr
	})
	if err != nil {
		t.Fatalf("CancelJobTx(settledQueued): %v", err)
	}
	waitAdminStatus(settledQueued.ID, jobs.StatusCancelled)
	settledMu.Lock()
	gotCancelledCause := false
	for _, c := range settledFailCauses {
		if errors.Is(c, jobs.ErrJobCancelled) {
			gotCancelledCause = true
		}
	}
	settledMu.Unlock()
	if !gotCancelledCause {
		t.Fatalf("expected OnFailed hook with ErrJobCancelled when cancelling queued job, got %v", settledFailCauses)
	}

	// Cancel the scheduled periodic job and verify the next occurrence is rescheduled.
	periodicRows, err := mgr.ListAdminJobsTx(t.Context(), store.Queries(), jobs.AdminListFilter{
		Pool:   jobs.PoolMaintenance,
		Status: jobs.StatusQueued,
		Limit:  10,
	})
	if err != nil || len(periodicRows) != 1 || periodicRows[0].Kind != "test.periodic_maint" {
		t.Fatalf("initial periodic job = %+v (err=%v)", periodicRows, err)
	}
	oldPeriodicID := periodicRows[0].ID
	clk.Advance(time.Second)
	err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, _, cerr := mgr.CancelJobTx(ctx, q, oldPeriodicID)
		return cerr
	})
	if err != nil {
		t.Fatalf("CancelJobTx(periodic): %v", err)
	}
	waitAdminStatus(oldPeriodicID, jobs.StatusCancelled)
	rescheduledRows, err := mgr.ListAdminJobsTx(t.Context(), store.Queries(), jobs.AdminListFilter{
		Pool:   jobs.PoolMaintenance,
		Status: jobs.StatusQueued,
		Limit:  10,
	})
	if err != nil || len(rescheduledRows) != 1 || rescheduledRows[0].ID == oldPeriodicID || rescheduledRows[0].Kind != "test.periodic_maint" {
		t.Fatalf("expected rescheduled periodic job with new ID, got %+v (err=%v)", rescheduledRows, err)
	}

	// Enqueue two future queued jobs on maintenance pool for counts and pagination.
	clk.Advance(time.Second)
	q1, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:  jobs.PoolMaintenance,
		Kind:  "test.maint_noop",
		RunAt: clk.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatalf("Enqueue q1: %v", err)
	}
	clk.Advance(time.Second)
	q2, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:  jobs.PoolMaintenance,
		Kind:  "test.maint_noop",
		RunAt: clk.Now().Add(2 * time.Hour),
	})
	if err != nil {
		t.Fatalf("Enqueue q2: %v", err)
	}

	counts, err := mgr.QueueCounts(t.Context())
	if err != nil {
		t.Fatalf("QueueCounts: %v", err)
	}
	if len(counts) != 2 || counts[0].Queue != jobs.PoolIO || counts[1].Queue != jobs.PoolMaintenance {
		t.Fatalf("unexpected queues: %+v", counts)
	}
	if counts[0].Failed != 2 || counts[0].Queued != 0 || counts[1].Queued != 3 {
		t.Fatalf("unexpected counts: %+v", counts)
	}

	// List failed jobs and verify redacted summary.
	failedList, err := mgr.ListAdminJobsTx(t.Context(), store.Queries(), jobs.AdminListFilter{
		Status: jobs.StatusFailed,
		Limit:  10,
	})
	if err != nil {
		t.Fatalf("ListAdminJobsTx(failed): %v", err)
	}
	if len(failedList) != 2 {
		t.Fatalf("failedList = %+v, want 2 items", failedList)
	}
	for _, item := range failedList {
		if item.ID == failedJob.ID && (item.ErrorSummary == nil || strings.Contains(*item.ErrorSummary, "secret.private.invalid")) {
			t.Fatalf("error summary not redacted: %v", item.ErrorSummary)
		}
	}

	// Keyset paginate maintenance queued jobs 1 at a time (newest updated first: q2 then q1).
	p1, err := mgr.ListAdminJobsTx(t.Context(), store.Queries(), jobs.AdminListFilter{
		Pool:   jobs.PoolMaintenance,
		Status: jobs.StatusQueued,
		Limit:  1,
	})
	if err != nil || len(p1) != 1 || p1[0].ID != q2.ID {
		t.Fatalf("page 1 = %+v (err=%v), want [%s]", p1, err, q2.ID)
	}
	p2, err := mgr.ListAdminJobsTx(t.Context(), store.Queries(), jobs.AdminListFilter{
		Pool:       jobs.PoolMaintenance,
		Status:     jobs.StatusQueued,
		BeforeTime: p1[0].UpdatedAtRaw,
		BeforeID:   p1[0].ID,
		Limit:      1,
	})
	if err != nil || len(p2) != 1 || p2[0].ID != q1.ID {
		t.Fatalf("page 2 = %+v (err=%v), want [%s]", p2, err, q1.ID)
	}

	// Active dedupe conflict blocks retrying failedJob while another active job holds its dedupe_key.
	conflicting, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:      jobs.PoolIO,
		Kind:      "test.flaky_admin",
		DedupeKey: "retry-dedupe-key",
		RunAt:     clk.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatalf("Enqueue conflicting: %v", err)
	}
	err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, rerr := mgr.RetryJobTx(ctx, q, failedJob.ID)
		return rerr
	})
	if !errors.Is(err, jobs.ErrJobBusy) {
		t.Fatalf("RetryJobTx with active dedupe err = %v, want ErrJobBusy", err)
	}

	// Cancel the conflicting queued job, then retry failedJob and observe it succeed.
	var prevStatus jobs.Status
	err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var cerr error
		_, prevStatus, cerr = mgr.CancelJobTx(ctx, q, conflicting.ID)
		return cerr
	})
	if err != nil || prevStatus != jobs.StatusQueued {
		t.Fatalf("CancelJobTx(queued) err=%v prevStatus=%s", err, prevStatus)
	}
	waitAdminStatus(conflicting.ID, jobs.StatusCancelled)

	// Cancelling an already-cancelled job returns ErrJobNotCancellable.
	err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, _, cerr := mgr.CancelJobTx(ctx, q, conflicting.ID)
		return cerr
	})
	if !errors.Is(err, jobs.ErrJobNotCancellable) {
		t.Fatalf("CancelJobTx(cancelled) err = %v, want ErrJobNotCancellable", err)
	}

	// Retrying a queued job returns ErrJobNotRetryable.
	err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, rerr := mgr.RetryJobTx(ctx, q, q1.ID)
		return rerr
	})
	if !errors.Is(err, jobs.ErrJobNotRetryable) {
		t.Fatalf("RetryJobTx(queued) err = %v, want ErrJobNotRetryable", err)
	}

	// Allow test.flaky_admin to succeed, retry failedJob, and wait for StatusSucceeded.
	shouldFail.Store(false)
	var retried jobs.Job
	err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var rerr error
		retried, rerr = mgr.RetryJobTx(ctx, q, failedJob.ID)
		return rerr
	})
	if err != nil {
		t.Fatalf("RetryJobTx(failed): %v", err)
	}
	if retried.Status != jobs.StatusQueued || retried.MaxAttempts != 2 || retried.LastError != nil {
		t.Fatalf("retried job = %+v, want queued max_attempts=2 last_error=nil", retried)
	}
	waitAdminStatus(failedJob.ID, jobs.StatusSucceeded)
}

func TestCancelRunningJobAtCheckpointsAndExpiredLease(t *testing.T) {
	t.Parallel()

	clk := clock.NewFake(time.Date(2026, 12, 2, 11, 0, 0, 0, time.UTC))
	store, mgr := openTestJobsEnv(t, clk)

	updates := make(chan jobs.Job, 64)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		updates <- j
	})

	var hookMu sync.Mutex
	hookCauses := map[string]error{}
	recordHook := func(kind string) {
		if err := mgr.RegisterOnFailed(kind, func(_ context.Context, _ *sqlcgen.Queries, j jobs.Job, cause error) error {
			hookMu.Lock()
			hookCauses[j.ID] = cause
			hookMu.Unlock()
			return nil
		}); err != nil {
			t.Fatalf("RegisterOnFailed(%s): %v", kind, err)
		}
	}
	recordHook("test.cancellable_coop")
	recordHook("test.cancellable_expired")

	// Handler 1: finishes its active atomic step without ctx being aborted, then
	// checks rc.CancelRequested() at its cooperative checkpoint.
	coopStarted := make(chan struct{})
	coopProceed := make(chan struct{})
	coopCtxErr := make(chan error, 1)
	coopFlagged := make(chan bool, 1)
	if err := mgr.Register("test.cancellable_coop", jobs.PoolIO, func(ctx context.Context, rc jobs.RunContext) error {
		close(coopStarted)
		<-coopProceed
		coopCtxErr <- ctx.Err()
		coopFlagged <- rc.CancelRequested()
		return nil
	}); err != nil {
		t.Fatalf("Register cancellable_coop: %v", err)
	}

	// Handler 2: stops at its next rc.UpdateProgress checkpoint with ErrJobCancelled.
	cpStarted := make(chan struct{})
	cpProceed := make(chan struct{})
	cpErrCh := make(chan error, 1)
	if err := mgr.Register("test.cancellable_checkpoint", jobs.PoolIO, func(_ context.Context, rc jobs.RunContext) error {
		close(cpStarted)
		<-cpProceed
		err := rc.UpdateProgress(context.Background(), []byte(`{"step":2}`))
		cpErrCh <- err
		return err
	}); err != nil {
		t.Fatalf("Register cancellable_checkpoint: %v", err)
	}

	// Handler 3: simulates a stuck/lost worker whose lease expires after cancel was requested.
	var stuckOnce sync.Once
	stuckStarted := make(chan struct{})
	stuckRelease := make(chan struct{})
	if err := mgr.Register("test.cancellable_expired", jobs.PoolMaintenance, func(_ context.Context, _ jobs.RunContext) error {
		stuckOnce.Do(func() { close(stuckStarted) })
		<-stuckRelease
		return nil
	}); err != nil {
		t.Fatalf("Register cancellable_expired: %v", err)
	}

	if err := mgr.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		close(stuckRelease)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(ctx)
	})

	waitStatus := func(jobID string, want jobs.Status) jobs.Job {
		t.Helper()
		for j := range updates {
			if j.ID == jobID && j.Status == want {
				return j
			}
		}
		t.Fatalf("closed waiting for %s -> %s", jobID, want)
		return jobs.Job{}
	}

	// Case 1: cooperative cancellation does NOT cancel ctx mid-step, sets
	// rc.CancelRequested() to true, transitions to cancelled, and runs OnFailed
	// with ErrJobCancelled.
	j1, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{Pool: jobs.PoolIO, Kind: "test.cancellable_coop", MaxAttempts: 1})
	if err != nil {
		t.Fatalf("Enqueue j1: %v", err)
	}
	<-coopStarted

	var marked jobs.Job
	var prev jobs.Status
	err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var cerr error
		marked, prev, cerr = mgr.CancelJobTx(ctx, q, j1.ID)
		return cerr
	})
	if err != nil || prev != jobs.StatusRunning || marked.Status != jobs.StatusRunning || marked.CancelRequestedAt == nil {
		t.Fatalf("CancelJobTx(running coop) = (%+v, %s, %v)", marked, prev, err)
	}
	close(coopProceed)
	if ctxErr := <-coopCtxErr; ctxErr != nil {
		t.Fatalf("running job ctx must not be aborted mid-step, got %v", ctxErr)
	}
	if !<-coopFlagged {
		t.Fatal("expected rc.CancelRequested() to report true at checkpoint")
	}
	waitStatus(j1.ID, jobs.StatusCancelled)
	hookMu.Lock()
	c1 := hookCauses[j1.ID]
	hookMu.Unlock()
	if !errors.Is(c1, jobs.ErrJobCancelled) {
		t.Fatalf("OnFailed cause for cancelled running job = %v, want ErrJobCancelled", c1)
	}

	// Case 2: checkpoint UpdateProgress returns ErrJobCancelled.
	j2, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{Pool: jobs.PoolIO, Kind: "test.cancellable_checkpoint", MaxAttempts: 3})
	if err != nil {
		t.Fatalf("Enqueue j2: %v", err)
	}
	<-cpStarted

	err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, _, cerr := mgr.CancelJobTx(ctx, q, j2.ID)
		return cerr
	})
	if err != nil {
		t.Fatalf("CancelJobTx(running checkpoint): %v", err)
	}
	close(cpProceed)
	if cpErr := <-cpErrCh; !errors.Is(cpErr, jobs.ErrJobCancelled) {
		t.Fatalf("UpdateProgress after cancel err = %v, want ErrJobCancelled", cpErr)
	}
	waitStatus(j2.ID, jobs.StatusCancelled)

	// Case 3: running job whose lease expires while cancel_requested_at is set
	// recovers directly to cancelled and invokes OnFailed with ErrJobCancelled.
	j3, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{Pool: jobs.PoolMaintenance, Kind: "test.cancellable_expired", MaxAttempts: 5})
	if err != nil {
		t.Fatalf("Enqueue j3: %v", err)
	}
	<-stuckStarted
	err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, _, cerr := mgr.CancelJobTx(ctx, q, j3.ID)
		return cerr
	})
	if err != nil {
		t.Fatalf("CancelJobTx(running stuck): %v", err)
	}
	expiredAt := db.FormatTime(clk.Now().Add(-time.Second))
	if _, err := store.Writer().ExecContext(t.Context(), `UPDATE jobs SET lease_expires_at = ? WHERE id = ?`, expiredAt, j3.ID); err != nil {
		t.Fatalf("expire lease for j3: %v", err)
	}
	mgr.Wake()
	got3 := waitStatus(j3.ID, jobs.StatusCancelled)
	if got3.Attempts != 1 {
		t.Fatalf("cancelled expired job attempts = %d, want 1 (must not re-run)", got3.Attempts)
	}
	hookMu.Lock()
	c3 := hookCauses[j3.ID]
	hookMu.Unlock()
	if !errors.Is(c3, jobs.ErrJobCancelled) {
		t.Fatalf("OnFailed cause for expired cancelled job = %v, want ErrJobCancelled", c3)
	}
}

func TestAdminClearFailedJobsAndRetryRefusal(t *testing.T) {
	t.Parallel()

	clk := clock.NewFake(time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC))
	store, mgr := openTestJobsEnv(t, clk)

	adminUpdates := make(chan jobs.Job, 32)
	wsUpdates := make(chan jobs.Job, 32)
	type bulkClearEvent struct {
		sample    jobs.Job
		count     int64
		clearedAt time.Time
	}
	bulkClears := make(chan bulkClearEvent, 8)

	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		adminUpdates <- j
	})
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		wsUpdates <- j
	})
	mgr.SetOnAdminJobsCleared(func(sample jobs.Job, count int64, clearedAt time.Time) {
		bulkClears <- bulkClearEvent{sample: sample, count: count, clearedAt: clearedAt}
	})

	seedFailed := func(pool jobs.Pool, kind, workspaceID string) jobs.Job {
		t.Helper()
		clk.Advance(time.Second)
		j, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{
			WorkspaceID: workspaceID,
			Pool:        pool,
			Kind:        kind,
			RunAt:       clk.Now().Add(time.Hour),
		})
		if err != nil {
			t.Fatalf("Enqueue %s: %v", kind, err)
		}
		if _, err := store.Writer().ExecContext(
			t.Context(),
			`UPDATE jobs SET status = 'failed', attempts = 1, max_attempts = 1, last_error = 'boom' WHERE id = ?`,
			j.ID,
		); err != nil {
			t.Fatalf("mark %s failed: %v", kind, err)
		}
		return j
	}

	f1 := seedFailed(jobs.PoolIO, "test.clear_one", "ws_clear_1")
	f2 := seedFailed(jobs.PoolIO, "test.clear_bulk_io", "ws_clear_2")
	f3 := seedFailed(jobs.PoolMaintenance, "test.clear_bulk_maint", "")
	s3Failed := seedFailed(jobs.PoolIO, "drive.s3_mutation", "ws_clear_s3")

	queued, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:  jobs.PoolMaintenance,
		Kind:  "test.queued_unclearable",
		RunAt: clk.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatalf("Enqueue queued: %v", err)
	}

	// Drain any enqueue callbacks before testing clear callbacks.
	for len(adminUpdates) > 0 {
		<-adminUpdates
	}
	for len(wsUpdates) > 0 {
		<-wsUpdates
	}

	// Clearing a non-failed job or unknown ID fails with the expected sentinel errors.
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, cerr := mgr.ClearJobTx(ctx, q, queued.ID)
		return cerr
	}); !errors.Is(err, jobs.ErrJobNotClearable) {
		t.Fatalf("ClearJobTx(queued) err = %v, want ErrJobNotClearable", err)
	}
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, cerr := mgr.ClearJobTx(ctx, q, "not-a-job-id")
		return cerr
	}); !errors.Is(err, jobs.ErrJobNotFound) {
		t.Fatalf("ClearJobTx(invalid) err = %v, want ErrJobNotFound", err)
	}

	// Clear a single failed job: sets ClearedAt, emits Admin callback only, leaves Failed list & count.
	clk.Advance(time.Minute)
	wantClearOneAt := clk.Now().UTC()
	var clearedOne jobs.Job
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var cerr error
		clearedOne, cerr = mgr.ClearJobTx(ctx, q, f1.ID)
		return cerr
	}); err != nil {
		t.Fatalf("ClearJobTx(f1): %v", err)
	}
	if clearedOne.ClearedAt == nil || !clearedOne.ClearedAt.Equal(wantClearOneAt) {
		t.Fatalf("clearedOne.ClearedAt = %v, want %v", clearedOne.ClearedAt, wantClearOneAt)
	}
	if !clearedOne.UpdatedAt.Equal(f1.UpdatedAt) {
		t.Fatalf("clearedOne.UpdatedAt = %v, want preserved %v", clearedOne.UpdatedAt, f1.UpdatedAt)
	}
	ev := <-adminUpdates
	if ev.ID != f1.ID || ev.ClearedAt == nil || !ev.ClearedAt.Equal(wantClearOneAt) {
		t.Fatalf("unexpected admin update after ClearJobTx: %+v", ev)
	}
	select {
	case leaked := <-wsUpdates:
		t.Fatalf("ClearJobTx must not fire Workspace onJobUpdated: %+v", leaked)
	default:
	}

	// Clearing an already-cleared job fails with ErrJobNotClearable.
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, cerr := mgr.ClearJobTx(ctx, q, f1.ID)
		return cerr
	}); !errors.Is(err, jobs.ErrJobNotClearable) {
		t.Fatalf("second ClearJobTx(f1) err = %v, want ErrJobNotClearable", err)
	}

	// Retrying a cleared job is refused with ErrJobCleared.
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, rerr := mgr.RetryJobTx(ctx, q, f1.ID)
		return rerr
	}); !errors.Is(err, jobs.ErrJobCleared) {
		t.Fatalf("RetryJobTx(cleared f1) err = %v, want ErrJobCleared", err)
	}

	// Queue counts and Failed listings exclude f1, while All listing still includes f1 with ClearedAt.
	counts, err := mgr.QueueCounts(t.Context())
	if err != nil {
		t.Fatalf("QueueCounts after clear one: %v", err)
	}
	if counts[0].Queue != jobs.PoolIO || counts[0].Failed != 2 || counts[1].Queue != jobs.PoolMaintenance || counts[1].Failed != 1 {
		t.Fatalf("counts after clear one = %+v, want io.Failed=2 maint.Failed=1", counts)
	}
	failedList, err := mgr.ListAdminJobsTx(t.Context(), store.Queries(), jobs.AdminListFilter{Status: jobs.StatusFailed, Limit: 20})
	if err != nil {
		t.Fatalf("ListAdminJobsTx(failed): %v", err)
	}
	if len(failedList) != 3 {
		t.Fatalf("failedList len = %d, want 3 (%+v)", len(failedList), failedList)
	}
	for _, item := range failedList {
		if item.ID == f1.ID {
			t.Fatalf("cleared job %s still present in Failed list", f1.ID)
		}
	}
	allList, err := mgr.ListAdminJobsTx(t.Context(), store.Queries(), jobs.AdminListFilter{Limit: 20})
	if err != nil {
		t.Fatalf("ListAdminJobsTx(all): %v", err)
	}
	foundClearedInAll := false
	for _, item := range allList {
		if item.ID == f1.ID {
			foundClearedInAll = true
			if item.ClearedAt == nil || !item.ClearedAt.Equal(wantClearOneAt) {
				t.Fatalf("f1 in All list has ClearedAt = %v, want %v", item.ClearedAt, wantClearOneAt)
			}
		}
	}
	if !foundClearedInAll {
		t.Fatalf("cleared job %s missing from All list", f1.ID)
	}

	// Clear all remaining failed jobs (f2, f3, s3Failed).
	clk.Advance(time.Minute)
	wantBulkAt := clk.Now().UTC()
	var clearedCount int64
	var clearedAt time.Time
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var cerr error
		clearedCount, clearedAt, cerr = mgr.ClearAllFailedJobsTx(ctx, q)
		return cerr
	}); err != nil {
		t.Fatalf("ClearAllFailedJobsTx: %v", err)
	}
	if clearedCount != 3 || !clearedAt.Equal(wantBulkAt) {
		t.Fatalf("ClearAllFailedJobsTx = (%d, %v), want (3, %v)", clearedCount, clearedAt, wantBulkAt)
	}
	bulkEv := <-bulkClears
	if bulkEv.count != 3 || !bulkEv.clearedAt.Equal(wantBulkAt) || bulkEv.sample.ID == "" || bulkEv.sample.ClearedAt == nil || !bulkEv.sample.ClearedAt.Equal(wantBulkAt) {
		t.Fatalf("bulkClears event = %+v, want count=3 clearedAt=%v with cleared sample job", bulkEv, wantBulkAt)
	}

	// Clearing all failed again when none remain returns 0 and emits no callback.
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var cerr error
		clearedCount, _, cerr = mgr.ClearAllFailedJobsTx(ctx, q)
		return cerr
	}); err != nil {
		t.Fatalf("second ClearAllFailedJobsTx: %v", err)
	}
	if clearedCount != 0 {
		t.Fatalf("second ClearAllFailedJobsTx count = %d, want 0", clearedCount)
	}
	select {
	case unexpected := <-bulkClears:
		t.Fatalf("unexpected bulk clear callback when 0 jobs cleared: %+v", unexpected)
	default:
	}

	// Failed counts and listings are now 0 across all queues.
	counts, err = mgr.QueueCounts(t.Context())
	if err != nil {
		t.Fatalf("QueueCounts after clear all: %v", err)
	}
	if counts[0].Failed != 0 || counts[1].Failed != 0 {
		t.Fatalf("counts after clear all = %+v, want 0 failed in all queues", counts)
	}
	for _, pool := range []jobs.Pool{"", jobs.PoolIO, jobs.PoolMaintenance} {
		items, err := mgr.ListAdminJobsTx(t.Context(), store.Queries(), jobs.AdminListFilter{
			Pool:   pool,
			Status: jobs.StatusFailed,
			Limit:  20,
		})
		if err != nil {
			t.Fatalf("ListAdminJobsTx(pool=%q, failed): %v", pool, err)
		}
		if len(items) != 0 {
			t.Fatalf("expected 0 failed jobs for pool=%q after clear all, got %+v", pool, items)
		}
	}

	// Admin Retry refuses every bulk-cleared job, while Workspace Drive S3
	// checkpoint retry keeps working for the Workspace user and clears cleared_at.
	for _, id := range []string{f2.ID, f3.ID, s3Failed.ID} {
		if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			_, rerr := mgr.RetryJobTx(ctx, q, id)
			return rerr
		}); !errors.Is(err, jobs.ErrJobCleared) {
			t.Fatalf("RetryJobTx(%s) err = %v, want ErrJobCleared", id, err)
		}
	}
	if err := mgr.RequeueDriveS3Job(t.Context(), s3Failed); err != nil {
		t.Fatalf("RequeueDriveS3Job(cleared) err = %v, want nil so Workspace user can still retry their Drive S3 checkpoint", err)
	}
	requeuedS3, err := store.Queries().GetJobByID(t.Context(), s3Failed.ID)
	if err != nil {
		t.Fatalf("GetJobByID(s3Failed): %v", err)
	}
	if requeuedS3.Status != string(jobs.StatusQueued) || requeuedS3.ClearedAt.Valid {
		t.Fatalf("requeued S3 job = (status=%s cleared_at=%+v), want queued with NULL cleared_at", requeuedS3.Status, requeuedS3.ClearedAt)
	}
}

func TestRequestCancelActiveByKindsAndWaitDone(t *testing.T) {
	t.Parallel()

	clk := clock.NewFake(time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC))
	_, mgr := openTestJobsEnv(t, clk)

	started := make(chan struct{}, 1)
	release := make(chan struct{})
	cancelObserved := make(chan bool, 1)

	if err := mgr.Register("test.cancel_kind_run", jobs.PoolMaintenance, func(_ context.Context, rc jobs.RunContext) error {
		started <- struct{}{}
		<-release
		cancelObserved <- rc.CancelRequested()
		return jobs.ErrJobCancelled
	}); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Register("test.cancel_kind_queued", jobs.PoolMaintenance, func(_ context.Context, _ jobs.RunContext) error {
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Register("test.cancel_kind_other", jobs.PoolMaintenance, func(_ context.Context, _ jobs.RunContext) error {
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatal(err)
	}

	// Enqueue one running job, one future queued job of a matching kind, and one unrelated queued job.
	jRun, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool: jobs.PoolMaintenance,
		Kind: "test.cancel_kind_run",
	})
	if err != nil {
		t.Fatal(err)
	}
	jQueued, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:  jobs.PoolMaintenance,
		Kind:  "test.cancel_kind_queued",
		RunAt: clk.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	jOther, err := mgr.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:  jobs.PoolMaintenance,
		Kind:  "test.cancel_kind_other",
		RunAt: clk.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}

	<-started

	waiters, err := mgr.RequestCancelActiveByKinds(t.Context(), "test.cancel_kind_run", "test.cancel_kind_queued")
	if err != nil {
		t.Fatalf("RequestCancelActiveByKinds: %v", err)
	}
	if len(waiters) != 1 {
		t.Fatalf("waiters len = %d, want 1 (for running job)", len(waiters))
	}

	// Queued matching job is cancelled immediately; unrelated job remains queued.
	gotQueued, err := mgr.GetJob(t.Context(), jQueued.ID)
	if err != nil || gotQueued.Status != jobs.StatusCancelled {
		t.Fatalf("jQueued = (%+v, %v), want cancelled", gotQueued, err)
	}
	gotOther, err := mgr.GetJob(t.Context(), jOther.ID)
	if err != nil || gotOther.Status != jobs.StatusQueued {
		t.Fatalf("jOther = (%+v, %v), want queued", gotOther, err)
	}

	// WaitDone honours ctx cancellation while the running job is still blocked.
	shortCtx, cancelShort := context.WithCancel(t.Context())
	cancelShort()
	if err := jobs.WaitDone(shortCtx, waiters); !errors.Is(err, context.Canceled) {
		t.Fatalf("WaitDone(cancelled ctx) = %v, want context.Canceled", err)
	}

	// Release running handler: WaitDone unblocks only AFTER executeJob commits StatusCancelled.
	close(release)
	if err := jobs.WaitDone(t.Context(), waiters); err != nil {
		t.Fatalf("WaitDone: %v", err)
	}
	if !<-cancelObserved {
		t.Fatal("expected running handler to observe rc.CancelRequested() == true")
	}
	gotRun, err := mgr.GetJob(t.Context(), jRun.ID)
	if err != nil || gotRun.Status != jobs.StatusCancelled {
		t.Fatalf("jRun after WaitDone = (%+v, %v), want cancelled", gotRun, err)
	}
}

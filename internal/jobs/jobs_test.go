package jobs_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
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

func openJobsStore(t *testing.T, dataDir string, clk clock.Clock) *db.Store {
	t.Helper()
	return dbtest.Open(t, db.OpenOptions{
		DataDir: dataDir,
		Clock:   clk,
	})
}

func waitForSignal(t *testing.T, ch <-chan struct{}, desc string) {
	t.Helper()
	timer := time.NewTimer(30 * time.Second)
	defer timer.Stop()
	select {
	case <-ch:
	case <-timer.C:
		t.Fatalf("timed out waiting for %s", desc)
	}
}

func waitForCondition(t *testing.T, fn func() bool, desc string) {
	t.Helper()
	if fn() {
		return
	}
	timer := time.NewTimer(30 * time.Second)
	defer timer.Stop()
	ticker := time.NewTicker(15 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-timer.C:
			if fn() {
				return
			}
			t.Fatalf("timed out waiting for %s", desc)
		case <-ticker.C:
			if fn() {
				return
			}
		}
	}
}

func TestJobsDedupeKeyRetryBackoffAndPoolIsolation(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	store := openJobsStore(t, t.TempDir(), fc)
	defer store.Close()

	mgr, err := jobs.NewManager(jobs.Options{
		Store:                  store,
		Clock:                  fc,
		IOConcurrency:          1,
		MaintenanceConcurrency: 1,
		BaseBackoff:            10 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	// 1. Verify isolated pools: blocking the maintenance pool must NOT block IO pool.
	maintStarted := make(chan struct{})
	maintRelease := make(chan struct{})
	ioDone := make(chan struct{})

	var maintStarts atomic.Int32
	if err := mgr.Register("test.block_maint", jobs.PoolMaintenance, func(ctx context.Context, _ jobs.RunContext) error {
		if maintStarts.Add(1) == 1 {
			close(maintStarted)
		}
		select {
		case <-maintRelease:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}); err != nil {
		t.Fatalf("Register(maint): %v", err)
	}
	if err := mgr.Register("test.fast_io", jobs.PoolIO, func(_ context.Context, _ jobs.RunContext) error {
		close(ioDone)
		return nil
	}); err != nil {
		t.Fatalf("Register(io): %v", err)
	}

	// 2. Verify retry backoff with fake clock (fails twice, succeeds on 3rd attempt).
	var attempts atomic.Int32
	attemptDone := make(chan int32, 4)
	if err := mgr.Register("test.flaky", jobs.PoolIO, func(_ context.Context, _ jobs.RunContext) error {
		n := attempts.Add(1)
		attemptDone <- n
		if n < 3 {
			return errors.New("transient upstream error")
		}
		return nil
	}); err != nil {
		t.Fatalf("Register(flaky): %v", err)
	}

	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	// Block maintenance pool, verify dedupe_key deduplication while active, and prove IO pool still runs.
	m1, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolMaintenance,
		Kind:        "test.block_maint",
		DedupeKey:   "dedupe-maint-1",
	})
	if err != nil {
		t.Fatalf("Enqueue(m1): %v", err)
	}
	mDup, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolMaintenance,
		Kind:        "test.block_maint",
		DedupeKey:   "dedupe-maint-1",
	})
	if err != nil {
		t.Fatalf("Enqueue(mDup): %v", err)
	}
	if mDup.ID != m1.ID {
		t.Fatalf("expected dedupe_key to return existing job %s, got %s", m1.ID, mDup.ID)
	}

	// Cross-Workspace dedupe_key isolation (L3): ws_2 with the same dedupe_key creates its own distinct job.
	mOtherWS, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_2",
		Pool:        jobs.PoolMaintenance,
		Kind:        "test.block_maint",
		DedupeKey:   "dedupe-maint-1",
	})
	if err != nil {
		t.Fatalf("Enqueue(mOtherWS): %v", err)
	}
	if mOtherWS.ID == m1.ID {
		t.Fatalf("expected different Workspaces with same dedupe_key to get distinct jobs, both got %s", m1.ID)
	}

	waitForSignal(t, maintStarted, "maintenance job start")

	// Enqueue an IO job while maintenance pool is saturated.
	ioJob, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolIO,
		Kind:        "test.fast_io",
	})
	if err != nil {
		t.Fatalf("Enqueue(io): %v", err)
	}
	waitForSignal(t, ioDone, "IO job completion while maintenance pool is blocked")

	// Release maintenance job and verify completed dedupe_key can be re-enqueued later.
	close(maintRelease)
	waitForCondition(t, func() bool {
		j, err := mgr.GetJob(ctx, m1.ID)
		return err == nil && j.Status == jobs.StatusSucceeded
	}, "maintenance job succeeded")

	// Verify Workspace scoping on GetJobForWorkspace.
	if _, err := mgr.GetJobForWorkspace(ctx, ioJob.ID, "ws_1"); err != nil {
		t.Fatalf("GetJobForWorkspace(owner): %v", err)
	}
	if _, err := mgr.GetJobForWorkspace(ctx, ioJob.ID, "ws_other"); !errors.Is(err, jobs.ErrJobNotFound) {
		t.Fatalf("GetJobForWorkspace(cross-workspace) = %v, want ErrJobNotFound", err)
	}

	// Retry backoff with +/-20% jitter: attempt 1 runs immediately and fails -> scheduled in [+8s, +12s].
	flakyJob, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolIO,
		Kind:        "test.flaky",
		MaxAttempts: 3,
	})
	if err != nil {
		t.Fatalf("Enqueue(flaky): %v", err)
	}

	if got := <-attemptDone; got != 1 {
		t.Fatalf("attempt = %d, want 1", got)
	}
	var jAfter1 jobs.Job
	waitForCondition(t, func() bool {
		j, err := mgr.GetJob(ctx, flakyJob.ID)
		if err == nil && j.Status == jobs.StatusQueued && j.Attempts == 1 && j.LastError != nil {
			jAfter1 = j
			return true
		}
		return false
	}, "flaky job requeued after attempt 1")

	delay1 := jAfter1.RunAt.Sub(fc.Now())
	if delay1 < 8*time.Second || delay1 > 12*time.Second {
		t.Fatalf("attempt 1 jittered backoff = %v, want within [8s, 12s]", delay1)
	}

	// Advancing only 7s (below jitter floor) must NOT trigger retry yet.
	fc.Advance(7 * time.Second)
	jMid, _ := mgr.GetJob(ctx, flakyJob.ID)
	if jMid.Attempts != 1 {
		t.Fatalf("expected attempt 2 not to run before backoff expires, got attempts=%d", jMid.Attempts)
	}

	// Crossing attempt 1's jittered run_at triggers attempt 2 -> fails -> scheduled in [+16s, +24s].
	fc.Advance(6 * time.Second)
	if got := <-attemptDone; got != 2 {
		t.Fatalf("attempt = %d, want 2", got)
	}
	var jAfter2 jobs.Job
	waitForCondition(t, func() bool {
		j, err := mgr.GetJob(ctx, flakyJob.ID)
		if err == nil && j.Status == jobs.StatusQueued && j.Attempts == 2 {
			jAfter2 = j
			return true
		}
		return false
	}, "flaky job requeued after attempt 2")

	delay2 := jAfter2.RunAt.Sub(fc.Now())
	if delay2 < 16*time.Second || delay2 > 24*time.Second {
		t.Fatalf("attempt 2 jittered backoff = %v, want within [16s, 24s]", delay2)
	}

	// Crossing attempt 2's jittered run_at triggers attempt 3 -> succeeds.
	fc.Advance(25 * time.Second)
	if got := <-attemptDone; got != 3 {
		t.Fatalf("attempt = %d, want 3", got)
	}
	waitForCondition(t, func() bool {
		j, err := mgr.GetJob(ctx, flakyJob.ID)
		return err == nil && j.Status == jobs.StatusSucceeded && j.Attempts == 3
	}, "flaky job succeeded on attempt 3")
}

func TestDailyPruningJobsPruneWorkspaceChangesIdempotencyAndAuditLogs(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	start := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	store := openJobsStore(t, t.TempDir(), fc)
	defer store.Close()

	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	syncSvc := wsync.NewService(store, fc)

	mgr, err := jobs.NewManager(jobs.Options{
		Store: store,
		Clock: fc,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := jobs.RegisterMaintenanceJobs(mgr, store, syncSvc, fc, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	// Seed an old workspace_change (35d ago), an expired idempotency_key (25h ago),
	// and an old audit_log (95d ago), plus one fresh row in each table.
	oldChangeTime := start.Add(-35 * 24 * time.Hour).Format(jobs.TimestampFormat)
	freshChangeTime := start.Format(jobs.TimestampFormat)

	oldCh, err := store.WriteQueries().InsertWorkspaceChange(ctx, sqlcgen.InsertWorkspaceChangeParams{
		WorkspaceID:  "ws_1",
		Pillar:       "notes",
		ResourceType: "note",
		ResourceID:   "itm_old",
		Op:           "upsert",
		ChangedAt:    oldChangeTime,
	})
	if err != nil {
		t.Fatalf("insert old workspace_change: %v", err)
	}
	if _, err := store.WriteQueries().InsertWorkspaceChange(ctx, sqlcgen.InsertWorkspaceChangeParams{
		WorkspaceID:  "ws_1",
		Pillar:       "notes",
		ResourceType: "note",
		ResourceID:   "itm_fresh",
		Op:           "upsert",
		ChangedAt:    freshChangeTime,
	}); err != nil {
		t.Fatalf("insert fresh workspace_change: %v", err)
	}

	if err := store.WriteQueries().InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
		WorkspaceID:         "ws_1",
		Method:              "POST",
		Path:                "/api/v1/me/app-passwords",
		Key:                 "expired-key",
		RequestHash:         "hash1",
		ResponseStatus:      201,
		ResponseHeadersJson: "{}",
		ResponseBody:        []byte(`{}`),
		CreatedAt:           start.Add(-48 * time.Hour).Format(jobs.TimestampFormat),
		ExpiresAt:           start.Add(-24 * time.Hour).Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("insert expired idempotency key: %v", err)
	}
	if err := store.WriteQueries().InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
		WorkspaceID:         "ws_1",
		Method:              "POST",
		Path:                "/api/v1/me/app-passwords",
		Key:                 "fresh-key",
		RequestHash:         "hash2",
		ResponseStatus:      201,
		ResponseHeadersJson: "{}",
		ResponseBody:        []byte(`{}`),
		CreatedAt:           start.Format(jobs.TimestampFormat),
		ExpiresAt:           start.Add(48 * time.Hour).Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("insert fresh idempotency key: %v", err)
	}

	if err := store.WriteQueries().InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           id.MustNew(id.PrefixAuditLog),
		WorkspaceID:  sql.NullString{String: "ws_1", Valid: true},
		ActorType:    "user",
		ActorID:      "usr_1",
		Action:       "auth.login",
		MetadataJson: "{}",
		CreatedAt:    start.Add(-95 * 24 * time.Hour).Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("insert old audit_log: %v", err)
	}
	if err := store.WriteQueries().InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           id.MustNew(id.PrefixAuditLog),
		WorkspaceID:  sql.NullString{String: "ws_1", Valid: true},
		ActorType:    "user",
		ActorID:      "usr_1",
		Action:       "auth.login",
		MetadataJson: "{}",
		CreatedAt:    start.Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("insert fresh audit_log: %v", err)
	}

	// Advance clock 24h so the daily pruning scheduler fires all 3 pruning jobs.
	fc.Advance(24 * time.Hour)

	waitForCondition(t, func() bool {
		idemCount, err1 := store.Queries().CountIdempotencyKeys(ctx)
		auditCount, err2 := store.Queries().CountAuditLogs(ctx)
		_, err3 := syncSvc.ListChanges(ctx, wsync.ListParams{WorkspaceID: "ws_1", Since: 0})
		return err1 == nil && idemCount == 1 &&
			err2 == nil && auditCount == 1 &&
			errors.Is(err3, wsync.ErrCursorExpired)
	}, "all three daily pruning jobs to prune expired rows and advance sync horizon")

	// Verify fresh workspace_change after oldCh.Seq is still present.
	res, err := syncSvc.ListChanges(ctx, wsync.ListParams{WorkspaceID: "ws_1", Since: oldCh.Seq})
	if err != nil {
		t.Fatalf("ListChanges(since=oldCh.Seq): %v", err)
	}
	if len(res.Items) != 1 || res.Items[0].ResourceID != "itm_fresh" {
		t.Fatalf("expected only itm_fresh remaining, got %+v", res.Items)
	}
}

func TestDailyPruningSurvivesFrequentRestarts(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	dataDir := t.TempDir()
	t0 := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}

	// Boot 1 at t0: schedules durable daily pruning jobs at t0+24h and seeds expired rows.
	fc1 := clock.NewFake(t0)
	store1 := openJobsStore(t, dataDir, fc1)
	sync1 := wsync.NewService(store1, fc1)
	mgr1, err := jobs.NewManager(jobs.Options{Store: store1, Clock: fc1})
	if err != nil {
		t.Fatalf("NewManager(1): %v", err)
	}
	if err := jobs.RegisterMaintenanceJobs(mgr1, store1, sync1, fc1, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs(1): %v", err)
	}
	if err := mgr1.Start(ctx); err != nil {
		t.Fatalf("Start(1): %v", err)
	}
	if _, err := store1.WriteQueries().InsertWorkspaceChange(ctx, sqlcgen.InsertWorkspaceChangeParams{
		WorkspaceID: "ws_1", Pillar: "notes", ResourceType: "note", ResourceID: "itm_old",
		Op: "upsert", ChangedAt: t0.Add(-35 * 24 * time.Hour).Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("seed old workspace_change: %v", err)
	}
	if err := store1.WriteQueries().InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
		WorkspaceID: "ws_1", Method: "POST", Path: "/api/v1/test", Key: "exp-k",
		RequestHash: "h", ResponseStatus: 200, ResponseHeadersJson: "{}", ResponseBody: []byte(`{}`),
		CreatedAt: t0.Add(-48 * time.Hour).Format(jobs.TimestampFormat),
		ExpiresAt: t0.Add(-24 * time.Hour).Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("seed old idempotency_key: %v", err)
	}
	if err := store1.WriteQueries().InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID: id.MustNew(id.PrefixAuditLog), ActorType: "user", ActorID: "usr_1",
		Action: "auth.login", MetadataJson: "{}", CreatedAt: t0.Add(-95 * 24 * time.Hour).Format(jobs.TimestampFormat),
	}); err != nil {
		t.Fatalf("seed old audit_log: %v", err)
	}
	_ = mgr1.Shutdown(ctx)
	_ = store1.Close()

	// Boot 2 at t0+23h: restarts before 24h elapses; durable run_at (t0+24h) MUST NOT reset.
	fc2 := clock.NewFake(t0.Add(23 * time.Hour))
	store2 := openJobsStore(t, dataDir, fc2)
	sync2 := wsync.NewService(store2, fc2)
	mgr2, err := jobs.NewManager(jobs.Options{Store: store2, Clock: fc2})
	if err != nil {
		t.Fatalf("NewManager(2): %v", err)
	}
	if err := jobs.RegisterMaintenanceJobs(mgr2, store2, sync2, fc2, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs(2): %v", err)
	}
	if err := mgr2.Start(ctx); err != nil {
		t.Fatalf("Start(2): %v", err)
	}
	_ = mgr2.Shutdown(ctx)
	_ = store2.Close()

	// Boot 3 at t0+47h: durable run_at (t0+24h) is now overdue, so pruning executes immediately on boot.
	fc3 := clock.NewFake(t0.Add(47 * time.Hour))
	store3 := openJobsStore(t, dataDir, fc3)
	defer store3.Close()
	sync3 := wsync.NewService(store3, fc3)
	mgr3, err := jobs.NewManager(jobs.Options{Store: store3, Clock: fc3})
	if err != nil {
		t.Fatalf("NewManager(3): %v", err)
	}
	if err := jobs.RegisterMaintenanceJobs(mgr3, store3, sync3, fc3, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs(3): %v", err)
	}
	if err := mgr3.Start(ctx); err != nil {
		t.Fatalf("Start(3): %v", err)
	}
	defer func() { _ = mgr3.Shutdown(context.Background()) }()

	waitForCondition(t, func() bool {
		idemN, e1 := store3.Queries().CountIdempotencyKeys(ctx)
		auditN, e2 := store3.Queries().CountAuditLogs(ctx)
		_, e3 := sync3.ListChanges(ctx, wsync.ListParams{WorkspaceID: "ws_1", Since: 0})
		return e1 == nil && idemN == 0 && e2 == nil && auditN == 0 && errors.Is(e3, wsync.ErrCursorExpired)
	}, "overdue daily pruning jobs to run immediately after restarts")
}

func TestUniquePerClaimLeaseTokenPreventsStaleClobberAndNotifiesOnLeaseExpiry(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	t0 := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(t0)
	store := openJobsStore(t, t.TempDir(), fc)
	defer store.Close()

	mgr, err := jobs.NewManager(jobs.Options{
		Store:         store,
		Clock:         fc,
		IOConcurrency: 2,
		LeaseDuration: 30 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	updates := make(chan jobs.Job, 16)
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		updates <- j
	})

	attempt1Started := make(chan struct{})
	attempt1Release := make(chan struct{})
	attempt1ProgressErr := make(chan error, 1)
	attempt2Started := make(chan struct{})
	attempt2Release := make(chan struct{})

	var callCount atomic.Int32
	if err := mgr.Register("test.stale_lease", jobs.PoolIO, func(hctx context.Context, rc jobs.RunContext) error {
		n := callCount.Add(1)
		if n == 1 {
			close(attempt1Started)
			<-attempt1Release
			attempt1ProgressErr <- rc.UpdateProgress(context.Background(), []byte(`{"pct":99}`))
			return nil // stale worker tries to complete after lease was reclaimed
		}
		close(attempt2Started)
		<-attempt2Release
		return nil
	}); err != nil {
		t.Fatalf("Register: %v", err)
	}

	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	job, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_lease",
		Pool:        jobs.PoolIO,
		Kind:        "test.stale_lease",
		MaxAttempts: 3,
	})
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	waitForSignal(t, attempt1Started, "attempt 1 started")

	// Force lease expiry directly in SQLite (simulating delayed/failed heartbeat)
	// and wake the same Manager so the same process reclaims attempt 2.
	expiredAt := t0.Add(-1 * time.Second).Format(jobs.TimestampFormat)
	if _, err := store.Writer().ExecContext(ctx, `UPDATE jobs SET lease_expires_at = ? WHERE id = ?`, expiredAt, job.ID); err != nil {
		t.Fatalf("expire lease in sqlite: %v", err)
	}
	mgr.Wake()
	waitForSignal(t, attempt2Started, "attempt 2 reclaimed by same process")

	// Release stale attempt 1 while attempt 2 is actively running.
	close(attempt1Release)
	if perr := <-attempt1ProgressErr; !errors.Is(perr, jobs.ErrLeaseLost) {
		t.Fatalf("stale UpdateProgress err = %v, want ErrLeaseLost", perr)
	}

	// Job must STILL be running attempt 2 (not clobbered to succeeded by stale attempt 1).
	jMid, err := mgr.GetJob(ctx, job.ID)
	if err != nil {
		t.Fatalf("GetJob(mid): %v", err)
	}
	if jMid.Status != jobs.StatusRunning || jMid.Attempts != 2 {
		t.Fatalf("stale worker clobbered reclaimed job: got %+v, want running attempts=2", jMid)
	}

	// Release attempt 2 and verify clean completion.
	close(attempt2Release)
	waitForCondition(t, func() bool {
		j, err := mgr.GetJob(ctx, job.ID)
		return err == nil && j.Status == jobs.StatusSucceeded && j.Attempts == 2
	}, "attempt 2 succeeded")

	// Verify lease-expiry requeue emitted a job.updated event (L5).
	var sawRequeuedEvent bool
	for len(updates) > 0 {
		u := <-updates
		if u.ID == job.ID && u.Status == jobs.StatusQueued && u.Attempts == 1 {
			sawRequeuedEvent = true
		}
	}
	if !sawRequeuedEvent {
		t.Fatal("expected job.updated SSE notification when expired lease was requeued")
	}
}

func TestRegisterOnFailedRunsAtomicallyForErrorsAndExpiredLeases(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	t0 := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(t0)
	store := openJobsStore(t, t.TempDir(), fc)
	defer store.Close()

	mgr, err := jobs.NewManager(jobs.Options{
		Store:         store,
		Clock:         fc,
		IOConcurrency: 2,
		LeaseDuration: 30 * time.Second,
		BaseBackoff:   5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	type failEvent struct {
		job   jobs.Job
		cause error
	}
	errEvents := make(chan failEvent, 4)
	leaseEvents := make(chan failEvent, 4)
	staleEvents := make(chan failEvent, 4)
	jobUpdates := make(chan jobs.Job, 64)
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		jobUpdates <- j
	})

	// 1. Plain error on every attempt (with one simulated on-failed DB error to prove atomic rollback).
	var errAttempts atomic.Int32
	var failHookOnce atomic.Bool
	failHookOnce.Store(true)
	hookRolledBack := make(chan struct{})
	wantErr := errors.New("boom on every attempt")
	if err := mgr.Register("test.always_err", jobs.PoolIO, func(_ context.Context, _ jobs.RunContext) error {
		errAttempts.Add(1)
		return wantErr
	}); err != nil {
		t.Fatalf("Register(always_err): %v", err)
	}
	if err := mgr.RegisterOnFailed("test.always_err", func(txCtx context.Context, _ *sqlcgen.Queries, job jobs.Job, cause error) error {
		if failHookOnce.Swap(false) {
			close(hookRolledBack)
			return errors.New("transient hook error")
		}
		db.AfterCommit(txCtx, func() {
			errEvents <- failEvent{job: job, cause: cause}
		})
		return nil
	}); err != nil {
		t.Fatalf("RegisterOnFailed(always_err): %v", err)
	}

	// 2. Lease expiry at max attempts.
	leaseStarted := make(chan struct{})
	leaseRelease := make(chan struct{})
	if err := mgr.Register("test.lease_exhaust", jobs.PoolIO, func(hctx context.Context, _ jobs.RunContext) error {
		close(leaseStarted)
		select {
		case <-leaseRelease:
			return nil
		case <-hctx.Done():
			return hctx.Err()
		}
	}); err != nil {
		t.Fatalf("Register(lease_exhaust): %v", err)
	}
	if err := mgr.RegisterOnFailed("test.lease_exhaust", func(txCtx context.Context, _ *sqlcgen.Queries, job jobs.Job, cause error) error {
		db.AfterCommit(txCtx, func() {
			leaseEvents <- failEvent{job: job, cause: cause}
		})
		return nil
	}); err != nil {
		t.Fatalf("RegisterOnFailed(lease_exhaust): %v", err)
	}

	// 3. Stale worker losing its lease before returning a permanent error must NOT trigger OnFailed.
	stale1Started := make(chan struct{})
	stale1Release := make(chan struct{})
	stale2Started := make(chan struct{})
	stale2Release := make(chan struct{})
	var staleCalls atomic.Int32
	if err := mgr.Register("test.stale_fail", jobs.PoolIO, func(hctx context.Context, _ jobs.RunContext) error {
		if staleCalls.Add(1) == 1 {
			close(stale1Started)
			select {
			case <-stale1Release:
			case <-hctx.Done():
				return hctx.Err()
			}
			return jobs.Permanent(errors.New("stale worker error"))
		}
		close(stale2Started)
		select {
		case <-stale2Release:
		case <-hctx.Done():
			return hctx.Err()
		}
		return nil
	}); err != nil {
		t.Fatalf("Register(stale_fail): %v", err)
	}
	if err := mgr.RegisterOnFailed("test.stale_fail", func(_ context.Context, _ *sqlcgen.Queries, job jobs.Job, cause error) error {
		staleEvents <- failEvent{job: job, cause: cause}
		return nil
	}); err != nil {
		t.Fatalf("RegisterOnFailed(stale_fail): %v", err)
	}

	// 4. Permanently broken OnFailed hook during lease recovery must not stall PoolIO.
	brokenStarted := make(chan struct{})
	brokenRelease := make(chan struct{})
	if err := mgr.Register("test.broken_hook", jobs.PoolIO, func(hctx context.Context, _ jobs.RunContext) error {
		close(brokenStarted)
		select {
		case <-brokenRelease:
			return nil
		case <-hctx.Done():
			return hctx.Err()
		}
	}); err != nil {
		t.Fatalf("Register(broken_hook): %v", err)
	}
	if err := mgr.RegisterOnFailed("test.broken_hook", func(_ context.Context, _ *sqlcgen.Queries, _ jobs.Job, _ error) error {
		return errors.New("persistent hook failure")
	}); err != nil {
		t.Fatalf("RegisterOnFailed(broken_hook): %v", err)
	}
	if err := mgr.Register("test.after_broken", jobs.PoolIO, func(_ context.Context, _ jobs.RunContext) error {
		return nil
	}); err != nil {
		t.Fatalf("Register(after_broken): %v", err)
	}

	// 5. Hook failure on a jobs.Permanent error with attempts remaining must commit FailJob (no retry).
	var permCalls atomic.Int32
	if err := mgr.Register("test.perm_hook_err", jobs.PoolIO, func(_ context.Context, _ jobs.RunContext) error {
		permCalls.Add(1)
		return jobs.Permanent(errors.New("permanent failure"))
	}); err != nil {
		t.Fatalf("Register(perm_hook_err): %v", err)
	}
	if err := mgr.RegisterOnFailed("test.perm_hook_err", func(_ context.Context, _ *sqlcgen.Queries, _ jobs.Job, _ error) error {
		return errors.New("hook error on permanent failure")
	}); err != nil {
		t.Fatalf("RegisterOnFailed(perm_hook_err): %v", err)
	}

	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	var releaseOnce, stale1Once, stale2Once, brokenOnce sync.Once
	releaseLease := func() { releaseOnce.Do(func() { close(leaseRelease) }) }
	releaseStale1 := func() { stale1Once.Do(func() { close(stale1Release) }) }
	releaseStale2 := func() { stale2Once.Do(func() { close(stale2Release) }) }
	releaseBroken := func() { brokenOnce.Do(func() { close(brokenRelease) }) }
	defer func() {
		releaseLease()
		releaseStale1()
		releaseStale2()
		releaseBroken()
		_ = mgr.Shutdown(context.Background())
	}()

	waitChan := func(ch <-chan struct{}, desc string) {
		t.Helper()
		select {
		case <-ch:
		case <-t.Context().Done():
			t.Fatalf("context ended waiting for %s: %v", desc, t.Context().Err())
		}
	}
	waitFailEvent := func(ch <-chan failEvent, desc string) failEvent {
		t.Helper()
		select {
		case ev := <-ch:
			return ev
		case <-t.Context().Done():
			t.Fatalf("context ended waiting for %s: %v", desc, t.Context().Err())
			return failEvent{}
		}
	}
	waitJobStatus := func(jobID string, want jobs.Status, wantAttempts int64, desc string) {
		t.Helper()
		for {
			select {
			case u := <-jobUpdates:
				if u.ID == jobID && u.Status == want && (wantAttempts == 0 || u.Attempts == wantAttempts) {
					return
				}
			case <-t.Context().Done():
				t.Fatalf("context ended waiting for %s: %v", desc, t.Context().Err())
			}
		}
	}

	// Exercise case 1: attempt 1 fails -> backoff -> attempt 2 fails, hook fails once (rollback keeps job running),
	// then lease expires at max_attempts and hook succeeds atomically with FailExpiredLeasedJobsAtMaxAttempts.
	j1, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolIO,
		Kind:        "test.always_err",
		MaxAttempts: 2,
	})
	if err != nil {
		t.Fatalf("Enqueue(always_err): %v", err)
	}
	waitJobStatus(j1.ID, jobs.StatusQueued, 1, "always_err requeued after attempt 1")
	fc.Advance(10 * time.Second)
	mgr.Wake()
	waitChan(hookRolledBack, "always_err attempt 2 hook rolled back once")
	// Once its lease expires, recovery invokes OnFailed again and succeeds.
	fc.Advance(35 * time.Second)
	mgr.Wake()
	if ev := waitFailEvent(errEvents, "recovery OnFailed event"); ev.job.ID != j1.ID || !errors.Is(ev.cause, jobs.ErrLeaseExpired) {
		t.Fatalf("recovery fail event = %+v, want job %s with ErrLeaseExpired", ev, j1.ID)
	}

	// Now enqueue a second always_err job where OnFailed succeeds directly inside finishFailed.
	j1b, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolIO,
		Kind:        "test.always_err",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("Enqueue(always_err 2): %v", err)
	}
	if ev := waitFailEvent(errEvents, "finishFailed OnFailed event"); ev.job.ID != j1b.ID || !errors.Is(ev.cause, wantErr) || ev.job.Status != jobs.StatusFailed {
		t.Fatalf("finishFailed event = %+v, want job %s failed with %v", ev, j1b.ID, wantErr)
	}

	// Exercise case 2: lease expires at max_attempts = 1.
	j2, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolIO,
		Kind:        "test.lease_exhaust",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("Enqueue(lease_exhaust): %v", err)
	}
	waitChan(leaseStarted, "lease_exhaust started")
	expiredAt := fc.Now().UTC().Add(-1 * time.Second).Format(jobs.TimestampFormat)
	if _, err := store.Writer().ExecContext(ctx, `UPDATE jobs SET lease_expires_at = ? WHERE id = ?`, expiredAt, j2.ID); err != nil {
		t.Fatalf("expire lease: %v", err)
	}
	mgr.Wake()
	if ev := waitFailEvent(leaseEvents, "lease_exhaust OnFailed event"); ev.job.ID != j2.ID || !errors.Is(ev.cause, jobs.ErrLeaseExpired) || ev.job.Status != jobs.StatusFailed {
		t.Fatalf("lease_exhaust event = %+v, want job %s failed with ErrLeaseExpired", ev, j2.ID)
	}
	// Release case 2's stalled worker so its IO pool slot is free for subsequent cases.
	releaseLease()

	// Exercise case 3: stale worker losing lease before permanent error must NOT fire OnFailed.
	j3, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolIO,
		Kind:        "test.stale_fail",
		MaxAttempts: 2,
	})
	if err != nil {
		t.Fatalf("Enqueue(stale_fail): %v", err)
	}
	waitChan(stale1Started, "stale_fail attempt 1 started")
	expiredAt = fc.Now().UTC().Add(-1 * time.Second).Format(jobs.TimestampFormat)
	if _, err := store.Writer().ExecContext(ctx, `UPDATE jobs SET lease_expires_at = ? WHERE id = ?`, expiredAt, j3.ID); err != nil {
		t.Fatalf("expire stale_fail lease: %v", err)
	}
	mgr.Wake()
	waitChan(stale2Started, "stale_fail attempt 2 started")
	releaseStale1()
	releaseStale2()
	waitJobStatus(j3.ID, jobs.StatusSucceeded, 2, "stale_fail attempt 2 succeeded")

	// Exercise case 4: a persistently failing hook during lease recovery does not stall PoolIO.
	j4, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolIO,
		Kind:        "test.broken_hook",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("Enqueue(broken_hook): %v", err)
	}
	waitChan(brokenStarted, "broken_hook started")
	expiredAt = fc.Now().UTC().Add(-1 * time.Second).Format(jobs.TimestampFormat)
	if _, err := store.Writer().ExecContext(ctx, `UPDATE jobs SET lease_expires_at = ? WHERE id = ?`, expiredAt, j4.ID); err != nil {
		t.Fatalf("expire broken_hook lease: %v", err)
	}
	jAfter, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolIO,
		Kind:        "test.after_broken",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("Enqueue(after_broken): %v", err)
	}
	waitJobStatus(j4.ID, jobs.StatusFailed, 1, "broken_hook failed despite hook error")
	waitJobStatus(jAfter.ID, jobs.StatusSucceeded, 1, "after_broken succeeded on same pool")
	releaseBroken()

	// Exercise case 5: a hook failure on a jobs.Permanent error commits FailJob without retrying.
	j5, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolIO,
		Kind:        "test.perm_hook_err",
		MaxAttempts: 3,
	})
	if err != nil {
		t.Fatalf("Enqueue(perm_hook_err): %v", err)
	}
	waitJobStatus(j5.ID, jobs.StatusFailed, 1, "perm_hook_err failed without retry")
	fc.Advance(35 * time.Second)
	mgr.Wake()
	if got := permCalls.Load(); got != 1 {
		t.Fatalf("perm_hook_err ran %d times, want 1 (permanent failure must not retry)", got)
	}

	// Shutdown drains all in-flight handlers (including stale attempt 1's finishFailed)
	// before asserting staleEvents stayed empty.
	if err := mgr.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	select {
	case ev := <-staleEvents:
		t.Fatalf("stale worker unexpectedly fired OnFailed: %+v", ev)
	default:
	}
}

func TestJobsDeferAndRunNowByKind(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	now := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(now)
	store := openJobsStore(t, t.TempDir(), fc)
	t.Cleanup(func() { _ = store.Close() })

	mgr, err := jobs.NewManager(jobs.Options{
		Store:                  store,
		Clock:                  fc,
		MaintenanceConcurrency: 1,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(shutdownCtx)
	})

	var waiting atomic.Bool
	waiting.Store(true)
	if err := mgr.Register("test.deferred", jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
		if waiting.Load() {
			return jobs.Defer(10*time.Second, waiting.Load)
		}
		return nil
	}); err != nil {
		t.Fatalf("Register(test.deferred): %v", err)
	}

	otherDone := make(chan struct{}, 1)
	if err := mgr.Register("test.other", jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
		select {
		case otherDone <- struct{}{}:
		default:
		}
		return nil
	}); err != nil {
		t.Fatalf("Register(test.other): %v", err)
	}

	var clearedCalls atomic.Int32
	if err := mgr.Register("test.already_ready", jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
		if clearedCalls.Add(1) == 1 {
			return jobs.Defer(10*time.Second, func() bool { return false })
		}
		return nil
	}); err != nil {
		t.Fatalf("Register(test.already_ready): %v", err)
	}

	deferredCh := make(chan jobs.Job, 4)
	succeededCh := make(chan jobs.Job, 4)
	mgr.SetOnJobUpdated(func(job jobs.Job) {
		switch job.Status {
		case jobs.StatusQueued:
			if job.Kind == "test.deferred" && job.RunAt.After(now) {
				select {
				case deferredCh <- job:
				default:
				}
			}
		case jobs.StatusSucceeded:
			if job.Kind == "test.deferred" || job.Kind == "test.already_ready" {
				select {
				case succeededCh <- job:
				default:
				}
			}
		}
	})

	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}

	j1, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolMaintenance,
		Kind:        "test.deferred",
		MaxAttempts: 3,
	})
	if err != nil {
		t.Fatalf("Enqueue(test.deferred): %v", err)
	}

	select {
	case ev := <-deferredCh:
		if ev.ID != j1.ID || ev.Attempts != 0 || ev.LastError != nil || !ev.RunAt.Equal(now.Add(10*time.Second)) {
			t.Fatalf("unexpected deferred event: %+v", ev)
		}
	case <-ctx.Done():
		t.Fatalf("timed out waiting for deferred job update: %v", ctx.Err())
	}

	// The single PoolMaintenance slot is free while j1 is deferred.
	if _, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolMaintenance,
		Kind:        "test.other",
	}); err != nil {
		t.Fatalf("Enqueue(test.other): %v", err)
	}
	select {
	case <-otherDone:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for test.other while j1 was deferred: %v", ctx.Err())
	}

	// Waking by kind runs j1 immediately on the frozen clock with Attempts == 1.
	waiting.Store(false)
	if err := mgr.RunNowByKind(ctx, "ws_1", "test.deferred"); err != nil {
		t.Fatalf("RunNowByKind: %v", err)
	}
	select {
	case ev := <-succeededCh:
		if ev.ID != j1.ID || ev.Attempts != 1 {
			t.Fatalf("unexpected j1 completion: %+v", ev)
		}
	case <-ctx.Done():
		t.Fatalf("timed out waiting for j1 completion: %v", ctx.Err())
	}

	// If stillWaiting returns false right after deferring, the job resumes
	// immediately without waiting for RunNowByKind or clock advancement.
	j2, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolMaintenance,
		Kind:        "test.already_ready",
		MaxAttempts: 3,
	})
	if err != nil {
		t.Fatalf("Enqueue(test.already_ready): %v", err)
	}
	select {
	case ev := <-succeededCh:
		if ev.ID != j2.ID || ev.Attempts != 1 {
			t.Fatalf("unexpected j2 completion: %+v", ev)
		}
	case <-ctx.Done():
		t.Fatalf("timed out waiting for j2 completion: %v", ctx.Err())
	}
}

func TestRunContextRenewLease(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	now := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(now)
	store := openJobsStore(t, t.TempDir(), fc)
	t.Cleanup(func() { _ = store.Close() })

	mgr, err := jobs.NewManager(jobs.Options{
		Store:                  store,
		Clock:                  fc,
		MaintenanceConcurrency: 1,
		LeaseDuration:          30 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(shutdownCtx)
	})

	started := make(chan string, 1)
	advanceDone := make(chan struct{})
	renewedOK := make(chan time.Time, 1)
	cancelDone := make(chan struct{})
	cancelErrCh := make(chan error, 1)

	if err := mgr.Register("test.renew_lease", jobs.PoolMaintenance, func(hctx context.Context, rc jobs.RunContext) error {
		started <- rc.Job.ID
		<-advanceDone
		if err := rc.RenewLease(hctx); err != nil {
			return err
		}
		var rawExp string
		if err := store.Reader().QueryRowContext(hctx, `SELECT lease_expires_at FROM jobs WHERE id = ?`, rc.Job.ID).Scan(&rawExp); err != nil {
			return err
		}
		exp, err := time.Parse(time.RFC3339Nano, rawExp)
		if err != nil {
			return err
		}
		renewedOK <- exp

		<-cancelDone
		cancelErrCh <- rc.RenewLease(hctx)
		return jobs.ErrJobCancelled
	}); err != nil {
		t.Fatalf("Register: %v", err)
	}

	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}

	j, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_1",
		Pool:        jobs.PoolMaintenance,
		Kind:        "test.renew_lease",
		MaxAttempts: 2,
	})
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}

	select {
	case id := <-started:
		if id != j.ID {
			t.Fatalf("started job id = %s, want %s", id, j.ID)
		}
	case <-ctx.Done():
		t.Fatalf("waiting for job start: %v", ctx.Err())
	}

	// Advance clock by 20s and explicitly renew lease -> lease must extend to now+50s.
	fc.Advance(20 * time.Second)
	close(advanceDone)

	select {
	case exp := <-renewedOK:
		wantExp := now.Add(50 * time.Second)
		if !exp.Equal(wantExp) {
			t.Fatalf("renewed lease_expires_at = %s, want %s", exp, wantExp)
		}
	case <-ctx.Done():
		t.Fatalf("waiting for lease renewal: %v", ctx.Err())
	}

	// Request Admin cancellation -> next RenewLease must report ErrJobCancelled.
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		_, _, cerr := mgr.CancelJobTx(txCtx, q, j.ID)
		return cerr
	}); err != nil {
		t.Fatalf("CancelJobTx: %v", err)
	}
	close(cancelDone)

	select {
	case rerr := <-cancelErrCh:
		if !errors.Is(rerr, jobs.ErrJobCancelled) {
			t.Fatalf("RenewLease after cancel = %v, want ErrJobCancelled", rerr)
		}
	case <-ctx.Done():
		t.Fatalf("waiting for cancel renew result: %v", ctx.Err())
	}
}

func TestJobsDeferWithProgress(t *testing.T) {
	t.Parallel()

	t.Run("resets attempts and clears last_error across more than 5 non-consecutive errors", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
		fc := clock.NewFake(now)
		store := openJobsStore(t, t.TempDir(), fc)
		t.Cleanup(func() { _ = store.Close() })

		mgr, err := jobs.NewManager(jobs.Options{
			Store:                  store,
			Clock:                  fc,
			MaintenanceConcurrency: 1,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		t.Cleanup(func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = mgr.Shutdown(shutdownCtx)
		})

		// 3 slices: slice 0 fails 3 times then succeeds + DeferWithProgress,
		// slice 1 fails 3 times (6 total errors > MaxAttempts=5!) then succeeds + DeferWithProgress,
		// slice 2 succeeds.
		var (
			mu              sync.Mutex
			slice           = 0
			failuresInSlice = 0
		)
		if err := mgr.Register("test.progress_defer", jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
			mu.Lock()
			defer mu.Unlock()
			if slice < 2 && failuresInSlice < 3 {
				failuresInSlice++
				return fmt.Errorf("transient error on slice %d try %d", slice, failuresInSlice)
			}
			if slice < 2 {
				slice++
				failuresInSlice = 0
				return jobs.DeferWithProgress(10*time.Second, nil)
			}
			return nil
		}); err != nil {
			t.Fatalf("Register: %v", err)
		}

		updates := make(chan jobs.Job, 64)
		mgr.SetOnJobUpdated(func(job jobs.Job) {
			if job.Kind == "test.progress_defer" {
				updates <- job
			}
		})

		if err := mgr.Start(ctx); err != nil {
			t.Fatalf("Start: %v", err)
		}

		j, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
			WorkspaceID: "ws_1",
			Pool:        jobs.PoolMaintenance,
			Kind:        "test.progress_defer",
			MaxAttempts: 5,
		})
		if err != nil {
			t.Fatalf("Enqueue: %v", err)
		}

		progressDefersObserved := 0
		for {
			select {
			case upd := <-updates:
				if upd.Status == jobs.StatusSucceeded {
					if progressDefersObserved != 2 {
						t.Fatalf("progress defers observed = %d, want 2", progressDefersObserved)
					}
					return
				}
				if upd.Status == jobs.StatusFailed {
					t.Fatalf("job unexpectedly failed after non-consecutive transient errors (attempts=%d err=%v)", upd.Attempts, upd.LastError)
				}
				if upd.Status == jobs.StatusQueued && upd.RunAt.After(fc.Now()) {
					if upd.Attempts == 0 {
						// This was a progress-aware defer: verify both notification and SQLite row cleared attempts and last_error.
						if upd.LastError != nil {
							t.Fatalf("progress defer update kept last_error = %q, want nil", *upd.LastError)
						}
						persisted, gerr := mgr.GetJob(ctx, j.ID)
						if gerr != nil {
							t.Fatalf("GetJob: %v", gerr)
						}
						if persisted.Attempts != 0 || persisted.LastError != nil {
							t.Fatalf("persisted job after DeferWithProgress = (attempts=%d last_error=%v), want (0, nil)", persisted.Attempts, persisted.LastError)
						}
						progressDefersObserved++
					}
					// Advance clock past either backoff or defer delay and wake deterministically.
					fc.Advance(upd.RunAt.Sub(fc.Now()) + time.Second)
					mgr.Wake()
				}
			case <-ctx.Done():
				t.Fatalf("timed out waiting for progress-defer job: %v", ctx.Err())
			}
		}
	})

	t.Run("five consecutive failures on stuck slice still fail at 5 of 5", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
		fc := clock.NewFake(now)
		store := openJobsStore(t, t.TempDir(), fc)
		t.Cleanup(func() { _ = store.Close() })

		mgr, err := jobs.NewManager(jobs.Options{
			Store:                  store,
			Clock:                  fc,
			MaintenanceConcurrency: 1,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		t.Cleanup(func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = mgr.Shutdown(shutdownCtx)
		})

		// Slice 0 fails twice then succeeds + DeferWithProgress (resetting attempts to 0),
		// then slice 1 fails forever and must permanently fail at 5/5.
		var calls atomic.Int32
		if err := mgr.Register("test.stuck_slice", jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
			n := calls.Add(1)
			switch {
			case n <= 2:
				return errors.New("slice 0 transient")
			case n == 3:
				return jobs.DeferWithProgress(10*time.Second, nil)
			default:
				return errors.New("slice 1 stuck")
			}
		}); err != nil {
			t.Fatalf("Register: %v", err)
		}

		updates := make(chan jobs.Job, 64)
		mgr.SetOnJobUpdated(func(job jobs.Job) {
			if job.Kind == "test.stuck_slice" {
				updates <- job
			}
		})

		if err := mgr.Start(ctx); err != nil {
			t.Fatalf("Start: %v", err)
		}
		j, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
			WorkspaceID: "ws_1",
			Pool:        jobs.PoolMaintenance,
			Kind:        "test.stuck_slice",
			MaxAttempts: 5,
		})
		if err != nil {
			t.Fatalf("Enqueue: %v", err)
		}

		for {
			select {
			case upd := <-updates:
				if upd.Status == jobs.StatusFailed {
					if upd.Attempts != 5 {
						t.Fatalf("failed attempts = %d, want 5", upd.Attempts)
					}
					if upd.LastError == nil || *upd.LastError != "slice 1 stuck" {
						t.Fatalf("failed last_error = %v, want 'slice 1 stuck'", upd.LastError)
					}
					if got := calls.Load(); got != 8 {
						t.Fatalf("total handler calls = %d, want 8 (2 fail + 1 progress defer + 5 consecutive fails)", got)
					}
					persisted, gerr := mgr.GetJob(ctx, j.ID)
					if gerr != nil || persisted.Status != jobs.StatusFailed || persisted.Attempts != 5 {
						t.Fatalf("persisted failed job = (%+v, %v), want failed 5/5", persisted, gerr)
					}
					return
				}
				if upd.Status == jobs.StatusQueued && upd.RunAt.After(fc.Now()) {
					fc.Advance(upd.RunAt.Sub(fc.Now()) + time.Second)
					mgr.Wake()
				}
			case <-ctx.Done():
				t.Fatalf("timed out waiting for stuck job failure: %v", ctx.Err())
			}
		}
	})

	t.Run("wait-only defer preserves accumulated attempts and last_error", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
		fc := clock.NewFake(now)
		store := openJobsStore(t, t.TempDir(), fc)
		t.Cleanup(func() { _ = store.Close() })

		mgr, err := jobs.NewManager(jobs.Options{
			Store:                  store,
			Clock:                  fc,
			MaintenanceConcurrency: 1,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		t.Cleanup(func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = mgr.Shutdown(shutdownCtx)
		})

		var calls atomic.Int32
		if err := mgr.Register("test.wait_defer", jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
			n := calls.Add(1)
			switch n {
			case 1, 2:
				return errors.New("prior transient failure")
			case 3:
				return jobs.Defer(10*time.Second, func() bool { return true })
			default:
				return errors.New("still failing")
			}
		}); err != nil {
			t.Fatalf("Register: %v", err)
		}

		updates := make(chan jobs.Job, 64)
		mgr.SetOnJobUpdated(func(job jobs.Job) {
			if job.Kind == "test.wait_defer" {
				updates <- job
			}
		})

		if err := mgr.Start(ctx); err != nil {
			t.Fatalf("Start: %v", err)
		}
		j, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
			WorkspaceID: "ws_1",
			Pool:        jobs.PoolMaintenance,
			Kind:        "test.wait_defer",
			MaxAttempts: 5,
		})
		if err != nil {
			t.Fatalf("Enqueue: %v", err)
		}

		checkedWaitDefer := false
		for {
			select {
			case upd := <-updates:
				if upd.Status == jobs.StatusFailed {
					if !checkedWaitDefer {
						t.Fatal("never observed wait-only defer")
					}
					// 2 prior fails + 1 wait-only defer + 3 more fails = 6 calls, failing at 5/5.
					if upd.Attempts != 5 || calls.Load() != 6 {
						t.Fatalf("final failed state = (attempts=%d calls=%d), want (5, 6)", upd.Attempts, calls.Load())
					}
					return
				}
				if upd.Status == jobs.StatusQueued && upd.RunAt.After(fc.Now()) {
					if calls.Load() == 3 && !checkedWaitDefer {
						checkedWaitDefer = true
						if upd.Attempts != 2 || upd.LastError == nil || *upd.LastError != "prior transient failure" {
							t.Fatalf("wait-only defer update = (attempts=%d last_error=%v), want (2, 'prior transient failure')", upd.Attempts, upd.LastError)
						}
						persisted, gerr := mgr.GetJob(ctx, j.ID)
						if gerr != nil {
							t.Fatalf("GetJob: %v", gerr)
						}
						if persisted.Attempts != 2 || persisted.LastError == nil || *persisted.LastError != "prior transient failure" {
							t.Fatalf("persisted job after wait-only defer = (attempts=%d last_error=%v), want (2, 'prior transient failure')", persisted.Attempts, persisted.LastError)
						}
					}
					fc.Advance(upd.RunAt.Sub(fc.Now()) + time.Second)
					mgr.Wake()
				}
			case <-ctx.Done():
				t.Fatalf("timed out waiting for wait-only defer test: %v", ctx.Err())
			}
		}
	})

	t.Run("cancellation and lease loss remain atomic on DeferWithProgress", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
		fc := clock.NewFake(now)
		store := openJobsStore(t, t.TempDir(), fc)
		t.Cleanup(func() { _ = store.Close() })

		mgr, err := jobs.NewManager(jobs.Options{
			Store:                  store,
			Clock:                  fc,
			MaintenanceConcurrency: 2,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		t.Cleanup(func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = mgr.Shutdown(shutdownCtx)
		})

		// 1. Cancellation races with DeferWithProgress: job must transition atomically to StatusCancelled.
		cancelStarted := make(chan struct{}, 1)
		cancelRelease := make(chan struct{})
		if err := mgr.Register("test.progress_cancel", jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
			select {
			case cancelStarted <- struct{}{}:
			default:
			}
			<-cancelRelease
			return jobs.DeferWithProgress(10*time.Second, nil)
		}); err != nil {
			t.Fatalf("Register(cancel): %v", err)
		}

		// 2. Lease loss races with DeferWithProgress: stolen lease must not be overwritten.
		leaseStarted := make(chan struct{}, 1)
		leaseRelease := make(chan struct{})
		leaseFinished := make(chan struct{}, 1)
		if err := mgr.Register("test.progress_lease_lost", jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
			select {
			case leaseStarted <- struct{}{}:
			default:
			}
			<-leaseRelease
			defer func() {
				select {
				case leaseFinished <- struct{}{}:
				default:
				}
			}()
			return jobs.DeferWithProgress(10*time.Second, nil)
		}); err != nil {
			t.Fatalf("Register(lease_lost): %v", err)
		}

		cancelledCh := make(chan jobs.Job, 2)
		mgr.SetOnJobUpdated(func(job jobs.Job) {
			if job.Kind == "test.progress_cancel" && job.Status == jobs.StatusCancelled {
				cancelledCh <- job
			}
		})

		if err := mgr.Start(ctx); err != nil {
			t.Fatalf("Start: %v", err)
		}

		jCancel, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
			WorkspaceID: "ws_1",
			Pool:        jobs.PoolMaintenance,
			Kind:        "test.progress_cancel",
			MaxAttempts: 5,
		})
		if err != nil {
			t.Fatalf("Enqueue(cancel): %v", err)
		}
		select {
		case <-cancelStarted:
		case <-ctx.Done():
			t.Fatalf("timed out waiting for cancel handler start: %v", ctx.Err())
		}
		if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
			_, _, cerr := mgr.CancelJobTx(txCtx, q, jCancel.ID)
			return cerr
		}); err != nil {
			t.Fatalf("CancelJobTx: %v", err)
		}
		close(cancelRelease)
		select {
		case got := <-cancelledCh:
			if got.ID != jCancel.ID || got.Status != jobs.StatusCancelled {
				t.Fatalf("cancelled job = %+v, want cancelled %s", got, jCancel.ID)
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for cancelled job: %v", ctx.Err())
		}

		jLease, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
			WorkspaceID: "ws_1",
			Pool:        jobs.PoolMaintenance,
			Kind:        "test.progress_lease_lost",
			MaxAttempts: 5,
		})
		if err != nil {
			t.Fatalf("Enqueue(lease_lost): %v", err)
		}
		select {
		case <-leaseStarted:
		case <-ctx.Done():
			t.Fatalf("timed out waiting for lease-lost handler start: %v", ctx.Err())
		}
		// Simulate another worker reclaiming the lease and bumping attempts to 3.
		if _, err := store.Writer().ExecContext(ctx,
			`UPDATE jobs SET lease_owner = 'other-worker', attempts = 3, last_error = 'reclaimed' WHERE id = ?`,
			jLease.ID,
		); err != nil {
			t.Fatalf("simulate lease steal: %v", err)
		}
		close(leaseRelease)
		select {
		case <-leaseFinished:
		case <-ctx.Done():
			t.Fatalf("timed out waiting for lease-lost handler exit: %v", ctx.Err())
		}
		// Wait for Shutdown to ensure executeJob's deferJob finished completely before inspecting DB.
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := mgr.Shutdown(shutdownCtx); err != nil {
			t.Fatalf("Shutdown: %v", err)
		}
		persisted, err := mgr.GetJob(ctx, jLease.ID)
		if err != nil {
			t.Fatalf("GetJob(lease_lost): %v", err)
		}
		if persisted.Status != jobs.StatusRunning || persisted.LeaseOwner != "other-worker" || persisted.Attempts != 3 {
			t.Fatalf("lease-lost DeferWithProgress clobbered job: %+v", persisted)
		}
	})
}

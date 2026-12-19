package jobs_test

import (
	"context"
	"errors"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

func TestJobNotificationsOrderEnqueueBeforeWake(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	fc := clock.NewFake(time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC))
	store := openJobsStore(t, t.TempDir(), fc)
	t.Cleanup(func() { _ = store.Close() })

	mgr, err := jobs.NewManager(jobs.Options{
		Store:         store,
		Clock:         fc,
		IOConcurrency: 1,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(shutdownCtx)
	})

	if err := mgr.Register("test.fast_fail_order", jobs.PoolIO, func(context.Context, jobs.RunContext) error {
		return jobs.Permanent(errors.New("fast fail"))
	}); err != nil {
		t.Fatalf("Register: %v", err)
	}

	var mu sync.Mutex
	var wsStatuses, adminStatuses []jobs.Status
	adminFailed := make(chan struct{})
	var closeAdminFailed sync.Once

	mgr.SetOnJobUpdated(func(j jobs.Job) {
		if j.Kind != "test.fast_fail_order" {
			return
		}
		mu.Lock()
		wsStatuses = append(wsStatuses, j.Status)
		mu.Unlock()
	})
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		if j.Kind != "test.fast_fail_order" {
			return
		}
		mu.Lock()
		adminStatuses = append(adminStatuses, j.Status)
		mu.Unlock()
		if j.Status == jobs.StatusFailed {
			closeAdminFailed.Do(func() { close(adminFailed) })
		}
	})

	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}

	if _, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_order",
		Pool:        jobs.PoolIO,
		Kind:        "test.fast_fail_order",
		MaxAttempts: 1,
	}); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	waitForSignal(t, adminFailed, "failed admin notification")

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := mgr.Shutdown(shutdownCtx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}

	want := []jobs.Status{jobs.StatusQueued, jobs.StatusRunning, jobs.StatusFailed}
	mu.Lock()
	gotWS := slices.Clone(wsStatuses)
	gotAdmin := slices.Clone(adminStatuses)
	mu.Unlock()

	if !slices.Equal(gotWS, want) {
		t.Fatalf("workspace job notifications = %v, want %v", gotWS, want)
	}
	if !slices.Equal(gotAdmin, want) {
		t.Fatalf("admin job notifications = %v, want %v", gotAdmin, want)
	}
}

func TestJobNotificationsNeverDeliverLateQueuedAfterTerminal(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name         string
		kind         string
		handlerErr   error
		wantTerminal jobs.Status
	}{
		{
			name:         "fast fail",
			kind:         "test.late_queued_fail",
			handlerErr:   jobs.Permanent(errors.New("boom")),
			wantTerminal: jobs.StatusFailed,
		},
		{
			name:         "fast succeed",
			kind:         "test.late_queued_succeed",
			handlerErr:   nil,
			wantTerminal: jobs.StatusSucceeded,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			ctx := t.Context()
			fc := clock.NewFake(time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC))
			store := openJobsStore(t, t.TempDir(), fc)
			t.Cleanup(func() { _ = store.Close() })

			mgr, err := jobs.NewManager(jobs.Options{
				Store:         store,
				Clock:         fc,
				IOConcurrency: 1,
			})
			if err != nil {
				t.Fatalf("NewManager: %v", err)
			}
			t.Cleanup(func() {
				shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				_ = mgr.Shutdown(shutdownCtx)
			})

			if err := mgr.Register(tc.kind, jobs.PoolIO, func(context.Context, jobs.RunContext) error {
				return tc.handlerErr
			}); err != nil {
				t.Fatalf("Register: %v", err)
			}

			var mu sync.Mutex
			var wsStatuses, adminStatuses []jobs.Status
			terminalSeen := make(chan struct{})
			var closeTerminal sync.Once

			mgr.SetOnJobUpdated(func(j jobs.Job) {
				if j.Kind != tc.kind {
					return
				}
				mu.Lock()
				wsStatuses = append(wsStatuses, j.Status)
				mu.Unlock()
				if j.Status == tc.wantTerminal {
					closeTerminal.Do(func() { close(terminalSeen) })
				}
			})
			mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
				if j.Kind != tc.kind {
					return
				}
				mu.Lock()
				adminStatuses = append(adminStatuses, j.Status)
				mu.Unlock()
			})

			if err := mgr.Start(ctx); err != nil {
				t.Fatalf("Start: %v", err)
			}

			// Register an AfterCommit hook before EnqueueTx so the worker claims
			// and finishes the job after SQLite commits, before EnqueueTx's own
			// AfterCommit announces the stale "queued" snapshot.
			if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
				db.AfterCommit(txCtx, func() {
					mgr.Wake()
					waitForSignal(t, terminalSeen, "worker terminal notification")
				})
				_, err := mgr.EnqueueTx(txCtx, q, jobs.EnqueueInput{
					WorkspaceID: "ws_race",
					Pool:        jobs.PoolIO,
					Kind:        tc.kind,
					MaxAttempts: 1,
				})
				return err
			}); err != nil {
				t.Fatalf("WriteTx(EnqueueTx): %v", err)
			}

			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := mgr.Shutdown(shutdownCtx); err != nil {
				t.Fatalf("Shutdown: %v", err)
			}

			mu.Lock()
			gotWS := slices.Clone(wsStatuses)
			gotAdmin := slices.Clone(adminStatuses)
			mu.Unlock()

			assertNoRegressionAfterTerminal(t, "workspace", gotWS, tc.wantTerminal)
			assertNoRegressionAfterTerminal(t, "admin", gotAdmin, tc.wantTerminal)
		})
	}
}

func TestJobNotificationsNeverDeliverStaleRunningAfterCancel(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	fc := clock.NewFake(time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC))
	store := openJobsStore(t, t.TempDir(), fc)
	t.Cleanup(func() { _ = store.Close() })

	mgr, err := jobs.NewManager(jobs.Options{
		Store:         store,
		Clock:         fc,
		IOConcurrency: 1,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(shutdownCtx)
	})

	started := make(chan struct{})
	release := make(chan struct{})
	if err := mgr.Register("test.cancel_running_race", jobs.PoolIO, func(hctx context.Context, _ jobs.RunContext) error {
		close(started)
		select {
		case <-release:
			return nil
		case <-hctx.Done():
			return hctx.Err()
		}
	}); err != nil {
		t.Fatalf("Register: %v", err)
	}

	var mu sync.Mutex
	var wsStatuses, adminStatuses []jobs.Status
	cancelledSeen := make(chan struct{})
	var closeCancelled sync.Once

	mgr.SetOnJobUpdated(func(j jobs.Job) {
		if j.Kind != "test.cancel_running_race" {
			return
		}
		mu.Lock()
		wsStatuses = append(wsStatuses, j.Status)
		mu.Unlock()
		if j.Status == jobs.StatusCancelled {
			closeCancelled.Do(func() { close(cancelledSeen) })
		}
	})
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		if j.Kind != "test.cancel_running_race" {
			return
		}
		mu.Lock()
		adminStatuses = append(adminStatuses, j.Status)
		mu.Unlock()
	})

	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}

	job, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_cancel_race",
		Pool:        jobs.PoolIO,
		Kind:        "test.cancel_running_race",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	waitForSignal(t, started, "handler started")

	// Let the worker observe cancel_requested_at and commit/notify StatusCancelled
	// before CancelJobTx's AfterCommit announces its stale StatusRunning snapshot.
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		db.AfterCommit(txCtx, func() {
			close(release)
			waitForSignal(t, cancelledSeen, "cancelled notification")
		})
		_, _, err := mgr.CancelJobTx(txCtx, q, job.ID)
		return err
	}); err != nil {
		t.Fatalf("WriteTx(CancelJobTx): %v", err)
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := mgr.Shutdown(shutdownCtx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}

	mu.Lock()
	gotWS := slices.Clone(wsStatuses)
	gotAdmin := slices.Clone(adminStatuses)
	mu.Unlock()

	assertNoRegressionAfterTerminal(t, "workspace", gotWS, jobs.StatusCancelled)
	assertNoRegressionAfterTerminal(t, "admin", gotAdmin, jobs.StatusCancelled)
}

func TestJobNotificationsSkipDeletedRow(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	fc := clock.NewFake(time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC))
	store := openJobsStore(t, t.TempDir(), fc)
	t.Cleanup(func() { _ = store.Close() })

	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: fc})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	var mu sync.Mutex
	var wsCount, adminCount int
	mgr.SetOnJobUpdated(func(jobs.Job) {
		mu.Lock()
		wsCount++
		mu.Unlock()
	})
	mgr.SetOnAdminJobUpdated(func(jobs.Job) {
		mu.Lock()
		adminCount++
		mu.Unlock()
	})

	var jobID string
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		db.AfterCommit(txCtx, func() {
			if _, derr := store.Writer().ExecContext(ctx, `DELETE FROM jobs WHERE id = ?`, jobID); derr != nil {
				t.Errorf("delete job row: %v", derr)
			}
		})
		j, err := mgr.EnqueueTx(txCtx, q, jobs.EnqueueInput{
			WorkspaceID: "ws_deleted",
			Pool:        jobs.PoolIO,
			Kind:        "test.deleted_before_notify",
		})
		if err != nil {
			return err
		}
		jobID = j.ID
		return nil
	}); err != nil {
		t.Fatalf("WriteTx(EnqueueTx): %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if wsCount != 0 || adminCount != 0 {
		t.Fatalf("deleted job was announced: workspace=%d admin=%d, want 0 and 0", wsCount, adminCount)
	}
}

func TestPeriodicJobReschedulesAtomicallyBeforeOnFailedAfterCommit(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	fc := clock.NewFake(time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC))
	store := openJobsStore(t, t.TempDir(), fc)
	t.Cleanup(func() { _ = store.Close() })

	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: fc})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	const interval = 12 * time.Hour
	var runs atomic.Int32
	secondSucceeded := make(chan struct{}, 1)
	if err := mgr.Register("maintenance.periodic_atomic_fail", jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
		if runs.Add(1) == 1 {
			return jobs.Permanent(errors.New("simulated backup dir blocked"))
		}
		select {
		case secondSucceeded <- struct{}{}:
		default:
		}
		return nil
	}); err != nil {
		t.Fatalf("Register: %v", err)
	}
	if err := mgr.RegisterOnFailed("maintenance.periodic_atomic_fail", func(fctx context.Context, _ *sqlcgen.Queries, _ jobs.Job, _ error) error {
		// Mimic an observer (e.g., backup.updated SSE consumer) advancing the
		// clock as soon as the failed transition commits. If the next periodic
		// run were scheduled after WriteTx returned, advancing by interval here
		// would push its run_at out by an extra interval and hang the next run.
		db.AfterCommit(fctx, func() {
			fc.Advance(time.Minute + interval)
		})
		return nil
	}); err != nil {
		t.Fatalf("RegisterOnFailed: %v", err)
	}
	if err := mgr.SchedulePeriodic(jobs.PeriodicSpec{
		Kind:        "maintenance.periodic_atomic_fail",
		Pool:        jobs.PoolMaintenance,
		Interval:    interval,
		DedupeKey:   "periodic:maintenance.periodic_atomic_fail",
		MaxAttempts: 1,
	}); err != nil {
		t.Fatalf("SchedulePeriodic: %v", err)
	}

	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(shutdownCtx)
	})

	fc.Advance(interval)
	select {
	case <-secondSucceeded:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for rescheduled periodic job after on-failed AfterCommit advanced clock")
	}
}

func assertNoRegressionAfterTerminal(t *testing.T, stream string, statuses []jobs.Status, terminal jobs.Status) {
	t.Helper()
	seenTerminal := false
	for i, s := range statuses {
		if s == terminal {
			seenTerminal = true
			continue
		}
		if seenTerminal {
			t.Fatalf("%s job notifications regressed after %q at index %d: %v", stream, terminal, i, statuses)
		}
	}
	if !seenTerminal {
		t.Fatalf("%s job notifications never delivered %q: %v", stream, terminal, statuses)
	}
}

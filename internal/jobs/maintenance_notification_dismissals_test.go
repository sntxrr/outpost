package jobs_test

import (
	"context"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestDailyMaintenancePrunesNotificationDismissalsOlderThan90Days(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	start := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	store := openJobsStore(t, t.TempDir(), fc)
	defer store.Close()

	// Create a valid User and Workspace so FK constraints pass cleanly.
	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + userID
	nowStr := start.Format(jobs.TimestampFormat)
	if _, err := store.Writer().ExecContext(ctx,
		`INSERT INTO users (id, email, username, display_name, is_admin, status, storage_slug, created_at, updated_at)
		 VALUES (?, 'prune@example.test', 'pruneuser', 'Prune User', 0, 'active', 'pruneuser', ?, ?)`,
		userID, nowStr, nowStr,
	); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	if _, err := store.Writer().ExecContext(ctx,
		`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`,
		wsID, userID, nowStr,
	); err != nil {
		t.Fatalf("insert workspace: %v", err)
	}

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
	updates := make(chan jobs.Job, 256)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		select {
		case updates <- j:
		default:
		}
	})
	if err := jobs.RegisterMaintenanceJobs(mgr, store, syncSvc, fc, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	// First daily run occurs at start + 24h, so cutoff = start + 24h - 90d = start - 89d.
	runAt := start.Add(jobs.DailyPruningInterval)
	seed := []struct {
		itemID      string
		dismissedAt time.Time
		wantPruned  bool
	}{
		{"old-95d", runAt.Add(-95 * 24 * time.Hour), true},
		{"old-90d-plus-1s", runAt.Add(-90*24*time.Hour - time.Second), true},
		{"keep-89d-23h", runAt.Add(-90*24*time.Hour + time.Hour), false},
		{"keep-fresh", start, false},
	}
	for _, s := range seed {
		if _, err := store.WriteQueries().UpsertNotificationDismissal(ctx, sqlcgen.UpsertNotificationDismissalParams{
			UserID:          userID,
			WorkspaceID:     wsID,
			ItemID:          s.itemID,
			Revision:        "rev-1",
			NotificationTag: "",
			DismissedAt:     s.dismissedAt.Format(jobs.TimestampFormat),
		}); err != nil {
			t.Fatalf("seed dismissal %s: %v", s.itemID, err)
		}
	}

	fc.Advance(jobs.DailyPruningInterval)
	for {
		select {
		case j := <-updates:
			if j.Kind == jobs.KindPruneNotificationDismissals && j.Status == jobs.StatusSucceeded {
				goto done
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for %s: %v", jobs.KindPruneNotificationDismissals, ctx.Err())
		}
	}
done:
	rows, err := store.Queries().ListNotificationDismissals(ctx, sqlcgen.ListNotificationDismissalsParams{
		UserID:      userID,
		WorkspaceID: wsID,
	})
	if err != nil {
		t.Fatalf("ListNotificationDismissals: %v", err)
	}
	remaining := make(map[string]bool, len(rows))
	for _, r := range rows {
		remaining[r.ItemID] = true
	}
	for _, s := range seed {
		if s.wantPruned && remaining[s.itemID] {
			t.Errorf("expected dismissal %q to be pruned (>90d old), but it remained", s.itemID)
		}
		if !s.wantPruned && !remaining[s.itemID] {
			t.Errorf("expected dismissal %q to be retained (<90d old), but it was pruned", s.itemID)
		}
	}
}

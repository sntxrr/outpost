package jobs_test

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestDailyMaintenancePrunesMailRuleRunsOlderThan30Days(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	start := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	store := openJobsStore(t, t.TempDir(), fc)
	defer store.Close()

	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + userID
	nowStr := start.Format(jobs.TimestampFormat)
	if _, err := store.Writer().ExecContext(ctx,
		`INSERT INTO users (id, email, username, display_name, is_admin, status, storage_slug, created_at, updated_at)
		 VALUES (?, 'ruleprune@example.test', 'ruleprune', 'Rule Prune', 0, 'active', 'ruleprune', ?, ?)`,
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

	runAt := start.Add(jobs.DailyPruningInterval)
	type seedRun struct {
		name        string
		runID       string
		status      string
		completedAt *time.Time
		createdAt   time.Time
		wantPruned  bool
	}
	t35d := runAt.Add(-35 * 24 * time.Hour)
	t30dPlus1s := runAt.Add(-30*24*time.Hour - time.Second)
	t29d23h := runAt.Add(-30*24*time.Hour + time.Hour)
	tFresh := start
	seeds := []seedRun{
		{name: "old-35d-completed", runID: id.MustNew(id.PrefixMailRuleRun), status: "completed", completedAt: &t35d, createdAt: t35d, wantPruned: true},
		{name: "old-30d-plus-1s-failed", runID: id.MustNew(id.PrefixMailRuleRun), status: "failed", completedAt: &t30dPlus1s, createdAt: t30dPlus1s, wantPruned: true},
		{name: "old-35d-stuck-queued", runID: id.MustNew(id.PrefixMailRuleRun), status: "queued", completedAt: nil, createdAt: t35d, wantPruned: true},
		{name: "keep-29d-23h", runID: id.MustNew(id.PrefixMailRuleRun), status: "completed", completedAt: &t29d23h, createdAt: t29d23h, wantPruned: false},
		{name: "keep-fresh", runID: id.MustNew(id.PrefixMailRuleRun), status: "completed", completedAt: &tFresh, createdAt: tFresh, wantPruned: false},
	}
	for _, s := range seeds {
		var completed sql.NullString
		if s.completedAt != nil {
			completed = sql.NullString{String: s.completedAt.Format(jobs.TimestampFormat), Valid: true}
		}
		if _, err := store.WriteQueries().InsertMailRuleRun(ctx, sqlcgen.InsertMailRuleRunParams{
			ID:           s.runID,
			WorkspaceID:  wsID,
			RuleID:       sql.NullString{},
			RuleName:     s.name,
			DestFolderID: "",
			Status:       s.status,
			AppliedCount: 5,
			SkippedCount: 0,
			CompletedAt:  completed,
			CreatedAt:    s.createdAt.Format(jobs.TimestampFormat),
		}); err != nil {
			t.Fatalf("seed rule run %s: %v", s.name, err)
		}
	}

	fc.Advance(jobs.DailyPruningInterval)
	for {
		select {
		case j := <-updates:
			if j.Kind == jobs.KindPruneMailRuleRuns && j.Status == jobs.StatusSucceeded {
				goto done
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for %s: %v", jobs.KindPruneMailRuleRuns, ctx.Err())
		}
	}
done:
	rows, err := store.Reader().QueryContext(ctx, `SELECT id FROM mail_rule_runs WHERE workspace_id = ?`, wsID)
	if err != nil {
		t.Fatalf("query remaining mail_rule_runs: %v", err)
	}
	defer rows.Close()
	remaining := map[string]bool{}
	for rows.Next() {
		var rid string
		if err := rows.Scan(&rid); err != nil {
			t.Fatal(err)
		}
		remaining[rid] = true
	}
	for _, s := range seeds {
		if s.wantPruned && remaining[s.runID] {
			t.Errorf("expected mail_rule_runs %q to be pruned (>30d old), but it remained", s.name)
		}
		if !s.wantPruned && !remaining[s.runID] {
			t.Errorf("expected mail_rule_runs %q to be retained (<30d old), but it was pruned", s.name)
		}
	}
}

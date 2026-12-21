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
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestDailyMaintenancePrunesExpiredPushNotificationRefs(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	start := time.Date(2027, 2, 1, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	store := openJobsStore(t, t.TempDir(), fc)
	defer store.Close()

	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + userID
	nowStr := start.Format(jobs.TimestampFormat)
	if _, err := store.Writer().ExecContext(ctx,
		`INSERT INTO users (id, email, username, display_name, is_admin, status, storage_slug, created_at, updated_at)
		 VALUES (?, 'pushprune@example.test', 'pushprune', 'Push Prune', 0, 'active', 'pushprune', ?, ?)`,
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
	type seedRow struct {
		name       string
		ref        string
		createdAt  time.Time
		resolvedAt *time.Time
		wantPruned bool
	}
	tPtr := func(tm time.Time) *time.Time { return &tm }

	seeds := []seedRow{
		{
			name:       "resolved >30d post-resolution",
			ref:        wire.MustNewReference(),
			createdAt:  runAt.Add(-40 * 24 * time.Hour),
			resolvedAt: tPtr(runAt.Add(-30*24*time.Hour - time.Second)),
			wantPruned: true,
		},
		{
			name:       "resolved <30d post-resolution even though created >30d ago",
			ref:        wire.MustNewReference(),
			createdAt:  runAt.Add(-45 * 24 * time.Hour),
			resolvedAt: tPtr(runAt.Add(-29 * 24 * time.Hour)),
			wantPruned: false,
		},
		{
			name:       "unresolved >30d from creation",
			ref:        wire.MustNewReference(),
			createdAt:  runAt.Add(-30*24*time.Hour - time.Second),
			resolvedAt: nil,
			wantPruned: true,
		},
		{
			name:       "unresolved <30d from creation",
			ref:        wire.MustNewReference(),
			createdAt:  runAt.Add(-30*24*time.Hour + time.Hour),
			resolvedAt: nil,
			wantPruned: false,
		},
	}

	for _, s := range seeds {
		msgID := id.MustNew(id.PrefixMessage)
		if _, err := store.WriteQueries().InsertPushNotificationRef(ctx, sqlcgen.InsertPushNotificationRefParams{
			Reference:         s.ref,
			WorkspaceID:       wsID,
			UserID:            userID,
			EventType:         "mail",
			ResourceID:        msgID,
			Occurrence:        "",
			Tag:               "outpost-mail-" + msgID,
			CollapseID:        wire.MustNewCollapseID(),
			CollapseStartedAt: s.createdAt.Format(jobs.TimestampFormat),
			CreatedAt:         s.createdAt.Format(jobs.TimestampFormat),
		}); err != nil {
			t.Fatalf("seed ref %s: %v", s.name, err)
		}
		if s.resolvedAt != nil {
			if _, err := store.WriteQueries().MarkPushNotificationRefResolved(ctx, sqlcgen.MarkPushNotificationRefResolvedParams{
				ResolvedAt:  sql.NullString{String: s.resolvedAt.Format(jobs.TimestampFormat), Valid: true},
				WorkspaceID: wsID,
				Reference:   s.ref,
			}); err != nil {
				t.Fatalf("mark resolved %s: %v", s.name, err)
			}
		}
	}

	fc.Advance(jobs.DailyPruningInterval)
	for {
		select {
		case j := <-updates:
			if j.Kind == jobs.KindPrunePushNotificationRefs && j.Status == jobs.StatusSucceeded {
				goto done
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for %s: %v", jobs.KindPrunePushNotificationRefs, ctx.Err())
		}
	}
done:
	for _, s := range seeds {
		_, err := store.Queries().GetPushNotificationRef(ctx, sqlcgen.GetPushNotificationRefParams{
			WorkspaceID: wsID,
			Reference:   s.ref,
		})
		exists := err == nil
		if s.wantPruned && exists {
			t.Errorf("%s: expected row to be pruned, but it remained", s.name)
		}
		if !s.wantPruned && !exists {
			t.Errorf("%s: expected row to be retained, but got err=%v", s.name, err)
		}
	}
}

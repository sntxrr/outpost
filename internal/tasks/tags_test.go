package tasks_test

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestListSharedTagsPreMigrationSchemaWithoutDriveTagsTable(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir:      t.TempDir(),
		MigrationsFS: testutil.MigrationsBefore(t, "drive_tags"),
	})
	if err != nil {
		t.Fatalf("db.Open pre-migration: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("store.Migrate pre-migration: %v", err)
	}

	clk := clock.NewFake(time.Date(2026, 12, 10, 9, 0, 0, 0, time.UTC))
	svc, err := tasks.NewService(tasks.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatalf("tasks.NewService: %v", err)
	}

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "ws_" + userID
	now := db.FormatTime(clk.Now())
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "pre@example.com", Username: "pre",
			DisplayName: "Pre", PasswordHash: sql.NullString{String: "x", Valid: true}, IsAdmin: 0, Status: "active",
			StorageSlug: "pre", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		_, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		})
		return err
	}); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}

	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := tasks.ProvisionNewTx(ctx, q, clk, workspaceID); err != nil {
			return err
		}
		_, err := svc.CreateTaskTx(ctx, q, workspaceID, tasks.CreateTaskParams{
			Title: "Pre-migration task",
			Tags:  []string{"legacy-tag"},
		})
		return err
	}); err != nil {
		t.Fatalf("create task: %v", err)
	}

	res, err := svc.ListSharedTags(ctx, workspaceID, tasks.ListSharedTagsParams{})
	if err != nil {
		t.Fatalf("ListSharedTags pre-migration: %v", err)
	}
	if len(res.Items) != 1 || res.Items[0].Path != "legacy-tag" || res.Items[0].TaskCount != 1 || res.Items[0].DriveCount != 0 {
		t.Fatalf("ListSharedTags pre-migration = %+v, want [legacy-tag task=1 drive=0]", res.Items)
	}
}

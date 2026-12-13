package drive_test

import (
	"context"
	"database/sql"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestDriveServiceHandlesPreMigrationSchemaWithoutDriveTagsTables(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir:      dataDir,
		MigrationsFS: testutil.MigrationsBefore(t, "drive_tags"),
	})
	if err != nil {
		t.Fatalf("db.Open pre-migration: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("store.Migrate pre-migration: %v", err)
	}

	clk := clock.NewFake(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	cfg := &config.Config{DataDir: dataDir, StorageBackend: drive.StorageBackendLocal, DriveTrashRetentionDays: 30}
	changes := wsync.NewService(store, clk)
	svc, err := drive.Open(ctx, cfg, store, clk, changes, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("drive.Open pre-migration: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "ws_" + userID
	now := db.FormatTime(clk.Now())
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "legacy@example.com", Username: "legacy",
			DisplayName: "Legacy", PasswordHash: sql.NullString{String: "x", Valid: true}, IsAdmin: 0, Status: "active",
			StorageSlug: "legacy", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		return svc.ProvisionNewTx(ctx, q, workspaceID, "legacy")
	}); err != nil {
		t.Fatalf("provision legacy workspace: %v", err)
	}

	listing, err := svc.ListView(ctx, workspaceID, drive.ListOptions{})
	if err != nil {
		t.Fatalf("ListView pre-migration: %v", err)
	}
	if len(listing.Items) == 0 {
		t.Fatal("expected seeded Notes folder in listing")
	}
	tags, err := svc.ListDriveTags(ctx, workspaceID, drive.DriveTagListOptions{Sort: "count"})
	if err != nil {
		t.Fatalf("ListDriveTags pre-migration: %v", err)
	}
	if len(tags.Items) != 0 {
		t.Fatalf("ListDriveTags pre-migration = %+v, want empty", tags.Items)
	}
}

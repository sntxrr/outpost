package drive_test

import (
	"context"
	"database/sql"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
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

func TestDriveFTSTagsUpgradePreservesBodyAndBackfillsStandaloneMarkdown(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	clk := clock.NewFake(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))

	// 1. Open and migrate up to right before drive_fts_tags (so drive_tags exists,
	//    but drive_fts still has the 7-column pre-upgrade schema).
	preStore, err := db.Open(ctx, db.OpenOptions{
		DataDir:      dataDir,
		MigrationsFS: testutil.MigrationsBefore(t, "drive_fts_tags"),
		Logger:       logger,
		Clock:        clk,
	})
	if err != nil {
		t.Fatalf("db.Open pre-drive_fts_tags: %v", err)
	}
	if err := preStore.Migrate(ctx); err != nil {
		_ = preStore.Close()
		t.Fatalf("preStore.Migrate: %v", err)
	}

	cfg := &config.Config{DataDir: dataDir, StorageBackend: drive.StorageBackendLocal, DriveTrashRetentionDays: 30}
	preSvc, err := drive.Open(ctx, cfg, preStore, clk, wsync.NewService(preStore, clk), logger)
	if err != nil {
		_ = preStore.Close()
		t.Fatalf("drive.Open pre-upgrade: %v", err)
	}

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "ws_" + userID
	now := db.FormatTime(clk.Now())
	if err := preStore.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "upgrade@example.com", Username: "upgrade",
			DisplayName: "Upgrade", PasswordHash: sql.NullString{String: "x", Valid: true}, IsAdmin: 0, Status: "active",
			StorageSlug: "upgrade", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		return preSvc.ProvisionNewTx(ctx, q, workspaceID, "upgrade")
	}); err != nil {
		_ = preSvc.Close()
		_ = preStore.Close()
		t.Fatalf("provision pre-upgrade workspace: %v", err)
	}

	// Write a text file and a standalone Markdown file on disk, then seed their
	// pre-upgrade drive_items, drive_fts_entries, drive_fts (with populated
	// body_text and fixed rowids), explicit tag on the text file, and schema_version=4.
	wsRoot := filepath.Join(cfg.LocalStorageRoot(), "users", "upgrade")
	filesDir := filepath.Join(wsRoot, "Files")
	if err := os.MkdirAll(filesDir, 0o750); err != nil {
		t.Fatalf("mkdir Files: %v", err)
	}
	ledgerBytes := []byte("PreservedLedgerText8821 annual forecast")
	mdBytes := []byte("---\ntags:\n  - yaml-backfill\n---\n# Upgrade Guide\n\nPreservedStandaloneMD8821 with #inline-backfill.\n")
	if err := os.WriteFile(filepath.Join(filesDir, "ledger.txt"), ledgerBytes, 0o640); err != nil {
		t.Fatalf("write ledger.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(filesDir, "standalone.md"), mdBytes, 0o640); err != nil {
		t.Fatalf("write standalone.md: %v", err)
	}
	ledgerInfo, err := os.Stat(filepath.Join(filesDir, "ledger.txt"))
	if err != nil {
		t.Fatalf("stat ledger.txt: %v", err)
	}
	mdInfo, err := os.Stat(filepath.Join(filesDir, "standalone.md"))
	if err != nil {
		t.Fatalf("stat standalone.md: %v", err)
	}

	folderID := id.MustNew(id.PrefixItem)
	ledgerID := id.MustNew(id.PrefixItem)
	mdID := id.MustNew(id.PrefixItem)
	const (
		ledgerRowID = 9201
		mdRowID     = 9202
	)
	wsToken := fts.WorkspaceToken(workspaceID)
	if _, err := preStore.Writer().ExecContext(ctx, `
		INSERT INTO drive_items (id, workspace_id, rel_path, parent_id, name, kind, size_bytes, modified_ns, classification, scan_generation, self_write) VALUES
			(?, ?, 'Files', '', 'Files', 'folder', 0, ?, 'visible', 1, ''),
			(?, ?, 'Files/ledger.txt', ?, 'ledger.txt', 'file', ?, ?, 'visible', 1, ''),
			(?, ?, 'Files/standalone.md', ?, 'standalone.md', 'file', ?, ?, 'visible', 1, '')
	`,
		folderID, workspaceID, ledgerInfo.ModTime().UnixNano(),
		ledgerID, workspaceID, folderID, ledgerInfo.Size(), ledgerInfo.ModTime().UnixNano(),
		mdID, workspaceID, folderID, mdInfo.Size(), mdInfo.ModTime().UnixNano(),
	); err != nil {
		t.Fatalf("seed pre-upgrade drive_items: %v", err)
	}
	if _, err := preStore.Writer().ExecContext(ctx, `
		INSERT INTO drive_fts_entries (fts_rowid, workspace_id, item_id) VALUES (?, ?, ?), (?, ?, ?)
	`, ledgerRowID, workspaceID, ledgerID, mdRowID, workspaceID, mdID); err != nil {
		t.Fatalf("seed pre-upgrade drive_fts_entries: %v", err)
	}
	if _, err := preStore.Writer().ExecContext(ctx, `
		INSERT INTO drive_fts (rowid, ws_token, item_id, name, rel_path, extension, media_category, body_text) VALUES
			(?, ?, ?, 'ledger.txt', 'Files/ledger.txt', 'txt', 'text', 'PreservedLedgerText8821 annual forecast'),
			(?, ?, ?, 'standalone.md', 'Files/standalone.md', 'md', 'markdown text', 'PreservedStandaloneMD8821 guide')
	`, ledgerRowID, wsToken, ledgerID, mdRowID, wsToken, mdID); err != nil {
		t.Fatalf("seed pre-upgrade drive_fts: %v", err)
	}
	if _, err := preStore.Writer().ExecContext(ctx, `
		INSERT INTO drive_item_tags (workspace_id, item_id, tag, source, updated_at) VALUES (?, ?, 'explicit-legacy', 'explicit', ?);
		INSERT INTO drive_item_tag_paths (workspace_id, item_id, path, updated_at) VALUES (?, ?, 'explicit-legacy', ?);
		UPDATE drive_search_state SET schema_version = 4 WHERE workspace_id = ?;
	`, workspaceID, ledgerID, now, workspaceID, ledgerID, now, workspaceID); err != nil {
		t.Fatalf("seed pre-upgrade explicit tag and schema_version: %v", err)
	}
	if err := preSvc.Close(); err != nil {
		t.Fatalf("close preSvc: %v", err)
	}
	if err := preStore.Close(); err != nil {
		t.Fatalf("close preStore: %v", err)
	}

	// 2. Re-open with full HEAD migrations and verify copy-forward preserved rowids
	//    and body_text immediately upon migration.
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Logger: logger, Clock: clk})
	if err != nil {
		t.Fatalf("db.Open upgraded: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("store.Migrate upgraded: %v", err)
	}
	var gotRowID int64
	var gotBody, gotTags string
	if err := store.Reader().QueryRowContext(ctx,
		`SELECT rowid, body_text, tags FROM drive_fts WHERE rowid = ?`, ledgerRowID,
	).Scan(&gotRowID, &gotBody, &gotTags); err != nil || gotRowID != ledgerRowID || gotBody != "PreservedLedgerText8821 annual forecast" || gotTags != "" {
		t.Fatalf("post-migration ledger row = (rowid=%d body=%q tags=%q err=%v)", gotRowID, gotBody, gotTags, err)
	}

	// 3. Boot Drive + background job manager and prove startup automatically runs
	//    the non-blocking drive.search.rebuild job, populating drive_fts.tags for
	//    explicit tags AND backfilling standalone .md content tags while keeping
	//    existing body_text intact.
	changes := wsync.NewService(store, clk)
	svc, err := drive.Open(ctx, cfg, store, clk, changes, logger)
	if err != nil {
		t.Fatalf("drive.Open upgraded: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	jm, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk, Logger: logger})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	if err := svc.RegisterSearchJobs(jm); err != nil {
		t.Fatalf("RegisterSearchJobs: %v", err)
	}
	if err := jm.Start(ctx); err != nil {
		t.Fatalf("jobs.Start: %v", err)
	}
	t.Cleanup(func() { _ = jm.Shutdown(context.Background()) })

	if err := svc.StartInitialScan(ctx); err != nil {
		t.Fatalf("StartInitialScan: %v", err)
	}

	var lastSchemaVer int64
	var lastTotal int
	var lastSearchErr error
	eventuallyDriveDesc(t, func() string {
		return fmt.Sprintf("automatic drive.search.rebuild did not complete (schema_version=%d, mdTagHits=%d, searchErr=%v)", lastSchemaVer, lastTotal, lastSearchErr)
	}, func() bool {
		state, err := store.Queries().GetDriveSearchState(ctx, workspaceID)
		if err != nil {
			lastSchemaVer = -1
			return false
		}
		lastSchemaVer = state.SchemaVersion
		if state.SchemaVersion < 5 {
			return false
		}
		res, err := svc.Search(ctx, workspaceID, drive.SearchOptions{Query: "#inline-backfill #yaml-backfill"})
		lastTotal, lastSearchErr = res.TotalCount, err
		return err == nil && res.TotalCount == 1
	})

	// Explicit tag is now searchable both via #tag filter and via plain text in drive_fts.tags,
	// while preserved body_text remains searchable.
	explicitRes, err := svc.Search(ctx, workspaceID, drive.SearchOptions{Query: "#explicit-legacy PreservedLedgerText8821"})
	if err != nil || explicitRes.TotalCount != 1 || len(explicitRes.Items) != 1 || explicitRes.Items[0].ID != ledgerID {
		t.Fatalf("explicit-legacy search after rebuild = (%+v, %v), want ledger %s", explicitRes, err, ledgerID)
	}
	if !slices.Equal(explicitRes.Items[0].Tags, []string{"explicit-legacy"}) {
		t.Fatalf("ledger hit tags = %v, want [explicit-legacy]", explicitRes.Items[0].Tags)
	}
	plainTagWord, err := svc.Search(ctx, workspaceID, drive.SearchOptions{Query: "explicit-legacy"})
	if err != nil || plainTagWord.TotalCount != 1 || plainTagWord.Items[0].ID != ledgerID {
		t.Fatalf("plain-text tag search in drive_fts.tags = (%+v, %v), want ledger %s", plainTagWord, err, ledgerID)
	}

	mdRes, err := svc.Search(ctx, workspaceID, drive.SearchOptions{Query: "#yaml-backfill #inline-backfill"})
	if err != nil || mdRes.TotalCount != 1 || len(mdRes.Items) != 1 || mdRes.Items[0].ID != mdID {
		t.Fatalf("standalone .md backfill search = (%+v, %v), want md %s", mdRes, err, mdID)
	}
	if !slices.Equal(mdRes.Items[0].Tags, []string{"inline-backfill", "yaml-backfill"}) {
		t.Fatalf("standalone .md hit tags = %v, want [inline-backfill yaml-backfill]", mdRes.Items[0].Tags)
	}
}

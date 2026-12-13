package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestNormalizeDriveTagsValidationAndCap(t *testing.T) {
	t.Parallel()

	got, err := normalizeDriveTags([]string{"#Project/Alpha", "project/alpha", "  #Urgent  ", "Cafe\u0301"}, MaxDriveExplicitTags)
	if err != nil {
		t.Fatalf("normalizeDriveTags valid: %v", err)
	}
	want := []string{"caf\u00e9", "project/alpha", "urgent"}
	if !slices.Equal(got, want) {
		t.Fatalf("normalizeDriveTags = %v, want %v", got, want)
	}

	for _, bad := range []string{
		"",
		"   ",
		"#",
		"828",
		"#828",
		"2026/04",
		"a//b",
		"/leading",
		"trailing/",
		"bad space",
		"bad!char",
		strings.Repeat("a", 257),
	} {
		if _, err := normalizeDriveTags([]string{bad}, MaxDriveExplicitTags); !errors.Is(err, ErrInvalidTag) {
			t.Fatalf("normalizeDriveTags(%q) err = %v, want ErrInvalidTag", bad, err)
		}
	}

	fifty := make([]string, MaxDriveExplicitTags)
	for i := range fifty {
		fifty[i] = fmt.Sprintf("tag-%02d", i)
	}
	if norm, err := normalizeDriveTags(fifty, MaxDriveExplicitTags); err != nil || len(norm) != MaxDriveExplicitTags {
		t.Fatalf("50 tags = (%d, %v), want (50, nil)", len(norm), err)
	}
	fiftyOne := append(slices.Clone(fifty), "tag-50")
	if _, err := normalizeDriveTags(fiftyOne, MaxDriveExplicitTags); !errors.Is(err, ErrTooManyTags) {
		t.Fatalf("51 tags err = %v, want ErrTooManyTags", err)
	}
}

func TestReplaceDriveItemTagsBySourceTxMergesSourcesAndPreservesTimestamps(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir})
	clk := clock.NewFake(time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC))
	svc, workspaceID, itemID := openDriveTagTestItem(t, dataDir, store, clk)

	t1 := db.FormatTime(clk.Now())
	t2 := db.FormatTime(clk.Now().Add(2 * time.Minute))
	t3 := db.FormatTime(clk.Now().Add(5 * time.Minute))

	var changed bool
	// 1. Write explicit tags at t1.
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		changed, err = svc.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, itemID, DriveTagSourceExplicit, []string{"shared", "work/q1"}, t1)
		return err
	}); err != nil {
		t.Fatalf("write explicit t1: %v", err)
	}
	if !changed {
		t.Fatal("expected first explicit write to report changed=true")
	}

	// 2. Re-applying identical explicit tags at t2 is a no-op and preserves t1 timestamps.
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		changed, err = svc.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, itemID, DriveTagSourceExplicit, []string{"shared", "work/q1"}, t2)
		return err
	}); err != nil {
		t.Fatalf("noop explicit t2: %v", err)
	}
	if changed {
		t.Fatal("expected identical explicit write to report changed=false")
	}

	// 3. Write content-sourced tags at t2 (overlapping "shared" + sibling "work/q2" + content-only "notes").
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		changed, err = svc.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, itemID, DriveTagSourceContent, []string{"notes", "shared", "work/q2"}, t2)
		return err
	}); err != nil {
		t.Fatalf("write content t2: %v", err)
	}
	if !changed {
		t.Fatal("expected content write to report changed=true")
	}

	// Explicit tags must remain untouched; paths must hold deduplicated ancestor-expanded union with newest timestamps.
	summary, err := loadItemTagsSummaryTx(ctx, store.Queries(), workspaceID, itemID)
	if err != nil {
		t.Fatalf("loadItemTagsSummaryTx: %v", err)
	}
	if !slices.Equal(summary.ExplicitTags, []string{"shared", "work/q1"}) {
		t.Fatalf("explicit_tags = %v, want [shared work/q1]", summary.ExplicitTags)
	}
	if !slices.Equal(summary.ContentTags, []string{"notes", "shared", "work/q2"}) {
		t.Fatalf("content_tags = %v, want [notes shared work/q2]", summary.ContentTags)
	}
	if !slices.Equal(summary.Tags, []string{"notes", "shared", "work/q1", "work/q2"}) {
		t.Fatalf("merged tags = %v, want [notes shared work/q1 work/q2]", summary.Tags)
	}

	paths, err := store.Queries().ListDriveItemTagPathsByItem(ctx, sqlcgen.ListDriveItemTagPathsByItemParams{
		WorkspaceID: workspaceID,
		ItemID:      itemID,
	})
	if err != nil {
		t.Fatalf("ListDriveItemTagPathsByItem: %v", err)
	}
	gotPathTS := make(map[string]string, len(paths))
	for _, p := range paths {
		gotPathTS[p.Path] = p.UpdatedAt
	}
	wantPathTS := map[string]string{
		"notes":   t2,
		"shared":  t2, // newest between explicit (t1) and content (t2)
		"work":    t2, // newest between work/q1 (t1) and work/q2 (t2)
		"work/q1": t1, // preserved from t1
		"work/q2": t2,
	}
	if len(gotPathTS) != len(wantPathTS) {
		t.Fatalf("tag paths = %v, want %v", gotPathTS, wantPathTS)
	}
	for k, wantV := range wantPathTS {
		if gotPathTS[k] != wantV {
			t.Fatalf("path %q updated_at = %q, want %q", k, gotPathTS[k], wantV)
		}
	}

	// 4. Clearing explicit tags at t3 leaves content tags intact and drops work/q1 only.
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		changed, err = svc.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, itemID, DriveTagSourceExplicit, nil, t3)
		return err
	}); err != nil {
		t.Fatalf("clear explicit t3: %v", err)
	}
	if !changed {
		t.Fatal("expected clearing explicit tags to report changed=true")
	}
	summary, err = loadItemTagsSummaryTx(ctx, store.Queries(), workspaceID, itemID)
	if err != nil {
		t.Fatalf("loadItemTagsSummaryTx after clear: %v", err)
	}
	if len(summary.ExplicitTags) != 0 || !slices.Equal(summary.ContentTags, []string{"notes", "shared", "work/q2"}) || !slices.Equal(summary.Tags, []string{"notes", "shared", "work/q2"}) {
		t.Fatalf("after clear summary = %+v", summary)
	}
}

func TestDriveExternalReconcileMovePreservesItemIDAndTags(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir})
	clk := clock.NewFake(time.Date(2026, 12, 10, 11, 0, 0, 0, time.UTC))
	cfg := &config.Config{DataDir: dataDir, StorageBackend: StorageBackendLocal, DriveTrashRetentionDays: 30}
	changes := wsync.NewService(store, clk)
	svc, err := Open(ctx, cfg, store, clk, changes, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("drive.Open: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "ws_" + userID
	now := db.FormatTime(clk.Now())
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "reconcile@example.com", Username: "reconcile",
			DisplayName: "Reconcile", PasswordHash: sql.NullString{String: "x", Valid: true}, IsAdmin: 0, Status: "active",
			StorageSlug: "reconcile", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		return svc.ProvisionNewTx(ctx, q, workspaceID, "reconcile")
	}); err != nil {
		t.Fatalf("provision workspace: %v", err)
	}

	wsRoot := filepath.Join(dataDir, "storage", "users", "reconcile")
	if err := os.MkdirAll(filepath.Join(wsRoot, "Inbox"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(wsRoot, "Archive"), 0o750); err != nil {
		t.Fatal(err)
	}
	srcFile := filepath.Join(wsRoot, "Inbox", "contract.pdf")
	if err := os.WriteFile(srcFile, []byte("%PDF-1.4\nreconcile test body\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := svc.ScanExisting(ctx); err != nil {
		t.Fatalf("initial scan: %v", err)
	}

	origRow, err := store.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
		WorkspaceID: workspaceID,
		RelPath:     "Inbox/contract.pdf",
	})
	if err != nil {
		t.Fatalf("GetDriveItemByPath: %v", err)
	}

	if _, err := svc.SetItemTags(ctx, workspaceID, origRow.ID, []string{"legal/contracts", "priority"}, false, nil); err != nil {
		t.Fatalf("SetItemTags: %v", err)
	}

	// Move file externally on disk outside Outpost and reconcile.
	dstFile := filepath.Join(wsRoot, "Archive", "contract-signed.pdf")
	if err := os.Rename(srcFile, dstFile); err != nil {
		t.Fatal(err)
	}
	if err := svc.ScanExisting(ctx); err != nil {
		t.Fatalf("reconcile scan: %v", err)
	}

	movedRow, err := store.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
		WorkspaceID: workspaceID,
		RelPath:     "Archive/contract-signed.pdf",
	})
	if err != nil {
		t.Fatalf("GetDriveItemByPath moved: %v", err)
	}
	if movedRow.ID != origRow.ID {
		t.Fatalf("reconciled item_id = %q, want preserved %q", movedRow.ID, origRow.ID)
	}

	got, err := svc.Get(ctx, workspaceID, movedRow.ID)
	if err != nil {
		t.Fatalf("Get moved item: %v", err)
	}
	if !slices.Equal(got.Tags, []string{"legal/contracts", "priority"}) {
		t.Fatalf("reconciled moved item tags = %v, want [legal/contracts priority]", got.Tags)
	}
}

func TestDriveCopyClonesTagsForNFDChildAndCascadeDeletesOnExpiryAndWorkspaceDelete(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir})
	clk := clock.NewFake(time.Date(2026, 12, 10, 13, 0, 0, 0, time.UTC))
	cfg := &config.Config{DataDir: dataDir, StorageBackend: StorageBackendLocal, DriveTrashRetentionDays: 30}
	changes := wsync.NewService(store, clk)
	svc, err := Open(ctx, cfg, store, clk, changes, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("drive.Open: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "ws_" + userID
	now := db.FormatTime(clk.Now())
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "nfdcopy@example.com", Username: "nfdcopy",
			DisplayName: "NFD Copy", PasswordHash: sql.NullString{String: "x", Valid: true}, IsAdmin: 0, Status: "active",
			StorageSlug: "nfdcopy", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		return svc.ProvisionNewTx(ctx, q, workspaceID, "nfdcopy")
	}); err != nil {
		t.Fatalf("provision workspace: %v", err)
	}

	// Write a folder holding a decomposed NFD filename (cafe\u0301.txt) and scan it.
	wsRoot := filepath.Join(dataDir, "storage", "users", "nfdcopy")
	if err := os.MkdirAll(filepath.Join(wsRoot, "Album"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(wsRoot, "Target"), 0o750); err != nil {
		t.Fatal(err)
	}
	nfdPath := filepath.Join(wsRoot, "Album", "cafe\u0301.txt")
	if err := os.WriteFile(nfdPath, []byte("espresso"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := svc.ScanExisting(ctx); err != nil {
		t.Fatalf("scan: %v", err)
	}

	albumRow, err := store.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
		WorkspaceID: workspaceID, RelPath: "Album",
	})
	if err != nil {
		t.Fatalf("GetDriveItemByPath Album: %v", err)
	}
	targetRow, err := store.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
		WorkspaceID: workspaceID, RelPath: "Target",
	})
	if err != nil {
		t.Fatalf("GetDriveItemByPath Target: %v", err)
	}
	children, err := svc.List(ctx, workspaceID, albumRow.ID, false, "", 50)
	if err != nil || len(children.Items) != 1 {
		t.Fatalf("list Album children = (%+v, %v)", children.Items, err)
	}
	childItem := children.Items[0]
	if _, err := svc.SetItemTags(ctx, workspaceID, childItem.ID, []string{"coffee/espresso"}, false, nil); err != nil {
		t.Fatalf("SetItemTags NFD child: %v", err)
	}

	// Copy Album into Target; even when DB rel_path and on-disk name differ in NFC vs NFD, tags clone.
	copied, err := svc.Transfer(ctx, workspaceID, targetRow.ID, []string{albumRow.ID}, true)
	if err != nil || len(copied.Immediate.Items) != 1 {
		t.Fatalf("Copy Album = (%+v, %v)", copied, err)
	}
	copiedChildren, err := svc.List(ctx, workspaceID, copied.Immediate.Items[0].ID, false, "", 50)
	if err != nil || len(copiedChildren.Items) != 1 {
		t.Fatalf("list copied Album children = (%+v, %v)", copiedChildren.Items, err)
	}
	if !slices.Equal(copiedChildren.Items[0].Tags, []string{"coffee/espresso"}) {
		t.Fatalf("copied NFD child tags = %v, want [coffee/espresso]", copiedChildren.Items[0].Tags)
	}

	// Verify Trash expiry cascade-deletes tag rows.
	if _, err := svc.Trash(ctx, workspaceID, []string{copiedChildren.Items[0].ID}); err != nil {
		t.Fatalf("Trash: %v", err)
	}
	clk.Advance(31 * 24 * time.Hour)
	if err := svc.ScanExisting(ctx); err != nil {
		t.Fatalf("ScanExisting (trash expiry): %v", err)
	}
	var remaining int
	if err := store.Reader().QueryRowContext(ctx,
		`SELECT count(*) FROM drive_item_tags WHERE workspace_id = ? AND item_id = ?`,
		workspaceID, copiedChildren.Items[0].ID,
	).Scan(&remaining); err != nil {
		t.Fatalf("count tags after expiry: %v", err)
	}
	if remaining != 0 {
		t.Fatalf("expired trash left %d drive_item_tags rows", remaining)
	}

	// Verify Workspace delete cascades cleanly to drive_item_tags and drive_item_tag_paths.
	if _, err := store.Writer().ExecContext(ctx, `DELETE FROM workspaces WHERE id = ?`, workspaceID); err != nil {
		t.Fatalf("delete workspace: %v", err)
	}
	var tagRows, pathRows int
	if err := store.Reader().QueryRowContext(ctx,
		`SELECT count(*) FROM drive_item_tags WHERE workspace_id = ?`, workspaceID,
	).Scan(&tagRows); err != nil {
		t.Fatal(err)
	}
	if err := store.Reader().QueryRowContext(ctx,
		`SELECT count(*) FROM drive_item_tag_paths WHERE workspace_id = ?`, workspaceID,
	).Scan(&pathRows); err != nil {
		t.Fatal(err)
	}
	if tagRows != 0 || pathRows != 0 {
		t.Fatalf("workspace delete left orphaned rows: tags=%d paths=%d", tagRows, pathRows)
	}
}

func openDriveTagTestItem(t *testing.T, dataDir string, store *db.Store, clk *clock.FakeClock) (*Service, string, string) {
	t.Helper()
	ctx := t.Context()
	cfg := &config.Config{DataDir: dataDir, StorageBackend: StorageBackendLocal, DriveTrashRetentionDays: 30}
	changes := wsync.NewService(store, clk)
	svc, err := Open(ctx, cfg, store, clk, changes, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("drive.Open: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "ws_" + userID
	itemID := id.MustNew(id.PrefixItem)
	now := db.FormatTime(clk.Now())
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "tagunit@example.com", Username: "tagunit",
			DisplayName: "Tag Unit", PasswordHash: sql.NullString{String: "x", Valid: true}, IsAdmin: 0, Status: "active",
			StorageSlug: "tagunit", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		return q.InsertDiscoveredDriveItem(ctx, sqlcgen.InsertDiscoveredDriveItemParams{
			ID: itemID, WorkspaceID: workspaceID, RelPath: "standalone.md",
			ParentID: "", Name: "standalone.md", Kind: "file",
			SizeBytes: 12, ModifiedNs: clk.Now().UnixNano(), Classification: visible,
		})
	}); err != nil {
		t.Fatalf("seed drive item: %v", err)
	}
	return svc, workspaceID, itemID
}

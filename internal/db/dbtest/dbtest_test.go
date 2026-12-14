package dbtest_test

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
	"testing/fstest"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
)

func testMigrationCachePath(t *testing.T, fsys fs.FS) string {
	t.Helper()
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		t.Fatalf("read migrations fs: %v", err)
	}
	h := sha256.New()
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		data, err := fs.ReadFile(fsys, entry.Name())
		if err != nil {
			t.Fatalf("read migration %s: %v", entry.Name(), err)
		}
		_, _ = fmt.Fprintf(h, "%s:%d\n", entry.Name(), len(data))
		_, _ = h.Write(data)
	}
	return filepath.Join(os.TempDir(), "outpost-test-migrated-"+hex.EncodeToString(h.Sum(nil))[:24]+".db")
}

func TestSeedMigratedDBForFSCachesDistinctSubsetsAndRejectsBrokenFS(t *testing.T) {
	t.Parallel()

	dir1 := t.TempDir()
	// Include the unique temp dir path in a SQL comment so repeated -count runs
	// exercise cold cache creation and cleanup without colliding with earlier runs.
	runTag := dir1
	subset := fstest.MapFS{
		"00001_first.sql": &fstest.MapFile{
			Data: []byte(fmt.Sprintf("-- +goose Up\n-- run=%s\nCREATE TABLE first_only (id TEXT PRIMARY KEY);\n", runTag)),
		},
	}
	extended := fstest.MapFS{
		"00001_first.sql": subset["00001_first.sql"],
		"00002_second.sql": &fstest.MapFile{
			Data: []byte(fmt.Sprintf("-- +goose Up\n-- run=%s\nCREATE TABLE second_only (id TEXT PRIMARY KEY);\n", runTag)),
		},
	}
	subsetCache := testMigrationCachePath(t, subset)
	extendedCache := testMigrationCachePath(t, extended)
	t.Cleanup(func() {
		_ = os.Remove(subsetCache)
		_ = os.Remove(extendedCache)
	})

	store1 := dbtest.Open(t, db.OpenOptions{DataDir: dir1, MigrationsFS: subset})
	var hasFirst, hasSecond int
	if err := store1.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'first_only'`,
	).Scan(&hasFirst); err != nil || hasFirst != 1 {
		t.Fatalf("subset missing first_only: count=%d err=%v", hasFirst, err)
	}
	if err := store1.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'second_only'`,
	).Scan(&hasSecond); err != nil || hasSecond != 0 {
		t.Fatalf("subset unexpectedly had second_only: count=%d err=%v", hasSecond, err)
	}
	subsetInfo1, err := os.Stat(subsetCache)
	if err != nil || subsetInfo1.Size() == 0 {
		t.Fatalf("expected cached subset snapshot at %s: info=%v err=%v", subsetCache, subsetInfo1, err)
	}

	dir2 := t.TempDir()
	store2 := dbtest.Open(t, db.OpenOptions{DataDir: dir2, MigrationsFS: extended})
	if err := store2.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'second_only'`,
	).Scan(&hasSecond); err != nil || hasSecond != 1 {
		t.Fatalf("extended missing second_only: count=%d err=%v", hasSecond, err)
	}
	extendedInfo, err := os.Stat(extendedCache)
	if err != nil || extendedInfo.Size() == 0 {
		t.Fatalf("expected distinct cached extended snapshot at %s: info=%v err=%v", extendedCache, extendedInfo, err)
	}

	// Re-seeding the first subset reuses the cached snapshot without rebuilding
	// it and still yields the subset schema.
	dir3 := t.TempDir()
	dbtest.SeedMigratedDBForFS(t, dir3, subset)
	subsetInfo2, err := os.Stat(subsetCache)
	if err != nil || !subsetInfo2.ModTime().Equal(subsetInfo1.ModTime()) || subsetInfo2.Size() != subsetInfo1.Size() {
		t.Fatalf("subset cache file changed across re-seed: before=(%v,%d) after=(%v,%d) err=%v",
			subsetInfo1.ModTime(), subsetInfo1.Size(), subsetInfo2.ModTime(), subsetInfo2.Size(), err)
	}
	store3 := dbtest.Open(t, db.OpenOptions{DataDir: dir3, MigrationsFS: subset})
	if err := store3.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'second_only'`,
	).Scan(&hasSecond); err != nil || hasSecond != 0 {
		t.Fatalf("cached subset unexpectedly had second_only: count=%d err=%v", hasSecond, err)
	}

	// A broken migration returns an error without creating outpost.db or a cache file.
	broken := fstest.MapFS{
		"00001_broken.sql": &fstest.MapFile{
			Data: []byte("-- +goose Up\nTHIS IS NOT VALID SQL;\n"),
		},
	}
	brokenCache := testMigrationCachePath(t, broken)
	brokenDir := t.TempDir()
	if err := dbtest.TrySeedMigratedDBForFS(brokenDir, broken); err == nil {
		t.Fatal("expected TrySeedMigratedDBForFS to fail for invalid SQL migration")
	}
	if _, err := os.Stat(filepath.Join(brokenDir, "outpost.db")); !os.IsNotExist(err) {
		t.Fatalf("failed TrySeedMigratedDBForFS left outpost.db behind: %v", err)
	}
	if _, err := os.Stat(brokenCache); !os.IsNotExist(err) {
		t.Fatalf("failed TrySeedMigratedDBForFS wrote cache file %s: %v", brokenCache, err)
	}

	// Ensure fs.FS compatibility with nil defaulting to embedded migrations.
	var nilFS fs.FS
	fullDir := t.TempDir()
	dbtest.SeedMigratedDBForFS(t, fullDir, nilFS)
	fullStore := dbtest.Open(t, db.OpenOptions{DataDir: fullDir})
	var usersTable int
	if err := fullStore.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'users'`,
	).Scan(&usersTable); err != nil || usersTable != 1 {
		t.Fatalf("nil MigrationsFS did not seed full schema: count=%d err=%v", usersTable, err)
	}
}

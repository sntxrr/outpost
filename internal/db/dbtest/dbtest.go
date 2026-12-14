// Package dbtest provides fast, pre-migrated SQLite databases for tests.
//
// Running all schema migrations from version 0 takes seconds under -race.
// dbtest migrates one empty database and caches it (in-process and in
// os.TempDir() keyed by the SHA-256 of embedded migrations) so tests that need
// a migrated Store rather than testing migrations pay milliseconds.
package dbtest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
)

func migrationsDigest(fsys fs.FS) (string, error) {
	if fsys == nil {
		fsys = db.MigrationsFS()
	}
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		return "", err
	}
	h := sha256.New()
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		data, err := fs.ReadFile(fsys, entry.Name())
		if err != nil {
			return "", err
		}
		_, _ = fmt.Fprintf(h, "%s:%d\n", entry.Name(), len(data))
		_, _ = h.Write(data)
	}
	return hex.EncodeToString(h.Sum(nil))[:24], nil
}

type migratedDBEntry struct {
	once sync.Once
	data []byte
	err  error
}

var migratedDBCache sync.Map // digest string -> *migratedDBEntry

func migratedDBForFS(fsys fs.FS) ([]byte, error) {
	if fsys == nil {
		fsys = db.MigrationsFS()
	}
	digest, err := migrationsDigest(fsys)
	if err != nil {
		return nil, err
	}
	actual, _ := migratedDBCache.LoadOrStore(digest, &migratedDBEntry{})
	entry := actual.(*migratedDBEntry)
	entry.once.Do(func() {
		entry.data, entry.err = buildOrLoadMigratedDB(fsys, digest)
	})
	return entry.data, entry.err
}

func buildOrLoadMigratedDB(fsys fs.FS, digest string) ([]byte, error) {
	cachePath := filepath.Join(os.TempDir(), "outpost-test-migrated-"+digest+".db")
	if data, err := os.ReadFile(cachePath); err == nil && len(data) > 0 {
		return data, nil
	}

	dir, err := os.MkdirTemp("", "outpost-migrated-db-")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(dir) }()

	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir:      dir,
		MigrationsFS: fsys,
		Logger:       slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		return nil, err
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		return nil, err
	}
	// Fold the write-ahead log into the main file so that file is the whole database.
	if _, err := store.Writer().ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)"); err != nil {
		_ = store.Close()
		return nil, fmt.Errorf("checkpoint: %w", err)
	}
	if err := store.Close(); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(filepath.Join(dir, "outpost.db"))
	if err != nil {
		return nil, err
	}

	// Best-effort atomic publish to os.TempDir() so sibling test packages reuse it.
	if tmp, err := os.CreateTemp(os.TempDir(), "outpost-test-migrated-*.tmp"); err == nil {
		tmpName := tmp.Name()
		if _, werr := tmp.Write(data); werr == nil {
			if cerr := tmp.Close(); cerr == nil {
				if rerr := os.Rename(tmpName, cachePath); rerr != nil {
					_ = os.Remove(tmpName)
				}
			} else {
				_ = os.Remove(tmpName)
			}
		} else {
			_ = tmp.Close()
			_ = os.Remove(tmpName)
		}
	}
	return data, nil
}

// SeedMigratedDB writes a copy of the fully migrated empty database to
// <dataDir>/outpost.db, creating dataDir if needed.
func SeedMigratedDB(t testing.TB, dataDir string) {
	t.Helper()
	SeedMigratedDBAtForFS(t, filepath.Join(dataDir, "outpost.db"), nil)
}

// SeedMigratedDBAt writes a copy of the fully migrated empty database to dbPath.
func SeedMigratedDBAt(t testing.TB, dbPath string) {
	t.Helper()
	SeedMigratedDBAtForFS(t, dbPath, nil)
}

// SeedMigratedDBForFS writes a cached copy of an empty database migrated with
// fsys (or the full embedded migrations when fsys is nil) to <dataDir>/outpost.db.
func SeedMigratedDBForFS(t testing.TB, dataDir string, fsys fs.FS) {
	t.Helper()
	SeedMigratedDBAtForFS(t, filepath.Join(dataDir, "outpost.db"), fsys)
}

// SeedMigratedDBAtForFS writes a cached copy of an empty database migrated with
// fsys (or the full embedded migrations when fsys is nil) to dbPath.
func SeedMigratedDBAtForFS(t testing.TB, dbPath string, fsys fs.FS) {
	t.Helper()
	if err := TrySeedMigratedDBAtForFS(dbPath, fsys); err != nil {
		t.Fatalf("dbtest: %v", err)
	}
}

// TrySeedMigratedDBForFS is like SeedMigratedDBForFS, returning an error instead
// of failing t so callers testing invalid migrations can fall back cleanly.
func TrySeedMigratedDBForFS(dataDir string, fsys fs.FS) error {
	return TrySeedMigratedDBAtForFS(filepath.Join(dataDir, "outpost.db"), fsys)
}

// TrySeedMigratedDBAtForFS writes a cached copy of an empty database migrated
// with fsys to dbPath, returning any error without modifying dbPath on failure.
func TrySeedMigratedDBAtForFS(dbPath string, fsys fs.FS) error {
	data, err := migratedDBForFS(fsys)
	if err != nil {
		return fmt.Errorf("build migrated database: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o750); err != nil {
		return fmt.Errorf("create database dir: %w", err)
	}
	if err := os.WriteFile(dbPath, data, 0o600); err != nil {
		_ = os.Remove(dbPath)
		return fmt.Errorf("seed migrated database: %w", err)
	}
	return nil
}

// Open seeds a pre-migrated database (caching by migration FS content digest
// when dbPath does not yet exist) and opens a db.Store that closes automatically
// on test cleanup.
func Open(t testing.TB, opts db.OpenOptions) *db.Store {
	t.Helper()
	if opts.DataDir == "" && opts.DBPath == "" {
		opts.DataDir = t.TempDir()
	}
	if opts.Logger == nil {
		opts.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	dbPath := opts.DBPath
	if dbPath == "" {
		dbPath = filepath.Join(opts.DataDir, "outpost.db")
	}
	seeded := false
	if _, err := os.Stat(dbPath); os.IsNotExist(err) {
		SeedMigratedDBAtForFS(t, dbPath, opts.MigrationsFS)
		seeded = true
	}
	store, err := db.Open(context.Background(), opts)
	if err != nil {
		t.Fatalf("dbtest.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if opts.MigrationsFS != nil && !seeded {
		if err := store.Migrate(context.Background()); err != nil {
			t.Fatalf("dbtest.Open migrate: %v", err)
		}
	}
	return store
}

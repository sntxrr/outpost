package db_test

import (
	"encoding/binary"
	"math"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
)

func encodeTestFloat32Vec(vals ...float32) []byte {
	buf := make([]byte, len(vals)*4)
	for i, v := range vals {
		binary.LittleEndian.PutUint32(buf[i*4:], math.Float32bits(v))
	}
	return buf
}

func TestSQLiteVecRegisteredOnWriterReaderAndReadOnly(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	store := dbtest.Open(t, db.OpenOptions{})

	var writerVersion, readerVersion string
	if err := store.Writer().QueryRowContext(ctx, "SELECT vec_version()").Scan(&writerVersion); err != nil {
		t.Fatalf("writer vec_version(): %v", err)
	}
	if err := store.Reader().QueryRowContext(ctx, "SELECT vec_version()").Scan(&readerVersion); err != nil {
		t.Fatalf("reader vec_version(): %v", err)
	}
	if !strings.HasPrefix(writerVersion, "v") || writerVersion != readerVersion {
		t.Fatalf("unexpected vec_version(): writer=%q reader=%q", writerVersion, readerVersion)
	}

	// Per-index AFTER DELETE triggers on embedding_chunks delete from vec0
	// virtual tables, which SQLite allows only while trusted_schema = 1.
	var trustedSchema int
	if err := store.Writer().QueryRowContext(ctx, "PRAGMA trusted_schema").Scan(&trustedSchema); err != nil {
		t.Fatalf("PRAGMA trusted_schema: %v", err)
	}
	if trustedSchema != 1 {
		t.Fatalf("PRAGMA trusted_schema = %d, want 1 (required for vec0 AFTER DELETE triggers)", trustedSchema)
	}

	if _, err := store.Writer().ExecContext(ctx, `
		CREATE VIRTUAL TABLE test_vec0 USING vec0(
			workspace_id TEXT PARTITION KEY,
			embedding float[4] distance_metric=cosine
		)
	`); err != nil {
		t.Fatalf("create vec0 virtual table: %v", err)
	}
	if _, err := store.Writer().ExecContext(ctx,
		"INSERT INTO test_vec0 (rowid, workspace_id, embedding) VALUES (?, ?, ?)",
		int64(42), "ws_1", encodeTestFloat32Vec(1, 0, 0, 0),
	); err != nil {
		t.Fatalf("insert vec0 row: %v", err)
	}

	var gotRowID int64
	var gotDist float64
	if err := store.Reader().QueryRowContext(ctx, `
		SELECT rowid, distance
		FROM test_vec0
		WHERE workspace_id = ?
		  AND embedding MATCH ?
		  AND k = 1
	`, "ws_1", encodeTestFloat32Vec(1, 0, 0, 0)).Scan(&gotRowID, &gotDist); err != nil {
		t.Fatalf("reader vec0 match: %v", err)
	}
	if gotRowID != 42 || gotDist > 1e-6 {
		t.Fatalf("reader vec0 match = (rowid=%d, dist=%v), want (42, ~0)", gotRowID, gotDist)
	}

	roStore, err := db.OpenReadOnly(ctx, store.DBPath())
	if err != nil {
		t.Fatalf("db.OpenReadOnly: %v", err)
	}
	t.Cleanup(func() { _ = roStore.Close() })

	var roVersion string
	if err := roStore.Reader().QueryRowContext(ctx, "SELECT vec_version()").Scan(&roVersion); err != nil {
		t.Fatalf("read-only vec_version(): %v", err)
	}
	if roVersion != writerVersion {
		t.Fatalf("read-only vec_version() = %q, want %q", roVersion, writerVersion)
	}
}

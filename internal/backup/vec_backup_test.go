package backup_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/doctor"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
)

func TestBackupRestorePreservesVec0AndPassesDoctor(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	masterKey := generateTestMasterKey(t, "k1")
	srcDir := t.TempDir()
	srcStore, _ := seedEncryptedDB(t, srcDir, masterKey, "Vec Backup Test")

	clk := clock.NewFake(time.Date(2026, 12, 12, 14, 0, 0, 0, time.UTC))
	now := db.FormatTime(clk.Now())

	// Seed Workspace, Note, Drive file, Mail Account, Mail Folder, and Mail messages
	// (including two messages sharing a content hash like Gmail All Mail).
	if err := srcStore.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		dbtx := q.DB()
		if _, err := dbtx.ExecContext(ctx, `
			INSERT INTO users (id, email, username, storage_slug, created_at, updated_at)
			VALUES ('usr_vec', 'vec@example.com', 'vecuser', 'vec-slug', ?, ?)
		`, now, now); err != nil {
			return err
		}
		if _, err := dbtx.ExecContext(ctx, `
			INSERT INTO workspaces (id, user_id, created_at)
			VALUES ('ws_vec', 'usr_vec', ?)
		`, now); err != nil {
			return err
		}
		if _, err := dbtx.ExecContext(ctx, `
			INSERT INTO drive_items (id, workspace_id, rel_path, name, kind, size_bytes, modified_ns, classification)
			VALUES
				('drv_notes_root', 'ws_vec', 'Notes', 'Notes', 'folder', 0, 1000, 'visible'),
				('itm_note_1', 'ws_vec', 'Notes/alpha.md', 'alpha.md', 'file', 120, 1000, 'visible'),
				('itm_drv_1', 'ws_vec', 'docs/report.pdf', 'report.pdf', 'file', 240, 1000, 'visible')
		`); err != nil {
			return err
		}
		if _, err := dbtx.ExecContext(ctx, `
			INSERT INTO note_metadata (workspace_id, item_id, content_version, title, headings, tags, aliases)
			VALUES ('ws_vec', 'itm_note_1', 'v1', 'Alpha Note', '[]', '[]', '[]')
		`); err != nil {
			return err
		}
		if _, err := dbtx.ExecContext(ctx, `
			INSERT INTO mail_accounts (
				id, workspace_id, name, email, imap_host, imap_port, imap_security, imap_username, created_at, updated_at
			)
			VALUES ('mac_vec', 'ws_vec', 'Work', 'vec@example.com', 'imap.example.com', 993, 'tls', 'vec@example.com', ?, ?)
		`, now, now); err != nil {
			return err
		}
		if _, err := dbtx.ExecContext(ctx, `
			INSERT INTO mail_folders (
				id, workspace_id, mail_account_id, imap_name, display_name, created_at, updated_at
			)
			VALUES
				('mfl_inbox', 'ws_vec', 'mac_vec', 'INBOX', 'Inbox', ?, ?),
				('mfl_all', 'ws_vec', 'mac_vec', '[Gmail]/All Mail', 'All Mail', ?, ?)
		`, now, now, now, now); err != nil {
			return err
		}
		if _, err := dbtx.ExecContext(ctx, `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
				subject, text_body, body_fetched, received_at, created_at, updated_at
			)
			VALUES
				('msg_1', 'ws_vec', 'mac_vec', 'mfl_inbox', 1, 10, 'Flight', 'Flight itinerary', 1, ?, ?, ?),
				('msg_2', 'ws_vec', 'mac_vec', 'mfl_all', 1, 20, 'Flight', 'Flight itinerary', 1, ?, ?, ?)
		`, now, now, now, now, now, now); err != nil {
			return err
		}
		return nil
	}); err != nil {
		_ = srcStore.Close()
		t.Fatalf("seed canonical rows: %v", err)
	}

	// Create an active float[768] vec0 index and store Note, Drive, and Mail vectors.
	embSrc := embeddings.NewStore(srcStore, clk)
	idx, _, err := embSrc.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "embeddinggemma-300M-Q8_0",
		Dimensions:      embeddings.DefaultDimensions,
		SimilarityFloor: embeddings.DefaultIndexSimilarityFloor,
	})
	if err != nil {
		_ = srcStore.Close()
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}
	if _, err := embSrc.PromoteIndex(ctx, idx.ID); err != nil {
		_ = srcStore.Close()
		t.Fatalf("PromoteIndex: %v", err)
	}

	noteVec := make([]float32, embeddings.DefaultDimensions)
	noteVec[0] = 1
	driveVec := make([]float32, embeddings.DefaultDimensions)
	driveVec[1] = 1
	mailVec := make([]float32, embeddings.DefaultDimensions)
	mailVec[2] = 1

	if err := embSrc.UpsertItemChunks(ctx, idx.ID, "ws_vec", embeddings.ItemKindNote, "itm_note_1", "hash_note_1", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "Ripgrep recommendation", Vector: noteVec},
	}); err != nil {
		_ = srcStore.Close()
		t.Fatalf("UpsertItemChunks(note): %v", err)
	}
	if err := embSrc.UpsertItemChunks(ctx, idx.ID, "ws_vec", embeddings.ItemKindDrive, "itm_drv_1", "hash_drv_1", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "Quarterly PDF", Vector: driveVec},
	}); err != nil {
		_ = srcStore.Close()
		t.Fatalf("UpsertItemChunks(drive): %v", err)
	}
	mailHash, ok := embeddings.MailContentHash("Flight", "Flight itinerary", "")
	if !ok {
		_ = srcStore.Close()
		t.Fatal("MailContentHash returned false")
	}
	if err := embSrc.UpsertItemChunks(ctx, idx.ID, "ws_vec", embeddings.ItemKindMail, "msg_1", mailHash, []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "Flight itinerary", Vector: mailVec},
	}); err != nil {
		_ = srcStore.Close()
		t.Fatalf("UpsertItemChunks(msg_1): %v", err)
	}
	if linked, err := embSrc.LinkExistingContent(ctx, idx.ID, "ws_vec", embeddings.ItemKindMail, "msg_2", mailHash); err != nil || !linked {
		_ = srcStore.Close()
		t.Fatalf("LinkExistingContent(msg_2) = (%v, %v)", linked, err)
	}

	// Close source DB, create backup via VACUUM INTO, and verify archive integrity.
	if err := srcStore.Close(); err != nil {
		t.Fatalf("close srcStore: %v", err)
	}
	created, err := backup.Create(ctx, backup.CreateOptions{
		DataDir: srcDir,
		Kind:    backup.KindManual,
		Clock:   clk,
	})
	if err != nil {
		t.Fatalf("backup.Create: %v", err)
	}
	if _, err := backup.Verify(ctx, created.Entry.Path); err != nil {
		t.Fatalf("backup.Verify: %v", err)
	}

	// Restore into a fresh target data directory.
	dstDir := t.TempDir()
	dstSeed, _ := seedEncryptedDB(t, dstDir, masterKey, "Pre-Restore")
	if err := dstSeed.Close(); err != nil {
		t.Fatalf("close dstSeed: %v", err)
	}
	if _, err := backup.Restore(ctx, backup.RestoreOptions{
		DataDir:     dstDir,
		ArchivePath: created.Entry.Path,
		MasterKey:   masterKey,
		Clock:       clk,
	}); err != nil {
		t.Fatalf("backup.Restore: %v", err)
	}

	// Open restored database and verify vec0 survived VACUUM INTO intact.
	restored, err := db.Open(ctx, db.OpenOptions{DataDir: dstDir})
	if err != nil {
		t.Fatalf("db.Open restored: %v", err)
	}
	t.Cleanup(func() { _ = restored.Close() })

	embDst := embeddings.NewStore(restored, clk)
	active, ok, err := embDst.GetActiveIndexForModel(ctx, "embeddinggemma-300M-Q8_0", embeddings.DefaultDimensions)
	if err != nil || !ok || active.VecTableName != idx.VecTableName {
		t.Fatalf("restored active index = (%+v, %v, %v), want table %q", active, ok, err, idx.VecTableName)
	}

	var vecCount int
	if err := restored.Reader().QueryRowContext(ctx, fmt.Sprintf("SELECT COUNT(*) FROM %s", active.VecTableName)).Scan(&vecCount); err != nil {
		t.Fatalf("count restored vec0 rows: %v", err)
	}
	if vecCount != 3 {
		t.Fatalf("restored vec0 row count = %d, want 3", vecCount)
	}

	noteHits, err := embDst.SearchVectors(ctx, embeddings.VectorSearchOptions{
		IndexID:     active.ID,
		WorkspaceID: "ws_vec",
		ItemKind:    embeddings.ItemKindNote,
		QueryVector: noteVec,
		K:           2,
	})
	if err != nil || len(noteHits) != 1 || noteHits[0].ItemID != "itm_note_1" {
		t.Fatalf("restored SearchVectors(note) = (%+v, %v)", noteHits, err)
	}

	// Verify Note and Mail deletions work cleanly after restore (triggers + cascades intact).
	if _, err := restored.Writer().ExecContext(ctx, "DELETE FROM drive_items WHERE id = 'itm_note_1'"); err != nil {
		t.Fatalf("delete restored Note: %v", err)
	}
	if _, err := restored.Writer().ExecContext(ctx, "DELETE FROM mail_messages WHERE id = 'msg_1'"); err != nil {
		t.Fatalf("delete restored Mail msg_1: %v", err)
	}
	// Shared mail vector must survive for msg_2 while Note vector is deleted.
	if err := restored.Reader().QueryRowContext(ctx, fmt.Sprintf("SELECT COUNT(*) FROM %s", active.VecTableName)).Scan(&vecCount); err != nil {
		t.Fatalf("count vec0 after first deletes: %v", err)
	}
	if vecCount != 2 {
		t.Fatalf("vec0 row count after Note + msg_1 delete = %d, want 2 (drive + msg_2)", vecCount)
	}
	if _, err := restored.Writer().ExecContext(ctx, "DELETE FROM mail_messages WHERE id = 'msg_2'"); err != nil {
		t.Fatalf("delete restored Mail msg_2: %v", err)
	}
	if err := restored.Reader().QueryRowContext(ctx, fmt.Sprintf("SELECT COUNT(*) FROM %s", active.VecTableName)).Scan(&vecCount); err != nil {
		t.Fatalf("count vec0 after msg_2 delete: %v", err)
	}
	if vecCount != 1 {
		t.Fatalf("vec0 row count after msg_2 delete = %d, want 1 (drive only)", vecCount)
	}

	// Run doctor against the restored directory and confirm migrations + database_integrity pass.
	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":   dstDir,
			"OUTPOST_MASTER_KEY": masterKey,
		},
	})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	report := doctor.Run(ctx, doctor.Options{
		Config: cfg,
		Clock:  clk,
	})

	wantPass := map[string]bool{
		"migrations":         false,
		"database_integrity": false,
	}
	for _, c := range report.Checks {
		if _, tracked := wantPass[c.ID]; tracked {
			if c.Status != doctor.StatusPass {
				t.Errorf("doctor check %q = %s (%s)", c.ID, c.Status, c.Message)
			}
			wantPass[c.ID] = true
		}
	}
	for id, seen := range wantPass {
		if !seen {
			t.Errorf("doctor report missing check %q", id)
		}
	}
}

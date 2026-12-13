package embeddings_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
)

type testFixtures struct {
	dbStore *db.Store
	store   *embeddings.Store
	clk     *clock.FakeClock
}

func newTestFixtures(t *testing.T) *testFixtures {
	t.Helper()
	dbStore := dbtest.Open(t, db.OpenOptions{})
	clk := clock.NewFake(time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC))
	return &testFixtures{
		dbStore: dbStore,
		store:   embeddings.NewStore(dbStore, clk),
		clk:     clk,
	}
}

func (f *testFixtures) seedWorkspace(t *testing.T, id string) {
	t.Helper()
	now := db.FormatTime(f.clk.Now())
	err := f.dbStore.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
			INSERT INTO users (id, email, username, storage_slug, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?)
		`, "usr_"+id, id+"@example.com", "user_"+id, "slug_"+id, now, now); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `
			INSERT INTO workspaces (id, user_id, created_at)
			VALUES (?, ?, ?)
		`, id, "usr_"+id, now)
		return err
	})
	if err != nil {
		t.Fatalf("seedWorkspace(%s): %v", id, err)
	}
}

func (f *testFixtures) seedDriveFile(t *testing.T, wsID, itemID, name string) {
	t.Helper()
	err := f.dbStore.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx, `
			INSERT INTO drive_items (id, workspace_id, rel_path, name, kind, size_bytes, modified_ns, classification)
			VALUES (?, ?, ?, ?, 'file', 128, 1000, 'visible')
		`, itemID, wsID, "docs/"+name, name)
		return err
	})
	if err != nil {
		t.Fatalf("seedDriveFile(%s, %s): %v", wsID, itemID, err)
	}
}

func (f *testFixtures) seedNote(t *testing.T, wsID, itemID, title string) {
	t.Helper()
	name := itemID + ".md"
	err := f.dbStore.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
			INSERT OR IGNORE INTO drive_items (id, workspace_id, rel_path, name, kind, size_bytes, modified_ns, classification)
			VALUES (?, ?, 'Notes', 'Notes', 'folder', 0, 1000, 'visible')
		`, "drv_notes_root_"+wsID, wsID); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `
			INSERT INTO drive_items (id, workspace_id, rel_path, name, kind, size_bytes, modified_ns, classification)
			VALUES (?, ?, ?, ?, 'file', 256, 1000, 'visible')
		`, itemID, wsID, "Notes/"+name, name); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `
			INSERT INTO note_metadata (workspace_id, item_id, content_version, title, headings, tags, aliases)
			VALUES (?, ?, 'v1', ?, '[]', '[]', '[]')
		`, wsID, itemID, title)
		return err
	})
	if err != nil {
		t.Fatalf("seedNote(%s, %s): %v", wsID, itemID, err)
	}
}

func (f *testFixtures) seedMailAccount(t *testing.T, wsID, accountID string) {
	t.Helper()
	now := db.FormatTime(f.clk.Now())
	err := f.dbStore.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx, `
			INSERT INTO mail_accounts (
				id, workspace_id, name, email, imap_host, imap_port, imap_security, imap_username, created_at, updated_at
			)
			VALUES (?, ?, ?, ?, 'imap.example.com', 993, 'tls', 'user@example.com', ?, ?)
		`, accountID, wsID, "Mail "+accountID, accountID+"@example.com", now, now)
		return err
	})
	if err != nil {
		t.Fatalf("seedMailAccount(%s, %s): %v", wsID, accountID, err)
	}
}

func (f *testFixtures) seedMailFolder(t *testing.T, wsID, accountID, folderID, imapName string) {
	t.Helper()
	now := db.FormatTime(f.clk.Now())
	err := f.dbStore.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx, `
			INSERT INTO mail_folders (
				id, workspace_id, mail_account_id, imap_name, display_name, created_at, updated_at
			)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`, folderID, wsID, accountID, imapName, imapName, now, now)
		return err
	})
	if err != nil {
		t.Fatalf("seedMailFolder(%s, %s): %v", wsID, folderID, err)
	}
}

func (f *testFixtures) seedMailMessage(t *testing.T, wsID, accountID, folderID, msgID string, uid int64) {
	t.Helper()
	now := db.FormatTime(f.clk.Now())
	err := f.dbStore.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx, `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, received_at, created_at, updated_at
			)
			VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
		`, msgID, wsID, accountID, folderID, uid, now, now, now)
		return err
	})
	if err != nil {
		t.Fatalf("seedMailMessage(%s, %s): %v", wsID, msgID, err)
	}
}

func (f *testFixtures) countRows(t *testing.T, query string, args ...any) int {
	t.Helper()
	var n int
	if err := f.dbStore.Reader().QueryRowContext(t.Context(), query, args...).Scan(&n); err != nil {
		t.Fatalf("countRows(%q): %v", query, err)
	}
	return n
}

func unitVec(dim, axis int) []float32 {
	v := make([]float32, dim)
	v[axis] = 1
	return v
}

func angledVec(dim, axisA, axisB int, cosA float64) []float32 {
	v := make([]float32, dim)
	v[axisA] = float32(cosA)
	v[axisB] = float32(math.Sqrt(1.0 - cosA*cosA))
	return v
}

func TestWorkspacePartitionIsolationEvenWhenOtherWorkspaceFillsK(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)

	f.seedWorkspace(t, "ws_a")
	f.seedWorkspace(t, "ws_b")

	idx, created, err := f.store.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "embeddinggemma-300M-Q8_0",
		Dimensions:      embeddings.DefaultDimensions,
		SimilarityFloor: embeddings.DefaultIndexSimilarityFloor,
	})
	if err != nil || !created {
		t.Fatalf("EnsureBuildingIndex = (%+v, %v, %v)", idx, created, err)
	}
	if _, err := f.store.PromoteIndex(ctx, idx.ID); err != nil {
		t.Fatalf("PromoteIndex: %v", err)
	}

	// Populate ws_b with 8 exact-match vectors (distance = 0) along axis 0,
	// more than k=3 so an unpartitioned search would fill every slot with ws_b.
	query := unitVec(embeddings.DefaultDimensions, 0)
	for i := range 8 {
		itemID := fmt.Sprintf("itm_b_%d", i)
		f.seedNote(t, "ws_b", itemID, fmt.Sprintf("B Note %d", i))
		if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_b", embeddings.ItemKindNote, itemID, fmt.Sprintf("hash_b_%d", i), []embeddings.ChunkInput{
			{ChunkIndex: 0, ChunkHash: fmt.Sprintf("ch_b_%d", i), ExcerptText: "secret ws_b", Vector: query},
		}); err != nil {
			t.Fatalf("UpsertItemChunks ws_b[%d]: %v", i, err)
		}
	}

	// Populate ws_a with 2 moderately similar notes above floor (0.85, 0.55)
	// and 1 below-floor note (0.15) plus 1 drive file (0.75).
	f.seedNote(t, "ws_a", "itm_a_high", "A High")
	f.seedNote(t, "ws_a", "itm_a_mid", "A Mid")
	f.seedNote(t, "ws_a", "itm_a_low", "A Low")
	f.seedDriveFile(t, "ws_a", "itm_a_drv", "guide.pdf")

	for _, tc := range []struct {
		kind embeddings.ItemKind
		id   string
		hash string
		cos  float64
	}{
		{embeddings.ItemKindNote, "itm_a_high", "hash_a_high", 0.85},
		{embeddings.ItemKindDrive, "itm_a_drv", "hash_a_drv", 0.75},
		{embeddings.ItemKindNote, "itm_a_mid", "hash_a_mid", 0.55},
		{embeddings.ItemKindNote, "itm_a_low", "hash_a_low", 0.15},
	} {
		if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_a", tc.kind, tc.id, tc.hash, []embeddings.ChunkInput{
			{ChunkIndex: 0, ExcerptText: "excerpt " + tc.id, Vector: angledVec(embeddings.DefaultDimensions, 0, 1, tc.cos)},
		}); err != nil {
			t.Fatalf("UpsertItemChunks %s: %v", tc.id, err)
		}
	}

	// Search ws_a with k=3: ws_b's 8 exact matches must neither leak nor crowd out ws_a.
	hits, err := f.store.SearchVectors(ctx, embeddings.VectorSearchOptions{
		IndexID:     idx.ID,
		WorkspaceID: "ws_a",
		QueryVector: query,
		K:           3,
	})
	if err != nil {
		t.Fatalf("SearchVectors(ws_a): %v", err)
	}
	if len(hits) != 3 {
		t.Fatalf("expected 3 ws_a hits above floor, got %d: %+v", len(hits), hits)
	}
	wantIDs := []string{"itm_a_high", "itm_a_drv", "itm_a_mid"}
	for i, wantID := range wantIDs {
		if hits[i].ItemID != wantID {
			t.Errorf("hit[%d].ItemID = %q, want %q (all hits: %+v)", i, hits[i].ItemID, wantID, hits)
		}
	}

	// Filter to notes only with small K=2: even though itm_a_drv sits between
	// itm_a_high and itm_a_mid (and closer than itm_a_mid), over-fetching must
	// still return both matching notes.
	noteHits, err := f.store.SearchVectors(ctx, embeddings.VectorSearchOptions{
		IndexID:     idx.ID,
		WorkspaceID: "ws_a",
		ItemKind:    embeddings.ItemKindNote,
		QueryVector: query,
		K:           2,
	})
	if err != nil {
		t.Fatalf("SearchVectors(ws_a notes): %v", err)
	}
	if len(noteHits) != 2 || noteHits[0].ItemID != "itm_a_high" || noteHits[1].ItemID != "itm_a_mid" {
		t.Fatalf("expected [itm_a_high, itm_a_mid] above floor 0.30, got %+v", noteHits)
	}

	// Add 5 more Drive files closer than itm_a_mid (total 6 Drive files + 1 high
	// note ahead of itm_a_mid = 7 chunks before itm_a_mid) so a small K=1 or K=2
	// notes-only search must over-fetch past the initial K*4 window to find it.
	for i := range 5 {
		drvID := fmt.Sprintf("itm_a_drv_extra_%d", i)
		f.seedDriveFile(t, "ws_a", drvID, fmt.Sprintf("extra-%d.pdf", i))
		if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_a", embeddings.ItemKindDrive, drvID, fmt.Sprintf("hash_a_drv_extra_%d", i), []embeddings.ChunkInput{
			{ChunkIndex: 0, ExcerptText: "extra drive", Vector: angledVec(embeddings.DefaultDimensions, 0, 1, 0.90)},
		}); err != nil {
			t.Fatalf("UpsertItemChunks(%s): %v", drvID, err)
		}
	}
	noteHitsDeep, err := f.store.SearchVectors(ctx, embeddings.VectorSearchOptions{
		IndexID:     idx.ID,
		WorkspaceID: "ws_a",
		ItemKind:    embeddings.ItemKindNote,
		QueryVector: query,
		K:           2,
	})
	if err != nil {
		t.Fatalf("SearchVectors(ws_a notes deep): %v", err)
	}
	if len(noteHitsDeep) != 2 || noteHitsDeep[0].ItemID != "itm_a_high" || noteHitsDeep[1].ItemID != "itm_a_mid" {
		t.Fatalf("expected [itm_a_high, itm_a_mid] after over-fetching past Drive files, got %+v", noteHitsDeep)
	}

	// Reject K above sqlite-vec's hard limit up front.
	if _, err := f.store.SearchVectors(ctx, embeddings.VectorSearchOptions{
		IndexID:     idx.ID,
		WorkspaceID: "ws_a",
		QueryVector: query,
		K:           embeddings.MaxVectorSearchK + 1,
	}); err == nil {
		t.Fatalf("expected error for K > MaxVectorSearchK")
	}

	// Orthogonal nonsense query returns zero hits (below similarity floor).
	nonsenseHits, err := f.store.SearchVectors(ctx, embeddings.VectorSearchOptions{
		IndexID:     idx.ID,
		WorkspaceID: "ws_a",
		QueryVector: unitVec(embeddings.DefaultDimensions, 2),
		K:           5,
	})
	if err != nil {
		t.Fatalf("SearchVectors(nonsense): %v", err)
	}
	if len(nonsenseHits) != 0 {
		t.Fatalf("expected 0 hits for orthogonal query, got %+v", nonsenseHits)
	}
}

func TestContentAddressedGmailAllMailSharingAndCascadeDeletion(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)

	f.seedWorkspace(t, "ws_mail")
	f.seedMailAccount(t, "ws_mail", "mac_1")
	f.seedMailFolder(t, "ws_mail", "mac_1", "mfl_inbox", "INBOX")
	f.seedMailFolder(t, "ws_mail", "mac_1", "mfl_all", "[Gmail]/All Mail")
	f.seedMailMessage(t, "ws_mail", "mac_1", "mfl_inbox", "msg_inbox", 101)
	f.seedMailMessage(t, "ws_mail", "mac_1", "mfl_all", "msg_allmail", 202)

	idx, _, err := f.store.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "test-embed",
		Dimensions:      4,
		SimilarityFloor: 0.30,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}

	const sharedHash = "sha256_identical_body"
	v0 := []float32{1, 0, 0, 0}
	v1 := []float32{0, 1, 0, 0}

	if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_mail", embeddings.ItemKindMail, "msg_inbox", sharedHash, []embeddings.ChunkInput{
		{ChunkIndex: 0, ChunkHash: "ch0", ExcerptText: "First paragraph", Vector: v0},
		{ChunkIndex: 1, ChunkHash: "ch1", ExcerptText: "Second paragraph", Vector: v1},
	}); err != nil {
		t.Fatalf("UpsertItemChunks(msg_inbox): %v", err)
	}

	has, err := f.store.HasContentChunks(ctx, idx.ID, "ws_mail", sharedHash)
	if err != nil || !has {
		t.Fatalf("HasContentChunks = (%v, %v), want (true, nil)", has, err)
	}
	linked, err := f.store.LinkExistingContent(ctx, idx.ID, "ws_mail", embeddings.ItemKindMail, "msg_allmail", sharedHash)
	if err != nil || !linked {
		t.Fatalf("LinkExistingContent = (%v, %v), want (true, nil)", linked, err)
	}

	// Both messages share exactly 2 chunks and 2 vec0 rows.
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ?", idx.ID); got != 2 {
		t.Fatalf("embedding_chunks count = %d, want 2", got)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s", idx.VecTableName)); got != 2 {
		t.Fatalf("vec0 count = %d, want 2", got)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_item_refs WHERE index_id = ?", idx.ID); got != 2 {
		t.Fatalf("embedding_item_refs count = %d, want 2", got)
	}

	// Searching before deleting either copy returns both copies sharing the same ChunkRowID.
	bothHits, err := f.store.SearchVectors(ctx, embeddings.VectorSearchOptions{
		IndexID:     idx.ID,
		WorkspaceID: "ws_mail",
		ItemKind:    embeddings.ItemKindMail,
		QueryVector: v0,
		K:           2,
	})
	if err != nil {
		t.Fatalf("SearchVectors before deleting first copy: %v", err)
	}
	if len(bothHits) != 2 || bothHits[0].ItemID != "msg_allmail" || bothHits[1].ItemID != "msg_inbox" || bothHits[0].ChunkRowID != bothHits[1].ChunkRowID {
		t.Fatalf("expected both copies sharing one ChunkRowID, got %+v", bothHits)
	}

	// Delete the Inbox copy: All Mail copy's chunks and vec0 vectors MUST survive.
	if _, err := f.dbStore.Writer().ExecContext(ctx, "DELETE FROM mail_messages WHERE id = 'msg_inbox'"); err != nil {
		t.Fatalf("delete msg_inbox: %v", err)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_item_refs WHERE index_id = ?", idx.ID); got != 1 {
		t.Fatalf("refs after deleting first copy = %d, want 1", got)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ?", idx.ID); got != 2 {
		t.Fatalf("chunks after deleting first copy = %d, want 2", got)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s", idx.VecTableName)); got != 2 {
		t.Fatalf("vec0 rows after deleting first copy = %d, want 2", got)
	}

	hits, err := f.store.SearchVectors(ctx, embeddings.VectorSearchOptions{
		IndexID:     idx.ID,
		WorkspaceID: "ws_mail",
		ItemKind:    embeddings.ItemKindMail,
		QueryVector: v0,
		K:           2,
	})
	if err != nil {
		t.Fatalf("SearchVectors after deleting first copy: %v", err)
	}
	if len(hits) != 1 || hits[0].ItemID != "msg_allmail" {
		t.Fatalf("expected surviving hit for msg_allmail, got %+v", hits)
	}

	// Delete the All Mail copy: unreferenced chunks and vec0 rows MUST cascade-delete immediately.
	if _, err := f.dbStore.Writer().ExecContext(ctx, "DELETE FROM mail_messages WHERE id = 'msg_allmail'"); err != nil {
		t.Fatalf("delete msg_allmail: %v", err)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_item_refs WHERE index_id = ?", idx.ID); got != 0 {
		t.Fatalf("refs after deleting second copy = %d, want 0", got)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ?", idx.ID); got != 0 {
		t.Fatalf("chunks after deleting second copy = %d, want 0", got)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s", idx.VecTableName)); got != 0 {
		t.Fatalf("vec0 rows after deleting second copy = %d, want 0", got)
	}
}

func TestCascadeDeletesAcrossAllCanonicalParents(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)

	f.seedWorkspace(t, "ws_1")
	f.seedWorkspace(t, "ws_keep")

	idx, _, err := f.store.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "test-embed",
		Dimensions:      4,
		SimilarityFloor: 0.30,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}

	vec := []float32{1, 0, 0, 0}

	// Survivor in ws_keep to prove ws_1 cascades never touch another Workspace.
	f.seedNote(t, "ws_keep", "itm_keep", "Keep Note")
	if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_keep", embeddings.ItemKindNote, "itm_keep", "h_keep", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "keep", Vector: vec},
	}); err != nil {
		t.Fatalf("seed survivor: %v", err)
	}

	// 1. Note purge (DELETE FROM drive_items -> note_metadata -> embedding_item_refs -> chunks -> vec0).
	f.seedNote(t, "ws_1", "itm_note_purge", "Purge Me")
	if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_1", embeddings.ItemKindNote, "itm_note_purge", "h_note_purge", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "note purge", Vector: vec},
	}); err != nil {
		t.Fatalf("upsert note purge: %v", err)
	}
	if _, err := f.dbStore.Writer().ExecContext(ctx, "DELETE FROM drive_items WHERE id = 'itm_note_purge'"); err != nil {
		t.Fatalf("delete drive_items note: %v", err)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_chunks WHERE workspace_id = 'ws_1'"); got != 0 {
		t.Fatalf("ws_1 chunks after note purge = %d, want 0", got)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s WHERE workspace_id = 'ws_1'", idx.VecTableName)); got != 0 {
		t.Fatalf("ws_1 vec0 rows after note purge = %d, want 0", got)
	}

	// 1b. Direct note_metadata delete (Note unregister) cascades to refs -> chunks -> vec0.
	f.seedNote(t, "ws_1", "itm_note_unreg", "Unregister Me")
	if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_1", embeddings.ItemKindNote, "itm_note_unreg", "h_note_unreg", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "note unreg", Vector: vec},
	}); err != nil {
		t.Fatalf("upsert note unreg: %v", err)
	}
	if _, err := f.dbStore.Writer().ExecContext(ctx, "DELETE FROM note_metadata WHERE workspace_id = 'ws_1' AND item_id = 'itm_note_unreg'"); err != nil {
		t.Fatalf("delete note_metadata: %v", err)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s WHERE workspace_id = 'ws_1'", idx.VecTableName)); got != 0 {
		t.Fatalf("ws_1 vec0 rows after note_metadata delete = %d, want 0", got)
	}

	// 2. Drive file purge (DELETE FROM drive_items for item_kind='drive').
	f.seedDriveFile(t, "ws_1", "itm_drive_purge", "spec.pdf")
	if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_1", embeddings.ItemKindDrive, "itm_drive_purge", "h_drive_purge", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "drive pdf", Vector: vec},
	}); err != nil {
		t.Fatalf("upsert drive file: %v", err)
	}
	if _, err := f.dbStore.Writer().ExecContext(ctx, "DELETE FROM drive_items WHERE id = 'itm_drive_purge'"); err != nil {
		t.Fatalf("delete drive_items drive: %v", err)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s WHERE workspace_id = 'ws_1'", idx.VecTableName)); got != 0 {
		t.Fatalf("ws_1 vec0 rows after drive purge = %d, want 0", got)
	}

	// 3. Mail folder delete cascades to messages -> refs -> chunks -> vec0.
	f.seedMailAccount(t, "ws_1", "mac_a")
	f.seedMailFolder(t, "ws_1", "mac_a", "mfl_del", "Archive")
	f.seedMailMessage(t, "ws_1", "mac_a", "mfl_del", "msg_f1", 1)
	if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_1", embeddings.ItemKindMail, "msg_f1", "h_f1", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "folder msg", Vector: vec},
	}); err != nil {
		t.Fatalf("upsert folder mail: %v", err)
	}
	if _, err := f.dbStore.Writer().ExecContext(ctx, "DELETE FROM mail_folders WHERE id = 'mfl_del'"); err != nil {
		t.Fatalf("delete mail_folders: %v", err)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s WHERE workspace_id = 'ws_1'", idx.VecTableName)); got != 0 {
		t.Fatalf("ws_1 vec0 rows after mail folder delete = %d, want 0", got)
	}

	// 4. Mail Account delete cascades to folders/messages -> refs -> chunks -> vec0.
	f.seedMailFolder(t, "ws_1", "mac_a", "mfl_acc", "INBOX")
	f.seedMailMessage(t, "ws_1", "mac_a", "mfl_acc", "msg_acc1", 2)
	if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_1", embeddings.ItemKindMail, "msg_acc1", "h_acc1", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "account msg", Vector: vec},
	}); err != nil {
		t.Fatalf("upsert account mail: %v", err)
	}
	if _, err := f.dbStore.Writer().ExecContext(ctx, "DELETE FROM mail_accounts WHERE id = 'mac_a'"); err != nil {
		t.Fatalf("delete mail_accounts: %v", err)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s WHERE workspace_id = 'ws_1'", idx.VecTableName)); got != 0 {
		t.Fatalf("ws_1 vec0 rows after mail account delete = %d, want 0", got)
	}

	// 5. Workspace delete cascades to notes, mail, dirty items, refs, chunks, and vec0 rows,
	// leaving ws_keep untouched.
	f.seedNote(t, "ws_1", "itm_ws_note", "WS Note")
	if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_1", embeddings.ItemKindNote, "itm_ws_note", "h_ws_note", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "ws note", Vector: vec},
	}); err != nil {
		t.Fatalf("upsert ws note: %v", err)
	}
	if _, err := f.store.MarkDirty(ctx, "ws_1", embeddings.ItemKindNote, "itm_ws_note"); err != nil {
		t.Fatalf("MarkDirty ws_1: %v", err)
	}
	if _, err := f.dbStore.Writer().ExecContext(ctx, "DELETE FROM workspaces WHERE id = 'ws_1'"); err != nil {
		t.Fatalf("delete workspace ws_1: %v", err)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = 'ws_1'"); got != 0 {
		t.Fatalf("ws_1 dirty items after workspace delete = %d, want 0", got)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_chunks WHERE workspace_id = 'ws_1'"); got != 0 {
		t.Fatalf("ws_1 chunks after workspace delete = %d, want 0", got)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s WHERE workspace_id = 'ws_1'", idx.VecTableName)); got != 0 {
		t.Fatalf("ws_1 vec0 rows after workspace delete = %d, want 0", got)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s WHERE workspace_id = 'ws_keep'", idx.VecTableName)); got != 1 {
		t.Fatalf("ws_keep vec0 rows after ws_1 delete = %d, want 1", got)
	}
}

func TestDirtyItemConcurrentUpdateSafetyAndEnabledGating(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_dirty")

	// Disabled by default: MarkDirtyIfEnabled writes zero dirty rows.
	seq, marked, err := f.store.MarkDirtyIfEnabled(ctx, "ws_dirty", embeddings.ItemKindNote, "itm_1")
	if err != nil || marked || seq != 0 {
		t.Fatalf("MarkDirtyIfEnabled when disabled = (%d, %v, %v), want (0, false, nil)", seq, marked, err)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_dirty_items"); got != 0 {
		t.Fatalf("dirty row count when disabled = %d, want 0", got)
	}

	// Enable runtime state: MarkDirtyIfEnabled now records dirty rows.
	if err := f.store.SetEnabled(ctx, true); err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}
	seq1, marked, err := f.store.MarkDirtyIfEnabled(ctx, "ws_dirty", embeddings.ItemKindNote, "itm_1")
	if err != nil || !marked || seq1 != 1 {
		t.Fatalf("first MarkDirtyIfEnabled = (%d, %v, %v), want (1, true, nil)", seq1, marked, err)
	}
	f.clk.Advance(time.Second)
	seq2, err := f.store.MarkDirty(ctx, "ws_dirty", embeddings.ItemKindMail, "msg_1")
	if err != nil || seq2 != 1 {
		t.Fatalf("MarkDirty(msg_1) = (%d, %v), want (1, nil)", seq2, err)
	}

	// Simulate a concurrent edit to itm_1 arriving WHILE the worker processes seq=1.
	res, err := f.store.DrainDirtyBatch(ctx, 10, func(ctx context.Context, item embeddings.DirtyItem) error {
		if item.ItemID == "itm_1" {
			f.clk.Advance(time.Second)
			newSeq, err := f.store.MarkDirty(ctx, "ws_dirty", embeddings.ItemKindNote, "itm_1")
			if err != nil {
				return err
			}
			if newSeq != 2 {
				return fmt.Errorf("expected dirty_seq=2 on concurrent edit, got %d", newSeq)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("DrainDirtyBatch pass 1: %v", err)
	}
	if res.Attempted != 2 || res.Completed != 1 || res.Requeued != 1 {
		t.Fatalf("pass 1 DrainResult = %+v, want {Attempted:2 Completed:1 Requeued:1}", res)
	}

	// Only itm_1 (at dirty_seq=2) should remain queued.
	remaining, err := f.store.ListDirtyItems(ctx, 10)
	if err != nil {
		t.Fatalf("ListDirtyItems after pass 1: %v", err)
	}
	if len(remaining) != 1 || remaining[0].ItemID != "itm_1" || remaining[0].DirtySeq != 2 {
		t.Fatalf("remaining dirty items = %+v, want [itm_1 seq=2]", remaining)
	}

	// Second pass with no concurrent edit completes cleanly.
	res2, err := f.store.DrainDirtyBatch(ctx, 10, func(context.Context, embeddings.DirtyItem) error {
		return nil
	})
	if err != nil {
		t.Fatalf("DrainDirtyBatch pass 2: %v", err)
	}
	if res2.Attempted != 1 || res2.Completed != 1 || res2.Requeued != 0 {
		t.Fatalf("pass 2 DrainResult = %+v, want {Attempted:1 Completed:1 Requeued:0}", res2)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_dirty_items"); got != 0 {
		t.Fatalf("dirty items after pass 2 = %d, want 0", got)
	}

	// Failing item is deferred to the back and does not head-of-line block healthy
	// items behind it even with limit=1.
	if _, err := f.store.MarkDirty(ctx, "ws_dirty", embeddings.ItemKindNote, "itm_bad"); err != nil {
		t.Fatalf("MarkDirty(itm_bad): %v", err)
	}
	f.clk.Advance(time.Second)
	if _, err := f.store.MarkDirty(ctx, "ws_dirty", embeddings.ItemKindNote, "itm_good"); err != nil {
		t.Fatalf("MarkDirty(itm_good): %v", err)
	}
	f.clk.Advance(time.Second)
	sentinelErr := errors.New("simulated transient failure")
	resFail, err := f.store.DrainDirtyBatch(ctx, 1, func(ctx context.Context, item embeddings.DirtyItem) error {
		if item.ItemID != "itm_bad" {
			return fmt.Errorf("expected itm_bad first, got %q", item.ItemID)
		}
		return sentinelErr
	})
	if !errors.Is(err, sentinelErr) {
		t.Fatalf("DrainDirtyBatch error = %v, want %v", err, sentinelErr)
	}
	if resFail.Attempted != 1 || resFail.Completed != 0 || resFail.Failed != 1 || resFail.Requeued != 0 {
		t.Fatalf("DrainResult with failing item = %+v, want {Attempted:1 Completed:0 Failed:1 Requeued:0}", resFail)
	}
	// Next limit=1 pass must pick itm_good ahead of deferred itm_bad.
	var seenID string
	resGood, err := f.store.DrainDirtyBatch(ctx, 1, func(ctx context.Context, item embeddings.DirtyItem) error {
		seenID = item.ItemID
		return nil
	})
	if err != nil || resGood.Completed != 1 || seenID != "itm_good" {
		t.Fatalf("next pass after deferral = (%+v, %q, %v), want Completed=1 seenID=itm_good", resGood, seenID, err)
	}
	left, err := f.store.ListDirtyItems(ctx, 10)
	if err != nil || len(left) != 1 || left[0].ItemID != "itm_bad" {
		t.Fatalf("dirty items after draining itm_good = (%+v, %v), want [itm_bad]", left, err)
	}
}

func TestModelSwitchLifecycleAndChunkReuse(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_ms")
	f.seedNote(t, "ws_ms", "itm_n1", "Switch Note")

	if err := f.store.SetEnabled(ctx, true); err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}

	// Build and activate Model A (dim=4).
	idxA, created, err := f.store.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "model-a",
		Dimensions:      4,
		SimilarityFloor: 0.30,
	})
	if err != nil || !created {
		t.Fatalf("EnsureBuildingIndex(model-a) = (%+v, %v, %v)", idxA, created, err)
	}
	// Idempotent re-ensure returns the same building index.
	idxA2, created2, err := f.store.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "model-a",
		Dimensions:      4,
		SimilarityFloor: 0.30,
	})
	if err != nil || created2 || idxA2.ID != idxA.ID {
		t.Fatalf("second EnsureBuildingIndex(model-a) = (%+v, %v, %v), want id=%d created=false", idxA2, created2, err, idxA.ID)
	}

	vecA := []float32{0.6, 0.8, 0, 0}
	if err := f.store.UpsertItemChunks(ctx, idxA.ID, "ws_ms", embeddings.ItemKindNote, "itm_n1", "hash_v1", []embeddings.ChunkInput{
		{ChunkIndex: 0, ChunkHash: "chunk_hash_a", ExcerptText: "v1 excerpt", Vector: vecA},
	}); err != nil {
		t.Fatalf("UpsertItemChunks(model-a): %v", err)
	}

	// Verify per-chunk float32 vector retrieval for incremental edit reuse.
	gotVec, ok, err := f.store.GetChunkVectorByHash(ctx, idxA.ID, "ws_ms", "chunk_hash_a")
	if err != nil || !ok || len(gotVec) != 4 || math.Abs(float64(gotVec[0]-0.6)) > 1e-6 {
		t.Fatalf("GetChunkVectorByHash = (%v, %v, %v), want %v", gotVec, ok, err, vecA)
	}

	// Updating itm_n1 to hash_v2 must remove unreferenced hash_v1 chunks and vec0 row.
	if err := f.store.UpsertItemChunks(ctx, idxA.ID, "ws_ms", embeddings.ItemKindNote, "itm_n1", "hash_v2", []embeddings.ChunkInput{
		{ChunkIndex: 0, ChunkHash: "chunk_hash_a2", ExcerptText: "v2 excerpt", Vector: []float32{1, 0, 0, 0}},
	}); err != nil {
		t.Fatalf("UpsertItemChunks(hash_v2): %v", err)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ?", idxA.ID); got != 1 {
		t.Fatalf("chunks after content update = %d, want 1", got)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s", idxA.VecTableName)); got != 1 {
		t.Fatalf("vec0 rows after content update = %d, want 1", got)
	}

	retired, err := f.store.PromoteIndex(ctx, idxA.ID)
	if err != nil || len(retired) != 0 {
		t.Fatalf("PromoteIndex(model-a) = (%+v, %v), want no retired", retired, err)
	}

	// Active model guard: model-b cannot match model-a's active index.
	if _, ok, err := f.store.GetActiveIndexForModel(ctx, "model-b", 6); err != nil || ok {
		t.Fatalf("GetActiveIndexForModel(model-b) = (_, %v, %v), want (false, nil)", ok, err)
	}
	activeA, ok, err := f.store.GetActiveIndexForModel(ctx, "model-a", 4)
	if err != nil || !ok || activeA.ID != idxA.ID {
		t.Fatalf("GetActiveIndexForModel(model-a) = (%+v, %v, %v)", activeA, ok, err)
	}

	// Start building Model B (different dimension: 6) while Model A remains active and searchable.
	idxB, createdB, err := f.store.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "model-b",
		Dimensions:      6,
		SimilarityFloor: 0.30,
	})
	if err != nil || !createdB {
		t.Fatalf("EnsureBuildingIndex(model-b) = (%+v, %v, %v)", idxB, createdB, err)
	}
	if err := f.store.UpsertItemChunks(ctx, idxB.ID, "ws_ms", embeddings.ItemKindNote, "itm_n1", "hash_v2", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "v2 model b", Vector: []float32{1, 0, 0, 0, 0, 0}},
	}); err != nil {
		t.Fatalf("UpsertItemChunks(model-b): %v", err)
	}

	// Model A is still active until Model B promotes.
	curActive, ok, err := f.store.GetActiveIndex(ctx)
	if err != nil || !ok || curActive.ID != idxA.ID {
		t.Fatalf("GetActiveIndex while B builds = (%+v, %v, %v), want idxA", curActive, ok, err)
	}

	// Atomically promote Model B: Model A moves to retiring; runtime state keeps enabled=true.
	retired, err = f.store.PromoteIndex(ctx, idxB.ID)
	if err != nil || len(retired) != 1 || retired[0].ID != idxA.ID {
		t.Fatalf("PromoteIndex(model-b) = (%+v, %v), want retired=[idxA]", retired, err)
	}
	rtState, err := f.store.GetRuntimeState(ctx)
	if err != nil || !rtState.Enabled || rtState.ActiveModel != "model-b" || rtState.ActiveDimensions != 6 {
		t.Fatalf("RuntimeState after promote = (%+v, %v)", rtState, err)
	}

	// Promoting a retiring index must be rejected.
	if _, err := f.store.PromoteIndex(ctx, idxA.ID); !errors.Is(err, embeddings.ErrInvalidIndexState) {
		t.Fatalf("PromoteIndex(retiring idxA) err = %v, want ErrInvalidIndexState", err)
	}

	// Drop retiring indexes removes Model A's trigger, vec0 table, and rows cleanly.
	dropped, err := f.store.DropRetiringIndexes(ctx)
	if err != nil || dropped != 1 {
		t.Fatalf("DropRetiringIndexes = (%d, %v), want (1, nil)", dropped, err)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?", idxA.VecTableName); got != 0 {
		t.Fatalf("expected %s to be dropped", idxA.VecTableName)
	}
	// Model B remains active and searchable.
	hits, err := f.store.SearchVectors(ctx, embeddings.VectorSearchOptions{
		IndexID:     idxB.ID,
		WorkspaceID: "ws_ms",
		QueryVector: []float32{1, 0, 0, 0, 0, 0},
		K:           1,
	})
	if err != nil || len(hits) != 1 || hits[0].ItemID != "itm_n1" {
		t.Fatalf("SearchVectors(model-b after dropping A) = (%+v, %v)", hits, err)
	}
}

func TestExplicitPurgeHelperWorksWhenDisabledAndPreservesSharedChunks(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_p")
	f.seedNote(t, "ws_p", "itm_note_moved", "Moved Note")
	f.seedDriveFile(t, "ws_p", "itm_drv_removed", "removed.txt")
	f.seedMailAccount(t, "ws_p", "mac_p")
	f.seedMailFolder(t, "ws_p", "mac_p", "mfl_p1", "INBOX")
	f.seedMailFolder(t, "ws_p", "mac_p", "mfl_p2", "All Mail")
	f.seedMailMessage(t, "ws_p", "mac_p", "mfl_p1", "msg_archived", 1)
	f.seedMailMessage(t, "ws_p", "mac_p", "mfl_p2", "msg_kept_copy", 2)

	idx, _, err := f.store.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "test-embed",
		Dimensions:      4,
		SimilarityFloor: 0.30,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}

	vec := []float32{1, 0, 0, 0}
	if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_p", embeddings.ItemKindNote, "itm_note_moved", "h_note", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "moved", Vector: vec},
	}); err != nil {
		t.Fatalf("upsert note: %v", err)
	}
	if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_p", embeddings.ItemKindDrive, "itm_drv_removed", "h_drv", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "drive", Vector: vec},
	}); err != nil {
		t.Fatalf("upsert drive: %v", err)
	}
	if err := f.store.UpsertItemChunks(ctx, idx.ID, "ws_p", embeddings.ItemKindMail, "msg_archived", "h_mail_shared", []embeddings.ChunkInput{
		{ChunkIndex: 0, ExcerptText: "shared mail", Vector: vec},
	}); err != nil {
		t.Fatalf("upsert msg_archived: %v", err)
	}
	if _, err := f.store.LinkExistingContent(ctx, idx.ID, "ws_p", embeddings.ItemKindMail, "msg_kept_copy", "h_mail_shared"); err != nil {
		t.Fatalf("link msg_kept_copy: %v", err)
	}
	for _, d := range []struct {
		kind embeddings.ItemKind
		id   string
	}{
		{embeddings.ItemKindNote, "itm_note_moved"},
		{embeddings.ItemKindDrive, "itm_drv_removed"},
		{embeddings.ItemKindMail, "msg_archived"},
		{embeddings.ItemKindMail, "msg_kept_copy"},
	} {
		if _, err := f.store.MarkDirty(ctx, "ws_p", d.kind, d.id); err != nil {
			t.Fatalf("MarkDirty(%s/%s): %v", d.kind, d.id, err)
		}
	}

	// Explicitly disable embeddings before purging: purge MUST still remove refs, dirty rows, and unreferenced chunks.
	if err := f.store.SetEnabled(ctx, false); err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}

	if err := f.store.PurgeItems(ctx, "ws_p", embeddings.ItemKindNote, []string{"itm_note_moved"}); err != nil {
		t.Fatalf("PurgeItems(note): %v", err)
	}
	if err := f.store.PurgeItems(ctx, "ws_p", embeddings.ItemKindDrive, []string{"itm_drv_removed"}); err != nil {
		t.Fatalf("PurgeItems(drive): %v", err)
	}
	if err := f.store.PurgeItems(ctx, "ws_p", embeddings.ItemKindMail, []string{"msg_archived"}); err != nil {
		t.Fatalf("PurgeItems(mail): %v", err)
	}

	// Note and Drive chunks & dirty rows are gone; msg_archived's ref and dirty row
	// are gone, while msg_kept_copy's shared chunk + vec0 row + dirty row remain intact.
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = 'ws_p'"); got != 1 {
		t.Fatalf("remaining item refs = %d, want 1", got)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_chunks WHERE workspace_id = 'ws_p'"); got != 1 {
		t.Fatalf("remaining chunks = %d, want 1 (shared mail chunk)", got)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s WHERE workspace_id = 'ws_p'", idx.VecTableName)); got != 1 {
		t.Fatalf("remaining vec0 rows = %d, want 1", got)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = 'ws_p'"); got != 1 {
		t.Fatalf("remaining dirty items = %d, want 1 (msg_kept_copy)", got)
	}

	// PurgeWorkspace clears the rest even while disabled.
	if err := f.store.PurgeWorkspace(ctx, "ws_p"); err != nil {
		t.Fatalf("PurgeWorkspace: %v", err)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = 'ws_p'"); got != 0 {
		t.Fatalf("refs after PurgeWorkspace = %d, want 0", got)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = 'ws_p'"); got != 0 {
		t.Fatalf("dirty items after PurgeWorkspace = %d, want 0", got)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s WHERE workspace_id = 'ws_p'", idx.VecTableName)); got != 0 {
		t.Fatalf("vec0 rows after PurgeWorkspace = %d, want 0", got)
	}
}

func TestSweepOrphansAndVectorValidation(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_o")

	idx, _, err := f.store.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "test-embed",
		Dimensions:      4,
		SimilarityFloor: 0.30,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}

	// Vector validation cases.
	for _, bad := range [][]float32{
		nil,
		{1, 0, 0},                        // wrong dim
		{0, 0, 0, 0},                     // zero norm
		{float32(math.NaN()), 1, 0, 0},   // NaN
		{float32(math.Inf(1)), 1, 0, 0},  // +Inf
	} {
		if _, err := embeddings.EncodeFloat32Vector(bad, 4); !errors.Is(err, embeddings.ErrInvalidVector) {
			t.Errorf("EncodeFloat32Vector(%v) err = %v, want ErrInvalidVector", bad, err)
		}
	}

	// Plant 1 unreferenced chunk (with a vec0 row), 1 stray vec0 row with no chunk,
	// and 1 stray embedding_vec_999 table with no embedding_indexes row.
	encoded, err := embeddings.EncodeFloat32Vector([]float32{1, 0, 0, 0}, 4)
	if err != nil {
		t.Fatalf("EncodeFloat32Vector: %v", err)
	}
	if _, err := f.dbStore.Writer().ExecContext(ctx, `
		INSERT INTO embedding_chunks (chunk_rowid, index_id, workspace_id, content_hash, chunk_index, chunk_hash, excerpt_text, created_at)
		VALUES (500, ?, 'ws_o', 'orphan_hash', 0, '', 'orphan', '2026-12-12T00:00:00.000000Z')
	`, idx.ID); err != nil {
		t.Fatalf("plant orphan chunk: %v", err)
	}
	if _, err := f.dbStore.Writer().ExecContext(ctx,
		fmt.Sprintf("INSERT INTO %s (rowid, workspace_id, embedding) VALUES (500, 'ws_o', ?), (501, 'ws_o', ?)", idx.VecTableName),
		encoded, encoded,
	); err != nil {
		t.Fatalf("plant orphan vec0 rows: %v", err)
	}
	if _, err := f.dbStore.Writer().ExecContext(ctx, `
		CREATE VIRTUAL TABLE embedding_vec_999 USING vec0(
			workspace_id TEXT PARTITION KEY,
			embedding float[4] distance_metric=cosine
		)
	`); err != nil {
		t.Fatalf("plant stray vec0 table: %v", err)
	}

	// Plant 1 live note with a dirty row (must survive sweep) and 2 stale dirty
	// rows whose canonical note & mail rows were deleted (must be swept).
	f.seedNote(t, "ws_o", "itm_live_dirty", "Live Note")
	if _, err := f.store.MarkDirty(ctx, "ws_o", embeddings.ItemKindNote, "itm_live_dirty"); err != nil {
		t.Fatalf("MarkDirty(itm_live_dirty): %v", err)
	}
	if _, err := f.store.MarkDirty(ctx, "ws_o", embeddings.ItemKindNote, "itm_deleted_note"); err != nil {
		t.Fatalf("MarkDirty(itm_deleted_note): %v", err)
	}
	if _, err := f.store.MarkDirty(ctx, "ws_o", embeddings.ItemKindMail, "msg_deleted_mail"); err != nil {
		t.Fatalf("MarkDirty(msg_deleted_mail): %v", err)
	}

	swept, err := f.store.SweepOrphans(ctx)
	if err != nil {
		t.Fatalf("SweepOrphans: %v", err)
	}
	if swept.DeletedChunks != 1 || swept.DeletedVectors != 1 || swept.DroppedTables != 1 || swept.DeletedDirtyItems != 2 {
		t.Fatalf("SweepOrphans = %+v, want {DeletedChunks:1 DeletedVectors:1 DroppedTables:1 DeletedDirtyItems:2}", swept)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = 'ws_o'"); got != 1 {
		t.Fatalf("remaining dirty items after sweep = %d, want 1 (itm_live_dirty)", got)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s", idx.VecTableName)); got != 0 {
		t.Fatalf("vec0 rows after sweep = %d, want 0", got)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'embedding_vec_999'"); got != 0 {
		t.Fatalf("stray embedding_vec_999 still exists after sweep")
	}
}

func TestResetKindEmbeddingsExcludesWorkspacesRewindsCheckpointAndCancels(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)

	f.seedWorkspace(t, "ws_1")
	f.seedWorkspace(t, "ws_2")
	f.seedNote(t, "ws_1", "itm_n1", "Note One")
	f.seedNote(t, "ws_2", "itm_n2", "Note Two")
	f.seedDriveFile(t, "ws_1", "itm_d1", "doc.txt")
	f.seedMailAccount(t, "ws_1", "mac_1")
	f.seedMailFolder(t, "ws_1", "mac_1", "mfl_1", "INBOX")
	f.seedMailMessage(t, "ws_1", "mac_1", "mfl_1", "msg_m1", 1)

	idx, _, err := f.store.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model: "reset-kind-model", Dimensions: 4, SimilarityFloor: 0.30,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}
	if _, err := f.store.PromoteIndex(ctx, idx.ID); err != nil {
		t.Fatalf("PromoteIndex: %v", err)
	}

	vec := []float32{1, 0, 0, 0}
	for _, tc := range []struct {
		ws   string
		kind embeddings.ItemKind
		id   string
		hash string
	}{
		{"ws_1", embeddings.ItemKindNote, "itm_n1", "hash_n1"},
		{"ws_2", embeddings.ItemKindNote, "itm_n2", "hash_n2"},
		{"ws_1", embeddings.ItemKindDrive, "itm_d1", "hash_d1"},
		{"ws_1", embeddings.ItemKindMail, "msg_m1", "hash_m1"},
	} {
		if err := f.store.UpsertItemChunks(ctx, idx.ID, tc.ws, tc.kind, tc.id, tc.hash, []embeddings.ChunkInput{
			{ChunkIndex: 0, ChunkHash: "ch_" + tc.id, ExcerptText: "text " + tc.id, Vector: vec},
		}); err != nil {
			t.Fatalf("UpsertItemChunks(%s): %v", tc.id, err)
		}
		if _, err := f.store.MarkDirty(ctx, tc.ws, tc.kind, tc.id); err != nil {
			t.Fatalf("MarkDirty(%s): %v", tc.id, err)
		}
	}

	// Seed an incomplete embeddings.backfill job checkpoint with note + drive completed.
	rawCP, err := json.Marshal(embeddings.BackfillCheckpoint{
		IndexID:        idx.ID,
		CurrentKind:    embeddings.ItemKindMail,
		Cursor:         embeddings.BackfillCursor{WorkspaceID: "ws_1", ItemID: "msg_m1"},
		CompletedKinds: []embeddings.ItemKind{embeddings.ItemKindNote, embeddings.ItemKindDrive},
		Processed:      3,
	})
	if err != nil {
		t.Fatalf("marshal checkpoint: %v", err)
	}
	now := "2026-12-12T00:00:00Z"
	if _, err := f.dbStore.Writer().ExecContext(ctx, `
		INSERT INTO jobs (id, pool, kind, dedupe_key, payload_json, progress_json, status, attempts, max_attempts, run_at, created_at, updated_at)
		VALUES ('job_bf_rewind', 'maintenance', ?, ?, '{}', ?, 'queued', 0, 3, ?, ?, ?)
	`, embeddings.JobKindBackfill, embeddings.JobKindBackfill, string(rawCP), now, now, now); err != nil {
		t.Fatalf("seed backfill job: %v", err)
	}

	// Cooperative cancellation before any deletion leaves everything untouched.
	cleared, err := f.store.ResetKindEmbeddings(ctx, embeddings.ItemKindNote, nil, func() bool { return true })
	if !errors.Is(err, db.ErrSearchReindexCancelled) || cleared != 0 {
		t.Fatalf("cancelled ResetKindEmbeddings = (%d, %v), want (0, ErrSearchReindexCancelled)", cleared, err)
	}

	// Reset notes excluding ws_2: clears ws_1 note ref/chunk/vec0/dirty while
	// preserving ws_2 note, ws_1 drive, and ws_1 mail, and rewinds only "note"
	// out of the backfill checkpoint.
	cleared, err = f.store.ResetKindEmbeddings(ctx, embeddings.ItemKindNote, []string{"ws_2"}, nil)
	if err != nil {
		t.Fatalf("ResetKindEmbeddings(note, exclude ws_2): %v", err)
	}
	if cleared != 1 {
		t.Fatalf("cleared = %d, want 1", cleared)
	}

	if _, ok, err := f.store.GetItemRef(ctx, idx.ID, "ws_1", embeddings.ItemKindNote, "itm_n1"); err != nil || ok {
		t.Fatalf("ws_1 note ref should be cleared: ok=%v err=%v", ok, err)
	}
	if _, ok, err := f.store.GetItemRef(ctx, idx.ID, "ws_2", embeddings.ItemKindNote, "itm_n2"); err != nil || !ok {
		t.Fatalf("excluded ws_2 note ref should survive: ok=%v err=%v", ok, err)
	}
	if _, ok, err := f.store.GetItemRef(ctx, idx.ID, "ws_1", embeddings.ItemKindDrive, "itm_d1"); err != nil || !ok {
		t.Fatalf("ws_1 drive ref should survive: ok=%v err=%v", ok, err)
	}
	if _, ok, err := f.store.GetItemRef(ctx, idx.ID, "ws_1", embeddings.ItemKindMail, "msg_m1"); err != nil || !ok {
		t.Fatalf("ws_1 mail ref should survive: ok=%v err=%v", ok, err)
	}
	if got := f.countRows(t, fmt.Sprintf("SELECT COUNT(*) FROM %s", idx.VecTableName)); got != 3 {
		t.Fatalf("vec0 rows after note reset = %d, want 3", got)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = 'ws_1' AND item_kind = 'note'"); got != 0 {
		t.Fatalf("ws_1 note dirty rows = %d, want 0", got)
	}
	if got := f.countRows(t, "SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = 'ws_2' AND item_kind = 'note'"); got != 1 {
		t.Fatalf("ws_2 note dirty rows = %d, want 1", got)
	}

	var updatedRaw string
	if err := f.dbStore.Reader().QueryRowContext(ctx, `SELECT progress_json FROM jobs WHERE id = 'job_bf_rewind'`).Scan(&updatedRaw); err != nil {
		t.Fatalf("read rewound backfill progress: %v", err)
	}
	var updatedCP embeddings.BackfillCheckpoint
	if err := json.Unmarshal([]byte(updatedRaw), &updatedCP); err != nil {
		t.Fatalf("unmarshal rewound progress: %v", err)
	}
	if slices.Contains(updatedCP.CompletedKinds, embeddings.ItemKindNote) {
		t.Fatalf("rewound checkpoint still marks note completed: %+v", updatedCP)
	}
	if !slices.Contains(updatedCP.CompletedKinds, embeddings.ItemKindDrive) || updatedCP.CurrentKind != embeddings.ItemKindMail {
		t.Fatalf("rewound checkpoint unexpectedly altered other kinds: %+v", updatedCP)
	}

	// Resetting mail also clears CurrentKind/Cursor when mail is the active kind.
	if _, err := f.store.ResetKindEmbeddings(ctx, embeddings.ItemKindMail, nil, nil); err != nil {
		t.Fatalf("ResetKindEmbeddings(mail): %v", err)
	}
	if err := f.dbStore.Reader().QueryRowContext(ctx, `SELECT progress_json FROM jobs WHERE id = 'job_bf_rewind'`).Scan(&updatedRaw); err != nil {
		t.Fatalf("read rewound backfill progress after mail reset: %v", err)
	}
	var afterMailCP embeddings.BackfillCheckpoint
	if err := json.Unmarshal([]byte(updatedRaw), &afterMailCP); err != nil {
		t.Fatalf("unmarshal progress after mail reset: %v", err)
	}
	if afterMailCP.CurrentKind != "" || afterMailCP.Cursor != (embeddings.BackfillCursor{}) {
		t.Fatalf("expected mail CurrentKind/Cursor to be cleared, got %+v", afterMailCP)
	}
}

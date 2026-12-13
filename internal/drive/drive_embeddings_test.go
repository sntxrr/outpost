package drive_test

import (
	"context"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func waitDriveEmbedded(t testing.TB, ti *testutil.TestInstance, indexID int64, wsID, itemID, wantHash string) embeddings.ItemRef {
	t.Helper()
	var ref embeddings.ItemRef
	eventuallyDrive(t, "drive file embedded and dirty queue drained for "+itemID, func() bool {
		r, ok, err := ti.Embeddings.Store().GetItemRef(t.Context(), indexID, wsID, embeddings.ItemKindDrive, itemID)
		if err != nil || !ok {
			return false
		}
		if wantHash != "" && r.ContentHash != wantHash {
			return false
		}
		dirty := countEmbeddingRows(t, ti,
			`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = 'drive' AND item_id = ?`,
			wsID, itemID)
		if dirty != 0 {
			return false
		}
		ref = r
		return true
	})
	return ref
}

func TestDriveEmbeddingsDisabledWritesZeroDirtyRows(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	ctx := t.Context()

	rs, err := f.TI.Embeddings.Store().GetRuntimeState(ctx)
	if err != nil || rs.Enabled {
		t.Fatalf("GetRuntimeState = (%+v, %v), want enabled=false", rs, err)
	}

	assertZeroDirty := func(step string) {
		t.Helper()
		if got := countEmbeddingRows(t, f.TI, `SELECT COUNT(*) FROM embedding_dirty_items`); got != 0 {
			t.Fatalf("after %s: embedding_dirty_items count = %d, want 0", step, got)
		}
	}

	files := driveCreateFolder(t, f, "", "Files", nil)
	sub := driveCreateFolder(t, f, files.ID, "Sub", nil)
	noteRoot := defaultNoteFolder(t, f.TI, f.AliceCookie)

	doc := successfulUpload(t, f, files.ID, "disabled-report.txt", []byte("disabledbodycanary initial text"), nil)
	waitForDriveBodyHit(t, f, "disabledbodycanary", doc.ID)
	assertZeroDirty("initial extraction")

	// Overwrite triggers re-extraction while disabled.
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = doc.ETag
	doc = successfulUpload(t, f, files.ID, doc.Name, []byte("disabledbodysecond updated text"), headers)
	waitForDriveBodyHit(t, f, "disabledbodysecond", doc.ID)
	assertZeroDirty("re-extraction overwrite")

	// Rename, move, trash, restore, move into Notes and back.
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+doc.ID,
		map[string]string{"name": "renamed-disabled.md"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	assertZeroDirty("rename")

	driveTransfer(t, f, sub.ID, "move", []string{doc.ID})
	assertZeroDirty("move")

	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath,
		trashSelection(doc.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	assertZeroDirty("trash")

	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath+"/"+doc.ID+"/restore",
		nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	assertZeroDirty("restore")

	driveTransfer(t, f, noteRoot.ID, "move", []string{doc.ID})
	assertZeroDirty("move into Notes")

	driveTransfer(t, f, files.ID, "move", []string{doc.ID})
	waitForDriveBodyHit(t, f, "disabledbodysecond", doc.ID)
	assertZeroDirty("move out of Notes")

	if err := f.TI.Instance.Drive().RebuildSearchIndex(ctx, f.Alice.WorkspaceID); err != nil {
		t.Fatalf("RebuildSearchIndex: %v", err)
	}
	assertZeroDirty("RebuildSearchIndex")
}

func TestDriveEmbeddingsExtractionLifecycleChunkReuseAndPDF(t *testing.T) {
	t.Parallel()
	embedHandler, embedSrv := newFakeNoteEmbedServer(t, 4)

	f := newSingleUserDriveFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
		"OUTPOST_AI_EMBEDDINGS_MODEL": "drive-lifecycle-model",
	}))
	ctx := t.Context()
	active := waitNoteActiveIndex(t, f.TI)

	files := driveCreateFolder(t, f, "", "Files", nil)
	_ = defaultNoteFolder(t, f.TI, f.AliceCookie)

	// 1. A registered Note inside Notes/ must NOT produce an item_kind='drive' embedding.
	note := createNoteHTTP(t, f, map[string]any{
		"name":    "RegisteredNote.md",
		"content": "# Registered\n\nNotes only belong to item_kind note.",
	}, nil)
	waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, note.ID, "")
	if n := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'drive' AND item_id = ?`,
		f.Alice.WorkspaceID, note.ID); n != 0 {
		t.Fatalf("registered Note got %d item_kind='drive' refs, want 0", n)
	}

	// 2. Upload a multi-chunk Drive text file (>1800 chars so >= 2 chunks).
	leadBlock := strings.Repeat("telemetry wind turbine rotor inspection log ", 55) // ~2420 chars
	tailV1 := "tailversiononealpha unique sentence."
	bodyV1 := leadBlock + tailV1

	embedHandler.resetInputs()
	doc := successfulUpload(t, f, files.ID, "inspection.txt", []byte(bodyV1), nil)
	waitForDriveBodyHit(t, f, "tailversiononealpha", doc.ID)

	wantTextV1, eligible, err := f.TI.Instance.Drive().DriveEmbeddingsProvider().FetchText(ctx, f.Alice.WorkspaceID, doc.ID)
	if err != nil || !eligible {
		t.Fatalf("FetchText(v1) = (%q, %v, %v), want eligible", wantTextV1, eligible, err)
	}
	if !strings.HasPrefix(wantTextV1, "Files/inspection.txt\n\n") || !strings.Contains(wantTextV1, tailV1) {
		t.Fatalf("unexpected Drive FetchText(v1): %q", wantTextV1)
	}

	refV1 := waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, doc.ID, embeddings.ContentHash(wantTextV1))
	chunksV1, err := f.TI.Embeddings.Store().ListChunksForContent(ctx, active.ID, f.Alice.WorkspaceID, refV1.ContentHash)
	if err != nil {
		t.Fatalf("ListChunksForContent(v1): %v", err)
	}
	if len(chunksV1) < 2 {
		t.Fatalf("expected multi-chunk Drive file (>=2 chunks), got %d", len(chunksV1))
	}

	// 3. Re-extracting with ONLY the tail changed must skip chunk 0 via
	// chunk_hash reuse and embed only the modified tail chunk.
	tailV2 := "tailversiontwobeta revised conclusion."
	bodyV2 := leadBlock + tailV2

	embedHandler.resetInputs()
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = doc.ETag
	doc = successfulUpload(t, f, files.ID, doc.Name, []byte(bodyV2), headers)

	eventuallyDrive(t, "re-extracted drive_fts body updated with tailV2", func() bool {
		var body string
		err := f.TI.DB.Reader().QueryRowContext(ctx, `
			SELECT COALESCE(f.body_text, '')
			FROM drive_fts_entries AS e
			JOIN drive_fts AS f ON f.rowid = e.fts_rowid
			WHERE e.workspace_id = ? AND e.item_id = ?
		`, f.Alice.WorkspaceID, doc.ID).Scan(&body)
		return err == nil && strings.Contains(body, "tailversiontwobeta")
	})

	wantTextV2, eligible, err := f.TI.Instance.Drive().DriveEmbeddingsProvider().FetchText(ctx, f.Alice.WorkspaceID, doc.ID)
	if err != nil || !eligible {
		t.Fatalf("FetchText(v2) = (%q, %v, %v), want eligible", wantTextV2, eligible, err)
	}
	refV2 := waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, doc.ID, embeddings.ContentHash(wantTextV2))
	if refV2.ContentHash == refV1.ContentHash {
		t.Fatalf("expected updated content hash after overwrite, still %s", refV2.ContentHash)
	}
	v2Inputs := embedHandler.snapshotInputs()
	if len(v2Inputs) != 1 {
		t.Fatalf("tail edit embedded %d chunks, want 1 (unchanged leading chunk skipped): %v", len(v2Inputs), v2Inputs)
	}
	if !strings.Contains(v2Inputs[0], tailV2) {
		t.Fatalf("expected only modified tail chunk to be embedded, got %q", v2Inputs[0])
	}
	if oldChunks := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ? AND workspace_id = ? AND content_hash = ?`,
		active.ID, f.Alice.WorkspaceID, refV1.ContentHash); oldChunks != 0 {
		t.Fatalf("old unreferenced Drive chunks = %d, want 0", oldChunks)
	}

	// 4. Re-extracting identical text (via whitespace-only change that normalizes
	// to identical drive_fts.body_text) must make ZERO embed calls.
	embedHandler.resetInputs()
	headers = apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = doc.ETag
	doc = successfulUpload(t, f, files.ID, doc.Name, []byte("   "+bodyV2+"   \n"), headers)
	eventuallyDrive(t, "identical-body re-extraction drained dirty queue", func() bool {
		var body string
		err := f.TI.DB.Reader().QueryRowContext(ctx, `
			SELECT COALESCE(f.body_text, '')
			FROM drive_fts_entries AS e
			JOIN drive_fts AS f ON f.rowid = e.fts_rowid
			WHERE e.workspace_id = ? AND e.item_id = ?
		`, f.Alice.WorkspaceID, doc.ID).Scan(&body)
		if err != nil || !strings.Contains(body, "tailversiontwobeta") {
			return false
		}
		return countEmbeddingRows(t, f.TI,
			`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = 'drive' AND item_id = ?`,
			f.Alice.WorkspaceID, doc.ID) == 0
	})
	if inputs := embedHandler.snapshotInputs(); len(inputs) != 0 {
		t.Fatalf("unchanged re-extracted body triggered %d embed calls, want 0", len(inputs))
	}

	// 5. FetchText reads strictly from SQLite drive_fts.body_text without
	// touching storage: removing the underlying disk file (without scanning)
	// still returns the extracted SQLite text.
	sqliteOnlyDoc := successfulUpload(t, f, files.ID, "sqlite-only.txt", []byte("sqliteonlycanary extracted body"), nil)
	waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, sqliteOnlyDoc.ID, "")
	storagePath := filepath.Join(f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID), "Files", sqliteOnlyDoc.Name)
	if err := os.Remove(storagePath); err != nil {
		t.Fatalf("remove backing file: %v", err)
	}
	fetchedFromSQLite, ok, err := f.TI.Instance.Drive().DriveEmbeddingsProvider().FetchText(ctx, f.Alice.WorkspaceID, sqliteOnlyDoc.ID)
	wantSQLiteText := "Files/sqlite-only.txt\n\nsqliteonlycanary extracted body"
	if err != nil || !ok || fetchedFromSQLite != wantSQLiteText {
		t.Fatalf("FetchText without disk file = (%q, %v, %v), want (%q, true, nil)", fetchedFromSQLite, ok, err, wantSQLiteText)
	}

	// 6. Overwriting with non-text binary bytes yields an empty body in
	// publishExtractedDriveBodies and purges existing Drive vectors immediately.
	headers = apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = doc.ETag
	doc = successfulUpload(t, f, files.ID, doc.Name, []byte{0x00, 0x01, 0x02, 0x03, 0xff, 0xfe}, headers)
	eventuallyDrive(t, "binary overwrite purged Drive embedding ref and chunks", func() bool {
		return countEmbeddingRows(t, f.TI,
			`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'drive' AND item_id = ?`,
			f.Alice.WorkspaceID, doc.ID) == 0 &&
			countEmbeddingRows(t, f.TI,
				`SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ? AND workspace_id = ? AND content_hash = ?`,
				active.ID, f.Alice.WorkspaceID, refV2.ContentHash) == 0
	})

	// 7. Optional PDF extraction -> Drive embedding end-to-end when pdftotext is installed.
	if _, err := exec.LookPath("pdftotext"); err == nil {
		pdfItem := successfulUpload(t, f, files.ID, "itinerary.pdf", driveSearchPDF(t), nil)
		waitForDriveBodyHit(t, f, "marigoldcompass", pdfItem.ID)
		pdfText, pdfEligible, err := f.TI.Instance.Drive().DriveEmbeddingsProvider().FetchText(ctx, f.Alice.WorkspaceID, pdfItem.ID)
		if err != nil || !pdfEligible || !strings.Contains(pdfText, "marigoldcompass") {
			t.Fatalf("PDF FetchText = (%q, %v, %v), want marigoldcompass", pdfText, pdfEligible, err)
		}
		waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, pdfItem.ID, embeddings.ContentHash(pdfText))
	}
}

func TestDriveEmbeddingsCleanupTrashNoteFolderIneligibleRebindAndSweepOrphans(t *testing.T) {
	t.Parallel()
	_, embedSrv := newFakeNoteEmbedServer(t, 4)

	f := newSingleUserDriveFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
		"OUTPOST_AI_EMBEDDINGS_MODEL": "drive-cleanup-model",
	}))
	ctx := t.Context()
	active := waitNoteActiveIndex(t, f.TI)

	files := driveCreateFolder(t, f, "", "Files", nil)
	sub := driveCreateFolder(t, f, files.ID, "Nested", nil)
	noteRoot := defaultNoteFolder(t, f.TI, f.AliceCookie)

	trashTop := successfulUpload(t, f, files.ID, "trash-top.txt", []byte("trashtopuniquecontent"), nil)
	nestedChild := successfulUpload(t, f, sub.ID, "nested-child.txt", []byte("nestedchilduniquecontent"), nil)
	moveToNotes := successfulUpload(t, f, files.ID, "becomes-note.md", []byte("# Note Move\n\nmovetonotesuniquecontent"), nil)
	renameIneligible := successfulUpload(t, f, files.ID, "becomes-binary.txt", []byte("renameineligibleuniquecontent"), nil)
	disabledTrash := successfulUpload(t, f, files.ID, "disabled-trash.txt", []byte("disabledtrashuniquecontent"), nil)
	rebindKeep := successfulUpload(t, f, files.ID, "rebind-target.txt", []byte("rebindtargetuniquecontent"), nil)

	trashTopRef := waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, trashTop.ID, "")
	nestedRef := waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, nestedChild.ID, "")
	moveNotesRef := waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, moveToNotes.ID, "")
	renameRef := waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, renameIneligible.ID, "")
	disabledTrashRef := waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, disabledTrash.ID, "")
	rebindRef := waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, rebindKeep.ID, "")

	assertDrivePurged := func(label, itemID, contentHash string) {
		t.Helper()
		if n := countEmbeddingRows(t, f.TI,
			`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'drive' AND item_id = ?`,
			f.Alice.WorkspaceID, itemID); n != 0 {
			t.Fatalf("%s: embedding_item_refs = %d, want 0", label, n)
		}
		if n := countEmbeddingRows(t, f.TI,
			`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = 'drive' AND item_id = ?`,
			f.Alice.WorkspaceID, itemID); n != 0 {
			t.Fatalf("%s: embedding_dirty_items = %d, want 0", label, n)
		}
		if n := countEmbeddingRows(t, f.TI,
			`SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ? AND workspace_id = ? AND content_hash = ?`,
			active.ID, f.Alice.WorkspaceID, contentHash); n != 0 {
			t.Fatalf("%s: unreferenced embedding_chunks = %d, want 0", label, n)
		}
	}

	// 1. Top-level file moved to Trash -> immediate purge; restoring from Trash
	// wakes the dirty worker and re-embeds automatically.
	restoreDoc := successfulUpload(t, f, files.ID, "restore-wake.txt", []byte("restorewakeuniquecontent"), nil)
	restoreRef := waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, restoreDoc.ID, "")

	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath,
		trashSelection(restoreDoc.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	assertDrivePurged("restore target trash move", restoreDoc.ID, restoreRef.ContentHash)

	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath+"/"+restoreDoc.ID+"/restore",
		nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, restoreDoc.ID, restoreRef.ContentHash)

	// Renaming a Drive file updates its path header and wakes the dirty worker.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+restoreDoc.ID,
		map[string]string{"name": "renamed-wake.txt"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	wantRenamedHash := embeddings.ContentHash("Files/renamed-wake.txt\n\nrestorewakeuniquecontent")
	waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, restoreDoc.ID, wantRenamedHash)

	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath,
		trashSelection(trashTop.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	assertDrivePurged("top-level trash move", trashTop.ID, trashTopRef.ContentHash)

	// In-flight write guard: UpsertItemChunks & LinkExistingContent must refuse
	// to write vectors back for the trashed Drive file.
	if err := f.TI.Embeddings.Store().UpsertItemChunks(ctx, active.ID, f.Alice.WorkspaceID, embeddings.ItemKindDrive, trashTop.ID, "stale_hash", []embeddings.ChunkInput{{
		ChunkIndex:  0,
		ChunkHash:   "stale_chunk",
		ExcerptText: "stale",
		Vector:      []float32{1, 0, 0, 0},
	}}); err != nil {
		t.Fatalf("UpsertItemChunks(trashed drive): %v", err)
	}
	assertDrivePurged("in-flight guard on trashed drive file", trashTop.ID, "stale_hash")

	// 2. Folder containing nested Drive file moved to Trash -> nested file
	// purged via deleteDriveFTSTx.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath,
		trashSelection(sub.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	assertDrivePurged("nested trash move", nestedChild.ID, nestedRef.ContentHash)

	// 3. Moving a .md file into an active Note Folder purges its item_kind='drive'
	// vectors immediately (while Notes indexes it under item_kind='note').
	driveTransfer(t, f, noteRoot.ID, "move", []string{moveToNotes.ID})
	assertDrivePurged("move into active Note Folder", moveToNotes.ID, moveNotesRef.ContentHash)
	waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, moveToNotes.ID, "")

	// 4. Renaming a text file to an unsupported binary extension (.bin) purges
	// its Drive vectors via deleteDriveFTSTx.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+renameIneligible.ID,
		map[string]string{"name": "becomes-binary.bin"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	assertDrivePurged("rename to ineligible .bin", renameIneligible.ID, renameRef.ContentHash)

	// 5. SweepOrphans cleans up stale Drive refs/dirty rows while preserving
	// files in the transient missing_since <> 0 grace window.
	graceFile := successfulUpload(t, f, files.ID, "grace-file.txt", []byte("gracewindowuniquecontent"), nil)
	waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, graceFile.ID, "")

	if err := f.TI.DB.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx,
			`UPDATE drive_items SET missing_since = ? WHERE workspace_id = ? AND id = ?`,
			f.TI.Clock.Now().Unix(), f.Alice.WorkspaceID, graceFile.ID); err != nil {
			return err
		}
		// Plant a stale Drive ref and dirty row on the already-trashed file.
		if _, err := q.DB().ExecContext(ctx, `
			INSERT INTO embedding_item_refs (
				index_id, workspace_id, item_kind, item_id, content_hash, drive_item_id, updated_at
			) VALUES (?, ?, 'drive', ?, 'orphan_drive_hash', ?, '2026-12-12T00:00:00Z')
		`, active.ID, f.Alice.WorkspaceID, trashTop.ID, trashTop.ID); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `
			INSERT INTO embedding_dirty_items (workspace_id, item_kind, item_id, dirty_seq, updated_at)
			VALUES (?, 'drive', ?, 1, '2026-12-12T00:00:00Z')
		`, f.Alice.WorkspaceID, trashTop.ID)
		return err
	}); err != nil {
		t.Fatalf("seed SweepOrphans drive state: %v", err)
	}

	swept, err := f.TI.Embeddings.Store().SweepOrphans(ctx)
	if err != nil {
		t.Fatalf("SweepOrphans: %v", err)
	}
	if swept.DeletedItemRefs != 1 || swept.DeletedDirtyItems != 1 {
		t.Fatalf("SweepOrphans = %+v, want DeletedItemRefs=1 DeletedDirtyItems=1", swept)
	}
	if n := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'drive' AND item_id = ?`,
		f.Alice.WorkspaceID, graceFile.ID); n != 1 {
		t.Fatalf("grace-window Drive file ref count = %d, want 1 (preserved during missing_since <> 0)", n)
	}

	// 6. Explicit cleanup MUST still run when embeddings are disabled.
	if err := f.TI.Embeddings.Store().SetEnabled(ctx, false); err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath,
		trashSelection(disabledTrash.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	assertDrivePurged("trash while embeddings disabled", disabledTrash.ID, disabledTrashRef.ContentHash)

	// 7. Storage Backend rebind clears Drive embeddings via
	// DeleteWorkspaceSearchIndexTx even when disabled, while preserving Mail.
	seedMailEmbeddingForRebind(t, f.TI, active.ID, f.Alice.WorkspaceID, "msg_drive_rebind_keep", "mail_hash_drive_keep")
	newRoot := t.TempDir()
	apiclient.WriteFixtureFile(t, filepath.Join(newRoot, "Files", "Fresh.txt"), []byte("fresh rebind text"))
	resp, raw = apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, adminUserPath+"/"+f.Alice.ID+"/storage", newRoot)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")

	assertDrivePurged("storage backend rebind", rebindKeep.ID, rebindRef.ContentHash)
	if n := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'drive'`,
		f.Alice.WorkspaceID); n != 0 {
		t.Fatalf("drive embedding_item_refs after rebind = %d, want 0", n)
	}
	if n := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'mail' AND item_id = 'msg_drive_rebind_keep'`,
		f.Alice.WorkspaceID); n != 1 {
		t.Fatalf("mail embedding_item_refs after rebind = %d, want 1", n)
	}
}

func TestDriveEmbeddingsResumableBackfillAndCancellation(t *testing.T) {
	t.Parallel()

	// Seed extracted Drive files while embeddings are disabled, plus ineligible
	// files (metadata-only binary, trashed file, missing-grace file, and Note).
	seed := newSingleUserDriveFixture(t)
	ctx := t.Context()

	files := driveCreateFolder(t, seed, "", "Files", nil)
	d1 := successfulUpload(t, seed, files.ID, "alpha.txt", []byte("backfillalpha extracted document text"), nil)
	d2 := successfulUpload(t, seed, files.ID, "beta.csv", []byte("col1,col2\nbackfillbeta,value"), nil)
	d3 := successfulUpload(t, seed, files.ID, "gamma.md", []byte("# Gamma\n\nbackfillgamma standalone markdown"), nil)
	binFile := successfulUpload(t, seed, files.ID, "photo.bin", []byte{0x89, 0x50, 0x4e, 0x47, 0x00, 0x01}, nil)
	trashed := successfulUpload(t, seed, files.ID, "trashed.txt", []byte("backfilltrashed should skip"), nil)
	grace := successfulUpload(t, seed, files.ID, "grace.txt", []byte("backfillgrace should skip"), nil)
	note := createNoteHTTP(t, seed, map[string]any{"name": "NoteSkip.md", "content": "note should not embed as drive"}, nil)

	waitForDriveBodyHit(t, seed, "backfillalpha", d1.ID)
	waitForDriveBodyHit(t, seed, "backfillbeta", d2.ID)
	waitForDriveBodyHit(t, seed, "backfillgamma", d3.ID)
	waitForDriveBodyHit(t, seed, "backfilltrashed", trashed.ID)
	waitForDriveBodyHit(t, seed, "backfillgrace", grace.ID)

	resp, raw := apiclient.DoJSON(t, seed.TI, http.MethodPost, driveTrashPath,
		trashSelection(trashed.ID), seed.AliceCookie, apiclient.SameOriginHeaders(seed.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")

	if err := os.Remove(filepath.Join(seed.TI.WorkspaceStoragePath(t, seed.Alice.WorkspaceID), "Files", "grace.txt")); err != nil {
		t.Fatalf("remove grace.txt from disk: %v", err)
	}
	graceNow := seed.TI.Clock.Now()
	if err := seed.TI.DB.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx,
			`UPDATE drive_items SET missing_since = ? WHERE workspace_id = ? AND id = ?`,
			graceNow.Unix(), seed.Alice.WorkspaceID, grace.ID)
		return err
	}); err != nil {
		t.Fatalf("mark grace file missing_since: %v", err)
	}

	if got := countEmbeddingRows(t, seed.TI, `SELECT COUNT(*) FROM embedding_dirty_items`); got != 0 {
		t.Fatalf("disabled seed instance wrote %d dirty rows, want 0", got)
	}

	// Verify provider ListBackfillBatch, HasUnembeddedItems, and CountEligibleItems directly before restart.
	prov := seed.TI.Instance.Drive().DriveEmbeddingsProvider()
	eligibleCount, err := prov.CountEligibleItems(ctx)
	if err != nil || eligibleCount != 3 {
		t.Fatalf("CountEligibleItems() = (%d, %v), want (3, nil)", eligibleCount, err)
	}
	hasUnembedded, err := prov.HasUnembeddedItems(ctx, 0)
	if err != nil || !hasUnembedded {
		t.Fatalf("HasUnembeddedItems(0) = (%v, %v), want (true, nil)", hasUnembedded, err)
	}
	page1, err := prov.ListBackfillBatch(ctx, 0, embeddings.BackfillCursor{}, 2)
	if err != nil || len(page1) != 2 {
		t.Fatalf("ListBackfillBatch page1 = (%+v, %v), want 2 items", page1, err)
	}
	page2, err := prov.ListBackfillBatch(ctx, 0, embeddings.BackfillCursor{
		WorkspaceID: page1[1].WorkspaceID,
		ItemID:      page1[1].ItemID,
	}, 2)
	if err != nil || len(page2) != 1 {
		t.Fatalf("ListBackfillBatch page2 = (%+v, %v), want 1 item", page2, err)
	}
	gotIDs := []string{page1[0].ItemID, page1[1].ItemID, page2[0].ItemID}
	wantIDs := []string{d1.ID, d2.ID, d3.ID}
	slices.Sort(gotIDs)
	slices.Sort(wantIDs)
	if !slices.Equal(gotIDs, wantIDs) {
		t.Fatalf("ListBackfillBatch IDs = %v, want %v", gotIDs, wantIDs)
	}

	// Verify 256 KiB extracted-body truncation on UTF-8 boundary in FetchText.
	overCapBody := strings.Repeat("é", (256<<10)/2+50) // > 256 KiB of 2-byte UTF-8 runes
	if err := seed.TI.DB.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx, `
			UPDATE drive_fts SET body_text = ?
			WHERE rowid = (SELECT fts_rowid FROM drive_fts_entries WHERE workspace_id = ? AND item_id = ?)
		`, overCapBody, seed.Alice.WorkspaceID, d3.ID)
		return err
	}); err != nil {
		t.Fatalf("seed oversize drive_fts.body_text: %v", err)
	}
	cappedText, cappedOK, err := prov.FetchText(ctx, seed.Alice.WorkspaceID, d3.ID)
	if err != nil || !cappedOK {
		t.Fatalf("FetchText(overCap) = (ok=%v, err=%v), want (true, nil)", cappedOK, err)
	}
	const wantHeaderPrefix = "Files/gamma.md\n\n"
	if !strings.HasPrefix(cappedText, wantHeaderPrefix) {
		t.Fatalf("capped FetchText missing header prefix %q", wantHeaderPrefix)
	}
	bodyPart := strings.TrimPrefix(cappedText, wantHeaderPrefix)
	if len(bodyPart) > 256<<10 {
		t.Fatalf("FetchText body length = %d bytes, want <= %d (256 KiB cap)", len(bodyPart), 256<<10)
	}
	// Restore d3's original concise body before restart backfill.
	if err := seed.TI.DB.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx, `
			UPDATE drive_fts SET body_text = 'Gamma backfillgamma standalone markdown'
			WHERE rowid = (SELECT fts_rowid FROM drive_fts_entries WHERE workspace_id = ? AND item_id = ?)
		`, seed.Alice.WorkspaceID, d3.ID)
		return err
	}); err != nil {
		t.Fatalf("restore d3 body_text: %v", err)
	}

	dataDir := seed.TI.DataDir
	aliceWS := seed.Alice.WorkspaceID
	seed.TI.Server.Close()
	if err := seed.TI.Instance.Close(); err != nil {
		t.Fatalf("close seed instance: %v", err)
	}

	// Restart with embeddings enabled, batchSize=2, and cancel the running
	// backfill right after the first Drive slice commits its checkpoint so we
	// verify cooperative cancellation AND checkpoint-based resumption.
	embedHandler, embedSrv := newFakeNoteEmbedServer(t, 4)
	var (
		cpMu             sync.Mutex
		checkpoints      []embeddings.BackfillCheckpoint
		backfillIDMu     sync.Mutex
		currentBackfill  string
		backfillCanceled atomic.Int64
		backfillSuccess  atomic.Int64
		cancelOnce       sync.Once
		cancelTarget     = make(chan string, 1)
		cancelIssuedCh   = make(chan struct{})
		releaseCancel    sync.Once
	)
	t.Cleanup(func() { releaseCancel.Do(func() { close(cancelIssuedCh) }) })

	ti := testutil.NewTestInstance(t,
		testutil.WithDataDir(dataDir),
		testutil.WithStartTime(graceNow),
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "drive-backfill-model",
		}),
		testutil.WithEmbeddingsBatchSize(2),
		testutil.WithOnEmbeddingsBackfillBatch(func(cp embeddings.BackfillCheckpoint) {
			cpMu.Lock()
			checkpoints = append(checkpoints, cp)
			cpMu.Unlock()
			// Pause right after the first Drive slice commits its cursor
			// checkpoint (2 of 3 Drive files embedded, 1 remaining) so the test
			// cancels the running job deterministically before slice 2 starts.
			if cp.CurrentKind == embeddings.ItemKindDrive && cp.Cursor.ItemID != "" {
				cancelOnce.Do(func() {
					backfillIDMu.Lock()
					id := currentBackfill
					backfillIDMu.Unlock()
					if id != "" {
						cancelTarget <- id
						select {
						case <-cancelIssuedCh:
						case <-ctx.Done():
						}
					}
				})
			}
		}),
		testutil.WithJobRegistrar(func(m *jobs.Manager) error {
			m.SetOnAdminJobUpdated(func(j jobs.Job) {
				if j.Kind != embeddings.JobKindBackfill {
					return
				}
				backfillIDMu.Lock()
				if j.Status == jobs.StatusQueued || j.Status == jobs.StatusRunning {
					currentBackfill = j.ID
				}
				backfillIDMu.Unlock()
				switch j.Status {
				case jobs.StatusCancelled:
					backfillCanceled.Add(1)
				case jobs.StatusSucceeded:
					backfillSuccess.Add(1)
				}
			})
			return nil
		}),
	)

	// Wait for slice 1 of Drive backfill to commit its checkpoint, cancel it,
	// then release the hook so handleBackfillJob observes cancellation before deferring.
	var firstBackfillID string
	select {
	case firstBackfillID = <-cancelTarget:
	case <-ctx.Done():
		t.Fatal("timed out waiting for Drive backfill slice 1 checkpoint")
	}
	if err := ti.DB.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		_, _, cerr := ti.Jobs.CancelJobTx(txCtx, q, firstBackfillID)
		return cerr
	}); err != nil {
		t.Fatalf("CancelJobTx(%s): %v", firstBackfillID, err)
	}
	releaseCancel.Do(func() { close(cancelIssuedCh) })
	eventuallyDrive(t, "Drive backfill cooperatively cancelled after slice 1", func() bool {
		return backfillCanceled.Load() >= 1 &&
			countEmbeddingRows(t, ti,
				`SELECT COUNT(*) FROM jobs WHERE kind = ? AND status IN ('queued', 'running')`,
				embeddings.JobKindBackfill) == 0
	})

	// Confirm partial progress: exactly 2 of the 3 Drive items were embedded
	// before cancellation, and the 3rd item is still pending.
	embeddedBeforeResume := countEmbeddingRows(t, ti,
		`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'drive'`,
		aliceWS)
	if embeddedBeforeResume != 2 {
		t.Fatalf("embedded Drive count after cancelling slice 1 = %d, want 2", embeddedBeforeResume)
	}

	// Re-enqueue backfill: it must resume from the persisted checkpoint,
	// embed ONLY the remaining 3rd Drive file (1 input, NOT re-embedding the
	// first 2 Drive files or Note), and promote the active index.
	embedHandler.resetInputs()
	beforeResumeSuccess := backfillSuccess.Load()
	if err := ti.Embeddings.EnqueueBackfill(ctx); err != nil {
		t.Fatalf("EnqueueBackfill(resume): %v", err)
	}
	eventuallyDrive(t, "resumed Drive backfill succeeded", func() bool {
		return backfillSuccess.Load() > beforeResumeSuccess &&
			countEmbeddingRows(t, ti,
				`SELECT COUNT(*) FROM jobs WHERE kind = ? AND status IN ('queued', 'running')`,
				embeddings.JobKindBackfill) == 0
	})
	if resumeInputs := embedHandler.snapshotInputs(); len(resumeInputs) != 1 {
		t.Fatalf("resumed backfill embedded %d items, want 1 (only remaining Drive item): %v", len(resumeInputs), resumeInputs)
	}

	active := waitNoteActiveIndex(t, ti)

	// Verify all 3 active extracted Drive files are embedded.
	for _, itemID := range []string{d1.ID, d2.ID, d3.ID} {
		if _, ok, err := ti.Embeddings.Store().GetItemRef(ctx, active.ID, aliceWS, embeddings.ItemKindDrive, itemID); err != nil || !ok {
			t.Fatalf("GetItemRef(drive/%s) after backfill = (%v, %v), want embedded", itemID, ok, err)
		}
	}
	// Verify ineligible files were NOT embedded as Drive.
	for _, skipID := range []string{binFile.ID, trashed.ID, grace.ID, note.ID} {
		if _, ok, err := ti.Embeddings.Store().GetItemRef(ctx, active.ID, aliceWS, embeddings.ItemKindDrive, skipID); err != nil || ok {
			t.Fatalf("ineligible item %s got item_kind='drive' ref: ok=%v err=%v", skipID, ok, err)
		}
	}

	// HasUnembeddedItems must now report false for active.ID.
	stillUnembedded, err := ti.Instance.Drive().DriveEmbeddingsProvider().HasUnembeddedItems(ctx, active.ID)
	if err != nil || stillUnembedded {
		t.Fatalf("HasUnembeddedItems(%d) after backfill = (%v, %v), want (false, nil)", active.ID, stillUnembedded, err)
	}

	// Verify backfill yielded across multiple slices (batchSize=2 for 3 Drive items + 1 Note).
	cpMu.Lock()
	cpCount := len(checkpoints)
	cpMu.Unlock()
	if cpCount < 2 {
		t.Fatalf("expected multi-slice backfill checkpoints (>=2), got %d", cpCount)
	}

	// Re-running backfill on unchanged files must make ZERO /v1/embeddings calls.
	embedHandler.resetInputs()
	beforeRepeatSuccess := backfillSuccess.Load()
	if err := ti.Embeddings.EnqueueBackfill(ctx); err != nil {
		t.Fatalf("EnqueueBackfill(repeat): %v", err)
	}
	eventuallyDrive(t, "second backfill on unchanged files succeeded", func() bool {
		return backfillSuccess.Load() > beforeRepeatSuccess &&
			countEmbeddingRows(t, ti,
				`SELECT COUNT(*) FROM jobs WHERE kind = ? AND status IN ('queued', 'running')`,
				embeddings.JobKindBackfill) == 0
	})
	if inputs := embedHandler.snapshotInputs(); len(inputs) != 0 {
		t.Fatalf("second backfill re-embedded %d unchanged inputs, want 0", len(inputs))
	}
}

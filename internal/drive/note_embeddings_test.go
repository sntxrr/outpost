package drive_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

type fakeNoteEmbedServer struct {
	mu      sync.Mutex
	dim     int
	inputs  []string
	batches [][]string
	onInput func(ctx context.Context, text string)
}

func newFakeNoteEmbedServer(t testing.TB, dim int) (*fakeNoteEmbedServer, *httptest.Server) {
	t.Helper()
	h := &fakeNoteEmbedServer{dim: dim}
	srv := httptest.NewServer(http.HandlerFunc(h.serveHTTP))
	t.Cleanup(srv.Close)
	return h, srv
}

func (h *fakeNoteEmbedServer) serveHTTP(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Model string   `json:"model"`
		Input []string `json:"input"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}

	h.mu.Lock()
	h.batches = append(h.batches, slices.Clone(req.Input))
	h.inputs = append(h.inputs, req.Input...)
	hook := h.onInput
	dim := h.dim
	h.mu.Unlock()

	if hook != nil {
		for _, text := range req.Input {
			hook(r.Context(), text)
		}
	}

	type datum struct {
		Index     int       `json:"index"`
		Embedding []float32 `json:"embedding"`
	}
	resp := struct {
		Data []datum `json:"data"`
	}{Data: make([]datum, len(req.Input))}
	for i, text := range req.Input {
		resp.Data[i] = datum{Index: i, Embedding: deterministicNoteVector(text, dim)}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func (h *fakeNoteEmbedServer) setOnInput(fn func(context.Context, string)) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.onInput = fn
}

func (h *fakeNoteEmbedServer) resetInputs() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.inputs = nil
	h.batches = nil
}

func (h *fakeNoteEmbedServer) snapshotInputs() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.inputs)
}

func deterministicNoteVector(text string, dim int) []float32 {
	vec := make([]float32, dim)
	var sum float32
	for i := range dim {
		v := float32(1.0)
		if i < len(text) {
			v = float32(text[i]%19 + 1)
		}
		vec[i] = v
		sum += v * v
	}
	if sum == 0 {
		vec[0] = 1
	}
	return vec
}

func countEmbeddingRows(t testing.TB, ti *testutil.TestInstance, query string, args ...any) int {
	t.Helper()
	var n int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), query, args...).Scan(&n); err != nil {
		t.Fatalf("countEmbeddingRows(%q): %v", query, err)
	}
	return n
}

func waitNoteActiveIndex(t testing.TB, ti *testutil.TestInstance) embeddings.Index {
	t.Helper()
	var active embeddings.Index
	eventuallyDrive(t, "active embedding index promoted", func() bool {
		idx, ok, err := ti.Embeddings.ActiveIndex(t.Context())
		if err != nil || !ok {
			return false
		}
		active = idx
		return true
	})
	return active
}

func waitNoteEmbedded(t testing.TB, ti *testutil.TestInstance, indexID int64, wsID, itemID, wantHash string) embeddings.ItemRef {
	t.Helper()
	var ref embeddings.ItemRef
	eventuallyDrive(t, "note embedded and dirty queue drained for "+itemID, func() bool {
		r, ok, err := ti.Embeddings.Store().GetItemRef(t.Context(), indexID, wsID, embeddings.ItemKindNote, itemID)
		if err != nil || !ok {
			return false
		}
		if wantHash != "" && r.ContentHash != wantHash {
			return false
		}
		dirty := countEmbeddingRows(t, ti,
			`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = 'note' AND item_id = ?`,
			wsID, itemID)
		if dirty != 0 {
			return false
		}
		ref = r
		return true
	})
	return ref
}

func TestNoteEmbeddingsDisabledWritesZeroDirtyRows(t *testing.T) {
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

	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	sub := driveCreateFolder(t, f, root.ID, "Sub", nil)
	outside := driveCreateFolder(t, f, "", "Outside", nil)

	// Interactive create & save.
	note := createNoteHTTP(t, f, map[string]any{
		"name":    "DisabledNote.md",
		"content": "# Heading\n\nInitial disabled body.\n",
	}, nil)
	assertZeroDirty("create")

	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = note.ETag
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+note.ID,
		map[string]string{"content": "# Heading\n\nSaved disabled body.\n"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	assertZeroDirty("save")

	// Rename & move inside Notes/.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+note.ID,
		map[string]string{"name": "RenamedDisabled.md"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	assertZeroDirty("rename")

	driveTransfer(t, f, sub.ID, "move", []string{note.ID})
	assertZeroDirty("move inside Notes")

	// External disk edit & scan.
	storage := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(storage, "Notes", "Sub", "RenamedDisabled.md"),
		[]byte("# Heading\n\nExternal disk edit while disabled.\n"))
	if err := f.TI.Instance.Drive().ScanExisting(ctx); err != nil {
		t.Fatalf("ScanExisting: %v", err)
	}
	assertZeroDirty("external disk edit")

	// Notes search reindex.
	if _, err := f.TI.Instance.Drive().ReindexNotesSearch(ctx, nil); err != nil {
		t.Fatalf("ReindexNotesSearch: %v", err)
	}
	assertZeroDirty("reindex notes search")

	// Move out, move back in, and Trash.
	driveTransfer(t, f, outside.ID, "move", []string{note.ID})
	assertZeroDirty("move out of Notes")
	driveTransfer(t, f, root.ID, "move", []string{note.ID})
	assertZeroDirty("move back into Notes")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath,
		trashSelection(note.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	assertZeroDirty("trash")
}

func TestNoteEmbeddingsLifecycleCreateSaveExternalEditRenameMoveAndChunkReuse(t *testing.T) {
	t.Parallel()
	embedHandler, embedSrv := newFakeNoteEmbedServer(t, 4)

	var drainCompleted atomic.Int64
	f := newSingleUserDriveFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "notes-lifecycle-model",
		}),
		testutil.WithJobRegistrar(func(m *jobs.Manager) error {
			m.SetOnAdminJobUpdated(func(j jobs.Job) {
				if j.Kind == embeddings.JobKindDrainDirty && j.Status == jobs.StatusSucceeded {
					drainCompleted.Add(1)
				}
			})
			return nil
		}),
	)
	ctx := t.Context()
	active := waitNoteActiveIndex(t, f.TI)

	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	sub := driveCreateFolder(t, f, root.ID, "Sub", nil)

	// 1. Create a multi-chunk Note with frontmatter title, headings, struck-through
	// text (omitted from search body), and 2+ chunks of body text.
	leadBlock := strings.Repeat("alpha basalt ridge field survey notes ", 60) // ~2280 chars (> 1800 chunk size)
	tailV1 := "unique tail paragraph version one."
	contentV1 := "---\ntitle: Field Atlas\ntags: [geology/rock]\nsecret_prop: hidden-yaml-value\n---\n# North Ridge\n\n## Strata\n\n" +
		leadBlock + "~~removed strikethrough~~ " + tailV1 + "\n"

	embedHandler.resetInputs()
	note := createNoteHTTP(t, f, map[string]any{
		"name":    "Survey.md",
		"content": contentV1,
	}, nil)

	wantTextV1, eligible, err := f.TI.Instance.Drive().NoteEmbeddingsProvider().FetchText(ctx, f.Alice.WorkspaceID, note.ID)
	if err != nil || !eligible {
		t.Fatalf("FetchText(v1) = (%q, %v, %v), want eligible", wantTextV1, eligible, err)
	}
	if noteCount, cerr := f.TI.Instance.Drive().NoteEmbeddingsProvider().CountEligibleItems(ctx); cerr != nil || noteCount != 1 {
		t.Fatalf("NoteEmbeddingsProvider.CountEligibleItems() = (%d, %v), want (1, nil)", noteCount, cerr)
	}
	for _, mustContain := range []string{"Field Atlas", "North Ridge\nStrata", "unique tail paragraph version one."} {
		if !strings.Contains(wantTextV1, mustContain) {
			t.Fatalf("FetchText(v1) missing %q: %q", mustContain, wantTextV1)
		}
	}
	for _, mustOmit := range []string{"hidden-yaml-value", "removed strikethrough"} {
		if strings.Contains(wantTextV1, mustOmit) {
			t.Fatalf("FetchText(v1) leaked %q: %q", mustOmit, wantTextV1)
		}
	}

	refV1 := waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, note.ID, embeddings.ContentHash(wantTextV1))
	chunksV1, err := f.TI.Embeddings.Store().ListChunksForContent(ctx, active.ID, f.Alice.WorkspaceID, refV1.ContentHash)
	if err != nil {
		t.Fatalf("ListChunksForContent(v1): %v", err)
	}
	if len(chunksV1) < 2 {
		t.Fatalf("expected multi-chunk Note (>=2 chunks), got %d", len(chunksV1))
	}

	// 2. Edit only the tail paragraph -> Chunk 0 must be skipped via chunk_hash reuse
	// and old unreferenced chunks must be removed.
	tailV2 := "updated tail paragraph version two."
	contentV2 := "---\ntitle: Field Atlas\ntags: [geology/rock]\n---\n# North Ridge\n\n## Strata\n\n" +
		leadBlock + tailV2 + "\n"

	embedHandler.resetInputs()
	saveHeaders := apiclient.SameOriginHeaders(f.TI)
	saveHeaders["If-Match"] = note.ETag
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+note.ID,
		map[string]string{"content": contentV2}, f.AliceCookie, saveHeaders)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")

	wantTextV2, eligible, err := f.TI.Instance.Drive().NoteEmbeddingsProvider().FetchText(ctx, f.Alice.WorkspaceID, note.ID)
	if err != nil || !eligible {
		t.Fatalf("FetchText(v2) = (%q, %v, %v)", wantTextV2, eligible, err)
	}
	refV2 := waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, note.ID, embeddings.ContentHash(wantTextV2))
	if refV2.ContentHash == refV1.ContentHash {
		t.Fatalf("expected new content hash after save, still %s", refV2.ContentHash)
	}

	v2Inputs := embedHandler.snapshotInputs()
	if len(v2Inputs) != 1 {
		t.Fatalf("tail edit embedded %d chunks (inputs=%d), want 1 (chunk 0 skipped via chunk_hash)", len(v2Inputs), len(v2Inputs))
	}
	if !strings.Contains(v2Inputs[0], tailV2) {
		t.Fatalf("expected only modified tail chunk to be embedded, got %q", v2Inputs[0])
	}
	if oldChunks := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ? AND workspace_id = ? AND content_hash = ?`,
		active.ID, f.Alice.WorkspaceID, refV1.ContentHash); oldChunks != 0 {
		t.Fatalf("old unreferenced chunks still present: %d, want 0", oldChunks)
	}

	// 3. External disk edit updates embeddings via scan/reconciliation.
	storage := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(storage, "Notes", "Survey.md"),
		[]byte("# External Heading\n\nEdited externally on disk with fresh volcanic glass.\n"))
	if err := f.TI.Instance.Drive().ScanExisting(ctx); err != nil {
		t.Fatalf("ScanExisting after external edit: %v", err)
	}
	wantExtText := "Survey\n\nExternal Heading\n\nEdited externally on disk with fresh volcanic glass."
	waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, note.ID, embeddings.ContentHash(wantExtText))

	// 4. Rename a filename-titled Note inside Notes/ marks it dirty and updates
	// the embedded title without needing a content rewrite.
	embedHandler.resetInputs()
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+note.ID,
		map[string]string{"name": "ObsidianLog.md"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")

	wantRenamedText := "ObsidianLog\n\nExternal Heading\n\nEdited externally on disk with fresh volcanic glass."
	waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, note.ID, embeddings.ContentHash(wantRenamedText))
	if inputs := embedHandler.snapshotInputs(); len(inputs) != 1 || !strings.HasPrefix(inputs[0], "ObsidianLog\n\n") {
		t.Fatalf("rename embedded inputs = %v, want single input starting with ObsidianLog", inputs)
	}

	// 5. Move inside Notes/ (to Notes/Sub/) marks dirty, wakes and completes a
	// drain_dirty job, and makes ZERO extra embedding API calls because title,
	// headings, and body are unchanged.
	eventuallyDrive(t, "prior drain_dirty settled before move", func() bool {
		return countEmbeddingRows(t, f.TI,
			`SELECT COUNT(*) FROM jobs WHERE kind = ? AND status IN ('queued', 'running')`,
			embeddings.JobKindDrainDirty) == 0
	})
	drainsBeforeMove := drainCompleted.Load()
	embedHandler.resetInputs()
	driveTransfer(t, f, sub.ID, "move", []string{note.ID})
	eventuallyDrive(t, "move inside Notes woke and completed drain_dirty", func() bool {
		return drainCompleted.Load() > drainsBeforeMove &&
			countEmbeddingRows(t, f.TI,
				`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = 'note' AND item_id = ?`,
				f.Alice.WorkspaceID, note.ID) == 0
	})
	if inputs := embedHandler.snapshotInputs(); len(inputs) != 0 {
		t.Fatalf("move inside Notes with unchanged text triggered %d embed calls, want 0: %v", len(inputs), inputs)
	}

	// 6. External rename on disk inside Notes/ (matched by inode/hash in reconcileItems)
	// also marks dirty and updates the embedded title.
	embedHandler.resetInputs()
	if err := os.Rename(
		filepath.Join(storage, "Notes", "Sub", "ObsidianLog.md"),
		filepath.Join(storage, "Notes", "Sub", "BasaltLog.md"),
	); err != nil {
		t.Fatalf("os.Rename: %v", err)
	}
	if err := f.TI.Instance.Drive().ScanExisting(ctx); err != nil {
		t.Fatalf("ScanExisting after external rename: %v", err)
	}
	wantExtRenamedText := "BasaltLog\n\nExternal Heading\n\nEdited externally on disk with fresh volcanic glass."
	waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, note.ID, embeddings.ContentHash(wantExtRenamedText))
}

func TestNoteEmbeddingsConcurrentEditWhileJobRunningNoLostUpdate(t *testing.T) {
	t.Parallel()
	embedHandler, embedSrv := newFakeNoteEmbedServer(t, 4)

	editInFlightCh := make(chan struct{}, 1)
	editReleaseCh := make(chan struct{})
	var editBlockOnce, editReleaseOnce sync.Once
	releaseEdit := func() { editReleaseOnce.Do(func() { close(editReleaseCh) }) }
	t.Cleanup(releaseEdit)

	trashInFlightCh := make(chan struct{}, 1)
	trashReleaseCh := make(chan struct{})
	var trashBlockOnce, trashReleaseOnce sync.Once
	releaseTrash := func() { trashReleaseOnce.Do(func() { close(trashReleaseCh) }) }
	t.Cleanup(releaseTrash)

	embedHandler.setOnInput(func(reqCtx context.Context, text string) {
		if strings.Contains(text, "CONCURRENT-V1-MARKER") {
			editBlockOnce.Do(func() {
				editInFlightCh <- struct{}{}
				select {
				case <-editReleaseCh:
				case <-reqCtx.Done():
				}
			})
		}
		if strings.Contains(text, "CONCURRENT-TRASH-MARKER") {
			trashBlockOnce.Do(func() {
				trashInFlightCh <- struct{}{}
				select {
				case <-trashReleaseCh:
				case <-reqCtx.Done():
				}
			})
		}
	})

	f := newSingleUserDriveFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
		"OUTPOST_AI_EMBEDDINGS_MODEL": "notes-concurrent-model",
	}))
	ctx := t.Context()
	active := waitNoteActiveIndex(t, f.TI)

	note := createNoteHTTP(t, f, map[string]any{
		"name":    "Concurrent.md",
		"content": "CONCURRENT-V1-MARKER initial draft.",
	}, nil)

	// Wait strictly on the channel signaling that V1's /v1/embeddings HTTP call is in flight.
	waitEditCtx, cancelWaitEdit := context.WithTimeout(ctx, driveWaitLimit)
	defer cancelWaitEdit()
	select {
	case <-editInFlightCh:
	case <-waitEditCtx.Done():
		t.Fatal("timed out waiting for V1 embedding request to enter in-flight state")
	}

	// While V1 is being embedded, save V2 via HTTP.
	saveHeaders := apiclient.SameOriginHeaders(f.TI)
	saveHeaders["If-Match"] = note.ETag
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+note.ID,
		map[string]string{"content": "CONCURRENT-V2-MARKER final revision."}, f.AliceCookie, saveHeaders)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")

	// Confirm dirty_seq advanced while V1 was still in flight.
	var dirtySeq int64
	if err := f.TI.DB.Reader().QueryRowContext(ctx,
		`SELECT dirty_seq FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = 'note' AND item_id = ?`,
		f.Alice.WorkspaceID, note.ID).Scan(&dirtySeq); err != nil {
		t.Fatalf("read dirty_seq during in-flight V1: %v", err)
	}
	if dirtySeq < 2 {
		t.Fatalf("dirty_seq during concurrent edit = %d, want >= 2", dirtySeq)
	}

	// Release V1; worker must detect dirty_seq mismatch, requeue, and embed V2.
	releaseEdit()

	wantV2Text := "Concurrent\n\nCONCURRENT-V2-MARKER final revision."
	ref := waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, note.ID, embeddings.ContentHash(wantV2Text))

	chunks, err := f.TI.Embeddings.Store().ListChunksForContent(ctx, active.ID, f.Alice.WorkspaceID, ref.ContentHash)
	if err != nil {
		t.Fatalf("ListChunksForContent(v2): %v", err)
	}
	if len(chunks) != 1 || !strings.Contains(chunks[0].ExcerptText, "CONCURRENT-V2-MARKER") {
		t.Fatalf("final stored chunks = %+v, want V2 excerpt", chunks)
	}

	// Concurrent Trash while embedding is in flight must NOT write stale
	// embeddings back once the HTTP request returns.
	trashNote := createNoteHTTP(t, f, map[string]any{
		"name":    "ConcurrentTrash.md",
		"content": "CONCURRENT-TRASH-MARKER must not survive trash during flight.",
	}, nil)
	waitTrashCtx, cancelWaitTrash := context.WithTimeout(ctx, driveWaitLimit)
	defer cancelWaitTrash()
	select {
	case <-trashInFlightCh:
	case <-waitTrashCtx.Done():
		t.Fatal("timed out waiting for trashed Note embedding request to enter in-flight state")
	}

	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath,
		trashSelection(trashNote.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")

	releaseTrash()

	eventuallyDrive(t, "drain_dirty finished after concurrent trash", func() bool {
		return countEmbeddingRows(t, f.TI,
			`SELECT COUNT(*) FROM jobs WHERE kind = ? AND status IN ('queued', 'running')`,
			embeddings.JobKindDrainDirty) == 0
	})
	if n := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'note' AND item_id = ?`,
		f.Alice.WorkspaceID, trashNote.ID); n != 0 {
		t.Fatalf("trashed Note got %d embedding_item_refs written back after in-flight job returned, want 0", n)
	}
	wantTrashHash := embeddings.ContentHash("ConcurrentTrash\n\nCONCURRENT-TRASH-MARKER must not survive trash during flight.")
	if n := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ? AND workspace_id = ? AND content_hash = ?`,
		active.ID, f.Alice.WorkspaceID, wantTrashHash); n != 0 {
		t.Fatalf("trashed Note left %d embedding_chunks behind after in-flight job returned, want 0", n)
	}
}

func TestNoteEmbeddingsExplicitCleanupTrashLeaveFolderUnregisterRebindAndSweepOrphans(t *testing.T) {
	t.Parallel()
	_, embedSrv := newFakeNoteEmbedServer(t, 4)

	f := newDriveFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
		"OUTPOST_AI_EMBEDDINGS_MODEL": "notes-cleanup-model",
	}))
	ctx := t.Context()
	active := waitNoteActiveIndex(t, f.TI)

	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	sub := driveCreateFolder(t, f, root.ID, "Project", nil)
	outside := driveCreateFolder(t, f, "", "Outside", nil)

	trashNote := createNoteHTTP(t, f, map[string]any{"name": "TrashMe.md", "content": "unique trash note content"}, nil)
	leaveNote := createNoteHTTP(t, f, map[string]any{"name": "LeaveMe.md", "content": "unique leave folder content"}, nil)
	childNote := createNoteHTTP(t, f, map[string]any{"parent_id": sub.ID, "name": "SubChild.md", "content": "unique subfolder child content"}, nil)
	disabledTrashNote := createNoteHTTP(t, f, map[string]any{"name": "DisabledTrash.md", "content": "unique disabled trash content"}, nil)
	disabledLeaveNote := createNoteHTTP(t, f, map[string]any{"name": "DisabledLeave.md", "content": "unique disabled leave content"}, nil)
	rebindNote := createNoteHTTP(t, f, map[string]any{"name": "RebindMe.md", "content": "unique rebind note content"}, nil)

	trashRef := waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, trashNote.ID, "")
	leaveRef := waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, leaveNote.ID, "")
	childRef := waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, childNote.ID, "")
	disabledTrashRef := waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, disabledTrashNote.ID, "")
	disabledLeaveRef := waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, disabledLeaveNote.ID, "")
	rebindRef := waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, rebindNote.ID, "")

	assertNotePurged := func(label, itemID, contentHash string) {
		t.Helper()
		if n := countEmbeddingRows(t, f.TI,
			`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'note' AND item_id = ?`,
			f.Alice.WorkspaceID, itemID); n != 0 {
			t.Fatalf("%s: embedding_item_refs = %d, want 0", label, n)
		}
		if n := countEmbeddingRows(t, f.TI,
			`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = 'note' AND item_id = ?`,
			f.Alice.WorkspaceID, itemID); n != 0 {
			t.Fatalf("%s: embedding_dirty_items = %d, want 0", label, n)
		}
		if n := countEmbeddingRows(t, f.TI,
			`SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ? AND workspace_id = ? AND content_hash = ?`,
			active.ID, f.Alice.WorkspaceID, contentHash); n != 0 {
			t.Fatalf("%s: unreferenced embedding_chunks = %d, want 0", label, n)
		}
	}

	// 1. Move Note to Trash -> immediate explicit purge (refs, dirty rows, chunks, vec0).
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath,
		trashSelection(trashNote.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	assertNotePurged("trash move", trashNote.ID, trashRef.ContentHash)

	// Restore from Trash re-embeds cleanly.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath+"/"+trashNote.ID+"/restore",
		nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, trashNote.ID, trashRef.ContentHash)

	// 2. Move individual Note and subfolder out of active Note Folder -> immediate explicit purge.
	driveTransfer(t, f, outside.ID, "move", []string{leaveNote.ID, sub.ID})
	assertNotePurged("leave note folder (file)", leaveNote.ID, leaveRef.ContentHash)
	assertNotePurged("leave note folder (subfolder child)", childNote.ID, childRef.ContentHash)

	// 3. Losing the active Notes folder externally purges all Note embeddings
	// in that Workspace without affecting another Workspace.
	bobNote := apiclient.Decode[drive.NoteDocument](t, func() []byte {
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath,
			map[string]any{"name": "BobFolderLost.md", "content": "bob note before folder loss"},
			f.BobCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, raw, http.StatusCreated, "")
		return raw
	}())
	bobRef := waitNoteEmbedded(t, f.TI, active.ID, f.Bob.WorkspaceID, bobNote.ID, "")
	bobStorage := f.TI.WorkspaceStoragePath(t, f.Bob.WorkspaceID)
	notesPath := filepath.Join(bobStorage, "Notes")
	occupierPath := filepath.Join(bobStorage, ".notes-occupier")
	if err := os.WriteFile(occupierPath, []byte("occupies Notes path"), 0o600); err != nil {
		t.Fatalf("write Notes occupier file: %v", err)
	}
	if err := os.Rename(notesPath, filepath.Join(bobStorage, "FormerNotes")); err != nil {
		t.Fatalf("rename Bob Notes folder: %v", err)
	}
	// A background scanner reacting to the rename can recreate an empty Notes/
	// directory before the occupier file replaces it; retry removing an empty
	// directory so the test deterministically leaves a regular file at Notes.
	var replaceErr error
	for range 8 {
		replaceErr = os.Rename(occupierPath, notesPath)
		if replaceErr == nil {
			break
		}
		_ = os.Remove(notesPath)
	}
	if replaceErr != nil {
		t.Fatalf("replace Bob Notes path with file: %v", replaceErr)
	}
	if err := f.TI.Instance.Drive().ScanExisting(ctx); err != nil {
		t.Fatalf("ScanExisting after Bob Notes folder loss: %v", err)
	}
	if n := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'note'`,
		f.Bob.WorkspaceID); n != 0 {
		t.Fatalf("Bob note embedding_item_refs after Notes folder loss = %d, want 0", n)
	}
	if n := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ? AND workspace_id = ? AND content_hash = ?`,
		active.ID, f.Bob.WorkspaceID, bobRef.ContentHash); n != 0 {
		t.Fatalf("Bob unreferenced embedding_chunks after Notes folder loss = %d, want 0", n)
	}
	if n := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'note' AND item_id = ?`,
		f.Alice.WorkspaceID, rebindNote.ID); n != 1 {
		t.Fatalf("Alice note embedding_item_refs affected by Bob folder loss = %d, want 1", n)
	}

	// 5. Explicit cleanup on Trash and leaving a Note Folder MUST ALSO run when
	// embeddings are disabled.
	if err := f.TI.Embeddings.Store().SetEnabled(ctx, false); err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath,
		trashSelection(disabledTrashNote.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	assertNotePurged("trash while disabled", disabledTrashNote.ID, disabledTrashRef.ContentHash)

	driveTransfer(t, f, outside.ID, "move", []string{disabledLeaveNote.ID})
	assertNotePurged("leave folder while disabled", disabledLeaveNote.ID, disabledLeaveRef.ContentHash)

	// 6. Storage Backend rebind clears Note (and Drive) embeddings via
	// DeleteWorkspaceSearchIndexTx even when embeddings are disabled, while
	// preserving Mail embeddings in the same Workspace.
	seedMailEmbeddingForRebind(t, f.TI, active.ID, f.Alice.WorkspaceID, "msg_rebind_keep", "mail_hash_keep")
	newRoot := t.TempDir()
	apiclient.WriteFixtureFile(t, filepath.Join(newRoot, "Notes", "AfterRebind.md"), []byte("# Rebound\n\nFresh tree note.\n"))
	resp, raw = apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, adminUserPath+"/"+f.Alice.ID+"/storage", newRoot)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")

	assertNotePurged("storage backend rebind", rebindNote.ID, rebindRef.ContentHash)
	if got := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'note'`,
		f.Alice.WorkspaceID); got != 0 {
		t.Fatalf("note embedding_item_refs after rebind = %d, want 0", got)
	}
	if got := countEmbeddingRows(t, f.TI,
		`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ? AND item_kind = 'mail' AND item_id = 'msg_rebind_keep'`,
		f.Alice.WorkspaceID); got != 1 {
		t.Fatalf("mail embedding_item_refs after Drive rebind = %d, want 1 (must be preserved)", got)
	}
	// Verify vec0 table only contains the preserved Mail chunk, no Note vectors left behind.
	if got := countEmbeddingRows(t, f.TI,
		fmt.Sprintf(`SELECT COUNT(*) FROM %s WHERE workspace_id = ?`, active.VecTableName),
		f.Alice.WorkspaceID); got != 1 {
		t.Fatalf("vec0 rows for Alice after rebind = %d, want 1 (mail only)", got)
	}
}

func TestNoteEmbeddingsSweepOrphansEligibleNotesAndMissingGrace(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dbStore := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})
	embStore := embeddings.NewStore(dbStore, nil)

	const wsID = "ws_sweep_notes"
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err := dbStore.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
			INSERT INTO users (id, email, username, storage_slug, created_at, updated_at)
			VALUES ('usr_sweep', 'sweep@example.com', 'sweep_user', 'sweep-slug', ?, ?)
		`, now, now); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `INSERT INTO workspaces (id, user_id, created_at) VALUES (?, 'usr_sweep', ?)`, wsID, now); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `
			INSERT INTO drive_items (id, workspace_id, rel_path, name, kind, size_bytes, modified_ns, classification)
			VALUES ('drv_notes_root', ?, 'Notes', 'Notes', 'folder', 0, 1000, 'visible')
		`, wsID); err != nil {
			return err
		}
		for _, n := range []struct {
			id, rel, name string
		}{
			{"itm_keep", "Notes/Keep.md", "Keep.md"},
			{"itm_grace", "Notes/Grace.md", "Grace.md"},
			{"itm_moved", "Notes/Moved.md", "Moved.md"},
		} {
			if _, err := q.DB().ExecContext(ctx, `
				INSERT INTO drive_items (id, workspace_id, rel_path, name, kind, size_bytes, modified_ns, classification)
				VALUES (?, ?, ?, ?, 'file', 64, 1000, 'visible')
			`, n.id, wsID, n.rel, n.name); err != nil {
				return err
			}
			if _, err := q.DB().ExecContext(ctx, `
				INSERT INTO note_metadata (workspace_id, item_id, content_version, title, headings, tags, aliases)
				VALUES (?, ?, 'v1', ?, '[]', '[]', '[]')
			`, wsID, n.id, n.name); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("seed sweep fixture: %v", err)
	}

	idx, _, err := embStore.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "sweep-test-model",
		Dimensions:      4,
		SimilarityFloor: embeddings.DefaultIndexSimilarityFloor,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}
	for _, n := range []struct {
		id, hash string
		vec      []float32
	}{
		{"itm_keep", "hash_keep", []float32{1, 0, 0, 0}},
		{"itm_grace", "hash_grace", []float32{0, 1, 0, 0}},
		{"itm_moved", "hash_moved", []float32{0, 0, 1, 0}},
	} {
		if err := embStore.UpsertItemChunks(ctx, idx.ID, wsID, embeddings.ItemKindNote, n.id, n.hash, []embeddings.ChunkInput{{
			ChunkIndex:  0,
			ChunkHash:   "chunk_" + n.id,
			ExcerptText: "excerpt " + n.id,
			Vector:      n.vec,
		}}); err != nil {
			t.Fatalf("UpsertItemChunks(%s): %v", n.id, err)
		}
		if _, err := embStore.MarkDirty(ctx, wsID, embeddings.ItemKindNote, n.id); err != nil {
			t.Fatalf("MarkDirty(%s): %v", n.id, err)
		}
	}

	// Put itm_grace inside the transient missing-item grace window (must be preserved)
	// and move itm_moved outside Notes/ while note_metadata still exists (must be swept).
	if _, err := dbStore.Writer().ExecContext(ctx, `
		UPDATE drive_items SET missing_since = 1000000 WHERE workspace_id = ? AND id = 'itm_grace'
	`, wsID); err != nil {
		t.Fatalf("set missing_since: %v", err)
	}
	if _, err := dbStore.Writer().ExecContext(ctx, `
		UPDATE drive_items SET rel_path = 'Archived/Moved.md' WHERE workspace_id = ? AND id = 'itm_moved'
	`, wsID); err != nil {
		t.Fatalf("relocate itm_moved: %v", err)
	}

	swept, err := embStore.SweepOrphans(ctx)
	if err != nil {
		t.Fatalf("SweepOrphans: %v", err)
	}
	if swept.DeletedItemRefs != 1 || swept.DeletedDirtyItems != 1 {
		t.Fatalf("SweepOrphans = %+v, want DeletedItemRefs=1 DeletedDirtyItems=1", swept)
	}

	count := func(query string, args ...any) int {
		t.Helper()
		var n int
		if err := dbStore.Reader().QueryRowContext(ctx, query, args...).Scan(&n); err != nil {
			t.Fatalf("count(%q): %v", query, err)
		}
		return n
	}
	// itm_keep and itm_grace survive; itm_moved is completely purged (ref, dirty, chunk, vec0).
	if got := count(`SELECT COUNT(*) FROM embedding_item_refs WHERE workspace_id = ?`, wsID); got != 2 {
		t.Fatalf("remaining item refs = %d, want 2 (itm_keep, itm_grace)", got)
	}
	if got := count(`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ?`, wsID); got != 2 {
		t.Fatalf("remaining dirty items = %d, want 2 (itm_keep, itm_grace)", got)
	}
	if got := count(`SELECT COUNT(*) FROM embedding_chunks WHERE index_id = ? AND workspace_id = ? AND content_hash = 'hash_moved'`, idx.ID, wsID); got != 0 {
		t.Fatalf("remaining chunks for itm_moved = %d, want 0", got)
	}
	if got := count(fmt.Sprintf(`SELECT COUNT(*) FROM %s WHERE workspace_id = ?`, idx.VecTableName), wsID); got != 2 {
		t.Fatalf("remaining vec0 rows = %d, want 2", got)
	}

	// Removing Notes from active_note_folders (renaming the Notes folder) causes
	// SweepOrphans to clean up remaining non-grace Notes too.
	if _, err := dbStore.Writer().ExecContext(ctx, `
		UPDATE drive_items SET rel_path = 'FormerNotes', name = 'FormerNotes' WHERE workspace_id = ? AND id = 'drv_notes_root'
	`, wsID); err != nil {
		t.Fatalf("deactivate Notes folder: %v", err)
	}
	swept2, err := embStore.SweepOrphans(ctx)
	if err != nil {
		t.Fatalf("SweepOrphans after folder deactivation: %v", err)
	}
	if swept2.DeletedItemRefs != 1 || swept2.DeletedDirtyItems != 1 {
		t.Fatalf("SweepOrphans after folder deactivation = %+v, want DeletedItemRefs=1 DeletedDirtyItems=1 (itm_keep swept, itm_grace preserved)", swept2)
	}
	if got := count(fmt.Sprintf(`SELECT COUNT(*) FROM %s WHERE workspace_id = ?`, idx.VecTableName), wsID); got != 1 {
		t.Fatalf("remaining vec0 rows after folder deactivation = %d, want 1 (itm_grace only)", got)
	}
}

func seedMailEmbeddingForRebind(t testing.TB, ti *testutil.TestInstance, indexID int64, wsID, msgID, contentHash string) {
	t.Helper()
	ctx := t.Context()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	err := ti.DB.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
			INSERT INTO mail_accounts (
				id, workspace_id, name, email, imap_host, imap_port, imap_security, imap_username, created_at, updated_at
			)
			VALUES ('mac_rebind', ?, 'Rebind Mail', 'rebind@example.com', 'imap.example.com', 993, 'tls', 'rebind', ?, ?)
		`, wsID, now, now); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `
			INSERT INTO mail_folders (
				id, workspace_id, mail_account_id, imap_name, display_name, created_at, updated_at
			)
			VALUES ('mfl_rebind', ?, 'mac_rebind', 'INBOX', 'INBOX', ?, ?)
		`, wsID, now, now); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
				subject, text_body, body_fetched, received_at, created_at, updated_at
			)
			VALUES (?, ?, 'mac_rebind', 'mfl_rebind', 1, 1, 'Preserved', 'Preserved mail excerpt', 1, ?, ?, ?)
		`, msgID, wsID, now, now, now)
		return err
	})
	if err != nil {
		t.Fatalf("seed mail message: %v", err)
	}
	mailHash, ok := embeddings.MailContentHash("Preserved", "Preserved mail excerpt", "")
	if !ok {
		t.Fatal("MailContentHash returned false")
	}
	_ = contentHash
	if err := ti.Embeddings.Store().UpsertItemChunks(ctx, indexID, wsID, embeddings.ItemKindMail, msgID, mailHash, []embeddings.ChunkInput{{
		ChunkIndex:  0,
		ChunkHash:   "mail_chunk_keep",
		ExcerptText: "Preserved mail excerpt",
		Vector:      []float32{1, 0, 0, 0},
	}}); err != nil {
		t.Fatalf("UpsertItemChunks(mail): %v", err)
	}
}

func TestNoteEmbeddingsStartupBackfillAndS3Scan(t *testing.T) {
	t.Parallel()

	// Part A: Create Notes while embeddings are disabled, then restart with
	// embeddings enabled and verify automatic startup backfill embeds them and
	// a subsequent backfill skips unchanged Notes with zero API calls.
	seed := newSingleUserDriveFixture(t)
	n1 := createNoteHTTP(t, seed, map[string]any{"name": "Alpha.md", "content": "# Alpha Heading\n\nAlpha backfill body."}, nil)
	n2 := createNoteHTTP(t, seed, map[string]any{"name": "Beta.md", "content": "# Beta Heading\n\nBeta backfill body."}, nil)
	n3 := createNoteHTTP(t, seed, map[string]any{"name": "Gamma.md", "content": "# Gamma Heading\n\nGamma backfill body."}, nil)

	if got := countEmbeddingRows(t, seed.TI, `SELECT COUNT(*) FROM embedding_dirty_items`); got != 0 {
		t.Fatalf("disabled seed instance wrote %d dirty rows, want 0", got)
	}
	dataDir := seed.TI.DataDir
	aliceWS := seed.Alice.WorkspaceID
	seed.TI.Server.Close()
	if err := seed.TI.Instance.Close(); err != nil {
		t.Fatalf("close seed instance: %v", err)
	}

	embedHandler, embedSrv := newFakeNoteEmbedServer(t, 4)
	backfillDone := make(chan struct{}, 2)
	ti := testutil.NewTestInstance(t,
		testutil.WithDataDir(dataDir),
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "notes-backfill-model",
		}),
		testutil.WithEmbeddingsBatchSize(2),
		testutil.WithJobRegistrar(func(m *jobs.Manager) error {
			m.SetOnAdminJobUpdated(func(j jobs.Job) {
				if j.Kind == embeddings.JobKindBackfill && j.Status == jobs.StatusSucceeded {
					select {
					case backfillDone <- struct{}{}:
					default:
					}
				}
			})
			return nil
		}),
	)

	ctx := t.Context()
	select {
	case <-backfillDone:
	case <-ctx.Done():
		t.Fatal("timed out waiting for startup Notes backfill to succeed")
	}

	active := waitNoteActiveIndex(t, ti)
	for _, id := range []string{n1.ID, n2.ID, n3.ID} {
		if _, ok, err := ti.Embeddings.Store().GetItemRef(ctx, active.ID, aliceWS, embeddings.ItemKindNote, id); err != nil || !ok {
			t.Fatalf("GetItemRef(%s) after backfill = (%v, %v), want embedded", id, ok, err)
		}
	}

	// Re-running backfill on unchanged Notes must make ZERO /v1/embeddings calls.
	embedHandler.resetInputs()
	if err := ti.Embeddings.EnqueueBackfill(ctx); err != nil {
		t.Fatalf("EnqueueBackfill: %v", err)
	}
	select {
	case <-backfillDone:
	case <-ctx.Done():
		t.Fatal("timed out waiting for second backfill to succeed")
	}
	if inputs := embedHandler.snapshotInputs(); len(inputs) != 0 {
		t.Fatalf("second backfill re-embedded %d unchanged inputs, want 0: %v", len(inputs), inputs)
	}

	// Part B: S3 scan discovers a remote Note, writes Note search, marks dirty,
	// and embeds it automatically.
	const bucket = "notes-embed-s3"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Notes/RemoteGuide.md", []byte("# Remote Heading\n\nStored in S3 object storage.\n"), time.Time{})

	s3EmbedHandler, s3EmbedSrv := newFakeNoteEmbedServer(t, 4)
	s3Fix := newSingleUserDriveFixture(t,
		testutil.WithS3HTTPClient(s3.Client()),
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   s3EmbedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "notes-s3-model",
		}),
	)
	s3Active := waitNoteActiveIndex(t, s3Fix.TI)
	attachWorkspaceS3(t, s3Fix.TI, s3Fix.AdminCookie, s3Fix.Alice.ID, s3, bucket, "ws")

	var remoteNoteID string
	eventuallyDrive(t, "S3 note indexed and embedded", func() bool {
		err := s3Fix.TI.DB.Reader().QueryRowContext(ctx,
			`SELECT id FROM drive_items WHERE workspace_id = ? AND rel_path = 'Notes/RemoteGuide.md'`,
			s3Fix.Alice.WorkspaceID).Scan(&remoteNoteID)
		if err != nil || remoteNoteID == "" {
			return false
		}
		_, ok, err := s3Fix.TI.Embeddings.Store().GetItemRef(ctx, s3Active.ID, s3Fix.Alice.WorkspaceID, embeddings.ItemKindNote, remoteNoteID)
		return err == nil && ok
	})
	wantS3Text := "RemoteGuide\n\nRemote Heading\n\nStored in S3 object storage."
	waitNoteEmbedded(t, s3Fix.TI, s3Active.ID, s3Fix.Alice.WorkspaceID, remoteNoteID, embeddings.ContentHash(wantS3Text))
	if !slices.Contains(s3EmbedHandler.snapshotInputs(), wantS3Text) {
		t.Fatalf("S3 embed inputs = %v, want %q", s3EmbedHandler.snapshotInputs(), wantS3Text)
	}
}

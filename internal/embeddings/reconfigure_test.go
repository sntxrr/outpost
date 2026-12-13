package embeddings_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/aihelper"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

type helperMeta struct {
	PID        int    `json:"pid"`
	ModelFile  string `json:"model_file"`
	Threads    string `json:"threads"`
	CtxSize    string `json:"ctx_size"`
	BatchSize  string `json:"batch_size"`
	UBatchSize string `json:"ubatch_size"`
	APIKeyFile string `json:"api_key_file"`
	Dim        int    `json:"dim"`
}

func fetchHelperMeta(t *testing.T, port int) helperMeta {
	t.Helper()
	resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/test-meta", port))
	if err != nil {
		t.Fatalf("GET /test-meta on port %d: %v", port, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /test-meta status = %d, want 200", resp.StatusCode)
	}
	var m helperMeta
	if err := json.NewDecoder(resp.Body).Decode(&m); err != nil {
		t.Fatalf("decode /test-meta: %v", err)
	}
	return m
}

func makeFakeLlamaBinary(t *testing.T) string {
	t.Helper()
	binDir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	fakeBin := filepath.Join(binDir, "llama-server")
	if err := os.Symlink(exe, fakeBin); err != nil {
		t.Fatal(err)
	}
	return fakeBin
}

type sseFrame struct {
	Event string
	Data  string
}

func openAdminSSE(t *testing.T, hub *adminstream.Hub) (<-chan sseFrame, func()) {
	t.Helper()
	admin := &authctx.Principal{
		UserID:      "usr_admin_test",
		WorkspaceID: "ws_admin_test",
		TokenID:     "ses_admin_test",
		IsAdmin:     true,
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := authctx.WithPrincipal(r.Context(), admin)
		hub.ServeHTTP(w, r.WithContext(ctx))
	}))
	reqCtx, cancelReq := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, srv.URL+"/api/v1/admin/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin SSE status = %d, want 200", resp.StatusCode)
	}

	frames := make(chan sseFrame, 128)
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer resp.Body.Close()
		br := bufio.NewReader(resp.Body)
		var cur sseFrame
		for {
			line, err := br.ReadString('\n')
			if err != nil {
				return
			}
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				if cur.Event != "" || cur.Data != "" {
					frames <- cur
					cur = sseFrame{}
				}
				continue
			}
			if strings.HasPrefix(line, ":") {
				continue
			}
			if v, ok := strings.CutPrefix(line, "event:"); ok {
				cur.Event = strings.TrimSpace(v)
			} else if v, ok := strings.CutPrefix(line, "data:"); ok {
				cur.Data = strings.TrimSpace(v)
			}
		}
	}()

	cleanup := func() {
		cancelReq()
		hub.Shutdown()
		<-done
		srv.Close()
	}
	t.Cleanup(cleanup)
	return frames, cleanup
}

func readAIStatusEvent(t *testing.T, frames <-chan sseFrame) (adminstream.AIStatusEvent, string) {
	t.Helper()
	ctx := t.Context()
	for {
		select {
		case f := <-frames:
			if f.Event != adminstream.EventAIStatus {
				continue
			}
			var ev adminstream.AIStatusEvent
			if err := json.Unmarshal([]byte(f.Data), &ev); err != nil {
				t.Fatalf("unmarshal ai.status %q: %v", f.Data, err)
			}
			return ev, f.Data
		case <-ctx.Done():
			t.Fatal("context cancelled waiting for ai.status SSE event")
		}
	}
}

func TestStoreClearAllVectorsAndStats(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	f.seedNote(t, "ws_1", "note_1", "Alpha")
	f.seedNote(t, "ws_1", "note_2", "Beta")

	// 1. Create active 768-dim index with 2 chunks and a building 384-dim index with 1 chunk.
	idx768, _, err := f.store.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "embeddinggemma-300M-Q8_0",
		Dimensions:      768,
		SimilarityFloor: embeddings.DefaultSimilarityFloor,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex(768): %v", err)
	}
	if err := f.store.UpsertItemChunks(ctx, idx768.ID, "ws_1", embeddings.ItemKindNote, "note_1", "hash_n1", []embeddings.ChunkInput{
		{ChunkIndex: 0, ChunkHash: "ch_1", ExcerptText: "alpha one", Vector: deterministicVector("alpha one", 768)},
		{ChunkIndex: 1, ChunkHash: "ch_2", ExcerptText: "alpha two", Vector: deterministicVector("alpha two", 768)},
	}); err != nil {
		t.Fatalf("UpsertItemChunks(768): %v", err)
	}
	if _, err := f.store.PromoteIndex(ctx, idx768.ID); err != nil {
		t.Fatalf("PromoteIndex(768): %v", err)
	}

	idx384, _, err := f.store.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "bge-small-en-v1.5-q8_0",
		Dimensions:      384,
		SimilarityFloor: embeddings.BGESmallSimilarityFloor,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex(384): %v", err)
	}
	if err := f.store.UpsertItemChunks(ctx, idx384.ID, "ws_1", embeddings.ItemKindNote, "note_2", "hash_n2", []embeddings.ChunkInput{
		{ChunkIndex: 0, ChunkHash: "ch_3", ExcerptText: "beta one", Vector: deterministicVector("beta one", 384)},
	}); err != nil {
		t.Fatalf("UpsertItemChunks(384): %v", err)
	}
	if _, err := f.store.MarkDirty(ctx, "ws_1", embeddings.ItemKindNote, "note_2"); err != nil {
		t.Fatalf("MarkDirty: %v", err)
	}

	stats, err := f.store.Stats(ctx)
	if err != nil {
		t.Fatalf("Stats: %v", err)
	}
	if stats.ActiveIndex == nil || stats.ActiveIndex.ID != idx768.ID || stats.ActiveIndex.Dimensions != 768 || stats.ActiveIndex.ChunkCount != 2 || stats.ActiveIndex.ItemCount != 1 {
		t.Fatalf("ActiveIndex stats = %+v, want id=%d dims=768 chunks=2 items=1", stats.ActiveIndex, idx768.ID)
	}
	wantBytes768 := int64(2 * 768 * 4)
	if stats.ActiveIndex.ApproxVectorBytes != wantBytes768 {
		t.Fatalf("ActiveIndex.ApproxVectorBytes = %d, want %d", stats.ActiveIndex.ApproxVectorBytes, wantBytes768)
	}
	if stats.BuildingIndex == nil || stats.BuildingIndex.ID != idx384.ID || stats.BuildingIndex.Dimensions != 384 || stats.BuildingIndex.ChunkCount != 1 || stats.BuildingIndex.ItemCount != 1 {
		t.Fatalf("BuildingIndex stats = %+v, want id=%d dims=384 chunks=1 items=1", stats.BuildingIndex, idx384.ID)
	}
	wantBytes384 := int64(1 * 384 * 4)
	if stats.TotalChunkCount != 3 || stats.TotalVectorBytes != wantBytes768+wantBytes384 || stats.PendingDirtyCount != 1 {
		t.Fatalf("Total stats = chunks:%d bytes:%d dirty:%d, want 3/%d/1",
			stats.TotalChunkCount, stats.TotalVectorBytes, stats.PendingDirtyCount, wantBytes768+wantBytes384)
	}

	// 2. ClearAllVectors removes every index, chunk, ref, dirty row, vec0 table, and cleanup trigger.
	cleared, err := f.store.ClearAllVectors(ctx)
	if err != nil {
		t.Fatalf("ClearAllVectors: %v", err)
	}
	if cleared.DroppedIndexes != 2 || cleared.DroppedTables != 2 || cleared.DeletedChunks != 3 || cleared.DeletedItemRefs != 2 || cleared.DeletedDirtyItems != 1 {
		t.Fatalf("ClearAllVectors result = %+v, want indexes=2 tables=2 chunks=3 refs=2 dirty=1", cleared)
	}

	// Verify zero vec0 tables (including sqlite-vec shadow tables) and triggers remain in sqlite_master.
	var remainingVecTables int
	if err := f.dbStore.Reader().QueryRowContext(ctx, `
		SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name LIKE 'embedding_vec_%'
	`).Scan(&remainingVecTables); err != nil {
		t.Fatalf("count remaining vec tables: %v", err)
	}
	if remainingVecTables != 0 {
		t.Fatalf("remaining embedding_vec_* tables = %d, want 0", remainingVecTables)
	}
	var remainingTriggers int
	if err := f.dbStore.Reader().QueryRowContext(ctx, `
		SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'embedding_chunks_after_delete_%'
	`).Scan(&remainingTriggers); err != nil {
		t.Fatalf("count remaining triggers: %v", err)
	}
	if remainingTriggers != 0 {
		t.Fatalf("remaining chunk cleanup triggers = %d, want 0", remainingTriggers)
	}

	// Verify VACUUM succeeds cleanly after ClearAllVectors.
	if _, err := f.dbStore.Writer().ExecContext(ctx, `VACUUM`); err != nil {
		t.Fatalf("VACUUM after ClearAllVectors: %v", err)
	}

	afterStats, err := f.store.Stats(ctx)
	if err != nil {
		t.Fatalf("Stats after clear: %v", err)
	}
	if afterStats.ActiveIndex != nil || afterStats.BuildingIndex != nil || afterStats.TotalChunkCount != 0 || afterStats.TotalVectorBytes != 0 || afterStats.PendingDirtyCount != 0 {
		t.Fatalf("Stats after clear = %+v, want all zero/nil", afterStats)
	}
	rs, err := f.store.GetRuntimeState(ctx)
	if err != nil || rs.ActiveModel != "" || rs.ActiveDimensions != 0 {
		t.Fatalf("RuntimeState after clear = (%+v, %v), want empty model/dims", rs, err)
	}
}

func TestServiceReconfigureLiveTransitions(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	f.seedNote(t, "ws_1", "note_1", "Alpha note")
	f.seedNote(t, "ws_1", "note_2", "Beta note")

	fakeBin := makeFakeLlamaBinary(t)
	modelsDir := t.TempDir()
	bgeFile := "bge-small-en-v1.5-q8_0.gguf"
	gemmaFile := "embeddinggemma-300M-Q8_0.gguf"
	if err := os.WriteFile(filepath.Join(modelsDir, bgeFile), []byte("dim=384"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, gemmaFile), []byte("dim=768"), 0o600); err != nil {
		t.Fatal(err)
	}

	noteProv := newFakeProvider(embeddings.ItemKindNote)
	noteProv.setItem("ws_1", "note_1", "Quarterly architecture review notes", true)
	noteProv.setItem("ws_1", "note_2", "PostgreSQL migration checklist", true)
	driveProv := newFakeProvider(embeddings.ItemKindDrive)
	driveProv.setItem("ws_1", "drv_1", "Invoice PDF extracted text", true)

	readyCh := make(chan aihelper.Event, 16)
	stoppedCh := make(chan aihelper.Event, 16)

	mgr, updates := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:        f.dbStore,
		Jobs:      mgr,
		Config:    config.AIEmbeddingsSettings{}, // Start Off.
		ModelsDir: modelsDir,
		Clock:     f.clk,
		Providers: []embeddings.Provider{noteProv, driveProv},
		NumCPU:    func() int { return 8 },
		ProbeAvailability: func() aihelper.Availability {
			return aihelper.Availability{
				LlamaServerFound: true,
				LlamaServerPath:  fakeBin,
				PrlimitRequired:  false,
				PrlimitFound:     false,
			}
		},
		CustomizeHelper: func(cfg *aihelper.Config) {
			cfg.BinaryPath = fakeBin
			cfg.GOOS = "darwin"
			cfg.DisableNice = true
			cfg.StartupPollInterval = 10 * time.Millisecond
			cfg.OnEvent = func(ev aihelper.Event) {
				switch ev.Kind {
				case aihelper.EventReady:
					readyCh <- ev
				case aihelper.EventStopped:
					stoppedCh <- ev
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewService(off): %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(ctx); err != nil {
		t.Fatal(err)
	}

	// Verify Off state and eligible item counts.
	st, err := svc.Status(ctx)
	if err != nil {
		t.Fatalf("Status(off): %v", err)
	}
	if st.State != embeddings.RuntimeStateOff || st.Enabled || st.Helper.HostCores != 8 || st.Helper.EffectiveThreads != 4 || !st.Helper.LlamaServerFound {
		t.Fatalf("unexpected Off status: %+v", st)
	}
	if st.EligibleItems.Notes != 2 || st.EligibleItems.Drive != 1 || st.EligibleItems.Mail != 0 || st.EligibleItems.Total != 3 {
		t.Fatalf("EligibleItems = %+v, want notes=2 drive=1 mail=0 total=3", st.EligibleItems)
	}

	// 1. Live transition Off -> Built-in (512-token BGE 384-dim, threads=2).
	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{
		ModelFile: bgeFile,
		Threads:   2,
	}, embeddings.ReconfigureOptions{}); err != nil {
		t.Fatalf("Reconfigure(Off->BuiltIn BGE): %v", err)
	}

	var evReady1 aihelper.Event
	select {
	case evReady1 = <-readyCh:
	case <-ctx.Done():
		t.Fatal("timed out waiting for BGE helper ready")
	}
	meta1 := fetchHelperMeta(t, evReady1.Port)
	if meta1.Threads != "2" || meta1.CtxSize != "512" || meta1.BatchSize != "512" || meta1.UBatchSize != "512" {
		t.Fatalf("BGE helper flags = %+v, want threads=2 ctx/batch/ubatch=512", meta1)
	}
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	active384, ok, err := svc.ActiveIndex(ctx)
	if err != nil || !ok || active384.Dimensions != 384 || active384.Model != "bge-small-en-v1.5-q8_0" {
		t.Fatalf("ActiveIndex after BGE backfill = (%+v, %v, %v), want 384-dim BGE", active384, ok, err)
	}
	rs, err := f.store.GetRuntimeState(ctx)
	if err != nil || !rs.Enabled {
		t.Fatalf("RuntimeState after enable = (%+v, %v), want enabled=true", rs, err)
	}
	st, err = svc.Status(ctx)
	if err != nil || st.State != embeddings.RuntimeStateRunning || st.Helper.EffectiveThreads != 2 || st.ActiveIndex == nil || st.ActiveIndex.Dimensions != 384 {
		t.Fatalf("Status(running BGE) = (%+v, %v)", st, err)
	}

	// 2. Live thread change in Built-in mode (threads=2 -> threads=1): restarts helper cleanly and removes old API key file.
	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{
		ModelFile: bgeFile,
		Threads:   1,
	}, embeddings.ReconfigureOptions{}); err != nil {
		t.Fatalf("Reconfigure(threads 2->1): %v", err)
	}
	select {
	case <-stoppedCh:
	case <-ctx.Done():
		t.Fatal("expected old helper EventStopped on threads change")
	}
	if _, statErr := os.Stat(meta1.APIKeyFile); !os.IsNotExist(statErr) {
		t.Fatalf("old helper API key file %s still exists after stop: err=%v", meta1.APIKeyFile, statErr)
	}
	var evReady2 aihelper.Event
	select {
	case evReady2 = <-readyCh:
	case <-ctx.Done():
		t.Fatal("timed out waiting for restarted helper ready")
	}
	meta2 := fetchHelperMeta(t, evReady2.Port)
	if meta2.PID == meta1.PID || meta2.Threads != "1" {
		t.Fatalf("restarted helper meta = %+v (prev pid=%d), want new pid with threads=1", meta2, meta1.PID)
	}

	// 3. Live Built-in 384 -> 768 model switch (BGE -> EmbeddingGemma): restarts with ctx=2048, backfills 768-dim, promotes, drops 384-dim.
	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{
		ModelFile: gemmaFile,
		Threads:   3,
	}, embeddings.ReconfigureOptions{}); err != nil {
		t.Fatalf("Reconfigure(BGE 384 -> Gemma 768): %v", err)
	}
	select {
	case <-stoppedCh:
	case <-ctx.Done():
		t.Fatal("expected BGE helper stop on model switch")
	}
	var evReady3 aihelper.Event
	select {
	case evReady3 = <-readyCh:
	case <-ctx.Done():
		t.Fatal("timed out waiting for Gemma helper ready")
	}
	meta3 := fetchHelperMeta(t, evReady3.Port)
	if meta3.Threads != "3" || meta3.CtxSize != "2048" || meta3.BatchSize != "2048" || meta3.UBatchSize != "2048" {
		t.Fatalf("Gemma helper flags = %+v, want threads=3 ctx/batch/ubatch=2048", meta3)
	}
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	active768, ok, err := svc.ActiveIndex(ctx)
	if err != nil || !ok || active768.Dimensions != 768 || active768.Model != "embeddinggemma-300M-Q8_0" {
		t.Fatalf("ActiveIndex after 384->768 switch = (%+v, %v, %v)", active768, ok, err)
	}
	indexes, err := f.store.ListIndexes(ctx)
	if err != nil || len(indexes) != 1 || indexes[0].ID != active768.ID {
		t.Fatalf("expected old 384-dim retiring index to be dropped, got %+v (err=%v)", indexes, err)
	}

	// 4. Live transition Built-in (768) -> External (384): stops helper cleanly, swaps client, switches 768 -> 384.
	extSrv := newFakeEmbedServer(t, 384)
	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{
		URL:   extSrv.srv.URL,
		Model: "all-minilm-l6-v2",
	}, embeddings.ReconfigureOptions{}); err != nil {
		t.Fatalf("Reconfigure(BuiltIn -> External): %v", err)
	}
	select {
	case <-stoppedCh:
	case <-ctx.Done():
		t.Fatal("expected built-in helper stop when transitioning to external")
	}
	if _, statErr := os.Stat(meta3.APIKeyFile); !os.IsNotExist(statErr) {
		t.Fatalf("Gemma helper API key file %s still exists after transition to external: err=%v", meta3.APIKeyFile, statErr)
	}
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	activeExt, ok, err := svc.ActiveIndex(ctx)
	if err != nil || !ok || activeExt.Dimensions != 384 || activeExt.Model != "all-minilm-l6-v2" {
		t.Fatalf("ActiveIndex after External 768->384 switch = (%+v, %v, %v)", activeExt, ok, err)
	}
	if emb, ok := svc.EmbedQuery(ctx, "architecture review"); !ok || len(emb.Vector) != 384 || emb.IndexID != activeExt.ID {
		t.Fatalf("EmbedQuery after External switch = (%+v, %v), want 384-dim", emb, ok)
	}
	st, err = svc.Status(ctx)
	if err != nil || st.State != embeddings.RuntimeStateExternal || st.Mode != config.AIEmbeddingsExternal {
		t.Fatalf("Status(external) = (%+v, %v)", st, err)
	}

	// 5. Live transition External -> Off (ClearVectors: false): sets enabled=0, preserves vectors, writes zero dirty rows.
	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{}, embeddings.ReconfigureOptions{ClearVectors: false}); err != nil {
		t.Fatalf("Reconfigure(Off keep vectors): %v", err)
	}
	rs, err = f.store.GetRuntimeState(ctx)
	if err != nil || rs.Enabled {
		t.Fatalf("RuntimeState after disable = (%+v, %v), want enabled=false", rs, err)
	}
	if _, marked, err := f.store.MarkDirtyIfEnabled(ctx, "ws_1", embeddings.ItemKindNote, "note_1"); err != nil || marked {
		t.Fatalf("MarkDirtyIfEnabled while disabled = (%v, %v), want (false, nil)", marked, err)
	}
	statsPreserved, err := f.store.Stats(ctx)
	if err != nil || statsPreserved.TotalChunkCount == 0 {
		t.Fatalf("expected vectors preserved when ClearVectors=false, got %+v (err=%v)", statsPreserved, err)
	}

	// 6. Disable with ClearVectors: true purges all indexes, chunks, refs, dirty items, and vec0 tables.
	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{}, embeddings.ReconfigureOptions{ClearVectors: true}); err != nil {
		t.Fatalf("Reconfigure(Off ClearVectors=true): %v", err)
	}
	statsCleared, err := f.store.Stats(ctx)
	if err != nil || statsCleared.ActiveIndex != nil || statsCleared.TotalChunkCount != 0 || statsCleared.TotalVectorBytes != 0 {
		t.Fatalf("expected all vectors purged after ClearVectors=true, got %+v (err=%v)", statsCleared, err)
	}
}

func TestServiceReconfigureStaleGenerationAndConcurrentSafety(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	for i := 1; i <= 4; i++ {
		f.seedNote(t, "ws_1", fmt.Sprintf("note_%d", i), fmt.Sprintf("Note %d", i))
	}

	prov := newFakeProvider(embeddings.ItemKindNote)
	for i := 1; i <= 4; i++ {
		prov.setItem("ws_1", fmt.Sprintf("note_%d", i), fmt.Sprintf("Document content %d for stale generation test", i), true)
	}

	// Server A blocks on the first document embedding request until its request context cancels.
	inFlightEntered := make(chan struct{}, 1)
	inFlightAborted := make(chan struct{}, 1)
	var reqCountA atomic.Int32
	srvA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Model string   `json:"model"`
			Input []string `json:"input"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		n := reqCountA.Add(1)
		if n == 1 {
			// Allow initial Probe (1-input) to return dim=4 so the building index is created.
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{{"index": 0, "embedding": deterministicVector("probe", 4)}},
			})
			return
		}
		select {
		case inFlightEntered <- struct{}{}:
		default:
		}
		<-r.Context().Done()
		select {
		case inFlightAborted <- struct{}{}:
		default:
		}
		http.Error(w, "cancelled", http.StatusRequestTimeout)
	}))
	t.Cleanup(srvA.Close)

	srvB := newFakeEmbedServer(t, 6)

	mgr, updates := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:        f.dbStore,
		Jobs:      mgr,
		Config:    config.AIEmbeddingsSettings{URL: srvA.URL, Model: "model-stale-a"},
		Clock:     f.clk,
		BatchSize: 2,
		Providers: []embeddings.Provider{prov},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(ctx); err != nil {
		t.Fatal(err)
	}

	// Wait until backfill worker is blocked inside srvA's EmbedDocuments call.
	select {
	case <-inFlightEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for in-flight backfill request on srvA")
	}

	// Hammer Service getters concurrently under -race while Reconfigure swaps A -> B.
	stopReaders := make(chan struct{})
	var readerWG sync.WaitGroup
	for range 4 {
		readerWG.Add(1)
		go func() {
			defer readerWG.Done()
			for {
				select {
				case <-stopReaders:
					return
				default:
					_ = svc.Mode()
					_ = svc.Enabled()
					_ = svc.IsOperational()
					_ = svc.Model()
					_ = svc.Profile()
					_ = svc.HelperStatus()
					_, _, _ = svc.ActiveIndex(ctx)
					_, _ = svc.EmbedQuery(ctx, "concurrent query")
				}
			}
		}()
	}

	genBefore := svc.Generation()
	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{
		URL:   srvB.srv.URL,
		Model: "model-fresh-b",
	}, embeddings.ReconfigureOptions{}); err != nil {
		close(stopReaders)
		readerWG.Wait()
		t.Fatalf("Reconfigure(A->B): %v", err)
	}

	// Confirm the in-flight HTTP call to srvA was cancelled promptly and generation incremented.
	select {
	case <-inFlightAborted:
	case <-ctx.Done():
		close(stopReaders)
		readerWG.Wait()
		t.Fatal("expected in-flight srvA request to be aborted on Reconfigure")
	}
	if svc.Generation() <= genBefore {
		t.Fatalf("generation did not advance: before=%d after=%d", genBefore, svc.Generation())
	}

	// Wait for the old backfill job to be cancelled and the new model-fresh-b backfill to succeed.
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusCancelled)
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	close(stopReaders)
	readerWG.Wait()

	// Verify model-stale-a wrote ZERO chunks and model-fresh-b promoted with dim=6.
	stats, err := f.store.Stats(ctx)
	if err != nil {
		t.Fatalf("Stats: %v", err)
	}
	if stats.ActiveIndex == nil || stats.ActiveIndex.Model != "model-fresh-b" || stats.ActiveIndex.Dimensions != 6 || stats.ActiveIndex.ItemCount != 4 {
		t.Fatalf("ActiveIndex after switch = %+v, want model-fresh-b dim=6 items=4", stats.ActiveIndex)
	}
	for _, idx := range stats.Indexes {
		if idx.Model == "model-stale-a" && idx.ChunkCount > 0 {
			t.Fatalf("superseded model-stale-a index wrote %d chunks, want 0", idx.ChunkCount)
		}
	}

	// Now verify an in-flight drain_dirty worker (specifically JobKindDrainDirty,
	// not backfill) also aborts cleanly when disabling with ClearVectors: true.
	dirtyEntered := make(chan struct{}, 1)
	dirtyAborted := make(chan struct{}, 1)
	srvSlowDirty := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Model string   `json:"model"`
			Input []string `json:"input"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		isDirtyCanary := false
		for _, in := range req.Input {
			if strings.Contains(in, "DIRTY-IN-FLIGHT-CANARY") {
				isDirtyCanary = true
				break
			}
		}
		if !isDirtyCanary {
			data := make([]map[string]any, len(req.Input))
			for i, txt := range req.Input {
				data[i] = map[string]any{"index": i, "embedding": deterministicVector(txt, 6)}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"data": data})
			return
		}
		select {
		case dirtyEntered <- struct{}{}:
		default:
		}
		<-r.Context().Done()
		select {
		case dirtyAborted <- struct{}{}:
		default:
		}
		http.Error(w, "cancelled", http.StatusRequestTimeout)
	}))
	t.Cleanup(srvSlowDirty.Close)

	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{
		URL:   srvSlowDirty.URL,
		Model: "model-fresh-b",
	}, embeddings.ReconfigureOptions{}); err != nil {
		t.Fatalf("Reconfigure(slow dirty server): %v", err)
	}
	// Let the URL-switch backfill finish cleanly first so ONLY drain_dirty runs next.
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	// Edit note_1 with a canary string and wake drain_dirty so it blocks in srvSlowDirty.
	prov.setItem("ws_1", "note_1", "DIRTY-IN-FLIGHT-CANARY edited content", true)
	if _, err := f.store.MarkDirty(ctx, "ws_1", embeddings.ItemKindNote, "note_1"); err != nil {
		t.Fatalf("MarkDirty: %v", err)
	}
	if err := svc.WakeDirtyWorker(ctx); err != nil {
		t.Fatalf("WakeDirtyWorker: %v", err)
	}
	select {
	case <-dirtyEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for drain_dirty worker to enter srvSlowDirty")
	}

	// Confirm the active running job is specifically embeddings.drain_dirty.
	var runningKind string
	if err := f.dbStore.Reader().QueryRowContext(ctx, `
		SELECT kind FROM jobs WHERE status = 'running' AND kind IN (?, ?) LIMIT 1
	`, embeddings.JobKindDrainDirty, embeddings.JobKindBackfill).Scan(&runningKind); err != nil {
		t.Fatalf("query running embedding job kind: %v", err)
	}
	if runningKind != embeddings.JobKindDrainDirty {
		t.Fatalf("running job kind = %q, want %q", runningKind, embeddings.JobKindDrainDirty)
	}

	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{}, embeddings.ReconfigureOptions{ClearVectors: true}); err != nil {
		t.Fatalf("Reconfigure(Off+ClearVectors while drain_dirty in flight): %v", err)
	}
	select {
	case <-dirtyAborted:
	case <-ctx.Done():
		t.Fatal("expected in-flight drain_dirty HTTP call to abort on disable")
	}
	waitJobStatus(t, updates, embeddings.JobKindDrainDirty, jobs.StatusCancelled)

	finalStats, err := f.store.Stats(ctx)
	if err != nil {
		t.Fatalf("Stats after disable+clear: %v", err)
	}
	if finalStats.ActiveIndex != nil || finalStats.BuildingIndex != nil || finalStats.TotalChunkCount != 0 || finalStats.PendingDirtyCount != 0 {
		t.Fatalf("expected completely purged store after ClearVectors=true, got %+v", finalStats)
	}
}

func TestServiceReconfigureCancelledCallerContextStopsOldHelper(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	f.seedNote(t, "ws_1", "note_1", "Alpha")

	fakeBin := makeFakeLlamaBinary(t)
	modelsDir := t.TempDir()
	bgeFile := "bge-small-en-v1.5-q8_0.gguf"
	if err := os.WriteFile(filepath.Join(modelsDir, bgeFile), []byte("dim=384"), 0o600); err != nil {
		t.Fatal(err)
	}

	prov := newFakeProvider(embeddings.ItemKindNote)
	prov.setItem("ws_1", "note_1", "Initial built-in note", true)

	readyCh := make(chan aihelper.Event, 4)
	stoppedCh := make(chan aihelper.Event, 4)

	mgr, updates := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:        f.dbStore,
		Jobs:      mgr,
		Config:    config.AIEmbeddingsSettings{ModelFile: bgeFile, Threads: 2},
		ModelsDir: modelsDir,
		Clock:     f.clk,
		Providers: []embeddings.Provider{prov},
		CustomizeHelper: func(cfg *aihelper.Config) {
			cfg.BinaryPath = fakeBin
			cfg.GOOS = "darwin"
			cfg.DisableNice = true
			cfg.StartupPollInterval = 10 * time.Millisecond
			cfg.OnEvent = func(ev aihelper.Event) {
				switch ev.Kind {
				case aihelper.EventReady:
					readyCh <- ev
				case aihelper.EventStopped:
					stoppedCh <- ev
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(ctx); err != nil {
		t.Fatal(err)
	}

	var evReady aihelper.Event
	select {
	case evReady = <-readyCh:
	case <-ctx.Done():
		t.Fatal("timed out waiting for built-in helper ready")
	}
	meta := fetchHelperMeta(t, evReady.Port)
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	// Block a drain_dirty job inside FetchText until genCancelCh closes, and
	// cancel the caller's Reconfigure context right when Reconfigure enters Step 3.
	reconfCtx, cancelReconf := context.WithCancel(ctx)
	fetchEntered := make(chan struct{}, 1)
	prov.mu.Lock()
	prov.onFetch = func(_, _ string) {
		select {
		case fetchEntered <- struct{}{}:
		default:
		}
		// Cancel caller's Reconfigure context right as the worker observes cancellation
		// (after Step 2 has committed) so Step 3/4/5 execute with a cancelled caller ctx.
		cancelReconf()
	}
	prov.mu.Unlock()

	prov.setItem("ws_1", "note_1", "Updated built-in note", true)
	if _, err := f.store.MarkDirty(ctx, "ws_1", embeddings.ItemKindNote, "note_1"); err != nil {
		t.Fatalf("MarkDirty: %v", err)
	}
	if err := svc.WakeDirtyWorker(ctx); err != nil {
		t.Fatalf("WakeDirtyWorker: %v", err)
	}
	select {
	case <-fetchEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for dirty fetch")
	}

	// Reconfigure with a fresh context that gets cancelled right before WaitDone finishes:
	// first ensure an already-cancelled ctx fails cleanly before mutating live state.
	if err := svc.Reconfigure(reconfCtx, config.AIEmbeddingsSettings{}, embeddings.ReconfigureOptions{}); err == nil {
		t.Fatal("Reconfigure with already-cancelled ctx = nil, want context.Canceled")
	}
	if svc.Mode() != config.AIEmbeddingsBuiltIn || !svc.Enabled() {
		t.Fatalf("already-cancelled Reconfigure mutated live mode=%s enabled=%v", svc.Mode(), svc.Enabled())
	}

	// Now cancel caller ctx mid-flight DURING Reconfigure (triggered via a blocking provider fetch).
	prov.mu.Lock()
	prov.onFetch = nil
	prov.mu.Unlock()
	waitJobStatus(t, updates, embeddings.JobKindDrainDirty, jobs.StatusSucceeded)

	midCtx, cancelMid := context.WithCancel(ctx)
	defer cancelMid()
	inFlightFetch := make(chan struct{}, 1)
	releaseFetch := make(chan struct{})
	prov.mu.Lock()
	prov.onFetch = func(_, _ string) {
		select {
		case inFlightFetch <- struct{}{}:
		default:
		}
		<-releaseFetch
	}
	prov.mu.Unlock()

	prov.setItem("ws_1", "note_1", "Mid-cancel test note", true)
	if _, err := f.store.MarkDirty(ctx, "ws_1", embeddings.ItemKindNote, "note_1"); err != nil {
		t.Fatalf("MarkDirty(2): %v", err)
	}
	if err := svc.WakeDirtyWorker(ctx); err != nil {
		t.Fatalf("WakeDirtyWorker(2): %v", err)
	}
	select {
	case <-inFlightFetch:
	case <-ctx.Done():
		t.Fatal("timed out waiting for second dirty fetch")
	}

	reconfDone := make(chan error, 1)
	go func() {
		reconfDone <- svc.Reconfigure(midCtx, config.AIEmbeddingsSettings{}, embeddings.ReconfigureOptions{})
	}()

	// Wait until Reconfigure commits Step 2 (generation advances), then cancel midCtx
	// while the worker is still blocked in FetchText, then release FetchText.
	for svc.Generation() == 1 {
		select {
		case <-ctx.Done():
			t.Fatal("timed out waiting for Reconfigure to advance generation")
		default:
			runtime.Gosched()
		}
	}
	cancelMid()
	close(releaseFetch)

	if err := <-reconfDone; err != nil {
		t.Fatalf("Reconfigure after Step 2 commit with cancelled caller ctx returned error: %v", err)
	}

	// Old helper MUST have exited cleanly and removed its API key file (no orphan process).
	select {
	case <-stoppedCh:
	case <-ctx.Done():
		t.Fatal("old built-in helper did not stop after mid-Reconfigure caller cancellation")
	}
	if _, statErr := os.Stat(meta.APIKeyFile); !os.IsNotExist(statErr) {
		t.Fatalf("old helper API key file %s still exists after stop: %v", meta.APIKeyFile, statErr)
	}
	rs, err := f.store.GetRuntimeState(ctx)
	if err != nil || rs.Enabled {
		t.Fatalf("RuntimeState after disabled Reconfigure = (%+v, %v), want enabled=false", rs, err)
	}
}

func TestServiceReEnableAfterPartialBackfillRescansEditedItems(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	for i := 1; i <= 4; i++ {
		f.seedNote(t, "ws_1", fmt.Sprintf("note_%d", i), fmt.Sprintf("Note %d", i))
	}

	prov := newFakeProvider(embeddings.ItemKindNote)
	for i := 1; i <= 4; i++ {
		prov.setItem("ws_1", fmt.Sprintf("note_%d", i), fmt.Sprintf("Original content %d", i), true)
	}

	extSrv := newFakeEmbedServer(t, 4)

	// Pause after batch 1 (2/4 items) so we can disable embeddings mid-backfill.
	batch1Done := make(chan struct{}, 1)
	releaseBatch1 := make(chan struct{})
	var batchCount atomic.Int32

	mgr, updates := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:        f.dbStore,
		Jobs:      mgr,
		Config:    config.AIEmbeddingsSettings{URL: extSrv.srv.URL, Model: "rescan-model"},
		Clock:     f.clk,
		BatchSize: 2,
		Providers: []embeddings.Provider{prov},
		OnBackfillBatch: func(cp embeddings.BackfillCheckpoint) {
			if batchCount.Add(1) == 1 {
				batch1Done <- struct{}{}
				<-releaseBatch1
			}
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(ctx); err != nil {
		t.Fatal(err)
	}

	// Wait for batch 1 (note_1, note_2) to persist its non-Done checkpoint, then disable without ClearVectors.
	select {
	case <-batch1Done:
	case <-ctx.Done():
		t.Fatal("timed out waiting for batch 1")
	}

	disableDone := make(chan error, 1)
	go func() {
		disableDone <- svc.Reconfigure(ctx, config.AIEmbeddingsSettings{}, embeddings.ReconfigureOptions{ClearVectors: false})
	}()
	close(releaseBatch1)
	if err := <-disableDone; err != nil {
		t.Fatalf("Reconfigure(Off): %v", err)
	}
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusCancelled)

	// While disabled (enabled=0), edit note_1 (which was BEFORE the pre-disable cursor!).
	editedText := "Edited note_1 while semantic search was disabled"
	prov.setItem("ws_1", "note_1", editedText, true)

	// Re-enable with the same model: backfill MUST scan from the beginning (not skip note_1!).
	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{
		URL:   extSrv.srv.URL,
		Model: "rescan-model",
	}, embeddings.ReconfigureOptions{}); err != nil {
		t.Fatalf("Reconfigure(Re-enable): %v", err)
	}
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	active, ok, err := svc.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("ActiveIndex after re-enable = (%+v, %v, %v)", active, ok, err)
	}
	ref1, exists, err := f.store.GetItemRef(ctx, active.ID, "ws_1", embeddings.ItemKindNote, "note_1")
	if err != nil || !exists {
		t.Fatalf("GetItemRef(note_1) = (%+v, %v, %v)", ref1, exists, err)
	}
	wantHash := embeddings.ContentHashForProfile(svc.Profile(), editedText)
	if ref1.ContentHash != wantHash {
		t.Fatalf("note_1 content_hash after re-enable = %q, want %q (stale pre-disable checkpoint skipped edited item)", ref1.ContentHash, wantHash)
	}
}

func TestServiceMissingModelFileGracefulDegradation(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	f.seedNote(t, "ws_1", "note_1", "Note")

	fakeBin := makeFakeLlamaBinary(t)
	modelsDir := t.TempDir()
	missingName := "bge-small-en-v1.5-q8_0.gguf"
	missingPath := filepath.Join(modelsDir, missingName)

	prov := newFakeProvider(embeddings.ItemKindNote)
	prov.setItem("ws_1", "note_1", "Missing model test note", true)

	readyCh := make(chan struct{}, 4)
	mgr, updates := newTestJobsManager(t, f, 0)

	// 1. Startup with a DB-saved model_file missing on disk degrades gracefully to FTS5-only.
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:        f.dbStore,
		Jobs:      mgr,
		Config:    config.AIEmbeddingsSettings{ModelFile: missingName},
		ModelsDir: modelsDir,
		Clock:     f.clk,
		Providers: []embeddings.Provider{prov},
		ProbeAvailability: func() aihelper.Availability {
			return aihelper.Availability{LlamaServerFound: true, LlamaServerPath: fakeBin}
		},
		CustomizeHelper: func(cfg *aihelper.Config) {
			cfg.BinaryPath = fakeBin
			cfg.GOOS = "darwin"
			cfg.DisableNice = true
			cfg.StartupPollInterval = 10 * time.Millisecond
			cfg.OnEvent = func(ev aihelper.Event) {
				if ev.Kind == aihelper.EventReady {
					select {
					case readyCh <- struct{}{}:
					default:
					}
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewService(missing model): %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(ctx); err != nil {
		t.Fatalf("Start with missing model must degrade gracefully, got error: %v", err)
	}

	if svc.IsOperational() {
		t.Fatal("IsOperational() = true when model file is missing, want false")
	}
	st, err := svc.Status(ctx)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if st.State != embeddings.RuntimeStateError || st.ErrorCode != "missing_model" || st.Error == "" {
		t.Fatalf("Status(missing model at start) = %+v, want state=error code=missing_model", st)
	}
	if strings.Contains(st.Error, modelsDir) {
		t.Fatalf("status error must not leak host filesystem path: %q", st.Error)
	}
	rs, err := f.store.GetRuntimeState(ctx)
	if err != nil || rs.Enabled {
		t.Fatalf("RuntimeState while degraded = (%+v, %v), want enabled=false", rs, err)
	}
	if _, ok := svc.EmbedQuery(ctx, "search query"); ok {
		t.Fatal("EmbedQuery must return false while degraded")
	}

	// 2. Live Reconfigure to another missing model also degrades gracefully without error.
	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{
		ModelFile: "all-MiniLM-L6-v2-Q8_0.gguf",
	}, embeddings.ReconfigureOptions{}); err != nil {
		t.Fatalf("Reconfigure(missing model) returned error: %v", err)
	}
	st, err = svc.Status(ctx)
	if err != nil || st.State != embeddings.RuntimeStateError || st.ErrorCode != "missing_model" {
		t.Fatalf("Status(missing model after reconfigure) = (%+v, %v)", st, err)
	}

	// 3. Once the model file is restored on disk, live Reconfigure recovers cleanly!
	if err := os.WriteFile(missingPath, []byte("dim=384"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{
		ModelFile: missingName,
	}, embeddings.ReconfigureOptions{}); err != nil {
		t.Fatalf("Reconfigure(restored model): %v", err)
	}
	select {
	case <-readyCh:
	case <-ctx.Done():
		t.Fatal("timed out waiting for recovered built-in helper")
	}
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	st, err = svc.Status(ctx)
	if err != nil || st.State != embeddings.RuntimeStateRunning || st.Error != "" || !st.Operational {
		t.Fatalf("Status after recovery = (%+v, %v), want running/operational", st, err)
	}

	// 4. Missing llama-server binary reports state=missing_binary and degrades cleanly.
	svcNoBin, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:        f.dbStore,
		Config:    config.AIEmbeddingsSettings{ModelFile: missingName},
		ModelsDir: modelsDir,
		Clock:     f.clk,
		ProbeAvailability: func() aihelper.Availability {
			return aihelper.Availability{LlamaServerFound: false}
		},
		CustomizeHelper: func(cfg *aihelper.Config) {
			cfg.BinaryPath = filepath.Join(modelsDir, "nonexistent-llama-server")
			cfg.GOOS = "darwin"
		},
	})
	if err != nil {
		t.Fatalf("NewService(missing binary): %v", err)
	}
	t.Cleanup(func() { _ = svcNoBin.Close(context.Background()) })
	if err := svcNoBin.Start(ctx); err != nil {
		t.Fatalf("Start(missing binary) must not fail boot: %v", err)
	}
	stNoBin, err := svcNoBin.Status(ctx)
	if err != nil || stNoBin.State != embeddings.RuntimeStateMissingBinary || stNoBin.ErrorCode != "missing_binary" || stNoBin.Helper.LlamaServerFound {
		t.Fatalf("Status(missing binary) = (%+v, %v), want state=missing_binary", stNoBin, err)
	}
}

func TestServiceAIStatusAdminSSEAndThrottling(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)
	fc := clock.NewFake(time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC))
	f.clk = fc

	wsSecret := "ws_secret_tenant_99"
	itemSecret := "note_secret_id_42"
	bodyCanary := "TOP-SECRET-WORKSPACE-CANARY-TEXT"
	f.seedWorkspace(t, wsSecret)
	for i := 1; i <= 6; i++ {
		id := fmt.Sprintf("%s_%d", itemSecret, i)
		f.seedNote(t, wsSecret, id, "Secret Title "+id)
	}

	prov := newFakeProvider(embeddings.ItemKindNote)
	for i := 1; i <= 6; i++ {
		id := fmt.Sprintf("%s_%d", itemSecret, i)
		prov.setItem(wsSecret, id, fmt.Sprintf("%s batch item %d", bodyCanary, i), true)
	}

	hub := adminstream.NewHub(adminstream.HubOptions{
		Clock:        fc,
		PingInterval: time.Hour,
	})
	frames, _ := openAdminSSE(t, hub)

	extSrv := newFakeEmbedServer(t, 4)

	// Synchronize batch progression via OnBackfillBatch + FakeClock so throttling is 100% deterministic.
	var batchSeen atomic.Int32
	batchGate := make(chan struct{})
	batchDone := make(chan int32, 8)

	mgr, updates := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:                       f.dbStore,
		Jobs:                     mgr,
		Config:                   config.AIEmbeddingsSettings{}, // Start Off.
		AdminStream:              hub,
		Clock:                    fc,
		BatchSize:                2, // 6 items -> 3 slices (batches 1, 2 intermediate; batch 3 completes).
		AIStatusThrottleInterval: 1 * time.Second,
		Providers:                []embeddings.Provider{prov},
		OnBackfillBatch: func(cp embeddings.BackfillCheckpoint) {
			n := batchSeen.Add(1)
			batchDone <- n
			if n < 3 {
				<-batchGate
			}
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(ctx); err != nil {
		t.Fatal(err)
	}

	// 1. Live Reconfigure Off -> External emits immediate "reconfigure" ai.status event.
	if err := svc.Reconfigure(ctx, config.AIEmbeddingsSettings{
		URL:   extSrv.srv.URL,
		Model: "nomic-embed-text",
	}, embeddings.ReconfigureOptions{}); err != nil {
		t.Fatalf("Reconfigure(Off->External): %v", err)
	}

	evReconf, rawReconf := readAIStatusEvent(t, frames)
	if evReconf.Reason != "reconfigure" || evReconf.Mode != "external" || evReconf.State != "external" || evReconf.Model != "nomic-embed-text" {
		t.Fatalf("unexpected reconfigure ai.status event: %+v", evReconf)
	}
	assertNoPrivacyLeak(t, rawReconf, wsSecret, itemSecret, bodyCanary)

	// 2. Batch 1 completes at t=0 (same timestamp as reconfigure -> throttled!).
	if n := <-batchDone; n != 1 {
		t.Fatalf("expected batch 1, got %d", n)
	}
	// Advance clock by only 200ms (still < 1s throttle window), then let batch 1 defer and batch 2 run.
	fc.Advance(200 * time.Millisecond)
	batchGate <- struct{}{}
	// Advance clock past the 1s throttle window BEFORE batch 2 finishes so batch 2 emits a running backfill event.
	if n := <-batchDone; n != 2 {
		t.Fatalf("expected batch 2, got %d", n)
	}
	fc.Advance(1 * time.Second)
	batchGate <- struct{}{}

	// Wait for batch 3 to complete and backfill job to succeed.
	if n := <-batchDone; n != 3 {
		t.Fatalf("expected batch 3, got %d", n)
	}
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	// Read the running progress event (from batch 2, after clock advanced >= 1s) and final completed event (unthrottled!).
	evRun, rawRun := readAIStatusEvent(t, frames)
	if evRun.Reason != "backfill" || evRun.Backfill == nil || evRun.Backfill.Status != "running" || evRun.Backfill.Processed != 4 || evRun.Backfill.TotalEligible != 6 {
		t.Fatalf("expected throttled running backfill event for batch 2 (processed=4/6), got %+v", evRun)
	}
	assertNoPrivacyLeak(t, rawRun, wsSecret, itemSecret, bodyCanary)

	evDone, rawDone := readAIStatusEvent(t, frames)
	if evDone.Reason != "backfill" || evDone.Backfill == nil || evDone.Backfill.Status != "completed" || evDone.Backfill.Processed != 6 || evDone.ActiveIndex == nil || evDone.ActiveIndex.Model != "nomic-embed-text" {
		t.Fatalf("expected completed backfill ai.status event with active index, got %+v", evDone)
	}
	assertNoPrivacyLeak(t, rawDone, wsSecret, itemSecret, bodyCanary)

	// 3. PublishDownloadStatus emits download fields cleanly on EventAIStatus.
	svc.PublishDownloadStatus(adminstream.AIDownloadStatus{
		JobID:           "job_dl_42",
		ModelID:         embeddings.CatalogIDBGESmallEnV15Q8,
		Stage:           "downloading",
		BytesDownloaded: 123456,
		TotalBytes:      36806944,
	})
	evDL, rawDL := readAIStatusEvent(t, frames)
	if evDL.Reason != "download" || evDL.Download == nil || evDL.Download.JobID != "job_dl_42" || evDL.Download.ModelID != embeddings.CatalogIDBGESmallEnV15Q8 || evDL.Download.Stage != "downloading" || evDL.Download.BytesDownloaded != 123456 || evDL.Download.TotalBytes != 36806944 {
		t.Fatalf("unexpected download ai.status event: %+v", evDL)
	}
	assertNoPrivacyLeak(t, rawDL, wsSecret, itemSecret, bodyCanary)
}

func assertNoPrivacyLeak(t *testing.T, raw string, forbidden ...string) {
	t.Helper()
	for _, needle := range forbidden {
		if strings.Contains(raw, needle) {
			t.Fatalf("ai.status SSE event leaked sensitive Workspace token %q: %s", needle, raw)
		}
	}
}

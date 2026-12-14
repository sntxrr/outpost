package embeddings_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

func TestIncrementalPersistenceMultiSubBatchAndRetrySkipsPersisted(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name    string
		isDirty bool
	}{
		{name: "backfill", isDirty: false},
		{name: "drain_dirty", isDirty: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			f := newTestFixtures(t)
			f.seedWorkspace(t, "ws_1")

			// Pre-create the active index and seed two cached chunks from existing items
			// so n0_cached has zero missing chunks while having a unique ContentHash
			// (preventing content-hash shortcutting and exercising the zero-missing-chunks
			// immediate persistence path).
			idx, _, err := f.store.EnsureBuildingIndex(t.Context(), embeddings.IndexSpec{
				Model:           "text-embedding-3-small",
				Dimensions:      4,
				SimilarityFloor: embeddings.DefaultSimilarityFloor,
			})
			if err != nil {
				t.Fatalf("EnsureBuildingIndex: %v", err)
			}
			if _, err := f.store.PromoteIndex(t.Context(), idx.ID); err != nil {
				t.Fatalf("PromoteIndex: %v", err)
			}

			partA := "cached-part-alpha " + strings.Repeat("a", 1500)
			partB := "cached-part-beta " + strings.Repeat("b", 1500)
			cachedCombined := partA + "\n\n" + partB
			cachedChunks := embeddings.ChunkText(cachedCombined, embeddings.DefaultChunkOptions())
			if len(cachedChunks) != 2 {
				t.Fatalf("expected 2 chunks for cachedCombined, got %d", len(cachedChunks))
			}

			f.seedNote(t, "ws_1", "seed_a", "Seed A")
			f.seedNote(t, "ws_1", "seed_b", "Seed B")
			if err := f.store.UpsertItemChunks(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, "seed_a",
				embeddings.ContentHash(cachedChunks[0].Text),
				[]embeddings.ChunkInput{{
					ChunkIndex:  0,
					ChunkHash:   cachedChunks[0].Hash,
					ExcerptText: embeddings.Excerpt(cachedChunks[0].Text, embeddings.DefaultExcerptChars),
					Vector:      deterministicVector(cachedChunks[0].Text, 4),
				}},
			); err != nil {
				t.Fatalf("UpsertItemChunks(seed_a): %v", err)
			}
			if err := f.store.UpsertItemChunks(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, "seed_b",
				embeddings.ContentHash(cachedChunks[1].Text),
				[]embeddings.ChunkInput{{
					ChunkIndex:  0,
					ChunkHash:   cachedChunks[1].Hash,
					ExcerptText: embeddings.Excerpt(cachedChunks[1].Text, embeddings.DefaultExcerptChars),
					Vector:      deterministicVector(cachedChunks[1].Text, 4),
				}},
			); err != nil {
				t.Fatalf("UpsertItemChunks(seed_b): %v", err)
			}

			// Seed target items in deterministic order:
			// n0_cached (0 missing chunks before missing-chunk items),
			// n1, n2 (sub-batch 1), n3, n4 (sub-batch 2 -> fails once, then succeeds on retry),
			// n5_cached (0 missing chunks AFTER missing-chunk items).
			cachedReversed := partB + "\n\n" + partA
			cachedRevChunks := embeddings.ChunkText(cachedReversed, embeddings.DefaultChunkOptions())
			if len(cachedRevChunks) != 2 {
				t.Fatalf("expected 2 chunks for cachedReversed, got %d", len(cachedRevChunks))
			}
			f.seedNote(t, "ws_1", "seed_rev0", "Seed Rev 0")
			f.seedNote(t, "ws_1", "seed_rev1", "Seed Rev 1")
			if err := f.store.UpsertItemChunks(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, "seed_rev0",
				embeddings.ContentHash(cachedRevChunks[0].Text),
				[]embeddings.ChunkInput{{
					ChunkIndex:  0,
					ChunkHash:   cachedRevChunks[0].Hash,
					ExcerptText: embeddings.Excerpt(cachedRevChunks[0].Text, embeddings.DefaultExcerptChars),
					Vector:      deterministicVector(cachedRevChunks[0].Text, 4),
				}},
			); err != nil {
				t.Fatalf("UpsertItemChunks(seed_rev0): %v", err)
			}
			if err := f.store.UpsertItemChunks(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, "seed_rev1",
				embeddings.ContentHash(cachedRevChunks[1].Text),
				[]embeddings.ChunkInput{{
					ChunkIndex:  0,
					ChunkHash:   cachedRevChunks[1].Hash,
					ExcerptText: embeddings.Excerpt(cachedRevChunks[1].Text, embeddings.DefaultExcerptChars),
					Vector:      deterministicVector(cachedRevChunks[1].Text, 4),
				}},
			); err != nil {
				t.Fatalf("UpsertItemChunks(seed_rev1): %v", err)
			}

			prov := newFakeProvider(embeddings.ItemKindNote)
			targetIDs := []string{"n0_cached", "n1", "n2", "n3", "n4", "n5_cached"}
			for _, id := range targetIDs {
				f.seedNote(t, "ws_1", id, "Title "+id)
			}
			prov.setItem("ws_1", "n0_cached", cachedCombined, true)
			prov.setItem("ws_1", "n1", "unique-body-n1", true)
			prov.setItem("ws_1", "n2", "unique-body-n2", true)
			prov.setItem("ws_1", "n3", "unique-body-n3", true)
			prov.setItem("ws_1", "n4", "unique-body-n4", true)
			prov.setItem("ws_1", "n5_cached", cachedReversed, true)

			var (
				mu                  sync.Mutex
				docRequests         [][]string
				subBatch2FailedOnce bool
				midSliceCheckErr    error
			)

			hasRef := func(itemID string) bool {
				_, ok, err := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, itemID)
				return err == nil && ok
			}
			dirtyIDs := func() []string {
				rows, err := f.store.ListDirtyItems(t.Context(), 50)
				if err != nil {
					return nil
				}
				out := make([]string, len(rows))
				for i, r := range rows {
					out[i] = r.ItemID
				}
				return out
			}

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var req struct {
					Model string   `json:"model"`
					Input []string `json:"input"`
				}
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
					http.Error(w, "bad json", http.StatusBadRequest)
					return
				}
				isProbe := len(req.Input) == 1 && strings.Contains(req.Input[0], "outpost embeddings probe")
				if !isProbe {
					mu.Lock()
					docRequests = append(docRequests, slices.Clone(req.Input))
					callNum := len(docRequests)
					shouldFail := callNum == 2 && !subBatch2FailedOnce
					if shouldFail {
						subBatch2FailedOnce = true
					}
					mu.Unlock()

					if shouldFail {
						// Verify n0_cached, n5_cached, n1, and n2 are ALREADY persisted in SQLite
						// before sub-batch 2 even completes, while n3 and n4 are not yet persisted.
						var errs []string
						for _, persistedID := range []string{"n0_cached", "n5_cached", "n1", "n2"} {
							if !hasRef(persistedID) {
								errs = append(errs, fmt.Sprintf("%s not persisted before sub-batch 2", persistedID))
							}
						}
						for _, pendingID := range []string{"n3", "n4"} {
							if hasRef(pendingID) {
								errs = append(errs, fmt.Sprintf("%s unexpectedly persisted before sub-batch 2", pendingID))
							}
						}
						if tc.isDirty {
							remaining := dirtyIDs()
							for _, doneID := range []string{"n0_cached", "n5_cached", "n1", "n2"} {
								if slices.Contains(remaining, doneID) {
									errs = append(errs, fmt.Sprintf("dirty row %s not completed before sub-batch 2 (remaining=%v)", doneID, remaining))
								}
							}
							for _, pendingID := range []string{"n3", "n4"} {
								if !slices.Contains(remaining, pendingID) {
									errs = append(errs, fmt.Sprintf("dirty row %s missing before sub-batch 2 (remaining=%v)", pendingID, remaining))
								}
							}
						}
						if len(errs) > 0 {
							mu.Lock()
							midSliceCheckErr = fmt.Errorf("mid-slice persistence checks failed: %s", strings.Join(errs, "; "))
							mu.Unlock()
						}
						w.WriteHeader(http.StatusInternalServerError)
						return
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
					resp.Data[i] = datum{Index: i, Embedding: deterministicVector(text, 4)}
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(resp)
			}))
			t.Cleanup(srv.Close)

			mgr, updates := newTestJobsManager(t, f, 0)
			svc, err := embeddings.NewService(embeddings.ServiceOptions{
				DB:   f.dbStore,
				Jobs: mgr,
				Config: config.AIEmbeddingsSettings{
					URL:   srv.URL,
					Model: "text-embedding-3-small",
				},
				Clock:               f.clk,
				BatchSize:           10,
				MaxChunksPerRequest: 2,
				DeferDelay:          10 * time.Millisecond,
				Providers:           []embeddings.Provider{prov},
			})
			if err != nil {
				t.Fatalf("NewService: %v", err)
			}
			t.Cleanup(func() { _ = svc.Close(context.Background()) })
			if err := svc.RegisterJobs(mgr); err != nil {
				t.Fatal(err)
			}
			if err := mgr.Start(t.Context()); err != nil {
				t.Fatal(err)
			}

			var targetKind string
			if tc.isDirty {
				targetKind = embeddings.JobKindDrainDirty
				if err := svc.SyncRuntimeState(t.Context()); err != nil {
					t.Fatal(err)
				}
				for _, id := range targetIDs {
					if _, err := f.store.MarkDirty(t.Context(), "ws_1", embeddings.ItemKindNote, id); err != nil {
						t.Fatalf("MarkDirty(%s): %v", id, err)
					}
				}
				if err := svc.WakeDirtyWorker(t.Context()); err != nil {
					t.Fatal(err)
				}
			} else {
				targetKind = embeddings.JobKindBackfill
				if err := svc.Start(t.Context()); err != nil {
					t.Fatal(err)
				}
			}

			// Wait for the first attempt to fail on sub-batch 2 and re-queue with backoff.
			ctx := t.Context()
			for {
				select {
				case j := <-updates:
					if j.Kind == targetKind && j.Status == jobs.StatusQueued && j.Attempts > 0 {
						goto failedOnce
					}
				case <-ctx.Done():
					t.Fatalf("timed out waiting for %s to fail sub-batch 2 and re-queue", targetKind)
				}
			}
		failedOnce:

			mu.Lock()
			checkErr := midSliceCheckErr
			mu.Unlock()
			if checkErr != nil {
				t.Fatal(checkErr)
			}

			// Wake the retry immediately (no wall-clock sleep).
			if err := mgr.RunNowByKind(ctx, "", targetKind); err != nil {
				t.Fatalf("RunNowByKind(%s): %v", targetKind, err)
			}
			waitJobStatus(t, updates, targetKind, jobs.StatusSucceeded)

			mu.Lock()
			reqs := slices.Clone(docRequests)
			mu.Unlock()

			// Request 1: [n1, n2] (succeeded & persisted)
			// Request 2: [n3, n4] (failed 500)
			// Request 3 (retry): ONLY [n3, n4] — n0_cached, n1, n2 skipped with zero embed calls!
			if len(reqs) != 3 {
				t.Fatalf("document embed requests = %d (%v), want 3", len(reqs), reqs)
			}
			if !slices.Equal(reqs[0], []string{"unique-body-n1", "unique-body-n2"}) {
				t.Fatalf("req[0] = %v, want [unique-body-n1 unique-body-n2]", reqs[0])
			}
			if !slices.Equal(reqs[1], []string{"unique-body-n3", "unique-body-n4"}) {
				t.Fatalf("req[1] = %v, want [unique-body-n3 unique-body-n4]", reqs[1])
			}
			if !slices.Equal(reqs[2], []string{"unique-body-n3", "unique-body-n4"}) {
				t.Fatalf("retry req[2] = %v, want ONLY [unique-body-n3 unique-body-n4] (already-persisted items must not re-embed)", reqs[2])
			}

			for _, id := range targetIDs {
				if !hasRef(id) {
					t.Fatalf("final state: %s missing from embedding_item_refs", id)
				}
			}
			if tc.isDirty {
				if rem := dirtyIDs(); len(rem) != 0 {
					t.Fatalf("final dirty rows = %v, want empty", rem)
				}
			}
		})
	}
}

func TestIncrementalPersistenceSharedDeduplicatedChunks(t *testing.T) {
	t.Parallel()

	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")

	idx, _, err := f.store.EnsureBuildingIndex(t.Context(), embeddings.IndexSpec{
		Model:           "text-embedding-3-small",
		Dimensions:      4,
		SimilarityFloor: embeddings.DefaultSimilarityFloor,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}
	if _, err := f.store.PromoteIndex(t.Context(), idx.ID); err != nil {
		t.Fatalf("PromoteIndex: %v", err)
	}

	chunkA := "dedupe-chunk-alpha " + strings.Repeat("a", 1500)
	chunkB := "dedupe-chunk-beta " + strings.Repeat("b", 1500)
	chunkD := "dedupe-chunk-delta " + strings.Repeat("d", 100)

	// Items in alphabetical backfill order:
	//   shared_1 = [H0]       (deduped chunk A)
	//   shared_2 = [H0]       (same chunk A, shares slot[0] with shared_1 and shared_4[0])
	//   shared_3 = [H1]       (unique chunk D -> slot[1])
	//   shared_4 = [H0, H2]   (shares chunk A in slot[0], needs chunk B+overlap in slot[2])
	// Sub-batch 1 (MaxChunksPerRequest=2) embeds [H0, H1], immediately persisting
	// shared_1, shared_2, and shared_3 while shared_4 waits for H2 in sub-batch 2.
	textMulti := chunkA + "\n\n" + chunkB
	multiChunks := embeddings.ChunkText(textMulti, embeddings.DefaultChunkOptions())
	singleChunks := embeddings.ChunkText(chunkA, embeddings.DefaultChunkOptions())
	if len(multiChunks) != 2 || len(singleChunks) != 1 || multiChunks[0].Hash != singleChunks[0].Hash {
		t.Fatalf("expected shared_4 chunk 0 to match chunkA hash (multi=%d single=%d)", len(multiChunks), len(singleChunks))
	}

	prov := newFakeProvider(embeddings.ItemKindNote)
	for _, id := range []string{"shared_1", "shared_2", "shared_3", "shared_4"} {
		f.seedNote(t, "ws_1", id, "Shared "+id)
	}
	prov.setItem("ws_1", "shared_1", chunkA, true)
	prov.setItem("ws_1", "shared_2", chunkA, true)
	prov.setItem("ws_1", "shared_3", chunkD, true)
	prov.setItem("ws_1", "shared_4", textMulti, true)

	hasRef := func(itemID string) bool {
		_, ok, err := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, itemID)
		return err == nil && ok
	}

	var (
		mu             sync.Mutex
		docBatchSizes  []int
		subBatch2Error error
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Model string   `json:"model"`
			Input []string `json:"input"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		isProbe := len(req.Input) == 1 && strings.Contains(req.Input[0], "outpost embeddings probe")
		if !isProbe {
			mu.Lock()
			docBatchSizes = append(docBatchSizes, len(req.Input))
			callNum := len(docBatchSizes)
			mu.Unlock()

			if callNum == 2 {
				// Sub-batch 1 embedded [H0, H1], completing shared_1, shared_2, and shared_3.
				// shared_4 still waits for H2 in sub-batch 2.
				var errs []string
				for _, doneID := range []string{"shared_1", "shared_2", "shared_3"} {
					if !hasRef(doneID) {
						errs = append(errs, doneID+" not persisted after sub-batch 1")
					}
				}
				if hasRef("shared_4") {
					errs = append(errs, "shared_4 unexpectedly persisted before its second chunk")
				}
				if len(errs) > 0 {
					mu.Lock()
					subBatch2Error = fmt.Errorf("%s", strings.Join(errs, "; "))
					mu.Unlock()
				}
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
			resp.Data[i] = datum{Index: i, Embedding: deterministicVector(text, 4)}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(srv.Close)

	mgr, updates := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:   f.dbStore,
		Jobs: mgr,
		Config: config.AIEmbeddingsSettings{
			URL:   srv.URL,
			Model: "text-embedding-3-small",
		},
		Clock:               f.clk,
		BatchSize:           10,
		MaxChunksPerRequest: 2,
		DeferDelay:          10 * time.Millisecond,
		Providers:           []embeddings.Provider{prov},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(t.Context()); err != nil {
		t.Fatal(err)
	}

	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	mu.Lock()
	sizes := slices.Clone(docBatchSizes)
	checkErr := subBatch2Error
	mu.Unlock()
	if checkErr != nil {
		t.Fatal(checkErr)
	}
	// Only 3 unique chunks across 4 items (5 total chunks) -> sub-batches [2, 1].
	if !slices.Equal(sizes, []int{2, 1}) {
		t.Fatalf("deduplicated sub-batch sizes = %v, want [2 1]", sizes)
	}
	for _, id := range []string{"shared_1", "shared_2", "shared_3", "shared_4"} {
		if !hasRef(id) {
			t.Fatalf("%s missing after backfill", id)
		}
	}
}

func TestIncrementalPersistenceGenerationAndCancellationSafety(t *testing.T) {
	t.Parallel()

	t.Run("reconfigure mid-slice prevents stale writes after sub-batch 2", func(t *testing.T) {
		t.Parallel()

		f := newTestFixtures(t)
		f.seedWorkspace(t, "ws_1")

		idx, _, err := f.store.EnsureBuildingIndex(t.Context(), embeddings.IndexSpec{
			Model:           "text-embedding-3-small",
			Dimensions:      4,
			SimilarityFloor: embeddings.DefaultSimilarityFloor,
		})
		if err != nil {
			t.Fatalf("EnsureBuildingIndex: %v", err)
		}
		if _, err := f.store.PromoteIndex(t.Context(), idx.ID); err != nil {
			t.Fatalf("PromoteIndex: %v", err)
		}

		prov := newFakeProvider(embeddings.ItemKindNote)
		for _, id := range []string{"g1", "g2", "g3", "g4"} {
			f.seedNote(t, "ws_1", id, "Gen "+id)
			prov.setItem("ws_1", id, "gen-note-"+id, true)
		}

		subBatch2Entered := make(chan struct{}, 1)
		var (
			mu       sync.Mutex
			docCalls int
		)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				Model string   `json:"model"`
				Input []string `json:"input"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, "bad json", http.StatusBadRequest)
				return
			}
			isProbe := len(req.Input) == 1 && strings.Contains(req.Input[0], "outpost embeddings probe")
			if !isProbe {
				mu.Lock()
				docCalls++
				n := docCalls
				mu.Unlock()
				if n == 2 {
					select {
					case subBatch2Entered <- struct{}{}:
					default:
					}
					// Wait deterministically for Reconfigure to advance generation
					// and cancel this in-flight HTTP request.
					<-r.Context().Done()
					return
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
				resp.Data[i] = datum{Index: i, Embedding: deterministicVector(text, 4)}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(resp)
		}))
		t.Cleanup(srv.Close)

		mgr, _ := newTestJobsManager(t, f, 0)
		svc, err := embeddings.NewService(embeddings.ServiceOptions{
			DB:   f.dbStore,
			Jobs: mgr,
			Config: config.AIEmbeddingsSettings{
				URL:   srv.URL,
				Model: "text-embedding-3-small",
			},
			Clock:               f.clk,
			BatchSize:           10,
			MaxChunksPerRequest: 2,
			DeferDelay:          10 * time.Millisecond,
			Providers:           []embeddings.Provider{prov},
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		t.Cleanup(func() { _ = svc.Close(context.Background()) })
		if err := svc.RegisterJobs(mgr); err != nil {
			t.Fatal(err)
		}
		if err := mgr.Start(t.Context()); err != nil {
			t.Fatal(err)
		}
		if err := svc.Start(t.Context()); err != nil {
			t.Fatal(err)
		}

		// Wait until sub-batch 2 is blocked inside the handler.
		select {
		case <-subBatch2Entered:
		case <-t.Context().Done():
			t.Fatal("timed out waiting for sub-batch 2")
		}

		// g1 and g2 from sub-batch 1 must already be persisted.
		for _, id := range []string{"g1", "g2"} {
			if _, ok, err := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, id); err != nil || !ok {
				t.Fatalf("expected %s to be persisted before reconfigure (ok=%v err=%v)", id, ok, err)
			}
		}

		// Reconfigure to disabled (ClearVectors=false) while sub-batch 2 is in flight.
		// Reconfigure cancels active jobs and bumps generation, aborting sub-batch 2
		// without writing g3 or g4.
		if err := svc.Reconfigure(t.Context(), config.AIEmbeddingsSettings{}, embeddings.ReconfigureOptions{
			ClearVectors: false,
		}); err != nil {
			t.Fatalf("Reconfigure(disabled): %v", err)
		}

		// g1 and g2 remain persisted; g3 and g4 must NEVER be written after generation change.
		for _, id := range []string{"g1", "g2"} {
			if _, ok, err := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, id); err != nil || !ok {
				t.Fatalf("expected %s to remain persisted (ok=%v err=%v)", id, ok, err)
			}
		}
		for _, id := range []string{"g3", "g4"} {
			if _, ok, err := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, id); err != nil || ok {
				t.Fatalf("stale item %s was written after reconfigure (ok=%v err=%v)", id, ok, err)
			}
		}
	})

	t.Run("cancellation mid-slice preserves sub-batch 1 and blocks sub-batch 2 writes", func(t *testing.T) {
		t.Parallel()

		f := newTestFixtures(t)
		f.seedWorkspace(t, "ws_1")

		idx, _, err := f.store.EnsureBuildingIndex(t.Context(), embeddings.IndexSpec{
			Model:           "text-embedding-3-small",
			Dimensions:      4,
			SimilarityFloor: embeddings.DefaultSimilarityFloor,
		})
		if err != nil {
			t.Fatalf("EnsureBuildingIndex: %v", err)
		}
		if _, err := f.store.PromoteIndex(t.Context(), idx.ID); err != nil {
			t.Fatalf("PromoteIndex: %v", err)
		}

		prov := newFakeProvider(embeddings.ItemKindNote)
		for _, id := range []string{"c1", "c2", "c3", "c4"} {
			f.seedNote(t, "ws_1", id, "Cancel "+id)
			prov.setItem("ws_1", id, "cancel-note-"+id, true)
		}

		subBatch2Entered := make(chan struct{}, 1)
		releaseSubBatch2 := make(chan struct{})
		var (
			mu       sync.Mutex
			docCalls int
		)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				Model string   `json:"model"`
				Input []string `json:"input"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, "bad json", http.StatusBadRequest)
				return
			}
			isProbe := len(req.Input) == 1 && strings.Contains(req.Input[0], "outpost embeddings probe")
			if !isProbe {
				mu.Lock()
				docCalls++
				n := docCalls
				mu.Unlock()
				if n == 2 {
					select {
					case subBatch2Entered <- struct{}{}:
					default:
					}
					select {
					case <-releaseSubBatch2:
					case <-r.Context().Done():
						return
					}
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
				resp.Data[i] = datum{Index: i, Embedding: deterministicVector(text, 4)}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(resp)
		}))
		t.Cleanup(func() {
			select {
			case <-releaseSubBatch2:
			default:
				close(releaseSubBatch2)
			}
			srv.Close()
		})

		mgr, updates := newTestJobsManager(t, f, 0)
		svc, err := embeddings.NewService(embeddings.ServiceOptions{
			DB:   f.dbStore,
			Jobs: mgr,
			Config: config.AIEmbeddingsSettings{
				URL:   srv.URL,
				Model: "text-embedding-3-small",
			},
			Clock:               f.clk,
			BatchSize:           10,
			MaxChunksPerRequest: 2,
			DeferDelay:          10 * time.Millisecond,
			Providers:           []embeddings.Provider{prov},
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		t.Cleanup(func() { _ = svc.Close(context.Background()) })
		if err := svc.RegisterJobs(mgr); err != nil {
			t.Fatal(err)
		}
		if err := mgr.Start(t.Context()); err != nil {
			t.Fatal(err)
		}
		if err := svc.Start(t.Context()); err != nil {
			t.Fatal(err)
		}

		// Wait for backfill to start running and sub-batch 2 to enter.
		waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusRunning)
		select {
		case <-subBatch2Entered:
		case <-t.Context().Done():
			t.Fatal("timed out waiting for sub-batch 2")
		}

		// Request cooperative cancellation while sub-batch 2 is in flight, then let
		// sub-batch 2 return HTTP 200 so the worker aborts before writing c3 or c4.
		if _, err := mgr.RequestCancelActiveByKinds(t.Context(), embeddings.JobKindBackfill); err != nil {
			t.Fatalf("RequestCancelActiveByKinds: %v", err)
		}
		close(releaseSubBatch2)

		waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusCancelled)

		// c1 and c2 from sub-batch 1 stay persisted; c3 and c4 must NOT be written.
		for _, id := range []string{"c1", "c2"} {
			if _, ok, err := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, id); err != nil || !ok {
				t.Fatalf("expected %s to remain persisted after cancel (ok=%v err=%v)", id, ok, err)
			}
		}
		for _, id := range []string{"c3", "c4"} {
			if _, ok, err := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, id); err != nil || ok {
				t.Fatalf("cancelled item %s was written after cancellation (ok=%v err=%v)", id, ok, err)
			}
		}
	})
}

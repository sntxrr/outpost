package embeddings_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

func TestEmbeddingsProgressAwareDeferSurvivesNonConsecutiveErrorsAndFailsStuckSlice(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name    string
		isDirty bool
	}{
		{name: "backfill", isDirty: false},
		{name: "drain_dirty", isDirty: true},
	} {
		t.Run(tc.name+"_non_consecutive_errors_succeed", func(t *testing.T) {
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
			const totalItems = 6 // 3 slices of BatchSize=2
			for i := 0; i < totalItems; i++ {
				id := fmt.Sprintf("pdefer_%02d", i)
				f.seedNote(t, "ws_1", id, "PDefer "+id)
				prov.setItem("ws_1", id, fmt.Sprintf("progress defer note %02d", i), true)
			}

			// Fail each slice twice with HTTP 500 before succeeding (6 total transient
			// errors across 3 slices > MaxAttempts=5).
			var (
				mu          sync.Mutex
				callsInStep = 0
				totalErrors = 0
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
					callsInStep++
					shouldFail := callsInStep <= 2
					if shouldFail {
						totalErrors++
					} else {
						callsInStep = 0
					}
					mu.Unlock()
					if shouldFail {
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
				Clock:      f.clk,
				BatchSize:  2,
				DeferDelay: 10 * time.Millisecond,
				Providers:  []embeddings.Provider{prov},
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
				for i := 0; i < totalItems; i++ {
					if _, err := f.store.MarkDirty(t.Context(), "ws_1", embeddings.ItemKindNote, fmt.Sprintf("pdefer_%02d", i)); err != nil {
						t.Fatal(err)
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

			ctx := t.Context()
			sawPriorFailure := false
			resetsObserved := 0
			for {
				select {
				case j := <-updates:
					if j.Kind != targetKind {
						continue
					}
					if j.Status == jobs.StatusSucceeded {
						goto doneSucceeded
					}
					if j.Status == jobs.StatusFailed {
						t.Fatalf("%s unexpectedly failed after non-consecutive transient errors (attempts=%d err=%v)", targetKind, j.Attempts, j.LastError)
					}
					if j.Status == jobs.StatusQueued {
						if j.Attempts > 0 && j.LastError != nil {
							sawPriorFailure = true
						} else if sawPriorFailure && j.Attempts == 0 && j.LastError == nil {
							resetsObserved++
							sawPriorFailure = false
						}
						if j.RunAt.After(f.clk.Now()) {
							f.clk.Advance(j.RunAt.Sub(f.clk.Now()) + time.Second)
							mgr.Wake()
						}
					}
				case <-ctx.Done():
					t.Fatalf("timed out waiting for %s to succeed", targetKind)
				}
			}
		doneSucceeded:

			mu.Lock()
			gotErrors := totalErrors
			mu.Unlock()
			if gotErrors != 6 {
				t.Fatalf("total transient errors injected = %d, want 6 (>5 MaxAttempts)", gotErrors)
			}
			if resetsObserved < 2 {
				t.Fatalf("attempt resets observed = %d, want >= 2 (one per completed intermediate slice)", resetsObserved)
			}
			for i := 0; i < totalItems; i++ {
				id := fmt.Sprintf("pdefer_%02d", i)
				if _, ok, err := f.store.GetItemRef(ctx, idx.ID, "ws_1", embeddings.ItemKindNote, id); err != nil || !ok {
					t.Fatalf("%s not embedded after %s succeeded (ok=%v err=%v)", id, targetKind, ok, err)
				}
			}
		})

		t.Run(tc.name+"_five_consecutive_failures_fail_at_5_of_5", func(t *testing.T) {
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
			for i := 0; i < 4; i++ {
				id := fmt.Sprintf("stuck_%02d", i)
				f.seedNote(t, "ws_1", id, "Stuck "+id)
				prov.setItem("ws_1", id, fmt.Sprintf("stuck note %02d", i), true)
			}

			// First slice succeeds; second slice fails permanently with HTTP 500.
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
					if n >= 2 {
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
				Clock:      f.clk,
				BatchSize:  2,
				DeferDelay: 10 * time.Millisecond,
				Providers:  []embeddings.Provider{prov},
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
				for i := 0; i < 4; i++ {
					if _, err := f.store.MarkDirty(t.Context(), "ws_1", embeddings.ItemKindNote, fmt.Sprintf("stuck_%02d", i)); err != nil {
						t.Fatal(err)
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

			ctx := t.Context()
			for {
				select {
				case j := <-updates:
					if j.Kind != targetKind {
						continue
					}
					if j.Status == jobs.StatusFailed {
						if j.Attempts != 5 {
							t.Fatalf("%s failed at attempts = %d, want 5", targetKind, j.Attempts)
						}
						return
					}
					if j.Status == jobs.StatusSucceeded {
						t.Fatalf("%s unexpectedly succeeded on stuck slice", targetKind)
					}
					if j.Status == jobs.StatusQueued && j.RunAt.After(f.clk.Now()) {
						f.clk.Advance(j.RunAt.Sub(f.clk.Now()) + time.Second)
						mgr.Wake()
					}
				case <-ctx.Done():
					t.Fatalf("timed out waiting for %s stuck failure", targetKind)
				}
			}
		})
	}
}

func TestEmbeddingsWaitOnlyDeferPreservesAttempts(t *testing.T) {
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
	f.seedNote(t, "ws_1", "n_busy_1", "Busy 1")
	f.seedNote(t, "ws_1", "n_busy_2", "Busy 2")
	prov.setItem("ws_1", "n_busy_1", "note held by dirty worker", true)
	prov.setItem("ws_1", "n_busy_2", "note for backfill", true)

	// Hold the dirty worker's HTTP request open so backfill contends on tryAcquireWorker()
	// and yields via wait-only jobs.Defer.
	dirtyInFlight := make(chan struct{}, 1)
	releaseDirty := make(chan struct{})
	var (
		mu              sync.Mutex
		failNextBackf   = true
		backfillAttempt int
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
		if len(req.Input) == 1 && req.Input[0] == "note held by dirty worker" {
			select {
			case dirtyInFlight <- struct{}{}:
			default:
			}
			select {
			case <-releaseDirty:
			case <-r.Context().Done():
				return
			}
		} else if len(req.Input) > 0 && !strings.Contains(req.Input[0], "outpost embeddings probe") {
			mu.Lock()
			backfillAttempt++
			fail := failNextBackf
			failNextBackf = false
			mu.Unlock()
			if fail {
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
	t.Cleanup(func() {
		select {
		case <-releaseDirty:
		default:
			close(releaseDirty)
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
		Clock:      f.clk,
		BatchSize:  10,
		DeferDelay: 10 * time.Second,
		Providers:  []embeddings.Provider{prov},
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

	// 1. Wait for backfill's first attempt to fail -> attempts=1, last_error set.
	ctx := t.Context()
	var failedBackfill jobs.Job
	for {
		select {
		case j := <-updates:
			if j.Kind == embeddings.JobKindBackfill && j.Status == jobs.StatusQueued && j.Attempts == 1 {
				failedBackfill = j
				goto backfillFailedOnce
			}
		case <-ctx.Done():
			t.Fatal("timed out waiting for backfill first failure")
		}
	}
backfillFailedOnce:
	if failedBackfill.LastError == nil {
		t.Fatal("expected non-nil last_error after backfill failure")
	}

	// 2. Start dirty worker so it holds the single embedding worker slot.
	if _, err := f.store.MarkDirty(ctx, "ws_1", embeddings.ItemKindNote, "n_busy_1"); err != nil {
		t.Fatal(err)
	}
	if err := svc.WakeDirtyWorker(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case <-dirtyInFlight:
	case <-ctx.Done():
		t.Fatal("timed out waiting for dirty worker to hold slot")
	}

	// 3. Wake backfill while dirty worker holds the slot -> backfill yields via wait-only Defer.
	if err := mgr.RunNowByKind(ctx, "", embeddings.JobKindBackfill); err != nil {
		t.Fatal(err)
	}
	for {
		select {
		case j := <-updates:
			if j.Kind == embeddings.JobKindBackfill && j.Status == jobs.StatusQueued && j.RunAt.After(f.clk.Now()) {
				// Wait-only defer must preserve attempts=1 and last_error!
				if j.Attempts != 1 || j.LastError == nil {
					t.Fatalf("backfill wait-only defer = (attempts=%d last_error=%v), want (1, non-nil)", j.Attempts, j.LastError)
				}
				persisted, gerr := mgr.GetJob(ctx, failedBackfill.ID)
				if gerr != nil {
					t.Fatalf("GetJob: %v", gerr)
				}
				if persisted.Attempts != 1 || persisted.LastError == nil {
					t.Fatalf("persisted backfill after wait-only defer = (attempts=%d last_error=%v), want (1, non-nil)", persisted.Attempts, persisted.LastError)
				}
				goto waitOnlyVerified
			}
		case <-ctx.Done():
			t.Fatal("timed out waiting for backfill wait-only defer")
		}
	}
waitOnlyVerified:
	close(releaseDirty)
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)
}

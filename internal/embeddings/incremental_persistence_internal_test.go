package embeddings

import (
	"context"
	"errors"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

func TestPersistPreparedItemGuardsRejectStaleGenerationAndCancellation(t *testing.T) {
	t.Parallel()

	dbStore := dbtest.Open(t, db.OpenOptions{})
	if _, err := dbStore.Writer().ExecContext(t.Context(), `
		INSERT INTO users (id, email, username, storage_slug, created_at, updated_at)
		VALUES ('usr_guard', 'guard@example.com', 'user_guard', 'slug_guard', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
		INSERT INTO workspaces (id, user_id, created_at)
		VALUES ('ws_guard', 'usr_guard', '2026-01-01T00:00:00Z');
	`); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}

	svc, err := NewService(ServiceOptions{
		DB: dbStore,
		Config: config.AIEmbeddingsSettings{
			URL:   "http://127.0.0.1:11434",
			Model: "text-embedding-3-small",
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	idx, _, err := svc.Store().EnsureBuildingIndex(t.Context(), IndexSpec{
		Model:           "text-embedding-3-small",
		Dimensions:      4,
		SimilarityFloor: DefaultSimilarityFloor,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}

	makePrepared := func() preparedItem {
		text := "guard test chunk"
		chunks := ChunkText(text, DefaultChunkOptions())
		return preparedItem{
			item: workItem{
				WorkspaceID: "ws_guard",
				Kind:        ItemKindNote,
				ItemID:      "n_guard",
			},
			contentHash: ContentHash(text),
			chunks:      chunks,
			vectors:     [][]float32{{1, 0, 0, 0}},
		}
	}

	// 1. Stale generation guard blocks write even when vectors are already computed.
	staleSnap := svc.snapshot()
	staleSnap.generation++ // does not match svc.generation
	pStale := makePrepared()
	var outcome batchOutcome
	err = svc.persistPreparedItem(t.Context(), jobs.RunContext{}, staleSnap, idx, &pStale, false, &outcome)
	if !errors.Is(err, errStaleGeneration) {
		t.Fatalf("persistPreparedItem(stale gen) err = %v, want errStaleGeneration", err)
	}
	if pStale.chunks != nil || pStale.vectors != nil {
		t.Fatal("expected buffers to be cleared on stale-generation abort")
	}
	if _, ok, gerr := svc.Store().GetItemRef(t.Context(), idx.ID, "ws_guard", ItemKindNote, "n_guard"); gerr != nil || ok {
		t.Fatalf("stale-generation write leaked into SQLite (ok=%v err=%v)", ok, gerr)
	}

	// 2. Cooperative cancellation guard blocks write even when context is still live.
	curSnap := svc.snapshot()
	pCancelFlag := makePrepared()
	rcCancelled := jobs.RunContext{
		CancelRequested: func() bool { return true },
	}
	err = svc.persistPreparedItem(t.Context(), rcCancelled, curSnap, idx, &pCancelFlag, false, &outcome)
	if !errors.Is(err, jobs.ErrJobCancelled) {
		t.Fatalf("persistPreparedItem(CancelRequested) err = %v, want ErrJobCancelled", err)
	}
	if _, ok, gerr := svc.Store().GetItemRef(t.Context(), idx.ID, "ws_guard", ItemKindNote, "n_guard"); gerr != nil || ok {
		t.Fatalf("cancelled write leaked into SQLite (ok=%v err=%v)", ok, gerr)
	}

	// 3. Context cancellation guard blocks write.
	cancelledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	pCancelCtx := makePrepared()
	err = svc.persistPreparedItem(cancelledCtx, jobs.RunContext{}, curSnap, idx, &pCancelCtx, false, &outcome)
	if !errors.Is(err, jobs.ErrJobCancelled) {
		t.Fatalf("persistPreparedItem(cancelled ctx) err = %v, want ErrJobCancelled", err)
	}
	if _, ok, gerr := svc.Store().GetItemRef(t.Context(), idx.ID, "ws_guard", ItemKindNote, "n_guard"); gerr != nil || ok {
		t.Fatalf("context-cancelled write leaked into SQLite (ok=%v err=%v)", ok, gerr)
	}
}

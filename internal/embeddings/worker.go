package embeddings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

// DrainProgress is the privacy-safe progress payload stored in jobs.progress_json
// for embeddings.drain_dirty. Contains strictly counts and index ID.
type DrainProgress struct {
	IndexID   int64 `json:"index_id,omitempty"`
	Attempted int64 `json:"attempted"`
	Completed int64 `json:"completed"`
	Requeued  int64 `json:"requeued"`
	Failed    int64 `json:"failed"`
	Batches   int64 `json:"batches"`
}

// OrphanSweepProgress is the privacy-safe progress payload stored in
// jobs.progress_json for maintenance.sweep_embedding_orphans.
type OrphanSweepProgress struct {
	DeletedChunks     int64 `json:"deleted_chunks"`
	DeletedVectors    int64 `json:"deleted_vectors"`
	DroppedTables     int64 `json:"dropped_tables"`
	DeletedDirtyItems int64 `json:"deleted_dirty_items"`
}

type workItem struct {
	WorkspaceID string
	Kind        ItemKind
	ItemID      string
	DirtySeq    int64 // > 0 for dirty-item worker, 0 for backfill
}

type preparedItem struct {
	item         workItem
	contentHash  string
	chunks       []Chunk
	vectors      [][]float32 // aligned with chunks; nil entries need embedding
	missingIdxs  []int       // indices into chunks that need embedding
	purgedOrSkip bool        // true if item already purged, unchanged, or linked
	failedErr    error       // non-nil on per-item fetch/db failure
}

type batchOutcome struct {
	attempted int
	embedded  int
	skipped   int
	requeued  int
	failed    int
}

func normalizeDocumentText(text string) string {
	clean := SanitizeUTF8(text)
	clean = strings.ReplaceAll(clean, "\r\n", "\n")
	clean = strings.ReplaceAll(clean, "\r", "\n")
	return strings.TrimSpace(clean)
}

func isCancelled(ctx context.Context, rc jobs.RunContext) bool {
	if ctx.Err() != nil {
		return true
	}
	if rc.CancelRequested != nil && rc.CancelRequested() {
		return true
	}
	return false
}

func renewLease(ctx context.Context, rc jobs.RunContext) error {
	if rc.RenewLease == nil {
		return nil
	}
	return rc.RenewLease(ctx)
}

func summarizeJobError(err error, fallback string) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, jobs.ErrJobCancelled) || errors.Is(err, jobs.ErrLeaseLost) {
		return err
	}
	return errors.New(logging.SummarizeError(err.Error(), fallback))
}

// ensureWriteTargetIndex returns the index generation that background indexing
// (dirty-item drain or backfill) should write into for s.model.
//
// Rules:
//   - If an active index exists with model == s.model (and matching verified
//     dimensions if already known), write directly into that active index.
//   - Else if a building index exists with model == s.model, write into it.
//   - Else probe the live endpoint to discover vector dimensions and create a
//     new building index via EnsureBuildingIndex.
//
// Model-switch safety: when an active index exists for an older model A and
// s.model is B, this returns (or creates) a building index for B while leaving
// active index A untouched. Only the backfill coordinator promotes a building
// index to active once backfill completes.
func (s *Service) ensureWriteTargetIndex(ctx context.Context, rc jobs.RunContext, client *Client) (Index, error) {
	if err := renewLease(ctx, rc); err != nil {
		return Index{}, err
	}

	s.mu.RLock()
	verifiedDims := s.verifiedDims
	s.mu.RUnlock()

	active, hasActive, err := s.store.GetActiveIndex(ctx)
	if err != nil {
		return Index{}, err
	}
	if hasActive && active.Model == s.model && active.Quantization == QuantizationFloat32 {
		if verifiedDims == 0 || active.Dimensions == verifiedDims {
			return active, nil
		}
	}

	indexes, err := s.store.ListIndexes(ctx)
	if err != nil {
		return Index{}, err
	}
	for _, idx := range indexes {
		if idx.Status == IndexStatusBuilding && idx.Model == s.model && idx.Quantization == QuantizationFloat32 {
			if verifiedDims == 0 || idx.Dimensions == verifiedDims {
				if err := s.store.EnsureVecTableAndTrigger(ctx, idx.ID); err != nil {
					return Index{}, err
				}
				return idx, nil
			}
		}
	}

	dims := verifiedDims
	if dims <= 0 {
		probed, err := client.Probe(ctx)
		if err != nil {
			return Index{}, err
		}
		if err := renewLease(ctx, rc); err != nil {
			return Index{}, err
		}
		dims = probed
		s.mu.Lock()
		s.verifiedDims = dims
		s.mu.Unlock()
	}

	idx, _, err := s.store.EnsureBuildingIndex(ctx, IndexSpec{
		Model:           s.model,
		Dimensions:      dims,
		SimilarityFloor: DefaultIndexSimilarityFloor,
	})
	if err != nil {
		return Index{}, err
	}
	return idx, nil
}

// processItemBatch fetches canonical text, deduplicates content and chunks,
// calls the embedding endpoint in bounded chunk sub-batches (renewing the job
// lease around slow calls), writes vectors to targetIndex, and (when dirty)
// completes or defers each dirty row.
//
// Endpoint-level failures abort the slice and return a non-nil error so the
// job manager retries with backoff instead of advancing checkpoints past
// unembedded items. Per-item fetch/write errors are isolated to that item.
func (s *Service) processItemBatch(
	ctx context.Context,
	rc jobs.RunContext,
	client *Client,
	targetIndex Index,
	items []workItem,
	isDirty bool,
) (batchOutcome, error) {
	var outcome batchOutcome
	if len(items) == 0 {
		return outcome, nil
	}

	prepared := make([]preparedItem, 0, len(items))
	for _, it := range items {
		if isCancelled(ctx, rc) {
			return outcome, jobs.ErrJobCancelled
		}
		outcome.attempted++
		p := s.prepareWorkItem(ctx, targetIndex, it)
		if p.failedErr != nil {
			outcome.failed++
			if isDirty {
				_ = s.store.DeferDirtyItem(ctx, it.WorkspaceID, it.Kind, it.ItemID, it.DirtySeq)
			} else {
				_, _ = s.store.MarkDirty(ctx, it.WorkspaceID, it.Kind, it.ItemID)
			}
			continue
		}
		if p.purgedOrSkip {
			if isDirty {
				state, err := s.store.CompleteDirtyItem(ctx, it.WorkspaceID, it.Kind, it.ItemID, it.DirtySeq)
				if err != nil {
					return outcome, err
				}
				switch state {
				case DirtyCompleteRequeued:
					outcome.requeued++
				default:
					outcome.skipped++
				}
			} else {
				outcome.skipped++
			}
			continue
		}
		prepared = append(prepared, p)
	}

	// Collect all uncached chunks across the batch, deduplicating identical
	// chunks within the same Workspace so multi-folder copies (such as Gmail
	// All Mail) landing in the same dirty or backfill batch embed only once,
	// then embed in bounded sub-batches so slow endpoints renew leases and
	// never blow request memory.
	type chunkTarget struct {
		itemIdx  int
		chunkPos int
	}
	type chunkSlot struct {
		text    string
		targets []chunkTarget
	}
	type batchChunkKey struct {
		workspaceID string
		chunkHash   string
	}
	var slots []chunkSlot
	slotByKey := make(map[batchChunkKey]int)
	for i := range prepared {
		wsID := prepared[i].item.WorkspaceID
		for _, pos := range prepared[i].missingIdxs {
			ch := prepared[i].chunks[pos]
			key := batchChunkKey{workspaceID: wsID, chunkHash: ch.Hash}
			if idx, exists := slotByKey[key]; exists {
				slots[idx].targets = append(slots[idx].targets, chunkTarget{itemIdx: i, chunkPos: pos})
				continue
			}
			slotByKey[key] = len(slots)
			slots = append(slots, chunkSlot{
				text:    ch.Text,
				targets: []chunkTarget{{itemIdx: i, chunkPos: pos}},
			})
		}
	}

	for start := 0; start < len(slots); start += s.maxChunksPerRequest {
		if isCancelled(ctx, rc) {
			return outcome, jobs.ErrJobCancelled
		}
		if err := renewLease(ctx, rc); err != nil {
			return outcome, err
		}

		end := min(start+s.maxChunksPerRequest, len(slots))
		sub := slots[start:end]
		texts := make([]string, len(sub))
		for i, sl := range sub {
			texts[i] = sl.text
		}

		vecs, err := client.EmbedDocuments(ctx, texts)
		if err != nil {
			if isCancelled(ctx, rc) {
				return outcome, jobs.ErrJobCancelled
			}
			s.logger.WarnContext(ctx, "embeddings batch request failed",
				"error_summary", logging.SummarizeError(err.Error(), "embeddings batch request failed"),
				"chunk_count", len(texts),
			)
			return outcome, err
		}
		if err := renewLease(ctx, rc); err != nil {
			return outcome, err
		}
		if len(vecs) != len(sub) {
			return outcome, fmt.Errorf("%w: got %d vectors for %d chunks", ErrInvalidResponse, len(vecs), len(sub))
		}
		for i, vec := range vecs {
			if len(vec) != targetIndex.Dimensions {
				s.mu.Lock()
				s.verifiedDims = len(vec)
				s.mu.Unlock()
				if targetIndex.Status == IndexStatusActive && len(vec) > 0 {
					_, _, _ = s.store.EnsureBuildingIndex(ctx, IndexSpec{
						Model:           s.model,
						Dimensions:      len(vec),
						SimilarityFloor: DefaultIndexSimilarityFloor,
					})
					_ = s.EnqueueBackfill(ctx)
				}
				return outcome, fmt.Errorf("%w: got dimension %d, expected %d for index %d",
					ErrInvalidVector, len(vec), targetIndex.Dimensions, targetIndex.ID)
			}
			sl := sub[i]
			for _, target := range sl.targets {
				prepared[target.itemIdx].vectors[target.chunkPos] = vec
			}
		}
		s.mu.Lock()
		if s.verifiedDims == 0 {
			s.verifiedDims = targetIndex.Dimensions
		}
		s.mu.Unlock()
	}

	// Persist each item's chunks and complete dirty rows (checking dirty_seq).
	for i := range prepared {
		if isCancelled(ctx, rc) {
			return outcome, jobs.ErrJobCancelled
		}
		p := &prepared[i]
		inputs := make([]ChunkInput, len(p.chunks))
		for j, c := range p.chunks {
			inputs[j] = ChunkInput{
				ChunkIndex:  c.Index,
				ChunkHash:   c.Hash,
				ExcerptText: Excerpt(c.Text, DefaultExcerptChars),
				Vector:      p.vectors[j],
			}
		}
		if err := s.store.UpsertItemChunks(ctx, targetIndex.ID, p.item.WorkspaceID, p.item.Kind, p.item.ItemID, p.contentHash, inputs); err != nil {
			outcome.failed++
			s.logger.WarnContext(ctx, "failed to store item embeddings",
				"item_kind", string(p.item.Kind),
				"error_summary", logging.SummarizeError(err.Error(), "store item embeddings failed"),
			)
			if isDirty {
				_ = s.store.DeferDirtyItem(ctx, p.item.WorkspaceID, p.item.Kind, p.item.ItemID, p.item.DirtySeq)
			} else {
				_, _ = s.store.MarkDirty(ctx, p.item.WorkspaceID, p.item.Kind, p.item.ItemID)
			}
			continue
		}
		if isDirty {
			state, err := s.store.CompleteDirtyItem(ctx, p.item.WorkspaceID, p.item.Kind, p.item.ItemID, p.item.DirtySeq)
			if err != nil {
				return outcome, err
			}
			switch state {
			case DirtyCompleteDeleted:
				outcome.embedded++
			case DirtyCompleteRequeued:
				outcome.requeued++
			case DirtyCompleteMissing:
				// Concurrently purged while embedding was in flight; not requeued.
				outcome.skipped++
			}
		} else {
			outcome.embedded++
		}
	}

	return outcome, nil
}

func (s *Service) prepareWorkItem(ctx context.Context, targetIndex Index, it workItem) preparedItem {
	p := preparedItem{item: it}
	prov, ok := s.providerFor(it.Kind)
	if !ok {
		p.failedErr = fmt.Errorf("%w: %s", ErrProviderNotRegistered, it.Kind)
		return p
	}

	text, eligible, err := prov.FetchText(ctx, it.WorkspaceID, it.ItemID)
	if err != nil {
		s.logger.WarnContext(ctx, "failed to fetch item text for embeddings",
			"item_kind", string(it.Kind),
			"error_summary", logging.SummarizeError(err.Error(), "fetch item text failed"),
		)
		p.failedErr = err
		return p
	}
	if !eligible {
		if err := s.store.PurgeItems(ctx, it.WorkspaceID, it.Kind, []string{it.ItemID}); err != nil {
			p.failedErr = err
			return p
		}
		p.purgedOrSkip = true
		return p
	}

	normalized := normalizeDocumentText(text)
	chunks := ChunkText(normalized, DefaultChunkOptions())
	if len(chunks) == 0 {
		if err := s.store.PurgeItems(ctx, it.WorkspaceID, it.Kind, []string{it.ItemID}); err != nil {
			p.failedErr = err
			return p
		}
		p.purgedOrSkip = true
		return p
	}

	contentHash := ContentHash(normalized)
	if ref, exists, err := s.store.GetItemRef(ctx, targetIndex.ID, it.WorkspaceID, it.Kind, it.ItemID); err != nil {
		p.failedErr = err
		return p
	} else if exists && ref.ContentHash == contentHash {
		p.purgedOrSkip = true
		return p
	}

	if linked, err := s.store.LinkExistingContent(ctx, targetIndex.ID, it.WorkspaceID, it.Kind, it.ItemID, contentHash); err != nil {
		p.failedErr = err
		return p
	} else if linked {
		p.purgedOrSkip = true
		return p
	}

	vectors := make([][]float32, len(chunks))
	var missing []int
	for idx, c := range chunks {
		vec, found, err := s.store.GetChunkVectorByHash(ctx, targetIndex.ID, it.WorkspaceID, c.Hash)
		if err != nil {
			p.failedErr = err
			return p
		}
		if found && len(vec) == targetIndex.Dimensions {
			vectors[idx] = vec
			continue
		}
		missing = append(missing, idx)
	}

	p.contentHash = contentHash
	p.chunks = chunks
	p.vectors = vectors
	p.missingIdxs = missing
	return p
}

func (s *Service) handleDrainDirtyJob(ctx context.Context, rc jobs.RunContext) error {
	if !s.enabled || s.isHelperStartFailed() {
		return nil
	}
	if !s.tryAcquireWorker() {
		return jobs.Defer(s.deferDelay, s.isWorkerBusy)
	}
	defer s.releaseWorker(JobKindBackfill)

	if isCancelled(ctx, rc) {
		return jobs.ErrJobCancelled
	}

	client, err := s.currentClient()
	if err != nil {
		if errors.Is(err, ErrHelperNotReady) {
			return jobs.Defer(s.deferDelay, s.isHelperNotReady)
		}
		return summarizeJobError(err, "embeddings client unavailable")
	}

	dirty, err := s.store.ListDirtyItems(ctx, s.batchSize)
	if err != nil {
		return summarizeJobError(err, "list dirty embedding items failed")
	}
	if len(dirty) == 0 {
		hasRemaining, err := s.completeDrainDirtyIfEmpty(ctx, rc, rc.Job.Progress)
		if err != nil {
			return summarizeJobError(err, "complete empty dirty embedding drain failed")
		}
		if hasRemaining {
			return jobs.Defer(s.deferDelay, func() bool { return false })
		}
		return nil
	}

	targetIndex, err := s.ensureWriteTargetIndex(ctx, rc, client)
	if err != nil {
		return summarizeJobError(err, "resolve embedding target index failed")
	}

	var prog DrainProgress
	if len(rc.Job.Progress) > 0 {
		_ = json.Unmarshal(rc.Job.Progress, &prog)
	}
	prog.IndexID = targetIndex.ID

	work := make([]workItem, len(dirty))
	for i, d := range dirty {
		work[i] = workItem{
			WorkspaceID: d.WorkspaceID,
			Kind:        d.ItemKind,
			ItemID:      d.ItemID,
			DirtySeq:    d.DirtySeq,
		}
	}

	outcome, err := s.processItemBatch(ctx, rc, client, targetIndex, work, true)
	if err != nil {
		return summarizeJobError(err, "drain dirty embedding batch failed")
	}

	prog.Attempted += int64(outcome.attempted)
	prog.Completed += int64(outcome.embedded + outcome.skipped)
	prog.Requeued += int64(outcome.requeued)
	prog.Failed += int64(outcome.failed)
	prog.Batches++

	var progRaw json.RawMessage
	if raw, merr := json.Marshal(prog); merr == nil {
		progRaw = raw
	}

	// Atomically check whether embedding_dirty_items is empty and complete the
	// drain job inside the same SQLite write transaction so a concurrent edit +
	// WakeDirtyWorker can never be swallowed by DedupeKey while the finished
	// handler is waiting to mark the job succeeded.
	hasRemaining, err := s.completeDrainDirtyIfEmpty(ctx, rc, progRaw)
	if err != nil {
		return summarizeJobError(err, "check remaining dirty embedding items failed")
	}
	if hasRemaining {
		if rc.UpdateProgress != nil && len(progRaw) > 0 {
			if uerr := rc.UpdateProgress(ctx, progRaw); uerr != nil {
				return uerr
			}
		}
		if outcome.embedded+outcome.skipped+outcome.requeued == 0 && outcome.failed > 0 {
			return errors.New("embeddings dirty batch failed with no completed items")
		}
		return jobs.Defer(s.deferDelay, func() bool { return false })
	}
	return nil
}

func (s *Service) completeDrainDirtyIfEmpty(ctx context.Context, rc jobs.RunContext, progress json.RawMessage) (bool, error) {
	var hasRemaining bool
	err := s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var exists int
		err := q.DB().QueryRowContext(ctx, `SELECT 1 FROM embedding_dirty_items LIMIT 1`).Scan(&exists)
		if err == nil {
			hasRemaining = true
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if rc.CompleteTx != nil {
			return rc.CompleteTx(ctx, q, progress)
		}
		return nil
	})
	return hasRemaining, err
}

func (s *Service) handleSweepOrphansJob(ctx context.Context, rc jobs.RunContext) error {
	if isCancelled(ctx, rc) {
		return jobs.ErrJobCancelled
	}
	res, err := s.store.SweepOrphans(ctx)
	if err != nil {
		return summarizeJobError(err, "sweep embedding orphans failed")
	}
	if rc.UpdateProgress != nil {
		if raw, merr := json.Marshal(OrphanSweepProgress{
			DeletedChunks:     res.DeletedChunks,
			DeletedVectors:    res.DeletedVectors,
			DroppedTables:     res.DroppedTables,
			DeletedDirtyItems: res.DeletedDirtyItems,
		}); merr == nil {
			if uerr := rc.UpdateProgress(ctx, raw); uerr != nil {
				return uerr
			}
		}
	}
	if res.DeletedChunks > 0 || res.DeletedVectors > 0 || res.DroppedTables > 0 || res.DeletedDirtyItems > 0 {
		s.logger.InfoContext(ctx, "swept orphaned embedding artifacts",
			"deleted_chunks", res.DeletedChunks,
			"deleted_vectors", res.DeletedVectors,
			"dropped_tables", res.DroppedTables,
			"deleted_dirty_items", res.DeletedDirtyItems,
		)
	}
	return nil
}

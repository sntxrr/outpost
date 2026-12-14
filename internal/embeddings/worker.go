package embeddings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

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

// nextChunkBatchEnd returns the exclusive end index of the next chunk sub-batch
// starting at start, enforcing maxChunks and (when maxChars > 0) a total rune
// budget (including prefixChars per chunk for models with a document prefix)
// while always allowing at least one chunk per request.
func nextChunkBatchEnd(count int, textAt func(int) string, start, maxChunks, maxChars, prefixChars int) int {
	if maxChunks <= 0 {
		maxChunks = 1
	}
	limit := min(start+maxChunks, count)
	if maxChars <= 0 {
		return limit
	}
	totalChars := 0
	end := start
	for end < limit {
		chunkChars := prefixChars + utf8.RuneCountInString(textAt(end))
		if end > start && totalChars+chunkChars > maxChars {
			break
		}
		totalChars += chunkChars
		end++
	}
	return end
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

func (s *Service) staleGenerationResult(rc jobs.RunContext) error {
	if rc.CancelRequested != nil && rc.CancelRequested() {
		return jobs.ErrJobCancelled
	}
	// Never mark an interrupted or superseded job as succeeded when no explicit
	// cancel request arrived (for example during Service.Close or a race before
	// RequestCancelActiveByKinds commits). Deferring returns it cleanly to
	// queued so it remains resumable on restart or is immediately cancelled by
	// Reconfigure's second cancel pass.
	return jobs.Defer(s.deferDelay, func() bool { return true })
}

// ensureWriteTargetIndex returns the index generation that background indexing
// (dirty-item drain or backfill) should write into for snap.model.
//
// Rules:
//   - If an active index exists with model == snap.model (and matching verified
//     dimensions if already known), write directly into that active index.
//   - Else if a building index exists with model == snap.model, write into it.
//   - Else probe the live endpoint to discover vector dimensions and create a
//     new building index via EnsureBuildingIndex.
//
// Model-switch safety: when an active index exists for an older model A and
// snap.model is B, this returns (or creates) a building index for B while
// leaving active index A untouched. Only the backfill coordinator promotes a
// building index to active once backfill completes.
func (s *Service) ensureWriteTargetIndex(ctx context.Context, rc jobs.RunContext, snap runtimeSnapshot, client *Client) (Index, error) {
	if !s.isGenerationCurrent(snap.generation) {
		return Index{}, errStaleGeneration
	}
	if err := renewLease(ctx, rc); err != nil {
		return Index{}, err
	}

	s.mu.RLock()
	if s.closed || s.generation != snap.generation {
		s.mu.RUnlock()
		return Index{}, errStaleGeneration
	}
	verifiedDims := s.verifiedDims
	needsDimProbe := s.needsDimProbe
	s.mu.RUnlock()

	if needsDimProbe && verifiedDims <= 0 {
		probed, err := client.Probe(ctx)
		if err != nil {
			if !s.isGenerationCurrent(snap.generation) {
				return Index{}, errStaleGeneration
			}
			return Index{}, err
		}
		if !s.isGenerationCurrent(snap.generation) {
			return Index{}, errStaleGeneration
		}
		if err := renewLease(ctx, rc); err != nil {
			return Index{}, err
		}
		verifiedDims = probed
		s.mu.Lock()
		if s.generation == snap.generation {
			s.verifiedDims = probed
			s.needsDimProbe = false
		}
		s.mu.Unlock()
	}

	active, hasActive, err := s.store.GetActiveIndex(ctx)
	if err != nil {
		return Index{}, err
	}
	if hasActive && snap.indexMatches(active) {
		if verifiedDims == 0 || active.Dimensions == verifiedDims {
			return active, nil
		}
	}

	indexes, err := s.store.ListIndexes(ctx)
	if err != nil {
		return Index{}, err
	}
	for _, idx := range indexes {
		if idx.Status == IndexStatusBuilding && snap.indexMatches(idx) {
			if verifiedDims == 0 || idx.Dimensions == verifiedDims {
				if !s.isGenerationCurrent(snap.generation) {
					return Index{}, errStaleGeneration
				}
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
			if !s.isGenerationCurrent(snap.generation) {
				return Index{}, errStaleGeneration
			}
			return Index{}, err
		}
		if !s.isGenerationCurrent(snap.generation) {
			return Index{}, errStaleGeneration
		}
		if err := renewLease(ctx, rc); err != nil {
			return Index{}, err
		}
		dims = probed
		s.mu.Lock()
		if s.generation == snap.generation {
			s.verifiedDims = dims
			s.needsDimProbe = false
		}
		s.mu.Unlock()
	}

	if !s.isGenerationCurrent(snap.generation) {
		return Index{}, errStaleGeneration
	}

	idx, _, err := s.store.EnsureBuildingIndex(ctx, IndexSpec{
		Model:           snap.model,
		Dimensions:      dims,
		SimilarityFloor: snap.profile.SimilarityFloor,
	})
	if err != nil {
		return Index{}, err
	}
	return idx, nil
}

// processItemBatch fetches canonical text, deduplicates content and chunks,
// calls the embedding endpoint in bounded chunk sub-batches (renewing the job
// lease around slow calls), persists each item's vectors to targetIndex as soon
// as all of its chunks are available, and (when dirty) completes or defers each
// dirty row incrementally.
//
// Endpoint-level failures abort the slice and return a non-nil error so the
// job manager retries with backoff instead of advancing checkpoints past
// unembedded items. Items whose chunks finished in earlier sub-batches (or were
// already cached in SQLite) remain persisted so retries skip them with zero
// redundant embedding calls. Per-item fetch/write errors are isolated to that item.
func (s *Service) processItemBatch(
	ctx context.Context,
	rc jobs.RunContext,
	snap runtimeSnapshot,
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
		if !s.isGenerationCurrent(snap.generation) {
			return outcome, errStaleGeneration
		}
		if isCancelled(ctx, rc) {
			return outcome, jobs.ErrJobCancelled
		}
		outcome.attempted++
		p := s.prepareWorkItem(ctx, snap, targetIndex, it)
		if errors.Is(p.failedErr, errStaleGeneration) || !s.isGenerationCurrent(snap.generation) {
			return outcome, errStaleGeneration
		}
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
					if !s.isGenerationCurrent(snap.generation) {
						return outcome, errStaleGeneration
					}
					if isCancelled(ctx, rc) {
						return outcome, jobs.ErrJobCancelled
					}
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
		// Items whose chunks were all cached from SQLite need no embedding calls;
		// persist them immediately so a later failing sub-batch never drops them.
		if len(p.missingIdxs) == 0 {
			if err := s.persistPreparedItem(ctx, rc, snap, targetIndex, &p, isDirty, &outcome); err != nil {
				return outcome, err
			}
			continue
		}
		prepared = append(prepared, p)
	}

	if len(prepared) == 0 {
		return outcome, nil
	}

	// Collect all uncached chunks across the batch, deduplicating identical
	// chunks within the same Workspace so multi-folder copies (such as Gmail
	// All Mail) landing in the same dirty or backfill batch embed only once,
	// then embed in bounded sub-batches so slow endpoints renew leases and
	// flush each item as soon as its final missing chunk completes.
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
	remainingMissing := make([]int, len(prepared))
	for i := range prepared {
		wsID := prepared[i].item.WorkspaceID
		remainingMissing[i] = len(prepared[i].missingIdxs)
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

	maxChunks, maxChars := s.requestBatchLimits(snap.mode)
	prefixChars := utf8.RuneCountInString(snap.profile.DocumentPrefix)
	readyItems := make([]int, 0, len(prepared))
	for start := 0; start < len(slots); {
		if !s.isGenerationCurrent(snap.generation) {
			return outcome, errStaleGeneration
		}
		if isCancelled(ctx, rc) {
			return outcome, jobs.ErrJobCancelled
		}
		if err := renewLease(ctx, rc); err != nil {
			return outcome, err
		}

		end := nextChunkBatchEnd(len(slots), func(i int) string { return slots[i].text }, start, maxChunks, maxChars, prefixChars)
		sub := slots[start:end]
		start = end
		texts := make([]string, len(sub))
		for i, sl := range sub {
			texts[i] = sl.text
		}

		vecs, err := client.EmbedDocuments(ctx, texts)
		if err != nil {
			if !s.isGenerationCurrent(snap.generation) {
				return outcome, errStaleGeneration
			}
			if isCancelled(ctx, rc) {
				return outcome, jobs.ErrJobCancelled
			}
			s.logger.WarnContext(ctx, "embeddings batch request failed",
				"error_summary", logging.SummarizeError(err.Error(), "embeddings batch request failed"),
				"chunk_count", len(texts),
			)
			return outcome, err
		}
		if !s.isGenerationCurrent(snap.generation) {
			return outcome, errStaleGeneration
		}
		if err := renewLease(ctx, rc); err != nil {
			return outcome, err
		}
		if len(vecs) != len(sub) {
			return outcome, fmt.Errorf("%w: got %d vectors for %d chunks", ErrInvalidResponse, len(vecs), len(sub))
		}
		for _, vec := range vecs {
			if len(vec) != targetIndex.Dimensions {
				s.mu.Lock()
				if s.generation == snap.generation {
					s.verifiedDims = len(vec)
				}
				s.mu.Unlock()
				if !s.isGenerationCurrent(snap.generation) {
					return outcome, errStaleGeneration
				}
				if targetIndex.Status == IndexStatusActive && len(vec) > 0 {
					_, _, _ = s.store.EnsureBuildingIndex(ctx, IndexSpec{
						Model:           snap.model,
						Dimensions:      len(vec),
						SimilarityFloor: snap.profile.SimilarityFloor,
					})
					_ = s.EnqueueBackfill(ctx)
				}
				return outcome, fmt.Errorf("%w: got dimension %d, expected %d for index %d",
					ErrInvalidVector, len(vec), targetIndex.Dimensions, targetIndex.ID)
			}
		}

		readyItems = readyItems[:0]
		for i, vec := range vecs {
			sl := sub[i]
			for _, target := range sl.targets {
				prepared[target.itemIdx].vectors[target.chunkPos] = vec
				remainingMissing[target.itemIdx]--
				if remainingMissing[target.itemIdx] == 0 {
					readyItems = append(readyItems, target.itemIdx)
				}
			}
		}
		s.mu.Lock()
		if s.generation == snap.generation && s.verifiedDims == 0 {
			s.verifiedDims = targetIndex.Dimensions
		}
		s.mu.Unlock()

		// Persist every item whose final missing chunk completed in this sub-batch
		// immediately (checking generation and cancellation before every write).
		for _, itemIdx := range readyItems {
			if err := s.persistPreparedItem(ctx, rc, snap, targetIndex, &prepared[itemIdx], isDirty, &outcome); err != nil {
				return outcome, err
			}
		}
	}

	return outcome, nil
}

func (s *Service) persistPreparedItem(
	ctx context.Context,
	rc jobs.RunContext,
	snap runtimeSnapshot,
	targetIndex Index,
	p *preparedItem,
	isDirty bool,
	outcome *batchOutcome,
) error {
	// Always release chunk/vector buffers when leaving so long slices stay
	// memory-bounded even on per-item write errors or aborts.
	defer func() {
		p.chunks = nil
		p.vectors = nil
		p.missingIdxs = nil
	}()

	if !s.isGenerationCurrent(snap.generation) {
		return errStaleGeneration
	}
	if isCancelled(ctx, rc) {
		return jobs.ErrJobCancelled
	}

	profile := snap.profile
	inputs := make([]ChunkInput, len(p.chunks))
	for j, c := range p.chunks {
		inputs[j] = ChunkInput{
			ChunkIndex:  c.Index,
			ChunkHash:   c.Hash,
			ExcerptText: Excerpt(c.Text, DefaultExcerptChars),
			Vector:      p.vectors[j],
		}
	}
	if err := s.store.upsertItemChunksWithProfile(ctx, &profile, targetIndex.ID, p.item.WorkspaceID, p.item.Kind, p.item.ItemID, p.contentHash, inputs); err != nil {
		if !s.isGenerationCurrent(snap.generation) {
			return errStaleGeneration
		}
		if isCancelled(ctx, rc) {
			return jobs.ErrJobCancelled
		}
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
		return nil
	}

	if isDirty {
		state, err := s.store.CompleteDirtyItem(ctx, p.item.WorkspaceID, p.item.Kind, p.item.ItemID, p.item.DirtySeq)
		if err != nil {
			if !s.isGenerationCurrent(snap.generation) {
				return errStaleGeneration
			}
			if isCancelled(ctx, rc) {
				return jobs.ErrJobCancelled
			}
			return err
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
	return nil
}

func (s *Service) prepareWorkItem(ctx context.Context, snap runtimeSnapshot, targetIndex Index, it workItem) preparedItem {
	p := preparedItem{item: it}
	if !s.isGenerationCurrent(snap.generation) {
		p.failedErr = errStaleGeneration
		return p
	}
	prov, ok := s.providerFor(it.Kind)
	if !ok {
		p.failedErr = fmt.Errorf("%w: %s", ErrProviderNotRegistered, it.Kind)
		return p
	}

	text, eligible, err := prov.FetchText(ctx, it.WorkspaceID, it.ItemID)
	if err != nil {
		if !s.isGenerationCurrent(snap.generation) {
			p.failedErr = errStaleGeneration
			return p
		}
		s.logger.WarnContext(ctx, "failed to fetch item text for embeddings",
			"item_kind", string(it.Kind),
			"error_summary", logging.SummarizeError(err.Error(), "fetch item text failed"),
		)
		p.failedErr = err
		return p
	}
	if !s.isGenerationCurrent(snap.generation) {
		p.failedErr = errStaleGeneration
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

	profile := snap.profile
	normalized := normalizeDocumentText(text)
	chunks := ChunkTextForProfile(profile, normalized)
	if len(chunks) == 0 {
		if err := s.store.PurgeItems(ctx, it.WorkspaceID, it.Kind, []string{it.ItemID}); err != nil {
			p.failedErr = err
			return p
		}
		p.purgedOrSkip = true
		return p
	}

	contentHash := ContentHashForProfile(profile, normalized)
	if ref, exists, err := s.store.GetItemRef(ctx, targetIndex.ID, it.WorkspaceID, it.Kind, it.ItemID); err != nil {
		p.failedErr = err
		return p
	} else if exists && ref.ContentHash == contentHash {
		p.purgedOrSkip = true
		return p
	}

	if !s.isGenerationCurrent(snap.generation) {
		p.failedErr = errStaleGeneration
		return p
	}
	if linked, err := s.store.linkExistingContentWithProfile(ctx, &profile, targetIndex.ID, it.WorkspaceID, it.Kind, it.ItemID, contentHash); err != nil {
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
	if !s.tryAcquireWorker() {
		return jobs.Defer(s.deferDelay, s.isWorkerBusy)
	}
	defer s.releaseWorker(JobKindBackfill)

	snap := s.snapshot()
	if !snap.enabled || snap.helperStartFailed || snap.closed {
		return nil
	}

	workCtx, cancelWork := s.withGenerationCancel(ctx, snap)
	defer cancelWork()

	if !s.isGenerationCurrent(snap.generation) {
		return s.staleGenerationResult(rc)
	}
	if isCancelled(workCtx, rc) {
		return jobs.ErrJobCancelled
	}

	client, err := s.currentClientForSnapshot(snap)
	if err != nil {
		if errors.Is(err, errStaleGeneration) {
			return s.staleGenerationResult(rc)
		}
		if errors.Is(err, ErrHelperNotReady) {
			return jobs.Defer(s.deferDelay, s.isHelperNotReady)
		}
		return summarizeJobError(err, "embeddings client unavailable")
	}

	dirty, err := s.store.ListDirtyItems(workCtx, s.batchSize)
	if err != nil {
		if !s.isGenerationCurrent(snap.generation) {
			return s.staleGenerationResult(rc)
		}
		return summarizeJobError(err, "list dirty embedding items failed")
	}
	if len(dirty) == 0 {
		if !s.isGenerationCurrent(snap.generation) {
			return s.staleGenerationResult(rc)
		}
		hasRemaining, err := s.completeDrainDirtyIfEmpty(workCtx, rc, rc.Job.Progress)
		if err != nil {
			return summarizeJobError(err, "complete empty dirty embedding drain failed")
		}
		if hasRemaining {
			return jobs.Defer(s.deferDelay, func() bool { return false })
		}
		return nil
	}

	targetIndex, err := s.ensureWriteTargetIndex(workCtx, rc, snap, client)
	if err != nil {
		if errors.Is(err, errStaleGeneration) {
			return s.staleGenerationResult(rc)
		}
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

	outcome, err := s.processItemBatch(workCtx, rc, snap, client, targetIndex, work, true)
	if err != nil {
		if errors.Is(err, errStaleGeneration) {
			return s.staleGenerationResult(rc)
		}
		return summarizeJobError(err, "drain dirty embedding batch failed")
	}
	if !s.isGenerationCurrent(snap.generation) {
		return s.staleGenerationResult(rc)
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
	hasRemaining, err := s.completeDrainDirtyIfEmpty(workCtx, rc, progRaw)
	if err != nil {
		if !s.isGenerationCurrent(snap.generation) {
			return s.staleGenerationResult(rc)
		}
		return summarizeJobError(err, "check remaining dirty embedding items failed")
	}
	if hasRemaining {
		if rc.UpdateProgress != nil && len(progRaw) > 0 {
			if uerr := rc.UpdateProgress(workCtx, progRaw); uerr != nil {
				if !s.isGenerationCurrent(snap.generation) {
					return s.staleGenerationResult(rc)
				}
				return uerr
			}
		}
		if outcome.embedded+outcome.skipped+outcome.requeued == 0 && outcome.failed > 0 {
			return errors.New("embeddings dirty batch failed with no completed items")
		}
		return jobs.DeferWithProgress(s.deferDelay, func() bool { return false })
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

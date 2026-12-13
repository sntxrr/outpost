package embeddings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"

	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

// BackfillCheckpoint is the durable, privacy-safe progress payload stored in
// jobs.progress_json for embeddings.backfill. It stores strictly opaque IDs,
// item kinds, and counts — never Workspace content, titles, paths, or subjects.
type BackfillCheckpoint struct {
	IndexID        int64          `json:"index_id"`
	CurrentKind    ItemKind       `json:"current_kind,omitempty"`
	Cursor         BackfillCursor `json:"cursor,omitempty"`
	CompletedKinds []ItemKind     `json:"completed_kinds,omitempty"`
	Processed      int64          `json:"processed"`
	Embedded       int64          `json:"embedded"`
	Skipped        int64          `json:"skipped"`
	Failed         int64          `json:"failed"`
	Batches        int64          `json:"batches"`
	Done           bool           `json:"done,omitempty"`
}

func (s *Service) handleBackfillJob(ctx context.Context, rc jobs.RunContext) error {
	if !s.enabled || s.isHelperStartFailed() {
		return nil
	}
	if !s.tryAcquireWorker() {
		return jobs.Defer(s.deferDelay, s.isWorkerBusy)
	}
	defer s.releaseWorker(JobKindDrainDirty)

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

	targetIndex, err := s.ensureWriteTargetIndex(ctx, rc, client)
	if err != nil {
		return summarizeJobError(err, "resolve embedding backfill target index failed")
	}

	cp, err := s.loadBackfillCheckpoint(ctx, rc, targetIndex.ID)
	if err != nil {
		return summarizeJobError(err, "load embedding backfill checkpoint failed")
	}

	providers := s.orderedProviders()
	for _, prov := range providers {
		if isCancelled(ctx, rc) {
			return jobs.ErrJobCancelled
		}
		kind := prov.Kind()
		if slices.Contains(cp.CompletedKinds, kind) {
			continue
		}

		// Reset cursor whenever transitioning to a new ItemKind.
		if cp.CurrentKind != kind {
			cp.CurrentKind = kind
			cp.Cursor = BackfillCursor{}
		}

		batch, err := prov.ListBackfillBatch(ctx, targetIndex.ID, cp.Cursor, s.batchSize)
		if err != nil {
			return summarizeJobError(err, "list embedding backfill batch failed")
		}
		if len(batch) == 0 {
			cp.CompletedKinds = append(cp.CompletedKinds, kind)
			cp.CurrentKind = ""
			cp.Cursor = BackfillCursor{}
			continue
		}

		work := make([]workItem, len(batch))
		for i, b := range batch {
			work[i] = workItem{
				WorkspaceID: b.WorkspaceID,
				Kind:        kind,
				ItemID:      b.ItemID,
			}
		}

		outcome, err := s.processItemBatch(ctx, rc, client, targetIndex, work, false)
		if err != nil {
			return summarizeJobError(err, "embedding backfill batch failed")
		}

		last := batch[len(batch)-1]
		cp.Cursor = BackfillCursor{
			WorkspaceID: last.WorkspaceID,
			ItemID:      last.ItemID,
		}
		cp.Processed += int64(outcome.attempted)
		cp.Embedded += int64(outcome.embedded)
		cp.Skipped += int64(outcome.skipped)
		cp.Failed += int64(outcome.failed)
		cp.Batches++

		moreInKind := len(batch) >= s.batchSize
		if !moreInKind {
			cp.CompletedKinds = append(cp.CompletedKinds, kind)
			cp.CurrentKind = ""
			cp.Cursor = BackfillCursor{}
		}

		// Check if any provider still has remaining work after this slice.
		moreProviders := false
		if moreInKind {
			moreProviders = true
		} else {
			for _, other := range providers {
				if !slices.Contains(cp.CompletedKinds, other.Kind()) {
					moreProviders = true
					break
				}
			}
		}

		if moreProviders {
			if err := s.saveBackfillCheckpoint(ctx, rc, cp); err != nil {
				return err
			}
			if s.onBackfillBatch != nil {
				s.onBackfillBatch(cp)
			}
			if isCancelled(ctx, rc) {
				return jobs.ErrJobCancelled
			}
			// Yield the maintenance worker slot between slices so interactive
			// dirty-item drains, mail polling, and backups never starve, and
			// Admin cancellation is honored promptly between batches.
			return jobs.Defer(s.deferDelay, func() bool { return false })
		}

		// Final slice just completed the last provider; fall through to promote
		// and record final checkpoint.
		if s.onBackfillBatch != nil {
			s.onBackfillBatch(cp)
		}
	}

	if isCancelled(ctx, rc) {
		return jobs.ErrJobCancelled
	}

	if targetIndex.Status == IndexStatusBuilding {
		if _, err := s.store.PromoteIndex(ctx, targetIndex.ID); err != nil {
			return summarizeJobError(err, "promote embedding index failed")
		}
		if _, err := s.store.DropRetiringIndexes(ctx); err != nil {
			s.logger.WarnContext(ctx, "failed to drop retiring embedding indexes after promotion",
				"error_summary", logging.SummarizeError(err.Error(), "drop retiring indexes failed"),
			)
		}
	}

	cp.CurrentKind = ""
	cp.Cursor = BackfillCursor{}
	cp.Done = true
	if err := s.saveBackfillCheckpoint(ctx, rc, cp); err != nil {
		return err
	}
	// If any items encountered per-item errors during backfill, they were
	// re-queued into embedding_dirty_items; wake the dirty worker to retry them.
	if cp.Failed > 0 {
		_ = s.WakeDirtyWorker(ctx)
	}
	return nil
}

func (s *Service) saveBackfillCheckpoint(ctx context.Context, rc jobs.RunContext, cp BackfillCheckpoint) error {
	if rc.UpdateProgress == nil {
		return nil
	}
	raw, err := json.Marshal(cp)
	if err != nil {
		return err
	}
	return rc.UpdateProgress(ctx, raw)
}

func (s *Service) loadBackfillCheckpoint(ctx context.Context, rc jobs.RunContext, targetIndexID int64) (BackfillCheckpoint, error) {
	// 1. Prefer progress already persisted on this running/deferred job.
	if len(rc.Job.Progress) > 0 {
		var cp BackfillCheckpoint
		if err := json.Unmarshal(rc.Job.Progress, &cp); err == nil && cp.IndexID == targetIndexID && !cp.Done {
			return cp, nil
		}
	}

	// 2. Otherwise inspect the most recent prior embeddings.backfill job so a
	// newly enqueued backfill resumes cleanly after a cancellation or failure.
	var raw string
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT progress_json
		FROM jobs
		WHERE kind = ?
		  AND id <> ?
		  AND progress_json IS NOT NULL
		  AND progress_json <> ''
		ORDER BY updated_at DESC, id DESC
		LIMIT 1
	`, JobKindBackfill, rc.Job.ID).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return BackfillCheckpoint{IndexID: targetIndexID}, nil
	}
	if err != nil {
		return BackfillCheckpoint{}, err
	}

	var prev BackfillCheckpoint
	if err := json.Unmarshal([]byte(raw), &prev); err == nil && prev.IndexID == targetIndexID && !prev.Done {
		return prev, nil
	}
	return BackfillCheckpoint{IndexID: targetIndexID}, nil
}

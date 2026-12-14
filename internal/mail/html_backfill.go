package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

// KindHTMLTextBackfill is the one-time maintenance job that extracts
// paragraph-aware plain text into mail_messages.text_body for already-cached
// HTML-only messages whose raw blob still exists on disk.
const KindHTMLTextBackfill = "maintenance.mail_html_text_backfill"

const (
	htmlBackfillStatusPending   = "pending"
	htmlBackfillStatusCompleted = "completed"

	defaultHTMLBackfillBatchSize   = 32
	defaultHTMLBackfillSliceBudget = 25 * time.Second
	defaultHTMLBackfillDeferDelay  = 250 * time.Millisecond
)

// htmlTextBackfillProgress is the privacy-safe progress payload stored in
// jobs.progress_json for maintenance.mail_html_text_backfill. It stores
// strictly opaque IDs and counts — never timestamps, subjects, addresses,
// or message body text.
type htmlTextBackfillProgress struct {
	CursorMessageID    string `json:"cursor_message_id,omitempty"`
	Scanned            int64  `json:"scanned"`
	Updated            int64  `json:"updated"`
	SkippedMissingBlob int64  `json:"skipped_missing_blob"`
	SkippedEmptyText   int64  `json:"skipped_empty_text"`
	Batches            int64  `json:"batches"`
	Done               bool   `json:"done,omitempty"`
}

type htmlBackfillCandidate struct {
	ID            string
	WorkspaceID   string
	ReceivedAt    string
	RawBlobSha256 string
}

func (s *Service) registerHTMLTextBackfillJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	return mgr.Register(KindHTMLTextBackfill, jobs.PoolMaintenance, s.runHTMLTextBackfillJob)
}

// enqueueHTMLTextBackfill queues the one-time HTML-only text extraction
// backfill when durable backfill state is still pending.
func (s *Service) enqueueHTMLTextBackfill(ctx context.Context) error {
	if s.jobs == nil || s.store == nil {
		return nil
	}
	// A database that has not reached the HTML text backfill migration yet
	// (such as an upgrade test) has nothing to backfill.
	var table string
	if s.store.Reader().QueryRowContext(ctx,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mail_html_text_backfill_state'").Scan(&table) != nil {
		return nil
	}
	state, err := s.store.Queries().GetMailHTMLTextBackfillState(ctx)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if state.Status != htmlBackfillStatusPending {
		return nil
	}
	_, err = s.jobs.Enqueue(ctx, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        KindHTMLTextBackfill,
		DedupeKey:   KindHTMLTextBackfill,
		MaxAttempts: 5,
	})
	return err
}

func (s *Service) htmlBackfillSettings() (batchSize int, sliceBudget, deferDelay time.Duration, maxBatches int, onSlice func(htmlTextBackfillProgress)) {
	s.mu.Lock()
	batchSize = s.htmlBackfillBatchSize
	sliceBudget = s.htmlBackfillSliceBudget
	deferDelay = s.htmlBackfillDeferDelay
	maxBatches = s.htmlBackfillMaxBatchesPerSlice
	onSlice = s.onHTMLBackfillSlice
	s.mu.Unlock()
	if batchSize <= 0 {
		batchSize = defaultHTMLBackfillBatchSize
	}
	if sliceBudget <= 0 {
		sliceBudget = defaultHTMLBackfillSliceBudget
	}
	if deferDelay <= 0 {
		deferDelay = defaultHTMLBackfillDeferDelay
	}
	return batchSize, sliceBudget, deferDelay, maxBatches, onSlice
}

func htmlBackfillCancelled(ctx context.Context, rc jobs.RunContext) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if rc.CancelRequested != nil && rc.CancelRequested() {
		return jobs.ErrJobCancelled
	}
	return nil
}

func (s *Service) listHTMLBackfillBatch(ctx context.Context, cursorReceivedAt, cursorMessageID string, batchSize int) ([]htmlBackfillCandidate, error) {
	if cursorMessageID == "" {
		rows, err := s.store.Queries().ListMailHTMLTextBackfillFirstBatch(ctx, int64(batchSize))
		if err != nil {
			return nil, err
		}
		out := make([]htmlBackfillCandidate, len(rows))
		for i, r := range rows {
			out[i] = htmlBackfillCandidate{
				ID:            r.ID,
				WorkspaceID:   r.WorkspaceID,
				ReceivedAt:    r.ReceivedAt,
				RawBlobSha256: r.RawBlobSha256,
			}
		}
		return out, nil
	}
	rows, err := s.store.Queries().ListMailHTMLTextBackfillNextBatch(ctx, sqlcgen.ListMailHTMLTextBackfillNextBatchParams{
		CursorReceivedAt: cursorReceivedAt,
		CursorMessageID:  cursorMessageID,
		BatchLimit:       int64(batchSize),
	})
	if err != nil {
		return nil, err
	}
	out := make([]htmlBackfillCandidate, len(rows))
	for i, r := range rows {
		out[i] = htmlBackfillCandidate{
			ID:            r.ID,
			WorkspaceID:   r.WorkspaceID,
			ReceivedAt:    r.ReceivedAt,
			RawBlobSha256: r.RawBlobSha256,
		}
	}
	return out, nil
}

// runHTMLTextBackfillJob scans already-stored HTML-only messages
// (body_fetched = 1, has_html = 1, blank text_body) in bounded batches using a
// durable (received_at, id) cursor. It reads raw blobs outside write
// transactions, re-extracts paragraph-aware plain text into text_body (firing
// mail_fts and the gated embedding dirty trigger automatically), wakes the
// embeddings dirty worker when any rows update, renews its job lease per batch,
// and yields the maintenance worker slot via jobs.Defer after each slice budget
// so mail polling is never starved.
func (s *Service) runHTMLTextBackfillJob(ctx context.Context, rc jobs.RunContext) error {
	if s.store == nil {
		return nil
	}
	if err := htmlBackfillCancelled(ctx, rc); err != nil {
		return err
	}
	state, err := s.store.Queries().GetMailHTMLTextBackfillState(ctx)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && state.Status == htmlBackfillStatusCompleted) {
		return nil
	}
	if err != nil {
		return err
	}
	bs, err := s.BlobStore()
	if err != nil {
		return err
	}

	batchSize, sliceBudget, deferDelay, maxBatches, onSlice := s.htmlBackfillSettings()
	sliceStart := s.clock.Now()
	batchesInSlice := 0

	var totalBatches int64
	if len(rc.Job.Progress) > 0 {
		var prev htmlTextBackfillProgress
		if json.Unmarshal(rc.Job.Progress, &prev) == nil {
			totalBatches = prev.Batches
		}
	}

	type extractedUpdate struct {
		workspaceID   string
		messageID     string
		rawBlobSHA256 string
		textBody      string
		snippet       string
	}

	for {
		if err := htmlBackfillCancelled(ctx, rc); err != nil {
			return err
		}

		rows, err := s.listHTMLBackfillBatch(ctx, state.CursorReceivedAt, state.CursorMessageID, batchSize)
		if err != nil {
			return err
		}

		if len(rows) == 0 {
			nowStr := db.FormatTime(s.clock.Now().UTC())
			state.Status = htmlBackfillStatusCompleted
			state.UpdatedAt = nowStr
			progress := htmlTextBackfillProgress{
				CursorMessageID:    state.CursorMessageID,
				Scanned:            state.ScannedCount,
				Updated:            state.UpdatedCount,
				SkippedMissingBlob: state.SkippedMissingBlobCount,
				SkippedEmptyText:   state.SkippedEmptyTextCount,
				Batches:            totalBatches,
				Done:               true,
			}
			progressJSON, err := json.Marshal(progress)
			if err != nil {
				return err
			}
			err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				if err := q.UpsertMailHTMLTextBackfillState(ctx, sqlcgen.UpsertMailHTMLTextBackfillStateParams{
					Status:                  state.Status,
					CursorReceivedAt:        state.CursorReceivedAt,
					CursorMessageID:         state.CursorMessageID,
					ScannedCount:            state.ScannedCount,
					UpdatedCount:            state.UpdatedCount,
					SkippedMissingBlobCount: state.SkippedMissingBlobCount,
					SkippedEmptyTextCount:   state.SkippedEmptyTextCount,
					UpdatedAt:               state.UpdatedAt,
				}); err != nil {
					return err
				}
				if rc.UpdateProgressTx != nil {
					return rc.UpdateProgressTx(ctx, q, progressJSON)
				}
				return nil
			})
			if err != nil {
				return err
			}
			if rc.UpdateProgressTx == nil && rc.UpdateProgress != nil {
				if err := rc.UpdateProgress(ctx, progressJSON); err != nil {
					return err
				}
			}
			if onSlice != nil {
				onSlice(progress)
			}
			return nil
		}

		if rc.RenewLease != nil {
			if err := rc.RenewLease(ctx); err != nil {
				return err
			}
		}

		updates := make([]extractedUpdate, 0, len(rows))
		var batchMissing, batchEmpty int64
		for _, row := range rows {
			if err := htmlBackfillCancelled(ctx, rc); err != nil {
				return err
			}
			release := s.holdBlob(row.WorkspaceID, row.RawBlobSha256)
			raw, getErr := bs.Get(row.WorkspaceID, row.RawBlobSha256)
			release()
			if getErr != nil {
				if errors.Is(getErr, ErrBlobNotFound) || errors.Is(getErr, ErrBlobCorrupt) || errors.Is(getErr, ErrInvalidBlobKey) {
					batchMissing++
					continue
				}
				return getErr
			}
			parsed, parseErr := ParseMIME(raw)
			if parseErr != nil || parsed.TextBody == "" {
				batchEmpty++
				continue
			}
			updates = append(updates, extractedUpdate{
				workspaceID:   row.WorkspaceID,
				messageID:     row.ID,
				rawBlobSHA256: row.RawBlobSha256,
				textBody:      parsed.TextBody,
				snippet:       parsed.Snippet,
			})
		}

		last := rows[len(rows)-1]
		done := len(rows) < batchSize
		nextStatus := htmlBackfillStatusPending
		if done {
			nextStatus = htmlBackfillStatusCompleted
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		var (
			batchUpdated int64
			progress     htmlTextBackfillProgress
			progressJSON []byte
		)
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			batchUpdated = 0
			for _, u := range updates {
				n, uerr := q.BackfillMailMessageHTMLText(ctx, sqlcgen.BackfillMailMessageHTMLTextParams{
					TextBody:      u.textBody,
					Snippet:       u.snippet,
					UpdatedAt:     nowStr,
					WorkspaceID:   u.workspaceID,
					ID:            u.messageID,
					RawBlobSha256: u.rawBlobSHA256,
				})
				if uerr != nil {
					return uerr
				}
				batchUpdated += n
			}
			nextScanned := state.ScannedCount + int64(len(rows))
			nextUpdated := state.UpdatedCount + batchUpdated
			nextMissing := state.SkippedMissingBlobCount + batchMissing
			nextEmpty := state.SkippedEmptyTextCount + batchEmpty
			if err := q.UpsertMailHTMLTextBackfillState(ctx, sqlcgen.UpsertMailHTMLTextBackfillStateParams{
				Status:                  nextStatus,
				CursorReceivedAt:        last.ReceivedAt,
				CursorMessageID:         last.ID,
				ScannedCount:            nextScanned,
				UpdatedCount:            nextUpdated,
				SkippedMissingBlobCount: nextMissing,
				SkippedEmptyTextCount:   nextEmpty,
				UpdatedAt:               nowStr,
			}); err != nil {
				return err
			}
			progress = htmlTextBackfillProgress{
				CursorMessageID:    last.ID,
				Scanned:            nextScanned,
				Updated:            nextUpdated,
				SkippedMissingBlob: nextMissing,
				SkippedEmptyText:   nextEmpty,
				Batches:            totalBatches + 1,
				Done:               done,
			}
			var merr error
			progressJSON, merr = json.Marshal(progress)
			if merr != nil {
				return merr
			}
			if rc.UpdateProgressTx != nil {
				return rc.UpdateProgressTx(ctx, q, progressJSON)
			}
			return nil
		})
		if err != nil {
			return err
		}
		if rc.UpdateProgressTx == nil && rc.UpdateProgress != nil {
			if err := rc.UpdateProgress(ctx, progressJSON); err != nil {
				return err
			}
		}

		state.Status = nextStatus
		state.CursorReceivedAt = last.ReceivedAt
		state.CursorMessageID = last.ID
		state.ScannedCount = progress.Scanned
		state.UpdatedCount = progress.Updated
		state.SkippedMissingBlobCount = progress.SkippedMissingBlob
		state.SkippedEmptyTextCount = progress.SkippedEmptyText
		state.UpdatedAt = nowStr
		totalBatches = progress.Batches
		batchesInSlice++

		if batchUpdated > 0 {
			s.wakeEmbeddingsDirtyWorker(ctx)
		}
		if onSlice != nil {
			onSlice(progress)
		}

		if done {
			return nil
		}
		if (maxBatches > 0 && batchesInSlice >= maxBatches) || s.clock.Now().Sub(sliceStart) >= sliceBudget {
			return jobs.DeferWithProgress(deferDelay, nil)
		}
	}
}

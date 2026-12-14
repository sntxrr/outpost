package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

const (
	// KindSearchArchivePurge is the batched maintenance job that clears
	// archived_text = 1 plain text and embedding vectors when a User turns off
	// search_all_mail for an IMAP Mail Account.
	KindSearchArchivePurge = "maintenance.mail_search_archive_purge"

	// KindSearchArchiveBackfill is the maintenance job kind for the resumable
	// IMAP full-history mail text archive backfill (implemented in #819).
	KindSearchArchiveBackfill = "maintenance.mail_search_archive_backfill"

	// SearchArchiveStatusIdle reports that no full-history archive backfill or
	// purge is currently active.
	SearchArchiveStatusIdle = "idle"
	// SearchArchiveStatusRunning reports that full-history archive indexing is
	// queued or actively running.
	SearchArchiveStatusRunning = "running"
	// SearchArchiveStatusPaused reports that full-history archive indexing is
	// paused (for example after reaching the daily download byte budget).
	SearchArchiveStatusPaused = "paused"
	// SearchArchiveStatusCompleted reports that all eligible older messages
	// have been indexed for search.
	SearchArchiveStatusCompleted = "completed"
	// SearchArchiveStatusPurging reports that archived plain text and vectors
	// are being purged in bounded batches after turning the setting off.
	SearchArchiveStatusPurging = "purging"

	defaultSearchArchivePurgeBatchSize   = 64
	defaultSearchArchivePurgeSliceBudget = 20 * time.Second
	defaultSearchArchivePurgeDeferDelay  = 250 * time.Millisecond
	defaultSearchArchivePurgeRetryDelay  = 5 * time.Minute
)

// MailAccountSearchArchive reports read-only full-history mail search archive
// progress for an IMAP Mail Account. Progress is stored in
// mail_search_archive_state rather than mail_accounts so background updates
// never bump mail_accounts.version or trigger 412 ETag conflicts in Settings.
type MailAccountSearchArchive struct {
	Status       string `json:"status" enum:"idle,running,paused,completed,purging" doc:"Current full-history mail search archive state."`
	IndexedCount int64  `json:"indexed_count" minimum:"0" doc:"Number of older messages indexed for search in the current run."`
	TotalCount   int64  `json:"total_count" minimum:"0" doc:"Estimated total older messages to index for search in the current run."`
}

type searchArchivePurgePayload struct {
	AccountID string `json:"account_id"`
}

// searchArchivePurgeProgress is the privacy-safe progress payload stored in
// jobs.progress_json for maintenance.mail_search_archive_purge. It contains
// strictly opaque IDs and counts — never subjects, addresses, body text, or
// timestamps.
type searchArchivePurgeProgress struct {
	AccountID string `json:"account_id"`
	Purged    int64  `json:"purged"`
	Batches   int64  `json:"batches"`
	Done      bool   `json:"done,omitempty"`
}

// searchArchiveOpTracker tracks cancel funcs for active per-account archive
// backfill slices so turning search_all_mail off interrupts an in-flight slice
// for that account immediately without cancelling other accounts.
type searchArchiveOpTracker struct {
	mu     sync.Mutex
	nextID uint64
	byAcct map[string]map[uint64]context.CancelFunc
}

func (s *Service) trackSearchArchiveOp(parent context.Context, accountID string) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	if accountID == "" {
		return ctx, cancel
	}
	t := &s.archiveBackfillOps
	t.mu.Lock()
	t.nextID++
	opID := t.nextID
	if t.byAcct == nil {
		t.byAcct = make(map[string]map[uint64]context.CancelFunc)
	}
	if t.byAcct[accountID] == nil {
		t.byAcct[accountID] = make(map[uint64]context.CancelFunc)
	}
	t.byAcct[accountID][opID] = cancel
	t.mu.Unlock()
	var once sync.Once
	return ctx, func() {
		once.Do(func() {
			cancel()
			t.mu.Lock()
			delete(t.byAcct[accountID], opID)
			if len(t.byAcct[accountID]) == 0 {
				delete(t.byAcct, accountID)
			}
			t.mu.Unlock()
		})
	}
}

func (s *Service) cancelSearchArchiveBackfill(accountID string) {
	if s == nil || accountID == "" {
		return
	}
	t := &s.archiveBackfillOps
	t.mu.Lock()
	var cancels []context.CancelFunc
	for _, fn := range t.byAcct[accountID] {
		cancels = append(cancels, fn)
	}
	t.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}

	s.mu.Lock()
	hook := s.onCancelSearchArchiveBackfill
	delete(s.archiveSkipped, accountID)
	s.mu.Unlock()
	if hook != nil {
		hook(accountID)
	}
}

func searchArchivePurgeDedupeKey(accountID string) string {
	return KindSearchArchivePurge + ":" + accountID
}

func searchArchiveBackfillAccountDedupeKey(accountID string) string {
	return KindSearchArchiveBackfill + ":" + accountID
}

func searchArchiveFromState(protocol string, state *sqlcgen.MailSearchArchiveState) *MailAccountSearchArchive {
	if protocol != protocolIMAP {
		return nil
	}
	if state == nil {
		return &MailAccountSearchArchive{
			Status:       SearchArchiveStatusIdle,
			IndexedCount: 0,
			TotalCount:   0,
		}
	}
	status := state.Status
	if status == "" {
		status = SearchArchiveStatusIdle
	}
	return &MailAccountSearchArchive{
		Status:       status,
		IndexedCount: state.IndexedCount,
		TotalCount:   state.TotalCount,
	}
}

func (s *Service) registerSearchArchivePurgeJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	if err := mgr.Register(KindSearchArchivePurge, jobs.PoolMaintenance, s.runSearchArchivePurgeJob); err != nil {
		return err
	}
	return mgr.RegisterOnFailed(KindSearchArchivePurge, s.onSearchArchivePurgeFailedTx)
}

// onSearchArchivePurgeFailedTx re-schedules a delayed purge job when a
// non-cancelled purge exhausts its attempts while the account is still in
// 'purging' state, so a transient failure never leaves Settings stuck on
// "purging" until restart. Admin cancellations are respected without re-queuing.
func (s *Service) onSearchArchivePurgeFailedTx(ctx context.Context, q *sqlcgen.Queries, job jobs.Job, cause error) error {
	if s.jobs == nil || errors.Is(cause, jobs.ErrJobCancelled) || job.WorkspaceID == "" {
		return nil
	}
	var payload searchArchivePurgePayload
	if len(job.Payload) == 0 || json.Unmarshal(job.Payload, &payload) != nil || payload.AccountID == "" {
		return nil
	}
	state, err := q.GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
		WorkspaceID:   job.WorkspaceID,
		MailAccountID: payload.AccountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if state.Status != SearchArchiveStatusPurging {
		return nil
	}
	return s.enqueueSearchArchivePurgeAtTx(ctx, q, job.WorkspaceID, payload.AccountID, s.clock.Now().UTC().Add(defaultSearchArchivePurgeRetryDelay))
}

// enqueuePendingSearchArchivePurges ensures any account left in 'purging' state
// (for example after a crash or Admin job cancel) resumes its purge on startup.
func (s *Service) enqueuePendingSearchArchivePurges(ctx context.Context) error {
	if s.jobs == nil || s.store == nil {
		return nil
	}
	// Pre-migration databases (such as upgrade fixtures) have no archive state table yet.
	var table string
	if s.store.Reader().QueryRowContext(ctx,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mail_search_archive_state'").Scan(&table) != nil {
		return nil
	}
	rows, err := s.store.Queries().ListPurgingMailSearchArchiveStates(ctx)
	if err != nil {
		return err
	}
	for _, r := range rows {
		payload, err := json.Marshal(searchArchivePurgePayload{
			AccountID: r.MailAccountID,
		})
		if err != nil {
			return err
		}
		if _, err := s.jobs.Enqueue(ctx, jobs.EnqueueInput{
			WorkspaceID: r.WorkspaceID,
			Pool:        jobs.PoolMaintenance,
			Kind:        KindSearchArchivePurge,
			DedupeKey:   searchArchivePurgeDedupeKey(r.MailAccountID),
			Payload:     payload,
			MaxAttempts: 5,
		}); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) enqueueSearchArchivePurgeTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) error {
	return s.enqueueSearchArchivePurgeAtTx(ctx, q, workspaceID, accountID, time.Time{})
}

func (s *Service) enqueueSearchArchivePurgeAtTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, runAt time.Time) error {
	if s.jobs == nil {
		return nil
	}
	payload, err := json.Marshal(searchArchivePurgePayload{
		AccountID: accountID,
	})
	if err != nil {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Pool:        jobs.PoolMaintenance,
		Kind:        KindSearchArchivePurge,
		DedupeKey:   searchArchivePurgeDedupeKey(accountID),
		Payload:     payload,
		MaxAttempts: 5,
		RunAt:       runAt,
	})
	return err
}

// enqueueSearchArchiveBackfillTx enqueues the single Instance-wide resumable
// IMAP full-history text archive backfill job inside WriteTx when
// search_all_mail turns on (without an active purge) or when a purge finishes
// with pending_rebackfill = 1.
func (s *Service) enqueueSearchArchiveBackfillTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) error {
	s.mu.Lock()
	hook := s.onEnqueueSearchArchiveBackfill
	s.mu.Unlock()
	if hook != nil {
		return hook(ctx, q, workspaceID, accountID)
	}
	return s.enqueueSearchArchiveBackfillDefaultTx(ctx, q)
}

// cancelSearchArchiveBackfillTx cancels any active archive backfill job for
// accountID inside WriteTx: any per-account backfill job for accountID, plus
// the Instance-wide backfill job when no other Mail Account still has
// search_all_mail enabled.
func (s *Service) cancelSearchArchiveBackfillTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) error {
	if s.jobs == nil {
		return nil
	}
	cancelByDedupe := func(wsID, dedupeKey string) error {
		active, err := q.GetActiveJobByDedupeKey(ctx, sqlcgen.GetActiveJobByDedupeKeyParams{
			Column1:   wsID,
			DedupeKey: sql.NullString{String: dedupeKey, Valid: true},
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if active.Kind != KindSearchArchiveBackfill {
			return nil
		}
		_, _, err = s.jobs.CancelJobTx(ctx, q, active.ID)
		if errors.Is(err, jobs.ErrJobNotCancellable) || errors.Is(err, jobs.ErrJobNotFound) {
			return nil
		}
		return err
	}

	if err := cancelByDedupe(workspaceID, searchArchiveBackfillAccountDedupeKey(accountID)); err != nil {
		return err
	}

	otherEnabled, err := q.CountOtherMailAccountsWithSearchAllMail(ctx, accountID)
	if err != nil {
		return err
	}
	if otherEnabled == 0 {
		if err := cancelByDedupe("", KindSearchArchiveBackfill); err != nil {
			return err
		}
	}
	return nil
}

// transitionSearchAllMailTx coordinates mail_search_archive_state, backfill
// cancellation/enqueuing, and purge enqueuing atomically inside UpdateAccount's
// WriteTx. Returns the resulting state row and whether post-commit in-memory
// backfill cancellation should fire.
func (s *Service) transitionSearchAllMailTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, accountID string,
	prevEnabled, nextEnabled bool,
	nextGeneration int64,
	nowStr string,
) (*sqlcgen.MailSearchArchiveState, bool, error) {
	existing, err := q.GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	var hasExisting bool
	switch {
	case err == nil:
		hasExisting = true
	case errors.Is(err, sql.ErrNoRows):
		hasExisting = false
	default:
		return nil, false, err
	}

	if prevEnabled == nextEnabled {
		if !hasExisting {
			return nil, false, nil
		}
		return &existing, false, nil
	}

	// Preserve daily IMAP download budget counters across toggles so rapid
	// OFF -> ON cycling cannot bypass provider daily byte limits.
	dailyBytesUsed := existing.DailyBytesUsed
	dailyBudgetDay := existing.DailyBudgetDay

	if !nextEnabled {
		// Turning OFF: cancel any active archive backfill for this account,
		// record purging state, and enqueue the batched maintenance purge job
		// without scanning or deleting messages inside the HTTP PATCH tx.
		if err := s.cancelSearchArchiveBackfillTx(ctx, q, workspaceID, accountID); err != nil {
			return nil, false, err
		}
		saved, err := q.UpsertMailSearchArchiveState(ctx, sqlcgen.UpsertMailSearchArchiveStateParams{
			MailAccountID:     accountID,
			WorkspaceID:       workspaceID,
			Status:            SearchArchiveStatusPurging,
			IndexedCount:      0,
			TotalCount:        0,
			CursorReceivedAt:  "",
			CursorMessageID:   "",
			DailyBytesUsed:    dailyBytesUsed,
			DailyBudgetDay:    dailyBudgetDay,
			PurgeGeneration:   nextGeneration,
			PendingRebackfill: 0,
			UpdatedAt:         nowStr,
		})
		if err != nil {
			return nil, false, err
		}
		if err := s.enqueueSearchArchivePurgeTx(ctx, q, workspaceID, accountID); err != nil {
			return nil, false, err
		}
		return &saved, true, nil
	}

	// Turning ON: check whether a purge from an earlier turn-off is still in
	// flight. If so, record pending_rebackfill = 1 and wait for the purge job
	// to finish cleanly before starting a new backfill.
	purgeActive := hasExisting && existing.Status == SearchArchiveStatusPurging
	if !purgeActive && s.jobs != nil {
		if _, err := q.GetActiveJobByDedupeKey(ctx, sqlcgen.GetActiveJobByDedupeKeyParams{
			Column1:   workspaceID,
			DedupeKey: sql.NullString{String: searchArchivePurgeDedupeKey(accountID), Valid: true},
		}); err == nil {
			purgeActive = true
		} else if !errors.Is(err, sql.ErrNoRows) {
			return nil, false, err
		}
	}

	if purgeActive {
		purgeGen := existing.PurgeGeneration
		saved, err := q.UpsertMailSearchArchiveState(ctx, sqlcgen.UpsertMailSearchArchiveStateParams{
			MailAccountID:     accountID,
			WorkspaceID:       workspaceID,
			Status:            SearchArchiveStatusPurging,
			IndexedCount:      0,
			TotalCount:        0,
			CursorReceivedAt:  "",
			CursorMessageID:   "",
			DailyBytesUsed:    dailyBytesUsed,
			DailyBudgetDay:    dailyBudgetDay,
			PurgeGeneration:   purgeGen,
			PendingRebackfill: 1,
			UpdatedAt:         nowStr,
		})
		if err != nil {
			return nil, false, err
		}
		// Ensure a purge job exists (idempotent via DedupeKey) so a previously
		// interrupted purge finishes and triggers the pending re-backfill.
		if err := s.enqueueSearchArchivePurgeTx(ctx, q, workspaceID, accountID); err != nil {
			return nil, false, err
		}
		return &saved, false, nil
	}

	saved, err := q.UpsertMailSearchArchiveState(ctx, sqlcgen.UpsertMailSearchArchiveStateParams{
		MailAccountID:     accountID,
		WorkspaceID:       workspaceID,
		Status:            SearchArchiveStatusRunning,
		IndexedCount:      0,
		TotalCount:        0,
		CursorReceivedAt:  "",
		CursorMessageID:   "",
		DailyBytesUsed:    dailyBytesUsed,
		DailyBudgetDay:    dailyBudgetDay,
		PurgeGeneration:   existing.PurgeGeneration,
		PendingRebackfill: 0,
		UpdatedAt:         nowStr,
	})
	if err != nil {
		return nil, false, err
	}
	if err := s.enqueueSearchArchiveBackfillTx(ctx, q, workspaceID, accountID); err != nil {
		return nil, false, err
	}
	return &saved, false, nil
}

func (s *Service) searchArchivePurgeSettings() (batchSize int, sliceBudget, deferDelay time.Duration, maxBatches int, onSlice func(searchArchivePurgeProgress)) {
	s.mu.Lock()
	batchSize = s.searchArchivePurgeBatchSize
	sliceBudget = s.searchArchivePurgeSliceBudget
	deferDelay = s.searchArchivePurgeDeferDelay
	maxBatches = s.searchArchivePurgeMaxBatchesPerSlice
	onSlice = s.onSearchArchivePurgeSlice
	s.mu.Unlock()
	if batchSize <= 0 {
		batchSize = defaultSearchArchivePurgeBatchSize
	}
	if sliceBudget <= 0 {
		sliceBudget = defaultSearchArchivePurgeSliceBudget
	}
	if deferDelay <= 0 {
		deferDelay = defaultSearchArchivePurgeDeferDelay
	}
	return batchSize, sliceBudget, deferDelay, maxBatches, onSlice
}

func searchArchiveCancelled(ctx context.Context, rc jobs.RunContext) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if rc.CancelRequested != nil && rc.CancelRequested() {
		return jobs.ErrJobCancelled
	}
	return nil
}

// runSearchArchivePurgeJob clears archived_text = 1 plain text and embedding
// vectors for one Mail Account in bounded batches with lease renewal and
// cooperative slice yielding (jobs.Defer). It never touches naturally aged-out
// or User-opened mail (archived_text = 0), preserves all headers/flags/folders/
// dates/threading, removes embedding_item_refs/dirty rows/unreferenced chunks
// via embeddings.PurgeItemsTx regardless of whether embeddings are enabled
// (keeping shared chunks referenced by other copies such as Gmail All Mail),
// and atomically hands off to a pending re-backfill when a quick ON -> OFF ->
// ON sequence occurred while the purge was running.
func (s *Service) runSearchArchivePurgeJob(ctx context.Context, rc jobs.RunContext) error {
	if s.store == nil {
		return nil
	}
	if err := searchArchiveCancelled(ctx, rc); err != nil {
		return err
	}
	var payload searchArchivePurgePayload
	if len(rc.Job.Payload) > 0 {
		if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil {
			return jobs.Permanent(fmt.Errorf("mail search archive purge: invalid payload: %w", err))
		}
	}
	workspaceID := rc.Job.WorkspaceID
	accountID := payload.AccountID
	if workspaceID == "" || accountID == "" {
		return jobs.Permanent(errors.New("mail search archive purge: workspace_id and account_id are required"))
	}

	batchSize, sliceBudget, deferDelay, maxBatches, onSlice := s.searchArchivePurgeSettings()
	sliceStart := s.clock.Now()
	batchesInSlice := 0

	var totalPurged, totalBatches int64
	if len(rc.Job.Progress) > 0 {
		var prev searchArchivePurgeProgress
		if json.Unmarshal(rc.Job.Progress, &prev) == nil {
			totalPurged = prev.Purged
			totalBatches = prev.Batches
		}
	}

	for {
		if err := searchArchiveCancelled(ctx, rc); err != nil {
			return err
		}
		if rc.RenewLease != nil {
			if err := rc.RenewLease(ctx); err != nil {
				return err
			}
		}

		var (
			finished     bool
			batchCleared int64
			progress     searchArchivePurgeProgress
			progressJSON []byte
		)
		err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			finished = false
			batchCleared = 0
			nowStr := db.FormatTime(s.clock.Now().UTC())

			ids, err := q.ListArchivedMailMessageIDsForPurge(ctx, sqlcgen.ListArchivedMailMessageIDsForPurgeParams{
				WorkspaceID:   workspaceID,
				MailAccountID: accountID,
				BatchLimit:    int64(batchSize),
			})
			if err != nil {
				return err
			}

			if len(ids) == 0 {
				// All archived_text = 1 rows for this account are gone.
				// Atomically finalize archive state (and start any pending
				// re-backfill) in the same transaction as job completion so a
				// concurrent PATCH can never race with purge completion.
				acct, aerr := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
					WorkspaceID: workspaceID,
					ID:          accountID,
				})
				switch {
				case errors.Is(aerr, sql.ErrNoRows):
					// Account was deleted; cascade already removed its state.
				case aerr != nil:
					return aerr
				default:
					state, serr := q.GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
						WorkspaceID:   workspaceID,
						MailAccountID: accountID,
					})
					if serr != nil && !errors.Is(serr, sql.ErrNoRows) {
						return serr
					}
					hasState := serr == nil

					var (
						nextStatus   = SearchArchiveStatusIdle
						rebackfill   bool
						updateStatus = true
					)
					if acct.SearchAllMail != 0 {
						if !hasState || state.Status == SearchArchiveStatusPurging || state.PendingRebackfill != 0 {
							nextStatus = SearchArchiveStatusRunning
							rebackfill = true
						} else {
							updateStatus = false
						}
					}
					if updateStatus {
						if _, err := q.UpsertMailSearchArchiveState(ctx, sqlcgen.UpsertMailSearchArchiveStateParams{
							MailAccountID:     accountID,
							WorkspaceID:       workspaceID,
							Status:            nextStatus,
							IndexedCount:      0,
							TotalCount:        0,
							CursorReceivedAt:  "",
							CursorMessageID:   "",
							DailyBytesUsed:    state.DailyBytesUsed,
							DailyBudgetDay:    state.DailyBudgetDay,
							PurgeGeneration:   state.PurgeGeneration,
							PendingRebackfill: 0,
							UpdatedAt:         nowStr,
						}); err != nil {
							return err
						}
					}
					if rebackfill {
						if err := s.enqueueSearchArchiveBackfillTx(ctx, q, workspaceID, accountID); err != nil {
							return err
						}
					}
				}

				progress = searchArchivePurgeProgress{
					AccountID: accountID,
					Purged:    totalPurged,
					Batches:   totalBatches,
					Done:      true,
				}
				var merr error
				progressJSON, merr = json.Marshal(progress)
				if merr != nil {
					return merr
				}
				finished = true
				if rc.CompleteTx != nil {
					return rc.CompleteTx(ctx, q, progressJSON)
				}
				if rc.UpdateProgressTx != nil {
					return rc.UpdateProgressTx(ctx, q, progressJSON)
				}
				return nil
			}

			clearedIDs := make([]string, 0, len(ids))
			for _, msgID := range ids {
				n, cerr := q.ClearArchivedMailMessageText(ctx, sqlcgen.ClearArchivedMailMessageTextParams{
					UpdatedAt:     nowStr,
					WorkspaceID:   workspaceID,
					MailAccountID: accountID,
					ID:            msgID,
				})
				if cerr != nil {
					return cerr
				}
				if n > 0 {
					batchCleared += n
					clearedIDs = append(clearedIDs, msgID)
				}
			}

			// Purge embedding_item_refs, pending embedding_dirty_items
			// (including any row inserted by mark_mail_embedding_dirty_update
			// during the UPDATE above), and unreferenced embedding_chunks/vec0
			// rows regardless of whether embeddings are currently enabled.
			if len(clearedIDs) > 0 {
				if err := embeddings.PurgeItemsTx(ctx, q.DB(), workspaceID, embeddings.ItemKindMail, clearedIDs); err != nil {
					return err
				}
			}

			progress = searchArchivePurgeProgress{
				AccountID: accountID,
				Purged:    totalPurged + batchCleared,
				Batches:   totalBatches + 1,
				Done:      false,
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
		if rc.UpdateProgressTx == nil && rc.UpdateProgress != nil && !(finished && rc.CompleteTx != nil) {
			if err := rc.UpdateProgress(ctx, progressJSON); err != nil {
				return err
			}
		}

		totalPurged = progress.Purged
		totalBatches = progress.Batches
		if !finished {
			batchesInSlice++
		}
		if onSlice != nil {
			onSlice(progress)
		}
		if finished {
			return nil
		}
		if (maxBatches > 0 && batchesInSlice >= maxBatches) || s.clock.Now().Sub(sliceStart) >= sliceBudget {
			return jobs.DeferWithProgress(deferDelay, nil)
		}
	}
}

package jobs

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

// QueueCounts summarizes how many jobs in one worker queue (pool) are in each
// lifecycle state.
type QueueCounts struct {
	Queue     Pool
	Queued    int64
	Running   int64
	Failed    int64
	Cancelled int64
	Succeeded int64
}

// AdminJobSummary is the privacy-safe metadata returned to Admins for one
// background job. It intentionally omits payload, Workspace ID, dedupe key,
// lease owner, and raw progress/error strings.
type AdminJobSummary struct {
	ID                string
	Kind              string
	Pool              Pool
	Status            Status
	Attempts          int64
	MaxAttempts       int64
	CancelRequestedAt *time.Time
	ClearedAt         *time.Time
	ErrorSummary      *string
	RunAt             time.Time
	CreatedAt         time.Time
	UpdatedAt         time.Time
	UpdatedAtRaw      string
}

// AdminListFilter selects a keyset page of AdminJobSummary entries.
type AdminListFilter struct {
	Status     Status
	Pool       Pool
	BeforeTime string
	BeforeID   string
	Limit      int64
}

// ValidStatus reports whether raw is a known job lifecycle status.
func ValidStatus(raw string) bool {
	switch Status(raw) {
	case StatusQueued, StatusRunning, StatusSucceeded, StatusFailed, StatusCancelled:
		return true
	default:
		return false
	}
}

// ValidPool reports whether raw is a registered worker pool name.
func ValidPool(raw string) bool {
	switch Pool(raw) {
	case PoolIO, PoolMaintenance:
		return true
	default:
		return false
	}
}

// AdminSummaryFromJob converts a Job into its privacy-safe AdminJobSummary
// with a redacted error summary.
func AdminSummaryFromJob(job Job) AdminJobSummary {
	var errSummary *string
	if job.LastError != nil && strings.TrimSpace(*job.LastError) != "" {
		redacted := RedactErrorSummary(*job.LastError)
		if redacted != "" {
			errSummary = &redacted
		}
	}
	return AdminJobSummary{
		ID:                job.ID,
		Kind:              job.Kind,
		Pool:              job.Pool,
		Status:            job.Status,
		Attempts:          job.Attempts,
		MaxAttempts:       job.MaxAttempts,
		CancelRequestedAt: job.CancelRequestedAt,
		ClearedAt:         job.ClearedAt,
		ErrorSummary:      errSummary,
		RunAt:             job.RunAt.UTC(),
		CreatedAt:         job.CreatedAt.UTC(),
		UpdatedAt:         job.UpdatedAt.UTC(),
		UpdatedAtRaw:      db.FormatTime(job.UpdatedAt.UTC()),
	}
}

// QueueCounts returns per-queue job counts across all registered worker pools.
func (m *Manager) QueueCounts(ctx context.Context) ([]QueueCounts, error) {
	return m.QueueCountsTx(ctx, m.store.Queries())
}

// QueueCountsTx returns per-queue job counts using the supplied Queries handle
// (for consistent read snapshots alongside paginated job listings).
func (m *Manager) QueueCountsTx(ctx context.Context, q *sqlcgen.Queries) ([]QueueCounts, error) {
	rows, err := q.CountAdminJobsByPoolAndStatus(ctx)
	if err != nil {
		return nil, fmt.Errorf("jobs: count admin jobs: %w", err)
	}

	byPool := map[Pool]*QueueCounts{
		PoolIO:          {Queue: PoolIO},
		PoolMaintenance: {Queue: PoolMaintenance},
	}
	for _, r := range rows {
		p := Pool(r.Pool)
		entry, ok := byPool[p]
		if !ok {
			entry = &QueueCounts{Queue: p}
			byPool[p] = entry
		}
		switch Status(r.Status) {
		case StatusQueued:
			entry.Queued += r.JobCount
		case StatusRunning:
			entry.Running += r.JobCount
		case StatusFailed:
			entry.Failed += r.JobCount
		case StatusCancelled:
			entry.Cancelled += r.JobCount
		case StatusSucceeded:
			entry.Succeeded += r.JobCount
		}
	}

	order := make([]Pool, 0, len(byPool))
	for p := range byPool {
		order = append(order, p)
	}
	slices.SortFunc(order, func(a, b Pool) int {
		// Always show io and maintenance first in deterministic order.
		rank := func(p Pool) int {
			switch p {
			case PoolIO:
				return 0
			case PoolMaintenance:
				return 1
			default:
				return 2
			}
		}
		if ra, rb := rank(a), rank(b); ra != rb {
			return ra - rb
		}
		return strings.Compare(string(a), string(b))
	})

	out := make([]QueueCounts, 0, len(order))
	for _, p := range order {
		out = append(out, *byPool[p])
	}
	return out, nil
}

// ListAdminJobsTx returns up to filter.Limit privacy-safe job summaries ordered
// newest-updated first, using keyset pagination on (updated_at, id).
func (m *Manager) ListAdminJobsTx(ctx context.Context, q *sqlcgen.Queries, filter AdminListFilter) ([]AdminJobSummary, error) {
	beforeTime := filter.BeforeTime
	beforeID := filter.BeforeID
	if beforeTime == "" {
		beforeTime = "~"
		beforeID = "~"
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = 50
	}

	switch {
	case filter.Pool != "" && filter.Status == StatusFailed:
		rows, err := q.ListAdminFailedJobsByPool(ctx, sqlcgen.ListAdminFailedJobsByPoolParams{
			Pool:       string(filter.Pool),
			BeforeTime: beforeTime,
			BeforeID:   beforeID,
			PageSize:   limit,
		})
		if err != nil {
			return nil, fmt.Errorf("jobs: list admin failed jobs by pool: %w", err)
		}
		out := make([]AdminJobSummary, 0, len(rows))
		for _, r := range rows {
			item, err := adminSummaryFromCols(r.ID, r.Pool, r.Kind, r.Status, r.Attempts, r.MaxAttempts, r.RunAt, r.LastError, r.CancelRequestedAt, r.ClearedAt, r.CreatedAt, r.UpdatedAt)
			if err != nil {
				return nil, err
			}
			out = append(out, item)
		}
		return out, nil

	case filter.Pool != "" && filter.Status != "":
		rows, err := q.ListAdminJobsByPoolAndStatus(ctx, sqlcgen.ListAdminJobsByPoolAndStatusParams{
			Pool:       string(filter.Pool),
			Status:     string(filter.Status),
			BeforeTime: beforeTime,
			BeforeID:   beforeID,
			PageSize:   limit,
		})
		if err != nil {
			return nil, fmt.Errorf("jobs: list admin jobs by pool and status: %w", err)
		}
		out := make([]AdminJobSummary, 0, len(rows))
		for _, r := range rows {
			item, err := adminSummaryFromCols(r.ID, r.Pool, r.Kind, r.Status, r.Attempts, r.MaxAttempts, r.RunAt, r.LastError, r.CancelRequestedAt, r.ClearedAt, r.CreatedAt, r.UpdatedAt)
			if err != nil {
				return nil, err
			}
			out = append(out, item)
		}
		return out, nil

	case filter.Pool != "":
		rows, err := q.ListAdminJobsByPool(ctx, sqlcgen.ListAdminJobsByPoolParams{
			Pool:       string(filter.Pool),
			BeforeTime: beforeTime,
			BeforeID:   beforeID,
			PageSize:   limit,
		})
		if err != nil {
			return nil, fmt.Errorf("jobs: list admin jobs by pool: %w", err)
		}
		out := make([]AdminJobSummary, 0, len(rows))
		for _, r := range rows {
			item, err := adminSummaryFromCols(r.ID, r.Pool, r.Kind, r.Status, r.Attempts, r.MaxAttempts, r.RunAt, r.LastError, r.CancelRequestedAt, r.ClearedAt, r.CreatedAt, r.UpdatedAt)
			if err != nil {
				return nil, err
			}
			out = append(out, item)
		}
		return out, nil

	case filter.Status == StatusFailed:
		rows, err := q.ListAdminFailedJobs(ctx, sqlcgen.ListAdminFailedJobsParams{
			BeforeTime: beforeTime,
			BeforeID:   beforeID,
			PageSize:   limit,
		})
		if err != nil {
			return nil, fmt.Errorf("jobs: list admin failed jobs: %w", err)
		}
		out := make([]AdminJobSummary, 0, len(rows))
		for _, r := range rows {
			item, err := adminSummaryFromCols(r.ID, r.Pool, r.Kind, r.Status, r.Attempts, r.MaxAttempts, r.RunAt, r.LastError, r.CancelRequestedAt, r.ClearedAt, r.CreatedAt, r.UpdatedAt)
			if err != nil {
				return nil, err
			}
			out = append(out, item)
		}
		return out, nil

	case filter.Status != "":
		rows, err := q.ListAdminJobsByStatus(ctx, sqlcgen.ListAdminJobsByStatusParams{
			Status:     string(filter.Status),
			BeforeTime: beforeTime,
			BeforeID:   beforeID,
			PageSize:   limit,
		})
		if err != nil {
			return nil, fmt.Errorf("jobs: list admin jobs by status: %w", err)
		}
		out := make([]AdminJobSummary, 0, len(rows))
		for _, r := range rows {
			item, err := adminSummaryFromCols(r.ID, r.Pool, r.Kind, r.Status, r.Attempts, r.MaxAttempts, r.RunAt, r.LastError, r.CancelRequestedAt, r.ClearedAt, r.CreatedAt, r.UpdatedAt)
			if err != nil {
				return nil, err
			}
			out = append(out, item)
		}
		return out, nil

	default:
		rows, err := q.ListAdminJobs(ctx, sqlcgen.ListAdminJobsParams{
			BeforeTime: beforeTime,
			BeforeID:   beforeID,
			PageSize:   limit,
		})
		if err != nil {
			return nil, fmt.Errorf("jobs: list admin jobs: %w", err)
		}
		out := make([]AdminJobSummary, 0, len(rows))
		for _, r := range rows {
			item, err := adminSummaryFromCols(r.ID, r.Pool, r.Kind, r.Status, r.Attempts, r.MaxAttempts, r.RunAt, r.LastError, r.CancelRequestedAt, r.ClearedAt, r.CreatedAt, r.UpdatedAt)
			if err != nil {
				return nil, err
			}
			out = append(out, item)
		}
		return out, nil
	}
}

func adminSummaryFromCols(
	jobID, pool, kind, status string,
	attempts, maxAttempts int64,
	runAtRaw string,
	lastErr, cancelReqRaw, clearedAtRaw sql.NullString,
	createdAtRaw, updatedAtRaw string,
) (AdminJobSummary, error) {
	runAt, err := time.Parse(time.RFC3339Nano, runAtRaw)
	if err != nil {
		return AdminJobSummary{}, fmt.Errorf("jobs: parse run_at %q: %w", runAtRaw, err)
	}
	createdAt, err := time.Parse(time.RFC3339Nano, createdAtRaw)
	if err != nil {
		return AdminJobSummary{}, fmt.Errorf("jobs: parse created_at %q: %w", createdAtRaw, err)
	}
	updatedAt, err := time.Parse(time.RFC3339Nano, updatedAtRaw)
	if err != nil {
		return AdminJobSummary{}, fmt.Errorf("jobs: parse updated_at %q: %w", updatedAtRaw, err)
	}
	var cancelReq *time.Time
	if cancelReqRaw.Valid && cancelReqRaw.String != "" {
		ts, err := time.Parse(time.RFC3339Nano, cancelReqRaw.String)
		if err != nil {
			return AdminJobSummary{}, fmt.Errorf("jobs: parse cancel_requested_at %q: %w", cancelReqRaw.String, err)
		}
		utc := ts.UTC()
		cancelReq = &utc
	}
	var clearedAt *time.Time
	if clearedAtRaw.Valid && clearedAtRaw.String != "" {
		ts, err := time.Parse(time.RFC3339Nano, clearedAtRaw.String)
		if err != nil {
			return AdminJobSummary{}, fmt.Errorf("jobs: parse cleared_at %q: %w", clearedAtRaw.String, err)
		}
		utc := ts.UTC()
		clearedAt = &utc
	}
	var errSummary *string
	if lastErr.Valid && strings.TrimSpace(lastErr.String) != "" {
		redacted := RedactErrorSummary(lastErr.String)
		if redacted != "" {
			errSummary = &redacted
		}
	}
	return AdminJobSummary{
		ID:                jobID,
		Kind:              kind,
		Pool:              Pool(pool),
		Status:            Status(status),
		Attempts:          attempts,
		MaxAttempts:       maxAttempts,
		CancelRequestedAt: cancelReq,
		ClearedAt:         clearedAt,
		ErrorSummary:      errSummary,
		RunAt:             runAt.UTC(),
		CreatedAt:         createdAt.UTC(),
		UpdatedAt:         updatedAt.UTC(),
		UpdatedAtRaw:      updatedAtRaw,
	}, nil
}

// RetryJobTx re-queues a failed job inside an existing Store.WriteTx. Workers
// and event subscribers are notified only after the transaction commits.
func (m *Manager) RetryJobTx(ctx context.Context, q *sqlcgen.Queries, jobID string) (Job, error) {
	if !id.IsValid(id.PrefixJob, jobID) {
		return Job{}, ErrJobNotFound
	}
	existing, err := q.GetJobByID(ctx, jobID)
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, ErrJobNotFound
	}
	if err != nil {
		return Job{}, fmt.Errorf("jobs: get job for retry: %w", err)
	}
	if Status(existing.Status) != StatusFailed {
		return Job{}, ErrJobNotRetryable
	}
	if existing.ClearedAt.Valid && existing.ClearedAt.String != "" {
		return Job{}, ErrJobCleared
	}
	// Jobs with an OnFailed hook settle their owning domain record when they
	// fail (for example mail_outbox entries for mail.send_message) and must be
	// retried through their domain workflow rather than a raw job requeue.
	if m.onFailedFor(existing.Kind) != nil {
		return Job{}, ErrJobNotRetryable
	}

	nowStr := db.FormatTime(m.clock.Now().UTC())
	row, err := q.AdminRetryFailedJob(ctx, sqlcgen.AdminRetryFailedJobParams{
		RunAt:     nowStr,
		UpdatedAt: nowStr,
		ID:        jobID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, ErrJobBusy
	}
	if err != nil {
		return Job{}, fmt.Errorf("jobs: retry failed job: %w", err)
	}
	retried, err := jobFromRow(row)
	if err != nil {
		return Job{}, err
	}
	db.AfterCommit(ctx, func() {
		m.notifyUpdated(retried)
		m.wakePool(retried.Pool)
	})
	return retried, nil
}

// ClearJobTx marks a single failed job as cleared (acknowledged) inside an
// existing Store.WriteTx. Cleared jobs leave the Admin Failed list and Failed
// queue count and cannot be retried afterwards. Admin stream subscribers are
// notified only after the transaction commits.
func (m *Manager) ClearJobTx(ctx context.Context, q *sqlcgen.Queries, jobID string) (Job, error) {
	if !id.IsValid(id.PrefixJob, jobID) {
		return Job{}, ErrJobNotFound
	}
	existing, err := q.GetJobByID(ctx, jobID)
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, ErrJobNotFound
	}
	if err != nil {
		return Job{}, fmt.Errorf("jobs: get job for clear: %w", err)
	}
	if Status(existing.Status) != StatusFailed || (existing.ClearedAt.Valid && existing.ClearedAt.String != "") {
		return Job{}, ErrJobNotClearable
	}

	nowStr := db.FormatTime(m.clock.Now().UTC())
	row, err := q.AdminClearFailedJob(ctx, sqlcgen.AdminClearFailedJobParams{
		ClearedAt: sql.NullString{String: nowStr, Valid: true},
		ID:        jobID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, ErrJobNotClearable
	}
	if err != nil {
		return Job{}, fmt.Errorf("jobs: clear failed job: %w", err)
	}
	cleared, err := jobFromRow(row)
	if err != nil {
		return Job{}, err
	}
	db.AfterCommit(ctx, func() {
		m.notifyAdminUpdated(cleared)
	})
	return cleared, nil
}

// ClearAllFailedJobsTx marks every uncleared failed job across all queues as
// cleared inside an existing Store.WriteTx. Returns the number of jobs cleared
// and the clearing timestamp. Admin stream subscribers are notified after
// commit when at least one job was cleared.
func (m *Manager) ClearAllFailedJobsTx(ctx context.Context, q *sqlcgen.Queries) (int64, time.Time, error) {
	now := m.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	count, err := q.AdminClearAllFailedJobs(ctx, sql.NullString{String: nowStr, Valid: true})
	if err != nil {
		return 0, time.Time{}, fmt.Errorf("jobs: clear all failed jobs: %w", err)
	}
	if count > 0 {
		sampleRow, err := q.GetLatestClearedAdminJob(ctx, sql.NullString{String: nowStr, Valid: true})
		if err != nil {
			return 0, time.Time{}, fmt.Errorf("jobs: load cleared job sample: %w", err)
		}
		sample, err := jobFromRow(sampleRow)
		if err != nil {
			return 0, time.Time{}, err
		}
		db.AfterCommit(ctx, func() {
			m.notifyAdminJobsCleared(sample, count, now)
		})
	}
	return count, now, nil
}

// CancelJobTx cancels a queued job immediately, or marks a running job to stop
// at its next cooperative checkpoint, inside an existing Store.WriteTx.
// Returns the updated job and its status prior to cancellation.
func (m *Manager) CancelJobTx(ctx context.Context, q *sqlcgen.Queries, jobID string) (Job, Status, error) {
	if !id.IsValid(id.PrefixJob, jobID) {
		return Job{}, "", ErrJobNotFound
	}
	existing, err := q.GetJobByID(ctx, jobID)
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, "", ErrJobNotFound
	}
	if err != nil {
		return Job{}, "", fmt.Errorf("jobs: get job for cancel: %w", err)
	}

	prevStatus := Status(existing.Status)
	now := m.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	switch prevStatus {
	case StatusQueued:
		row, err := q.AdminCancelQueuedJob(ctx, sqlcgen.AdminCancelQueuedJobParams{
			UpdatedAt: nowStr,
			ID:        jobID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return Job{}, "", ErrJobNotCancellable
		}
		if err != nil {
			return Job{}, "", fmt.Errorf("jobs: cancel queued job: %w", err)
		}
		cancelled, err := jobFromRow(row)
		if err != nil {
			return Job{}, "", err
		}
		db.AfterCommit(ctx, func() {
			m.notifyUpdated(cancelled)
		})
		m.reschedulePeriodicTx(ctx, q, cancelled, now)
		if onFail := m.onFailedFor(cancelled.Kind); onFail != nil {
			if hookErr := onFail(ctx, q, cancelled, ErrJobCancelled); hookErr != nil {
				if ctx.Err() != nil {
					return Job{}, "", fmt.Errorf("jobs: on-failed hook for cancelled job: %w", hookErr)
				}
				m.logger.Error("on-failed hook failed during queued job cancel", "job_id", cancelled.ID, "kind", cancelled.Kind, "error", hookErr)
			}
		}
		return cancelled, prevStatus, nil

	case StatusRunning:
		row, err := q.AdminRequestCancelRunningJob(ctx, sqlcgen.AdminRequestCancelRunningJobParams{
			CancelRequestedAt: sql.NullString{String: nowStr, Valid: true},
			UpdatedAt:         nowStr,
			ID:                jobID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return Job{}, "", ErrJobNotCancellable
		}
		if err != nil {
			return Job{}, "", fmt.Errorf("jobs: request cancel running job: %w", err)
		}
		updated, err := jobFromRow(row)
		if err != nil {
			return Job{}, "", err
		}
		db.AfterCommit(ctx, func() {
			m.notifyUpdated(updated)
			m.markRunningCancelRequested(updated.ID)
		})
		return updated, prevStatus, nil

	default:
		return Job{}, "", ErrJobNotCancellable
	}
}

// RedactErrorSummary produces an allowlisted, privacy-safe summary of a raw job
// error. Job lifecycle errors keep their fixed wording; everything else goes
// through logging.SummarizeError, the same allowlist the Admin log tail uses,
// so secrets, hostnames, addresses, file paths, mail subjects and folder names
// never reach Admin responses, streams, or logs.
func RedactErrorSummary(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case lower == "":
		return ""
	case strings.Contains(lower, "job lease expired after max attempts"):
		return "job lease expired after max attempts"
	case strings.Contains(lower, "no registered handler for job kind"):
		return "no registered handler for job kind"
	case strings.Contains(lower, "job handler panicked"):
		return "job handler panicked (" + logging.RedactedValue + ")"
	case strings.Contains(lower, "jobs: cancelled"):
		return "job cancelled"
	case strings.Contains(lower, "owner not active") || strings.Contains(lower, "account suspended"):
		return "job skipped because account is not active"
	}
	return logging.SummarizeError(raw, "job execution failed")
}

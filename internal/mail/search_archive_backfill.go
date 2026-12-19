package mail

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-message"
	_ "github.com/emersion/go-message/charset"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// Provider-aware daily IMAP download byte budgets (settled in Stage 1 #806).
	// Both default to 500 MiB/day, well below Gmail's ~2.5 GB/day lockout limit.
	defaultSearchArchiveGmailDailyBudgetBytes   int64 = 500 << 20
	defaultSearchArchiveGenericDailyBudgetBytes int64 = 500 << 20

	defaultSearchArchiveBackfillBatchSize     = 20
	defaultSearchArchiveBackfillBatchMaxBytes = 4 << 20 // 4 MiB estimated bytes per IMAP fetch sub-batch
	defaultSearchArchiveBackfillBatchTimeout  = 10 * time.Second
	defaultSearchArchiveBackfillSliceBudget   = 25 * time.Second
	defaultSearchArchiveBackfillDeferDelay    = 250 * time.Millisecond
	defaultSearchArchiveBackfillRetryDelay    = 5 * time.Minute
	searchArchiveLeaseRenewInterval           = 5 * time.Second
	maxArchiveSkippedPerAccount               = 4096
)

// searchArchiveBackfillAdminProgress is the privacy-safe progress payload
// stored in jobs.progress_json for the Instance-wide
// maintenance.mail_search_archive_backfill job. It contains strictly opaque
// IDs and integer counts — never subjects, addresses, body text, or timestamps.
type searchArchiveBackfillAdminProgress struct {
	LastAccountID     string `json:"last_account_id,omitempty"`
	AccountsActive    int64  `json:"accounts_active"`
	AccountsPaused    int64  `json:"accounts_paused"`
	AccountsCompleted int64  `json:"accounts_completed"`
	Indexed           int64  `json:"indexed"`
	Deduped           int64  `json:"deduped"`
	Skipped           int64  `json:"skipped"`
	FetchedBytes      int64  `json:"fetched_bytes"`
	Batches           int64  `json:"batches"`
	Done              bool   `json:"done,omitempty"`
}

// searchArchiveBackfillWorkspaceProgress is the per-Workspace progress payload
// published via job.updated SSE events to the owning Workspace so Settings ->
// Mail can stream live archive indexing progress without bumping
// mail_accounts.version. Contains strictly opaque IDs and counts.
type searchArchiveBackfillWorkspaceProgress struct {
	AccountID    string `json:"account_id"`
	Status       string `json:"status"`
	IndexedCount int64  `json:"indexed_count"`
	TotalCount   int64  `json:"total_count"`
}

type searchArchiveBackfillConfig struct {
	batchSize     int
	batchMaxBytes int64
	batchTimeout  time.Duration
	sliceBudget   time.Duration
	deferDelay    time.Duration
	maxBatches    int
	selectRW      bool
	onSlice       func(searchArchiveBackfillAdminProgress)
	beforeStore   func(ctx context.Context, accountID string)
	onIMAPFetch   func(accountID string, uid imap.UID, section []int)
}

type archiveBackfillCandidate struct {
	ID                string
	FolderID          string
	FolderImapName    string
	Uidvalidity       int64
	Uid               int64
	ReceivedAt        string
	MessageIDHeader   string
	SizeBytes         int64
	BodyStructureJson string
	BodyFetched       int64
	HasHtml           int64
}

func archiveSkipKey(row archiveBackfillCandidate) string {
	return row.ID + ":" + strconv.FormatInt(row.Uidvalidity, 10) + ":" + strconv.FormatInt(row.Uid, 10)
}

func (s *Service) isArchiveSkipped(accountID, key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.archiveSkipped == nil {
		return false
	}
	_, ok := s.archiveSkipped[accountID][key]
	return ok
}

func (s *Service) rememberArchiveSkipped(accountID, key string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.archiveSkipped == nil {
		s.archiveSkipped = make(map[string]map[string]struct{})
	}
	m := s.archiveSkipped[accountID]
	if m == nil || len(m) >= maxArchiveSkippedPerAccount {
		m = make(map[string]struct{}, 64)
		s.archiveSkipped[accountID] = m
	}
	m[key] = struct{}{}
}

func (s *Service) registerSearchArchiveBackfillJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	if err := mgr.Register(KindSearchArchiveBackfill, jobs.PoolMaintenance, s.runSearchArchiveBackfillJob); err != nil {
		return err
	}
	return mgr.RegisterOnFailed(KindSearchArchiveBackfill, s.onSearchArchiveBackfillFailedTx)
}

// onSearchArchiveBackfillFailedTx re-schedules a delayed Instance-wide backfill
// job when a non-cancelled failure exhausts attempts while at least one enabled
// account still has pending archive work.
func (s *Service) onSearchArchiveBackfillFailedTx(ctx context.Context, q *sqlcgen.Queries, _ jobs.Job, cause error) error {
	if s.jobs == nil || errors.Is(cause, jobs.ErrJobCancelled) {
		return nil
	}
	pending, err := q.CountPendingMailSearchArchiveBackfillAccounts(ctx)
	if err != nil || pending == 0 {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        KindSearchArchiveBackfill,
		DedupeKey:   KindSearchArchiveBackfill,
		MaxAttempts: 5,
		RunAt:       s.clock.Now().UTC().Add(defaultSearchArchiveBackfillRetryDelay),
	})
	return err
}

// enqueuePendingSearchArchiveBackfill ensures any opted-in IMAP account with
// incomplete archive backfill resumes from its saved cursor after a restart.
func (s *Service) enqueuePendingSearchArchiveBackfill(ctx context.Context) error {
	if s.jobs == nil || s.store == nil {
		return nil
	}
	var table string
	if s.store.Reader().QueryRowContext(ctx,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mail_search_archive_state'").Scan(&table) != nil {
		return nil
	}
	pending, err := s.store.Queries().CountPendingMailSearchArchiveBackfillAccounts(ctx)
	if err != nil || pending == 0 {
		return err
	}
	_, err = s.jobs.Enqueue(ctx, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        KindSearchArchiveBackfill,
		DedupeKey:   KindSearchArchiveBackfill,
		MaxAttempts: 5,
	})
	return err
}

func (s *Service) enqueueSearchArchiveBackfillDefaultTx(ctx context.Context, q *sqlcgen.Queries) error {
	return s.enqueueSearchArchiveBackfillTxWithWake(ctx, q, true)
}

func (s *Service) enqueueSearchArchiveBackfillTxWithWake(ctx context.Context, q *sqlcgen.Queries, wakeIfDeferred bool) error {
	if s.jobs == nil {
		return nil
	}
	job, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        KindSearchArchiveBackfill,
		DedupeKey:   KindSearchArchiveBackfill,
		MaxAttempts: 5,
	})
	if err != nil {
		return err
	}
	// Wake a deferred-until-midnight Instance-wide job only when an account
	// that is actually eligible to run right now needs it.
	if wakeIfDeferred && job.Status == jobs.StatusQueued && job.RunAt.After(s.clock.Now().UTC()) {
		if err := s.jobs.RunNowTx(ctx, q, "", KindSearchArchiveBackfill); err != nil {
			return err
		}
	}
	return nil
}

// wakeSearchArchiveAfterSync ensures an opted-in IMAP account picks up newly
// synced headers-only messages (such as cache-full skipped in-window arrivals,
// newly discovered folders, or messages synced after enabling search_all_mail)
// without resetting indexed_count to 0, without re-fetching skipped messages,
// and without waking a budget-paused job before UTC midnight.
func (s *Service) wakeSearchArchiveAfterSync(ctx context.Context, workspaceID, accountID, prevLastSyncedAt string) {
	if s == nil || s.store == nil || s.jobs == nil {
		return
	}
	today := s.clock.Now().UTC().Format("2006-01-02")
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		acct, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
			WorkspaceID: workspaceID,
			ID:          accountID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if acct.Protocol != protocolIMAP || acct.SearchAllMail == 0 || acct.State == accountStatePaused {
			return nil
		}
		state, serr := q.GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
		})
		if errors.Is(serr, sql.ErrNoRows) {
			return s.enqueueSearchArchiveBackfillTx(ctx, q, workspaceID, accountID)
		}
		if serr != nil {
			return serr
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		switch state.Status {
		case SearchArchiveStatusPurging:
			return nil
		case SearchArchiveStatusRunning, SearchArchiveStatusPaused:
			// If this sync inserted new eligible headers-only messages above
			// the current cursor, rewind the cursor while preserving
			// indexed_count and daily budget counters so mid-run arrivals
			// above the cursor are never orphaned.
			if state.CursorMessageID != "" {
				newAbove, err := q.CountNewEligibleMailAboveCursorSinceSync(ctx, sqlcgen.CountNewEligibleMailAboveCursorSinceSyncParams{
					WorkspaceID:      workspaceID,
					MailAccountID:    accountID,
					MaxSizeBytes:     maxBlobDecompressedBytes,
					SinceCreatedAt:   prevLastSyncedAt,
					CursorReceivedAt: state.CursorReceivedAt,
					CursorMessageID:  state.CursorMessageID,
				})
				if err != nil {
					return err
				}
				if newAbove > 0 {
					nextTotal := max(state.TotalCount+newAbove, state.IndexedCount+newAbove)
					if _, err := q.UpdateMailSearchArchiveProgress(ctx, sqlcgen.UpdateMailSearchArchiveProgressParams{
						Status:             state.Status,
						IndexedCount:       state.IndexedCount,
						TotalCount:         nextTotal,
						CursorReceivedAt:   "",
						CursorMessageID:    "",
						DailyBytesUsed:     state.DailyBytesUsed,
						DailyBudgetDay:     state.DailyBudgetDay,
						UpdatedAt:          nowStr,
						WorkspaceID:        workspaceID,
						MailAccountID:      accountID,
						ExpectedGeneration: acct.SearchAllMailGeneration,
					}); err != nil {
						return err
					}
				}
			}
			// Never wake a deferred-until-midnight job for an account whose
			// daily budget is already exhausted for today.
			if state.Status == SearchArchiveStatusPaused && state.DailyBudgetDay == today {
				return s.enqueueSearchArchiveBackfillTxWithWake(ctx, q, false)
			}
			return s.enqueueSearchArchiveBackfillTx(ctx, q, workspaceID, accountID)
		case SearchArchiveStatusCompleted:
			newCount, err := q.CountNewEligibleMailSinceSync(ctx, sqlcgen.CountNewEligibleMailSinceSyncParams{
				WorkspaceID:    workspaceID,
				MailAccountID:  accountID,
				MaxSizeBytes:   maxBlobDecompressedBytes,
				SinceCreatedAt: prevLastSyncedAt,
			})
			if err != nil || newCount == 0 {
				return err
			}
			// Preserve indexed_count and increment total_count by the newly
			// arrived eligible rows so Settings never resets to "0 of N".
			nextTotal := max(state.TotalCount+newCount, state.IndexedCount+newCount)
			n, err := q.UpdateMailSearchArchiveProgress(ctx, sqlcgen.UpdateMailSearchArchiveProgressParams{
				Status:             SearchArchiveStatusRunning,
				IndexedCount:       state.IndexedCount,
				TotalCount:         nextTotal,
				CursorReceivedAt:   "",
				CursorMessageID:    "",
				DailyBytesUsed:     state.DailyBytesUsed,
				DailyBudgetDay:     state.DailyBudgetDay,
				UpdatedAt:          nowStr,
				WorkspaceID:        workspaceID,
				MailAccountID:      accountID,
				ExpectedGeneration: acct.SearchAllMailGeneration,
			})
			if err != nil || n == 0 {
				return err
			}
			return s.enqueueSearchArchiveBackfillTx(ctx, q, workspaceID, accountID)
		default:
			return nil
		}
	})
	if err != nil && ctx.Err() == nil {
		s.logger.Warn("mail: wake search archive after sync failed",
			"account_id", accountID,
			"error_summary", logging.SummarizeError(err.Error(), "wake search archive failed"),
		)
	}
}

func (s *Service) searchArchiveBackfillConfig() searchArchiveBackfillConfig {
	s.mu.Lock()
	cfg := searchArchiveBackfillConfig{
		batchSize:     s.searchArchiveBackfillBatchSize,
		batchMaxBytes: s.searchArchiveBackfillBatchMaxBytes,
		batchTimeout:  s.searchArchiveBackfillBatchTimeout,
		sliceBudget:   s.searchArchiveBackfillSliceBudget,
		deferDelay:    s.searchArchiveBackfillDeferDelay,
		maxBatches:    s.searchArchiveBackfillMaxBatchesPerSlice,
		selectRW:      s.searchArchiveSelectReadWrite,
		onSlice:       s.onSearchArchiveBackfillSlice,
		beforeStore:   s.beforeSearchArchiveBackfillStore,
		onIMAPFetch:   s.onSearchArchiveBackfillIMAPFetch,
	}
	s.mu.Unlock()
	if cfg.batchSize <= 0 {
		cfg.batchSize = defaultSearchArchiveBackfillBatchSize
	}
	if cfg.batchMaxBytes <= 0 {
		cfg.batchMaxBytes = defaultSearchArchiveBackfillBatchMaxBytes
	}
	if cfg.batchTimeout <= 0 {
		cfg.batchTimeout = defaultSearchArchiveBackfillBatchTimeout
	}
	if cfg.sliceBudget <= 0 {
		cfg.sliceBudget = defaultSearchArchiveBackfillSliceBudget
	}
	if cfg.deferDelay <= 0 {
		cfg.deferDelay = defaultSearchArchiveBackfillDeferDelay
	}
	return cfg
}

func (s *Service) searchArchiveDailyByteBudget(provider, imapHost string) int64 {
	s.mu.Lock()
	override := s.searchArchiveDailyBudgetBytes
	gmailOverride := s.searchArchiveGmailDailyBudgetBytes
	s.mu.Unlock()

	isGmail := strings.EqualFold(provider, ProviderGmail) || hostMatchesAny(imapHost, "gmail.com", "googlemail.com")
	if isGmail {
		if gmailOverride > 0 {
			return gmailOverride
		}
		if override > 0 {
			return override
		}
		return defaultSearchArchiveGmailDailyBudgetBytes
	}
	if override > 0 {
		return override
	}
	return defaultSearchArchiveGenericDailyBudgetBytes
}

// archiveTextDigest returns a deterministic 64-char hex SHA-256 digest for
// archive-only text storage that never collides with a real RFC 5322 blob
// digest in mail_blobs, so archived_text = 1 rows reuse the evicted-body path
// cleanly with zero disk or mail_blobs writes.
func archiveTextDigest(textBody string) string {
	sum := sha256.Sum256([]byte("outpost-archive-text:v1\x00" + textBody))
	return hex.EncodeToString(sum[:])
}

func nextUTCMidnightDelay(now time.Time, minDelay time.Duration) time.Duration {
	utc := now.UTC()
	nextDay := time.Date(utc.Year(), utc.Month(), utc.Day()+1, 0, 0, 1, 0, time.UTC)
	d := nextDay.Sub(utc)
	if d < minDelay {
		return minDelay
	}
	return d
}

func (s *Service) countArchiveBackfillRemaining(ctx context.Context, workspaceID, accountID, cursorReceivedAt, cursorMessageID string) (int64, error) {
	if cursorMessageID == "" {
		return s.store.Queries().CountMailMessagesForSearchArchiveBackfillAll(ctx, sqlcgen.CountMailMessagesForSearchArchiveBackfillAllParams{
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
		})
	}
	return s.store.Queries().CountMailMessagesForSearchArchiveBackfillAfterCursor(ctx, sqlcgen.CountMailMessagesForSearchArchiveBackfillAfterCursorParams{
		WorkspaceID:      workspaceID,
		MailAccountID:    accountID,
		CursorReceivedAt: cursorReceivedAt,
		CursorMessageID:  cursorMessageID,
	})
}

func (s *Service) listArchiveBackfillBatch(ctx context.Context, workspaceID, accountID, cursorReceivedAt, cursorMessageID string, batchSize int) ([]archiveBackfillCandidate, error) {
	if cursorMessageID == "" {
		rows, err := s.store.Queries().ListMailMessagesForSearchArchiveBackfillFirstBatch(ctx, sqlcgen.ListMailMessagesForSearchArchiveBackfillFirstBatchParams{
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
			BatchLimit:    int64(batchSize),
		})
		if err != nil {
			return nil, err
		}
		out := make([]archiveBackfillCandidate, len(rows))
		for i, r := range rows {
			out[i] = archiveBackfillCandidate{
				ID:                r.ID,
				FolderID:          r.FolderID,
				FolderImapName:    r.FolderImapName,
				Uidvalidity:       r.Uidvalidity,
				Uid:               r.Uid,
				ReceivedAt:        r.ReceivedAt,
				MessageIDHeader:   r.MessageIDHeader,
				SizeBytes:         r.SizeBytes,
				BodyStructureJson: r.BodyStructureJson,
				BodyFetched:       r.BodyFetched,
				HasHtml:           r.HasHtml,
			}
		}
		return out, nil
	}
	rows, err := s.store.Queries().ListMailMessagesForSearchArchiveBackfillNextBatch(ctx, sqlcgen.ListMailMessagesForSearchArchiveBackfillNextBatchParams{
		WorkspaceID:      workspaceID,
		MailAccountID:    accountID,
		CursorReceivedAt: cursorReceivedAt,
		CursorMessageID:  cursorMessageID,
		BatchLimit:       int64(batchSize),
	})
	if err != nil {
		return nil, err
	}
	out := make([]archiveBackfillCandidate, len(rows))
	for i, r := range rows {
		out[i] = archiveBackfillCandidate{
			ID:                r.ID,
			FolderID:          r.FolderID,
			FolderImapName:    r.FolderImapName,
			Uidvalidity:       r.Uidvalidity,
			Uid:               r.Uid,
			ReceivedAt:        r.ReceivedAt,
			MessageIDHeader:   r.MessageIDHeader,
			SizeBytes:         r.SizeBytes,
			BodyStructureJson: r.BodyStructureJson,
			BodyFetched:       r.BodyFetched,
			HasHtml:           r.HasHtml,
		}
	}
	return out, nil
}

// runSearchArchiveBackfillJob is the single Instance-wide maintenance worker
// that rotates fairly across opted-in IMAP Mail Accounts in short ~25 s slices
// with explicit lease renewal and jobs.Defer yielding so mail polling,
// reminders, and backups never starve.
func (s *Service) runSearchArchiveBackfillJob(ctx context.Context, rc jobs.RunContext) error {
	if s.store == nil {
		return nil
	}
	if err := searchArchiveCancelled(ctx, rc); err != nil {
		return err
	}

	cfg := s.searchArchiveBackfillConfig()
	sliceStart := s.clock.Now()
	batchesInSlice := 0
	sliceMadeProgress := false

	deferSlice := func(delay time.Duration, stillWaiting func() bool) error {
		if sliceMadeProgress {
			return jobs.DeferWithProgress(delay, stillWaiting)
		}
		return jobs.Defer(delay, stillWaiting)
	}

	var progress searchArchiveBackfillAdminProgress
	if len(rc.Job.Progress) > 0 {
		_ = json.Unmarshal(rc.Job.Progress, &progress)
		progress.Done = false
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

		accounts, err := s.store.Queries().ListMailAccountsForSearchArchiveBackfill(ctx)
		if err != nil {
			return err
		}

		if len(accounts) == 0 {
			completed, deferDelay, err := s.tryCompleteSearchArchiveBackfill(ctx, rc, progress, cfg.deferDelay)
			if err != nil {
				return err
			}
			if completed {
				progress.Done = true
				if cfg.onSlice != nil {
					cfg.onSlice(progress)
				}
				return nil
			}
			return deferSlice(deferDelay, nil)
		}

		ordered := rotateArchiveAccounts(accounts, progress.LastAccountID)
		today := s.clock.Now().UTC().Format("2006-01-02")

		var (
			madeProgress      bool
			anyRunning        bool
			anyPaused         bool
			anyYielded        bool
			yieldedAccountIDs []string
			transientErr      error
			sliceExceeded     bool
		)

		for _, acct := range ordered {
			if err := searchArchiveCancelled(ctx, rc); err != nil {
				return err
			}
			if rc.RenewLease != nil {
				if err := rc.RenewLease(ctx); err != nil {
					return err
				}
			}

			// Skip accounts already paused for today without touching DB/IMAP.
			if acct.ArchiveStatus == SearchArchiveStatusPaused && acct.DailyBudgetDay == today {
				anyPaused = true
				continue
			}

			res, err := s.runSearchArchiveBackfillAccountBatch(ctx, rc, acct, today, sliceStart, cfg, &progress)
			if err != nil {
				if errors.Is(err, jobs.ErrJobCancelled) || errors.Is(err, jobs.ErrLeaseLost) || ctx.Err() != nil {
					return err
				}
				if transientErr == nil {
					transientErr = err
				}
				anyRunning = true
				continue
			}

			progress.LastAccountID = acct.ID
			if res.madeProgress {
				madeProgress = true
				sliceMadeProgress = true
				batchesInSlice++
				if cfg.onSlice != nil {
					cfg.onSlice(progress)
				}
			}
			if res.yielded {
				anyYielded = true
				yieldedAccountIDs = append(yieldedAccountIDs, acct.ID)
			}
			switch res.nextStatus {
			case SearchArchiveStatusRunning:
				anyRunning = true
			case SearchArchiveStatusPaused:
				anyPaused = true
			}

			if (cfg.maxBatches > 0 && batchesInSlice >= cfg.maxBatches) || s.clock.Now().Sub(sliceStart) >= cfg.sliceBudget {
				sliceExceeded = true
				break
			}
		}

		if sliceExceeded {
			return deferSlice(cfg.deferDelay, nil)
		}
		if anyYielded {
			yieldedIDs := yieldedAccountIDs
			return deferSlice(cfg.deferDelay, func() bool {
				return s.allCommandSlotsBusy(yieldedIDs)
			})
		}
		if transientErr != nil {
			if sliceMadeProgress {
				return jobs.DeferWithProgress(cfg.deferDelay, nil)
			}
			return transientErr
		}
		if anyRunning && madeProgress {
			continue
		}
		if anyRunning {
			return deferSlice(cfg.deferDelay, nil)
		}
		if anyPaused {
			return deferSlice(nextUTCMidnightDelay(s.clock.Now(), cfg.deferDelay), nil)
		}

		completed, deferDelay, err := s.tryCompleteSearchArchiveBackfill(ctx, rc, progress, cfg.deferDelay)
		if err != nil {
			return err
		}
		if completed {
			progress.Done = true
			if cfg.onSlice != nil {
				cfg.onSlice(progress)
			}
			return nil
		}
		return deferSlice(deferDelay, nil)
	}
}

func rotateArchiveAccounts(accounts []sqlcgen.ListMailAccountsForSearchArchiveBackfillRow, lastAccountID string) []sqlcgen.ListMailAccountsForSearchArchiveBackfillRow {
	if len(accounts) <= 1 || lastAccountID == "" {
		return accounts
	}
	startIdx := 0
	for i, a := range accounts {
		if a.ID > lastAccountID {
			startIdx = i
			break
		}
	}
	if startIdx == 0 {
		return accounts
	}
	out := make([]sqlcgen.ListMailAccountsForSearchArchiveBackfillRow, 0, len(accounts))
	out = append(out, accounts[startIdx:]...)
	out = append(out, accounts[:startIdx]...)
	return out
}

func (s *Service) tryCompleteSearchArchiveBackfill(
	ctx context.Context,
	rc jobs.RunContext,
	progress searchArchiveBackfillAdminProgress,
	minDefer time.Duration,
) (completed bool, deferDelay time.Duration, err error) {
	deferDelay = minDefer
	today := s.clock.Now().UTC().Format("2006-01-02")
	var finalProgressJSON []byte
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		completed = false
		accounts, err := q.ListMailAccountsForSearchArchiveBackfill(ctx)
		if err != nil {
			return err
		}
		if len(accounts) > 0 {
			anyReady := false
			for _, a := range accounts {
				if a.ArchiveStatus == SearchArchiveStatusRunning || a.DailyBudgetDay != today {
					anyReady = true
					break
				}
			}
			if !anyReady {
				deferDelay = nextUTCMidnightDelay(s.clock.Now(), minDefer)
			}
			return nil
		}
		progress.AccountsActive = 0
		progress.AccountsPaused = 0
		progress.Done = true
		finalProgressJSON, err = json.Marshal(progress)
		if err != nil {
			return err
		}
		completed = true
		if rc.CompleteTx != nil {
			return rc.CompleteTx(ctx, q, finalProgressJSON)
		}
		if rc.UpdateProgressTx != nil {
			return rc.UpdateProgressTx(ctx, q, finalProgressJSON)
		}
		return nil
	})
	if err != nil {
		return false, minDefer, err
	}
	if completed && rc.CompleteTx == nil && rc.UpdateProgressTx == nil && rc.UpdateProgress != nil {
		if err := rc.UpdateProgress(ctx, finalProgressJSON); err != nil {
			return false, minDefer, err
		}
	}
	return completed, deferDelay, nil
}

type archiveAccountBatchResult struct {
	nextStatus   string
	madeProgress bool
	yielded      bool
}

type archiveExtractedText struct {
	messageID string
	textBody  string
	snippet   string
	schema    PurchaseSchemaSignals
}

type archiveDedupeKey struct {
	messageIDHeader string
	sizeBytes       int64
}

type archiveIMAPSibling struct {
	idx int
	row archiveBackfillCandidate
}

type archiveIMAPWorkItem struct {
	primaryIdx int
	siblings   []archiveIMAPSibling
	row        archiveBackfillCandidate
	plan       archiveFetchPlan
}

func (s *Service) runSearchArchiveBackfillAccountBatch(
	ctx context.Context,
	rc jobs.RunContext,
	acct sqlcgen.ListMailAccountsForSearchArchiveBackfillRow,
	today string,
	sliceStart time.Time,
	cfg searchArchiveBackfillConfig,
	adminProgress *searchArchiveBackfillAdminProgress,
) (archiveAccountBatchResult, error) {
	acctCtx, stopAcctOp := s.trackSearchArchiveOp(ctx, acct.ID)
	defer stopAcctOp()

	dailyBudget := s.searchArchiveDailyByteBudget(acct.Provider, acct.ImapHost)
	dailyBytesUsed := acct.DailyBytesUsed
	dailyBudgetDay := acct.DailyBudgetDay
	if dailyBudgetDay != today {
		dailyBytesUsed = 0
		dailyBudgetDay = today
	}

	indexedCount := acct.IndexedCount
	totalCount := acct.TotalCount
	cursorReceivedAt := acct.CursorReceivedAt
	cursorMessageID := acct.CursorMessageID

	// Initialize totalCount once at the start of an account's run (or if missing).
	if totalCount == 0 {
		remaining, err := s.countArchiveBackfillRemaining(acctCtx, acct.WorkspaceID, acct.ID, cursorReceivedAt, cursorMessageID)
		if err != nil {
			if acctCtx.Err() != nil && ctx.Err() == nil {
				return archiveAccountBatchResult{nextStatus: SearchArchiveStatusIdle}, nil
			}
			return archiveAccountBatchResult{}, err
		}
		totalCount = indexedCount + remaining
	}

	rows, err := s.listArchiveBackfillBatch(acctCtx, acct.WorkspaceID, acct.ID, cursorReceivedAt, cursorMessageID, cfg.batchSize)
	if err != nil {
		if acctCtx.Err() != nil && ctx.Err() == nil {
			return archiveAccountBatchResult{nextStatus: SearchArchiveStatusIdle}, nil
		}
		return archiveAccountBatchResult{}, err
	}

	if len(rows) == 0 {
		return s.commitSearchArchiveBatch(
			ctx, rc, acct,
			SearchArchiveStatusCompleted,
			indexedCount, max(totalCount, indexedCount),
			cursorReceivedAt, cursorMessageID,
			dailyBytesUsed, dailyBudgetDay,
			nil, 0, 0, 0,
			adminProgress, false,
		)
	}

	// Pass 1: Local Message-ID dedupe, skip-memory check & BODYSTRUCTURE planning (zero IMAP!).
	processed := make([]bool, len(rows))
	extractedByIdx := make(map[int]archiveExtractedText, len(rows))
	var (
		batchDeduped int64
		batchSkipped int64
		batchFetched int64
	)

	var imapItems []*archiveIMAPWorkItem
	intraBatchByKey := make(map[archiveDedupeKey]*archiveIMAPWorkItem)
	localCacheByKey := make(map[archiveDedupeKey]archiveExtractedText)

	for i, row := range rows {
		if err := searchArchiveCancelled(ctx, rc); err != nil {
			return archiveAccountBatchResult{}, err
		}
		if acctCtx.Err() != nil {
			return archiveAccountBatchResult{nextStatus: SearchArchiveStatusIdle}, nil
		}

		// Skip rows already confirmed unfetchable or empty-text in this run so
		// post-completion wakes for newly arrived mail never re-fetch them.
		if s.isArchiveSkipped(acct.ID, archiveSkipKey(row)) {
			processed[i] = true
			batchSkipped++
			continue
		}

		key := archiveDedupeKey{messageIDHeader: row.MessageIDHeader, sizeBytes: row.SizeBytes}
		if row.MessageIDHeader != "" {
			if cached, ok := localCacheByKey[key]; ok {
				processed[i] = true
				extractedByIdx[i] = archiveExtractedText{
					messageID: row.ID,
					textBody:  cached.textBody,
					snippet:   cached.snippet,
				}
				batchDeduped++
				continue
			}
			found, ferr := s.store.Queries().FindIndexedMailTextByMessageIDAndSize(acctCtx, sqlcgen.FindIndexedMailTextByMessageIDAndSizeParams{
				WorkspaceID:     acct.WorkspaceID,
				MailAccountID:   acct.ID,
				ExcludeID:       row.ID,
				MessageIDHeader: row.MessageIDHeader,
				SizeBytes:       row.SizeBytes,
			})
			if ferr == nil && strings.TrimSpace(found.TextBody) != "" {
				snip := found.Snippet
				if snip == "" {
					snip = makeSnippet(found.TextBody)
				}
				ext := archiveExtractedText{
					messageID: row.ID,
					textBody:  found.TextBody,
					snippet:   snip,
				}
				processed[i] = true
				extractedByIdx[i] = ext
				localCacheByKey[key] = ext
				batchDeduped++
				continue
			} else if ferr != nil && !errors.Is(ferr, sql.ErrNoRows) {
				if acctCtx.Err() != nil && ctx.Err() == nil {
					return archiveAccountBatchResult{nextStatus: SearchArchiveStatusIdle}, nil
				}
				return archiveAccountBatchResult{}, ferr
			}
			if existing, ok := intraBatchByKey[key]; ok {
				existing.siblings = append(existing.siblings, archiveIMAPSibling{idx: i, row: row})
				continue
			}
		}

		plan := planArchiveBodyFetch(row.BodyStructureJson, row.SizeBytes, row.BodyFetched != 0 && row.HasHtml != 0)
		if plan.mode == archiveFetchSkip {
			processed[i] = true
			batchSkipped++
			continue
		}

		item := &archiveIMAPWorkItem{
			primaryIdx: i,
			row:        row,
			plan:       plan,
		}
		imapItems = append(imapItems, item)
		if row.MessageIDHeader != "" {
			intraBatchByKey[key] = item
		}
	}

	var (
		budgetExhausted bool
		yielded         bool
		imapErr         error
	)

	// Pass 2: Fetch remaining text parts over IMAP if needed.
	if len(imapItems) > 0 {
		if dailyBytesUsed >= dailyBudget {
			budgetExhausted = true
		} else {
			var fetchedBytes int64
			fetchedBytes, budgetExhausted, yielded, imapErr = s.fetchSearchArchiveBatchIMAP(
				ctx, acctCtx, rc, acct,
				imapItems, processed, extractedByIdx,
				dailyBudget, &dailyBytesUsed,
				sliceStart, cfg, &batchDeduped, &batchSkipped,
			)
			batchFetched += fetchedBytes
		}
	}

	if acctCtx.Err() != nil && ctx.Err() == nil {
		return archiveAccountBatchResult{nextStatus: SearchArchiveStatusIdle}, nil
	}
	if errors.Is(imapErr, ErrAccountNotFound) || errors.Is(imapErr, errAccountPaused) || errors.Is(imapErr, ErrMailAuthFailed) {
		return archiveAccountBatchResult{nextStatus: SearchArchiveStatusIdle}, nil
	}

	// Optional deterministic test seam right before SQLite commit.
	if cfg.beforeStore != nil && len(extractedByIdx) > 0 {
		cfg.beforeStore(ctx, acct.ID)
	}

	// Advance saved cursor strictly along the longest contiguous processed prefix
	// so interleaved folders never skip unfetched messages and never re-loop on
	// skipped/oversized/expunged/server-refused rows.
	prefixEnd := -1
	for i := 0; i < len(rows); i++ {
		if !processed[i] {
			break
		}
		prefixEnd = i
	}
	nextCursorReceivedAt := cursorReceivedAt
	nextCursorMessageID := cursorMessageID
	if prefixEnd >= 0 {
		nextCursorReceivedAt = rows[prefixEnd].ReceivedAt
		nextCursorMessageID = rows[prefixEnd].ID
	}
	allProcessed := prefixEnd == len(rows)-1

	updates := make([]archiveExtractedText, 0, len(extractedByIdx))
	for i := 0; i < len(rows); i++ {
		if ext, ok := extractedByIdx[i]; ok {
			updates = append(updates, ext)
		}
	}

	bytesChanged := dailyBytesUsed != acct.DailyBytesUsed || dailyBudgetDay != acct.DailyBudgetDay

	// If nothing was processed AND no wire bytes were read, return transient
	// IMAP error directly so jobs.Manager backs off without writing noise.
	// Whenever wire bytes WERE read, we MUST fall through and persist
	// daily_bytes_used so failed downloads always count toward the daily limit.
	if imapErr != nil && len(updates) == 0 && prefixEnd < 0 && !bytesChanged && !yielded && !budgetExhausted {
		return archiveAccountBatchResult{nextStatus: SearchArchiveStatusRunning}, imapErr
	}

	nextStatus := SearchArchiveStatusRunning
	if budgetExhausted {
		nextStatus = SearchArchiveStatusPaused
	} else if allProcessed {
		if len(rows) < cfg.batchSize {
			nextStatus = SearchArchiveStatusCompleted
		} else {
			rem, cerr := s.countArchiveBackfillRemaining(ctx, acct.WorkspaceID, acct.ID, nextCursorReceivedAt, nextCursorMessageID)
			if cerr == nil && rem == 0 {
				nextStatus = SearchArchiveStatusCompleted
			}
		}
	}
	if nextStatus == SearchArchiveStatusRunning && dailyBytesUsed >= dailyBudget {
		nextStatus = SearchArchiveStatusPaused
	}

	stateChanged := len(updates) > 0 ||
		prefixEnd >= 0 ||
		nextStatus != acct.ArchiveStatus ||
		bytesChanged ||
		totalCount != acct.TotalCount ||
		acct.HasState == 0

	if !stateChanged {
		return archiveAccountBatchResult{
			nextStatus:   nextStatus,
			madeProgress: false,
			yielded:      yielded,
		}, imapErr
	}

	res, commitErr := s.commitSearchArchiveBatch(
		ctx, rc, acct,
		nextStatus,
		indexedCount, totalCount,
		nextCursorReceivedAt, nextCursorMessageID,
		dailyBytesUsed, dailyBudgetDay,
		updates, batchDeduped, batchSkipped, batchFetched,
		adminProgress, yielded,
	)
	if commitErr != nil {
		return archiveAccountBatchResult{}, commitErr
	}
	// Only treat a batch as forward progress when it extracted messages,
	// advanced the cursor, or completed the account. Metadata-only commits
	// (such as recording daily_bytes_used on an aborted yield or transitioning
	// directly to paused with zero messages processed) must not reset retry attempts.
	if len(updates) == 0 && prefixEnd < 0 && nextStatus != SearchArchiveStatusCompleted {
		res.madeProgress = false
	}
	// If the account hit its daily budget on this batch, pause cleanly without
	// propagating any aborted-fetch error into job retries.
	if nextStatus == SearchArchiveStatusPaused {
		return res, nil
	}
	if imapErr != nil && len(updates) == 0 && prefixEnd < 0 && !yielded && !budgetExhausted {
		// Persisted daily_bytes_used from failed transfer; report no forward
		// progress and propagate transient error for backoff.
		res.madeProgress = false
		return res, imapErr
	}
	return res, nil
}

func (s *Service) commitSearchArchiveBatch(
	ctx context.Context,
	rc jobs.RunContext,
	acct sqlcgen.ListMailAccountsForSearchArchiveBackfillRow,
	nextStatus string,
	prevIndexedCount, totalCount int64,
	cursorReceivedAt, cursorMessageID string,
	dailyBytesUsed int64,
	dailyBudgetDay string,
	updates []archiveExtractedText,
	batchDeduped, batchSkipped, batchFetched int64,
	adminProgress *searchArchiveBackfillAdminProgress,
	yielded bool,
) (archiveAccountBatchResult, error) {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var (
		batchStored      int64
		progressAffected int64
		nextIndexed      int64
		nextTotal        int64
		progressJSON     []byte
		nextAdmin        searchArchiveBackfillAdminProgress
		viewChanges      []wsync.Change
		viewsTouched     bool
	)

	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		batchStored = 0
		progressAffected = 0
		viewChanges = viewChanges[:0]
		viewsTouched = false

		if acct.HasState == 0 {
			if _, err := q.InsertMailSearchArchiveStateGuarded(ctx, sqlcgen.InsertMailSearchArchiveStateGuardedParams{
				Status:             SearchArchiveStatusRunning,
				UpdatedAt:          nowStr,
				WorkspaceID:        acct.WorkspaceID,
				MailAccountID:      acct.ID,
				ExpectedGeneration: acct.SearchAllMailGeneration,
			}); err != nil {
				return err
			}
		}

		var storedIDs []string
		schemaByID := make(map[string]PurchaseSchemaSignals, len(updates))
		for _, u := range updates {
			n, uerr := q.StoreArchivedMailMessageText(ctx, sqlcgen.StoreArchivedMailMessageTextParams{
				TextBody:           u.textBody,
				Snippet:            u.snippet,
				RawBlobSha256:      archiveTextDigest(u.textBody),
				UpdatedAt:          nowStr,
				WorkspaceID:        acct.WorkspaceID,
				MailAccountID:      acct.ID,
				ID:                 u.messageID,
				ExpectedGeneration: acct.SearchAllMailGeneration,
			})
			if uerr != nil {
				return uerr
			}
			batchStored += n
			if n > 0 {
				storedIDs = append(storedIDs, u.messageID)
				schemaByID[u.messageID] = u.schema
			}
		}
		if len(storedIDs) > 0 {
			liveRows, lerr := q.ListMailTriageMessagesByIDs(ctx, sqlcgen.ListMailTriageMessagesByIDsParams{
				WorkspaceID: acct.WorkspaceID,
				Ids:         storedIDs,
			})
			if lerr != nil {
				return lerr
			}
			enabledViewRules, rerr := loadEnabledRulesForViewsTx(ctx, q, acct.WorkspaceID)
			if rerr != nil {
				return rerr
			}
			touchedViewSet := map[string]bool{}
			for _, lr := range liveRows {
				msg := lr.MailMessage
				purchaseRes := ClassifyPurchase(PurchaseClassificationInput{
					FromAddress:       msg.FromAddress,
					Subject:           msg.Subject,
					TextBody:          msg.TextBody,
					ListID:            msg.ListID,
					ListUnsubscribe:   msg.ListUnsubscribe,
					AttachmentsJSON:   msg.AttachmentsJson,
					BodyStructureJSON: msg.BodyStructureJson,
					Schema:            schemaByID[msg.ID],
				})
				if err := q.UpdateMailMessagePurchaseScores(ctx, sqlcgen.UpdateMailMessagePurchaseScoresParams{
					PurchaseBaseScore: int64(purchaseRes.PurchaseBaseScore),
					ShippingBaseScore: int64(purchaseRes.ShippingBaseScore),
					PurchaseKind:      purchaseRes.PurchaseKind,
					WorkspaceID:       acct.WorkspaceID,
					ID:                msg.ID,
				}); err != nil {
					return err
				}
				msg.PurchaseBaseScore = int64(purchaseRes.PurchaseBaseScore)
				msg.ShippingBaseScore = int64(purchaseRes.ShippingBaseScore)
				msg.PurchaseKind = purchaseRes.PurchaseKind
				if msg.IsDraft != 0 || isRuleViewExcludedFolderRole(lr.FolderRole) {
					continue
				}
				changedViews, cerr := s.classifyAndSyncMessageViewsWithRulesTx(ctx, q, acct.WorkspaceID, msg, lr.FolderRole, enabledViewRules, nowStr)
				if cerr != nil {
					return cerr
				}
				for _, vid := range changedViews {
					touchedViewSet[vid] = true
				}
			}
			for _, vid := range sortedKeys(touchedViewSet) {
				vch, verr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
					WorkspaceID:  acct.WorkspaceID,
					Pillar:       "mail",
					ResourceType: "mail_view",
					ResourceID:   vid,
					Op:           wsync.OpUpsert,
				})
				if verr != nil {
					return verr
				}
				viewChanges = append(viewChanges, vch)
				viewsTouched = true
			}
		}

		nextIndexed = prevIndexedCount + batchStored
		nextTotal = max(totalCount, nextIndexed)

		var perr error
		progressAffected, perr = q.UpdateMailSearchArchiveProgress(ctx, sqlcgen.UpdateMailSearchArchiveProgressParams{
			Status:             nextStatus,
			IndexedCount:       nextIndexed,
			TotalCount:         nextTotal,
			CursorReceivedAt:   cursorReceivedAt,
			CursorMessageID:    cursorMessageID,
			DailyBytesUsed:     dailyBytesUsed,
			DailyBudgetDay:     dailyBudgetDay,
			UpdatedAt:          nowStr,
			WorkspaceID:        acct.WorkspaceID,
			MailAccountID:      acct.ID,
			ExpectedGeneration: acct.SearchAllMailGeneration,
		})
		if perr != nil {
			return perr
		}
		if progressAffected == 0 {
			return nil
		}

		nextAdmin = *adminProgress
		nextAdmin.LastAccountID = acct.ID
		nextAdmin.Indexed += batchStored
		nextAdmin.Deduped += batchDeduped
		nextAdmin.Skipped += batchSkipped
		nextAdmin.FetchedBytes += batchFetched
		nextAdmin.Batches++
		if nextStatus == SearchArchiveStatusCompleted && acct.ArchiveStatus != SearchArchiveStatusCompleted {
			nextAdmin.AccountsCompleted++
		}
		remainingAccts, lerr := q.ListMailAccountsForSearchArchiveBackfill(ctx)
		if lerr == nil {
			var activeCnt, pausedCnt int64
			for _, a := range remainingAccts {
				if a.ArchiveStatus == SearchArchiveStatusPaused {
					pausedCnt++
				} else {
					activeCnt++
				}
			}
			nextAdmin.AccountsActive = activeCnt
			nextAdmin.AccountsPaused = pausedCnt
		}

		var merr error
		progressJSON, merr = json.Marshal(nextAdmin)
		if merr != nil {
			return merr
		}
		if rc.UpdateProgressTx != nil {
			return rc.UpdateProgressTx(ctx, q, progressJSON)
		}
		return nil
	})
	if err != nil {
		return archiveAccountBatchResult{}, err
	}

	if progressAffected == 0 {
		return archiveAccountBatchResult{
			nextStatus:   SearchArchiveStatusIdle,
			madeProgress: false,
			yielded:      yielded,
		}, nil
	}

	if rc.UpdateProgressTx == nil && rc.UpdateProgress != nil && len(progressJSON) > 0 {
		if err := rc.UpdateProgress(ctx, progressJSON); err != nil {
			return archiveAccountBatchResult{}, err
		}
	}

	*adminProgress = nextAdmin

	if batchStored > 0 {
		s.wakeEmbeddingsDirtyWorker(ctx)
	}
	if s.syncSvc != nil {
		for _, vch := range viewChanges {
			s.syncSvc.NotifyChange(vch)
		}
	}
	if viewsTouched {
		s.publishViewCounts(ctx, acct.WorkspaceID, acct.ID)
	}

	if s.sse != nil {
		wsStatus := jobs.StatusRunning
		switch nextStatus {
		case SearchArchiveStatusCompleted:
			wsStatus = jobs.StatusSucceeded
		case SearchArchiveStatusPaused:
			wsStatus = jobs.StatusQueued
		}
		wsProgressJSON, merr := json.Marshal(searchArchiveBackfillWorkspaceProgress{
			AccountID:    acct.ID,
			Status:       nextStatus,
			IndexedCount: nextIndexed,
			TotalCount:   nextTotal,
		})
		if merr == nil {
			s.sse.PublishJobUpdated(jobs.Job{
				ID:          rc.Job.ID,
				WorkspaceID: acct.WorkspaceID,
				Kind:        KindSearchArchiveBackfill,
				Status:      wsStatus,
				Progress:    wsProgressJSON,
			})
		}
	}

	return archiveAccountBatchResult{
		nextStatus:   nextStatus,
		madeProgress: true,
		yielded:      yielded,
	}, nil
}

// fetchSearchArchiveBatchIMAP acquires the account's low-priority command
// slot, opens each needed folder with read-only EXAMINE (unless the test-only
// selectRW seam is active), fetches ONLY the planned text sections with
// BODY.PEEK[<section>] (falling back to BODY.PEEK[] when BODYSTRUCTURE is
// absent), bounds each sub-batch by count, estimated bytes, and wall-clock
// time, renews the job lease during slow fetches, and yields immediately
// whenever a higher-priority caller queues on the command slot.
func (s *Service) fetchSearchArchiveBatchIMAP(
	ctx context.Context,
	acctCtx context.Context,
	rc jobs.RunContext,
	acct sqlcgen.ListMailAccountsForSearchArchiveBackfillRow,
	items []*archiveIMAPWorkItem,
	processed []bool,
	extractedByIdx map[int]archiveExtractedText,
	dailyBudget int64,
	dailyBytesUsed *int64,
	sliceStart time.Time,
	cfg searchArchiveBackfillConfig,
	batchDeduped *int64,
	batchSkipped *int64,
) (fetchedBytes int64, budgetExhausted bool, yielded bool, retErr error) {
	creds, err := s.AccountCredentials(acctCtx, acct.WorkspaceID, acct.UserID, acct.ID)
	if err != nil {
		return 0, false, false, err
	}

	batchStart := s.clock.Now()
	slotCtx, slot, err := s.acquireLowPriorityDialSlot(acctCtx, acct.WorkspaceID, acct.ID)
	if err != nil {
		return 0, false, false, err
	}
	defer slot.Release()

	if slot.ShouldYield() {
		return 0, false, true, nil
	}

	remainingWall := func() time.Duration {
		remSlice := cfg.sliceBudget - s.clock.Now().Sub(sliceStart)
		remBatch := cfg.batchTimeout - s.clock.Now().Sub(batchStart)
		rem := min(remSlice, remBatch)
		if rem < time.Second {
			return time.Second
		}
		return rem
	}

	connectTimeout := min(defaultIMAPConnectTimeout, max(cfg.batchTimeout, 5*time.Second))
	connectCtx, cancelConnect := context.WithTimeout(slotCtx, connectTimeout)
	client, conn, err := s.DialIMAP(connectCtx, IMAPConnectConfig{
		WorkspaceID: acct.WorkspaceID,
		AccountID:   acct.ID,
		Host:        acct.ImapHost,
		Port:        int(acct.ImapPort),
		Security:    acct.ImapSecurity,
		Username:    acct.ImapUsername,
		Password:    creds.IMAPPassword,
	})
	cancelConnect()
	if err != nil {
		if slot.ShouldYield() {
			return 0, false, true, nil
		}
		s.logger.Warn("mail search archive backfill could not connect",
			"account_id", acct.ID,
			"error_summary", logging.SummarizeError(err.Error(), "imap connect failed"),
		)
		return 0, false, false, err
	}
	closedCleanly := false
	defer func() {
		if !closedCleanly {
			_ = client.Close()
		}
	}()

	stopWatch := cancelConnOnDone(slotCtx, conn)
	defer stopWatch()

	_ = conn.SetDeadline(time.Now().Add(connectTimeout))
	if err := s.imapLogin(slotCtx, client, acct.ImapUsername, &creds); err != nil {
		classified := s.loginFailed(slotCtx, acct.WorkspaceID, acct.ID, creds.sealed, err, acct.ImapSecurity == SecurityLocalBridge)
		if errors.Is(classified, ErrMailAuthFailed) {
			return 0, false, false, ErrMailAuthFailed
		}
		s.logger.Warn("mail search archive backfill could not sign in",
			"account_id", acct.ID,
			"error_summary", logging.SummarizeError(classified.Error(), "imap login failed"),
		)
		return 0, false, false, classified
	}

	if slot.ShouldYield() {
		logoutAndCloseIMAP(client, conn, 2*time.Second)
		closedCleanly = true
		return 0, false, true, nil
	}

	// Group items by folder in newest-first order of first appearance.
	type folderGroup struct {
		folderID string
		imapName string
		items    []*archiveIMAPWorkItem
	}
	var folderOrder []*folderGroup
	byFolder := make(map[string]*folderGroup)
	for _, it := range items {
		g, ok := byFolder[it.row.FolderID]
		if !ok {
			g = &folderGroup{folderID: it.row.FolderID, imapName: it.row.FolderImapName}
			byFolder[it.row.FolderID] = g
			folderOrder = append(folderOrder, g)
		}
		g.items = append(g.items, it)
	}

	lastLeaseRenew := s.clock.Now()
	maybeRenewLease := func() error {
		if rc.RenewLease == nil {
			return nil
		}
		now := s.clock.Now()
		if now.Sub(lastLeaseRenew) < searchArchiveLeaseRenewInterval {
			return nil
		}
		if err := rc.RenewLease(ctx); err != nil {
			return err
		}
		lastLeaseRenew = now
		return nil
	}

	// markItemDone records extracted text for the primary row and all
	// intra-batch duplicate siblings; if text is genuinely empty (e.g.
	// image-only HTML), marks all copies as empty-skipped and remembers them
	// so future post-completion wakes never re-fetch them.
	markItemDone := func(it *archiveIMAPWorkItem, textBody, snippet string, schema PurchaseSchemaSignals) {
		processed[it.primaryIdx] = true
		for _, sib := range it.siblings {
			processed[sib.idx] = true
		}
		if strings.TrimSpace(textBody) == "" {
			s.rememberArchiveSkipped(acct.ID, archiveSkipKey(it.row))
			for _, sib := range it.siblings {
				s.rememberArchiveSkipped(acct.ID, archiveSkipKey(sib.row))
			}
			*batchSkipped += int64(1 + len(it.siblings))
			return
		}
		extractedByIdx[it.primaryIdx] = archiveExtractedText{
			messageID: it.row.ID,
			textBody:  textBody,
			snippet:   snippet,
			schema:    schema,
		}
		for _, sib := range it.siblings {
			extractedByIdx[sib.idx] = archiveExtractedText{
				messageID: sib.row.ID,
				textBody:  textBody,
				snippet:   snippet,
				schema:    schema,
			}
			*batchDeduped++
		}
	}

	// markItemSkippedOnly skips ONLY the primary copy (e.g. its folder failed
	// EXAMINE, UIDVALIDITY changed, UID was expunged, or server returned IMAP
	// NO/BAD for that UID). Duplicate siblings in other folders remain
	// unprocessed so the next pass fetches their healthy copy.
	markItemSkippedOnly := func(it *archiveIMAPWorkItem) {
		processed[it.primaryIdx] = true
		s.rememberArchiveSkipped(acct.ID, archiveSkipKey(it.row))
		*batchSkipped++
	}

	stopBudgetReached := func() bool {
		return s.clock.Now().Sub(sliceStart) >= cfg.sliceBudget ||
			s.clock.Now().Sub(batchStart) >= cfg.batchTimeout
	}

	for _, group := range folderOrder {
		if err := searchArchiveCancelled(ctx, rc); err != nil {
			return fetchedBytes, budgetExhausted, yielded, err
		}
		if err := maybeRenewLease(); err != nil {
			return fetchedBytes, budgetExhausted, yielded, err
		}
		if slot.ShouldYield() {
			yielded = true
			break
		}
		if stopBudgetReached() {
			break
		}
		if *dailyBytesUsed >= dailyBudget {
			budgetExhausted = true
			break
		}

		// Always use read-only EXAMINE in production (selectRW is test-only).
		selectOpts := &imap.SelectOptions{ReadOnly: !cfg.selectRW}
		_ = conn.SetDeadline(time.Now().Add(remainingWall()))
		sel, err := client.Select(group.imapName, selectOpts).Wait()
		if err != nil {
			var imapErr *imap.Error
			if errors.As(err, &imapErr) {
				// Folder deleted or non-selectable on server: advance cursor
				// past only the rows in this folder (leaving siblings in other
				// folders unprocessed so they still fetch).
				for _, it := range group.items {
					markItemSkippedOnly(it)
				}
				continue
			}
			return fetchedBytes, budgetExhausted, yielded, err
		}

		var validItems []*archiveIMAPWorkItem
		for _, it := range group.items {
			if it.row.Uidvalidity != int64(sel.UIDValidity) {
				markItemSkippedOnly(it)
				continue
			}
			validItems = append(validItems, it)
		}
		if len(validItems) == 0 {
			continue
		}

		var htmlFallbacks []*archiveIMAPWorkItem
		runSectionPass := func(passItems []*archiveIMAPWorkItem, useHTMLFallback bool) (stop bool, err error) {
			type sectionGroup struct {
				key     string
				section []int
				isFull  bool
				items   []*archiveIMAPWorkItem
			}
			var secOrder []*sectionGroup
			bySec := make(map[string]*sectionGroup)
			for _, it := range passItems {
				var (
					sec    []int
					isFull bool
				)
				if useHTMLFallback {
					sec = it.plan.htmlFallback.section
				} else if it.plan.mode == archiveFetchFull {
					isFull = true
				} else {
					sec = it.plan.primary.section
				}
				key := formatSectionKey(sec, isFull)
				sg, ok := bySec[key]
				if !ok {
					sg = &sectionGroup{key: key, section: sec, isFull: isFull}
					bySec[key] = sg
					secOrder = append(secOrder, sg)
				}
				sg.items = append(sg.items, it)
			}

			handleItemBody := func(it *archiveIMAPWorkItem, isFull bool, raw []byte, oversized bool) {
				if oversized {
					markItemSkippedOnly(it)
					return
				}
				var (
					textBody, snippet string
					schema            PurchaseSchemaSignals
				)
				if isFull {
					textBody, snippet, schema = parseArchivedFullMessageWithSchema(raw)
				} else {
					part := it.plan.primary
					if useHTMLFallback {
						part = *it.plan.htmlFallback
					}
					textBody, snippet, schema = decodeArchiveTextPartWithSchema(raw, part)
				}
				if !useHTMLFallback && strings.TrimSpace(textBody) == "" && it.plan.htmlFallback != nil {
					htmlFallbacks = append(htmlFallbacks, it)
					return
				}
				markItemDone(it, textBody, snippet, schema)
			}

			for _, sg := range secOrder {
				idx := 0
				for idx < len(sg.items) {
					if err := searchArchiveCancelled(ctx, rc); err != nil {
						return true, err
					}
					if err := maybeRenewLease(); err != nil {
						return true, err
					}
					if slot.ShouldYield() {
						yielded = true
						return true, nil
					}
					if stopBudgetReached() {
						return true, nil
					}
					if *dailyBytesUsed >= dailyBudget {
						budgetExhausted = true
						return true, nil
					}

					var (
						subBatch []*archiveIMAPWorkItem
						subEst   int64
					)
					remainingDaily := dailyBudget - *dailyBytesUsed
					for idx < len(sg.items) && len(subBatch) < cfg.batchSize {
						it := sg.items[idx]
						est := estimateArchiveItemBytes(it, useHTMLFallback)
						if est > remainingDaily-subEst {
							if len(subBatch) == 0 {
								budgetExhausted = true
							}
							break
						}
						if len(subBatch) > 0 && subEst+est > cfg.batchMaxBytes {
							break
						}
						subBatch = append(subBatch, it)
						subEst += est
						idx++
					}
					if len(subBatch) == 0 {
						return true, nil
					}

					byUID := make(map[imap.UID]*archiveIMAPWorkItem, len(subBatch))
					uids := make([]imap.UID, 0, len(subBatch))
					for _, it := range subBatch {
						u := imap.UID(it.row.Uid)
						byUID[u] = it
						uids = append(uids, u)
					}

					_ = conn.SetDeadline(time.Now().Add(remainingWall()))
					nBytes, receivedUIDs, hitBudget, hitYield, hitTime, fetchErr := s.fetchArchiveSection(
						ctx, rc, client, conn,
						acct.ID, uids, sg.section, sg.isFull,
						slot, dailyBudget, dailyBytesUsed,
						stopBudgetReached, maybeRenewLease, cfg.onIMAPFetch,
						func(uid imap.UID, raw []byte, oversized bool) {
							if it, ok := byUID[uid]; ok {
								handleItemBody(it, sg.isFull, raw, oversized)
							}
						},
					)
					fetchedBytes += nBytes
					if hitBudget {
						budgetExhausted = true
						closedCleanly = true
						return true, nil
					}
					if hitYield {
						yielded = true
						closedCleanly = true
						return true, nil
					}
					if hitTime {
						closedCleanly = true
						return true, nil
					}
					if fetchErr != nil {
						var imapErr *imap.Error
						if errors.As(fetchErr, &imapErr) {
							// Server refused FETCH (e.g. Gmail "NO Some messages could
							// not be FETCHed"). Isolate unreceived UIDs one-by-one so
							// healthy siblings still index and bad UIDs are skipped
							// cleanly without ever looping.
							if len(subBatch) == 1 {
								if !receivedUIDs[imap.UID(subBatch[0].row.Uid)] {
									markItemSkippedOnly(subBatch[0])
								}
								continue
							}
							for _, it := range subBatch {
								u := imap.UID(it.row.Uid)
								if receivedUIDs[u] {
									continue
								}
								if slot.ShouldYield() {
									yielded = true
									return true, nil
								}
								if stopBudgetReached() {
									return true, nil
								}
								if *dailyBytesUsed >= dailyBudget {
									budgetExhausted = true
									return true, nil
								}
								_ = conn.SetDeadline(time.Now().Add(remainingWall()))
								sn, srec, sbud, syld, stime, serr := s.fetchArchiveSection(
									ctx, rc, client, conn,
									acct.ID, []imap.UID{u}, sg.section, sg.isFull,
									slot, dailyBudget, dailyBytesUsed,
									stopBudgetReached, maybeRenewLease, cfg.onIMAPFetch,
									func(_ imap.UID, raw []byte, oversized bool) {
										handleItemBody(it, sg.isFull, raw, oversized)
									},
								)
								fetchedBytes += sn
								if sbud {
									budgetExhausted = true
									closedCleanly = true
									return true, nil
								}
								if syld {
									yielded = true
									closedCleanly = true
									return true, nil
								}
								if stime {
									closedCleanly = true
									return true, nil
								}
								if serr != nil {
									var singleIMAPErr *imap.Error
									if errors.As(serr, &singleIMAPErr) {
										markItemSkippedOnly(it)
										continue
									}
									return true, serr
								}
								if !srec[u] {
									markItemSkippedOnly(it)
								}
							}
							continue
						}
						return true, fetchErr
					}

					// Any UID in subBatch that the server did not return was
					// expunged on the server: advance cursor past it so it
					// never loops.
					for _, it := range subBatch {
						if !receivedUIDs[imap.UID(it.row.Uid)] {
							markItemSkippedOnly(it)
						}
					}
				}
			}
			return false, nil
		}

		stop, err := runSectionPass(validItems, false)
		if err != nil {
			return fetchedBytes, budgetExhausted, yielded, err
		}
		if stop {
			break
		}
		if len(htmlFallbacks) > 0 {
			stop, err = runSectionPass(htmlFallbacks, true)
			if err != nil {
				return fetchedBytes, budgetExhausted, yielded, err
			}
			if stop {
				break
			}
		}
	}

	if !closedCleanly {
		logoutAndCloseIMAP(client, conn, 5*time.Second)
		closedCleanly = true
	}
	return fetchedBytes, budgetExhausted, yielded, nil
}

func (s *Service) fetchArchiveSection(
	ctx context.Context,
	rc jobs.RunContext,
	client *imapclient.Client,
	conn net.Conn,
	accountID string,
	uids []imap.UID,
	section []int,
	isFull bool,
	slot *lowPriorityCommandSlot,
	dailyBudget int64,
	dailyBytesUsed *int64,
	stopBudgetReached func() bool,
	maybeRenewLease func() error,
	onIMAPFetch func(accountID string, uid imap.UID, section []int),
	handle func(uid imap.UID, raw []byte, oversized bool),
) (fetchedBytes int64, received map[imap.UID]bool, hitBudget bool, hitYield bool, hitTime bool, err error) {
	var uidSet imap.UIDSet
	for _, u := range uids {
		uidSet.AddNum(u)
	}
	sec := &imap.FetchItemBodySection{Peek: true}
	if !isFull && len(section) > 0 {
		sec.Part = append([]int(nil), section...)
	}
	cmd := client.Fetch(uidSet, &imap.FetchOptions{
		UID:         true,
		BodySection: []*imap.FetchItemBodySection{sec},
	})
	// abortConn tears down the connection on early exit.
	// When drainCmd is true (between messages or before the current literal has
	// returned EOF/error), close the socket first so cmd.Close() drains at most
	// the 4 KiB bufio.Reader buffer, hits net.ErrClosed, unblocks client.read(),
	// and avoids deadlocking client.Close().
	// When drainCmd is false (the current literal ALREADY returned an error or
	// truncated EOF, waking client.read() while LiteralReader still has r.N > 0),
	// skip cmd.Close() so FetchItemDataBodySection.discard() cannot touch the
	// underlying bufio.Reader concurrently with client.read().
	abortConn := func(drainCmd bool) {
		if conn != nil {
			_ = conn.Close()
		}
		if drainCmd {
			_ = cmd.Close()
		}
		_ = client.Close()
	}

	received = make(map[imap.UID]bool, len(uids))
	for {
		if err := searchArchiveCancelled(ctx, rc); err != nil {
			abortConn(true)
			return fetchedBytes, received, false, false, false, err
		}
		if err := maybeRenewLease(); err != nil {
			abortConn(true)
			return fetchedBytes, received, false, false, false, err
		}
		if slot.ShouldYield() {
			abortConn(true)
			return fetchedBytes, received, false, true, false, nil
		}
		if stopBudgetReached != nil && stopBudgetReached() {
			abortConn(true)
			return fetchedBytes, received, false, false, true, nil
		}

		msg := cmd.Next()
		if msg == nil {
			break
		}

		var (
			uid       imap.UID
			raw       []byte
			gotBody   bool
			oversized bool
		)
		for {
			item := msg.Next()
			if item == nil {
				break
			}
			switch data := item.(type) {
			case imapclient.FetchItemDataUID:
				uid = data.UID
			case imapclient.FetchItemDataBodySection:
				if data.Literal == nil {
					continue
				}
				litSize := data.Literal.Size()
				remBudget := dailyBudget - *dailyBytesUsed
				if remBudget <= 0 || (litSize > 0 && litSize <= int64(maxBlobDecompressedBytes) && litSize > remBudget) {
					abortConn(true)
					return fetchedBytes, received, true, false, false, nil
				}
				readCap := min(int64(maxBlobDecompressedBytes), remBudget)
				b, rerr := io.ReadAll(io.LimitReader(data.Literal, readCap+1))
				n := int64(len(b))
				fetchedBytes += n
				*dailyBytesUsed += n
				if rerr != nil {
					abortConn(false)
					return fetchedBytes, received, false, false, false, fmt.Errorf("read archived mail section: %w", rerr)
				}
				if n > readCap {
					if readCap >= int64(maxBlobDecompressedBytes) {
						drained, derr := io.Copy(io.Discard, data.Literal)
						fetchedBytes += drained
						*dailyBytesUsed += drained
						if derr != nil {
							abortConn(false)
							return fetchedBytes, received, false, false, false, fmt.Errorf("drain oversized archived mail section: %w", derr)
						}
						if litSize > 0 && n+drained < litSize {
							abortConn(false)
							return fetchedBytes, received, false, false, false, fmt.Errorf("drain oversized archived mail section: %w", io.ErrUnexpectedEOF)
						}
						oversized = true
						gotBody = true
						continue
					}
					abortConn(true)
					return fetchedBytes, received, true, false, false, nil
				}
				// Guard against a mid-literal TCP EOF where go-imap's
				// LiteralReader returns io.EOF (swallowed by io.ReadAll) before
				// reaching litSize: never store truncated bytes and never call
				// msg.Next()/cmd.Close() afterwards (which would race with client.read()).
				if litSize > 0 && n < litSize {
					abortConn(false)
					return fetchedBytes, received, false, false, false, fmt.Errorf("read archived mail section: %w", io.ErrUnexpectedEOF)
				}
				raw = b
				gotBody = true
			}
		}

		if uid != 0 && gotBody {
			received[uid] = true
			if onIMAPFetch != nil {
				onIMAPFetch(accountID, uid, sec.Part)
			}
			handle(uid, raw, oversized)
		}

		if *dailyBytesUsed >= dailyBudget && len(received) < len(uids) {
			abortConn(true)
			return fetchedBytes, received, true, false, false, nil
		}
		if slot.ShouldYield() && len(received) < len(uids) {
			abortConn(true)
			return fetchedBytes, received, false, true, false, nil
		}
		if stopBudgetReached != nil && stopBudgetReached() && len(received) < len(uids) {
			abortConn(true)
			return fetchedBytes, received, false, false, true, nil
		}
	}
	if err := cmd.Close(); err != nil {
		return fetchedBytes, received, false, false, false, fmt.Errorf("imap archive fetch close: %w", err)
	}
	return fetchedBytes, received, false, false, false, nil
}

type archiveFetchMode uint8

const (
	archiveFetchSkip archiveFetchMode = iota
	archiveFetchPart
	archiveFetchFull
)

type archiveTextPart struct {
	section     []int
	contentType string
	charset     string
	encoding    string
	size        int64
}

type archiveFetchPlan struct {
	mode         archiveFetchMode
	primary      archiveTextPart
	htmlFallback *archiveTextPart
}

// planArchiveBodyFetch chooses the minimal IMAP BODY.PEEK fetch for a message
// using its stored body_structure_json: text/plain when present, text/html for
// HTML-only messages (or evicted HTML-only rows with previously blank text_body),
// skipping non-text-only or >64 MiB messages, and falling back to full
// BODY.PEEK[] only when BODYSTRUCTURE is absent.
func planArchiveBodyFetch(bodyStructureJSON string, sizeBytes int64, preferHTML bool) archiveFetchPlan {
	trimmed := strings.TrimSpace(bodyStructureJSON)
	if trimmed == "" || trimmed == "{}" {
		if sizeBytes > maxBlobDecompressedBytes {
			return archiveFetchPlan{mode: archiveFetchSkip}
		}
		return archiveFetchPlan{mode: archiveFetchFull}
	}

	var root bodyStructureNode
	if err := json.Unmarshal([]byte(trimmed), &root); err != nil || strings.TrimSpace(root.Type) == "" {
		if sizeBytes > maxBlobDecompressedBytes {
			return archiveFetchPlan{mode: archiveFetchSkip}
		}
		return archiveFetchPlan{mode: archiveFetchFull}
	}
	if strings.EqualFold(root.Type, "multipart") && len(root.Children) == 0 {
		if sizeBytes > maxBlobDecompressedBytes {
			return archiveFetchPlan{mode: archiveFetchSkip}
		}
		return archiveFetchPlan{mode: archiveFetchFull}
	}

	var plainPart, htmlPart *archiveTextPart
	var walk func(node bodyStructureNode, path []int)
	walk = func(node bodyStructureNode, path []int) {
		typ := strings.ToLower(strings.TrimSpace(node.Type))
		sub := strings.ToLower(strings.TrimSpace(node.Subtype))
		if typ == "multipart" {
			for i, child := range node.Children {
				next := make([]int, len(path)+1)
				copy(next, path)
				next[len(path)] = i + 1
				walk(child, next)
			}
			return
		}
		if strings.EqualFold(strings.TrimSpace(node.Disposition), "attachment") {
			return
		}
		sec := path
		if len(sec) == 0 {
			sec = []int{1}
		}
		if typ == "text" && sub == "plain" && plainPart == nil {
			plainPart = &archiveTextPart{
				section:     sec,
				contentType: "text/plain",
				charset:     lookupParamCaseInsensitive(node.Params, "charset"),
				encoding:    strings.TrimSpace(node.Encoding),
				size:        int64(node.Size),
			}
		} else if typ == "text" && sub == "html" && htmlPart == nil {
			htmlPart = &archiveTextPart{
				section:     sec,
				contentType: "text/html",
				charset:     lookupParamCaseInsensitive(node.Params, "charset"),
				encoding:    strings.TrimSpace(node.Encoding),
				size:        int64(node.Size),
			}
		}
	}
	walk(root, nil)

	if plainPart != nil && plainPart.size > maxBlobDecompressedBytes {
		plainPart = nil
	}
	if htmlPart != nil && htmlPart.size > maxBlobDecompressedBytes {
		htmlPart = nil
	}

	if preferHTML && htmlPart != nil {
		return archiveFetchPlan{
			mode:    archiveFetchPart,
			primary: *htmlPart,
		}
	}
	if plainPart != nil {
		return archiveFetchPlan{
			mode:         archiveFetchPart,
			primary:      *plainPart,
			htmlFallback: htmlPart,
		}
	}
	if htmlPart != nil {
		return archiveFetchPlan{
			mode:    archiveFetchPart,
			primary: *htmlPart,
		}
	}
	return archiveFetchPlan{mode: archiveFetchSkip}
}

func lookupParamCaseInsensitive(params map[string]string, key string) string {
	for k, v := range params {
		if strings.EqualFold(strings.TrimSpace(k), key) {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func formatSectionKey(section []int, isFull bool) string {
	if isFull || len(section) == 0 {
		return ""
	}
	var sb strings.Builder
	for i, n := range section {
		if i > 0 {
			sb.WriteByte('.')
		}
		sb.WriteString(strconv.Itoa(n))
	}
	return sb.String()
}

func estimateArchiveItemBytes(it *archiveIMAPWorkItem, useHTMLFallback bool) int64 {
	if useHTMLFallback && it.plan.htmlFallback != nil && it.plan.htmlFallback.size > 0 {
		return it.plan.htmlFallback.size
	}
	if !useHTMLFallback && it.plan.mode == archiveFetchPart && it.plan.primary.size > 0 {
		return it.plan.primary.size
	}
	if it.row.SizeBytes > 0 {
		return it.row.SizeBytes
	}
	return 0
}

func sanitizeMIMEHeaderValue(v string) string {
	return strings.TrimSpace(strings.NewReplacer("\r", "", "\n", "", "\x00", "").Replace(v))
}

func decodeArchiveTextPart(raw []byte, part archiveTextPart) (textBody, snippet string) {
	textBody, snippet, _ = decodeArchiveTextPartWithSchema(raw, part)
	return textBody, snippet
}

func decodeArchiveTextPartWithSchema(raw []byte, part archiveTextPart) (textBody, snippet string, schema PurchaseSchemaSignals) {
	if len(raw) == 0 {
		return "", "", schema
	}

	ct := part.contentType
	if ct == "" {
		ct = "text/plain"
	}
	charset := sanitizeMIMEHeaderValue(part.charset)
	formattedCT := ct
	if charset != "" {
		if f := mime.FormatMediaType(ct, map[string]string{"charset": charset}); f != "" {
			formattedCT = f
		}
	}
	encoding := sanitizeMIMEHeaderValue(part.encoding)

	decoded := readSyntheticMIMEPart(raw, formattedCT, encoding)
	if len(decoded) == 0 {
		return "", "", schema
	}

	if ct == "text/html" {
		rawHTML := string(decoded)
		schema = ExtractPurchaseSchemaSignals(rawHTML)
		textBody = extractHTMLTextBody(rawHTML)
	} else {
		textBody = normalizeArchivedPlainText(string(decoded))
	}
	if textBody == "" {
		return "", "", schema
	}
	return textBody, makeSnippet(textBody), schema
}

func readSyntheticMIMEPart(raw []byte, contentType, encoding string) []byte {
	build := func(enc string) []byte {
		var buf bytes.Buffer
		buf.WriteString("Content-Type: ")
		buf.WriteString(contentType)
		buf.WriteString("\r\n")
		if enc != "" {
			buf.WriteString("Content-Transfer-Encoding: ")
			buf.WriteString(enc)
			buf.WriteString("\r\n")
		}
		buf.WriteString("\r\n")
		buf.Write(raw)
		return buf.Bytes()
	}

	ent, err := message.Read(bytes.NewReader(build(encoding)))
	if err != nil && !message.IsUnknownCharset(err) {
		// Never dump undecoded base64 or quoted-printable bytes into text_body
		// when MIME transfer decoding fails; return empty so the part is skipped.
		switch strings.ToLower(encoding) {
		case "base64", "quoted-printable":
			return nil
		}
		if encoding != "" {
			ent, err = message.Read(bytes.NewReader(build("")))
		}
	}
	if err != nil && !message.IsUnknownCharset(err) {
		return nil
	}
	decoded, _ := io.ReadAll(io.LimitReader(ent.Body, maxMIMEPartBytes))
	return decoded
}

func parseArchivedFullMessage(raw []byte) (textBody, snippet string) {
	textBody, snippet, _ = parseArchivedFullMessageWithSchema(raw)
	return textBody, snippet
}

func parseArchivedFullMessageWithSchema(raw []byte) (textBody, snippet string, schema PurchaseSchemaSignals) {
	parsed, _ := ParseMIME(raw)
	schema = parsed.PurchaseSchema
	textBody = normalizeArchivedPlainText(parsed.TextBody)
	if textBody == "" {
		return "", "", schema
	}
	snippet = strings.ToValidUTF8(parsed.Snippet, "")
	if snippet == "" {
		snippet = makeSnippet(textBody)
	}
	return textBody, snippet, schema
}

func normalizeArchivedPlainText(s string) string {
	if s == "" {
		return ""
	}
	s = strings.ToValidUTF8(s, "")
	s = normalizeTextBody(s)
	if len(s) > maxSearchTextBodyBytes {
		s = strings.TrimSpace(truncateUTF8Bytes(s, maxSearchTextBodyBytes))
	}
	return s
}

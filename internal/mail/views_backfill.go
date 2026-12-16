package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// KindViewsBackfill runs one-time local upgrade and post-initial-sync Mail Views
// backfills on the maintenance worker pool (populating legacy view_override_key,
// has_calendar_invite, and auto memberships with zero extra IMAP fetches and
// zero mail_accounts.version bumps).
const KindViewsBackfill = "maintenance.mail_views_backfill"

const (
	viewsBackfillStatusPending   = "pending"
	viewsBackfillStatusRunning   = "running"
	viewsBackfillStatusCompleted = "completed"

	defaultViewsBackfillBatchSize   = 64
	defaultViewsBackfillSliceBudget = 25 * time.Second
	defaultViewsBackfillDeferDelay  = 250 * time.Millisecond
)

type viewsBackfillPayload struct {
	AccountID string `json:"account_id"`
}

// viewsBackfillProgress is the privacy-safe progress payload stored in
// jobs.progress_json for maintenance.mail_views_backfill. It stores strictly
// opaque integer counts — never subjects, addresses, folder names, or body text.
type viewsBackfillProgress struct {
	Processed  int64 `json:"processed"`
	Classified int64 `json:"classified"`
	Batches    int64 `json:"batches"`
	Done       bool  `json:"done,omitempty"`
}

func viewsBackfillDedupeKey(accountID string) string {
	return KindViewsBackfill + ":" + accountID
}

func (s *Service) registerViewsBackfillJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	return mgr.Register(KindViewsBackfill, jobs.PoolMaintenance, s.endsQuietlyOnRemoval(s.runMailViewsBackfillJob))
}

// enqueuePendingViewsBackfills queues one-time local Mail Views backfills on
// startup for every active account that has stored mail (or an incomplete
// mail_views_backfill_state row) and has not yet completed backfill.
func (s *Service) enqueuePendingViewsBackfills(ctx context.Context) error {
	if s.jobs == nil || s.store == nil {
		return nil
	}
	// An older-schema upgrade test may start before the mail or mail_views migration runs.
	var tableCount int
	if s.store.Reader().QueryRowContext(ctx,
		"SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('mail_accounts', 'mail_views_backfill_state')").Scan(&tableCount) != nil || tableCount < 2 {
		return nil
	}
	accounts, err := s.store.Queries().ListMailAccountsNeedingViewsBackfill(ctx)
	if err != nil || len(accounts) == 0 {
		return err
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, acct := range accounts {
			if err := s.enqueueViewsBackfillTx(ctx, q, acct.WorkspaceID, acct.ID, nowStr); err != nil {
				return err
			}
		}
		return nil
	})
}

// enqueueViewsBackfillIfNeededTx enqueues the one-time post-initial-sync local
// backfill for accountID if its mail_views_backfill_state is not yet completed.
func (s *Service) enqueueViewsBackfillIfNeededTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID, nowStr string) error {
	if s.jobs == nil {
		return nil
	}
	state, err := q.GetMailViewsBackfillState(ctx, sqlcgen.GetMailViewsBackfillStateParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if err == nil && state.Status == viewsBackfillStatusCompleted {
		return nil
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	return s.enqueueViewsBackfillTx(ctx, q, workspaceID, accountID, nowStr)
}

func (s *Service) enqueueViewsBackfillTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID, nowStr string) error {
	if s.jobs == nil {
		return nil
	}
	state, err := q.GetMailViewsBackfillState(ctx, sqlcgen.GetMailViewsBackfillStateParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		if err := q.UpsertMailViewsBackfillState(ctx, sqlcgen.UpsertMailViewsBackfillStateParams{
			MailAccountID: accountID,
			WorkspaceID:   workspaceID,
			Status:        viewsBackfillStatusPending,
			UpdatedAt:     nowStr,
		}); err != nil {
			return err
		}
	} else if err != nil {
		return err
	} else if state.Status == viewsBackfillStatusCompleted {
		return nil
	}

	payload, err := json.Marshal(viewsBackfillPayload{AccountID: accountID})
	if err != nil {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Pool:        jobs.PoolMaintenance,
		Kind:        KindViewsBackfill,
		DedupeKey:   viewsBackfillDedupeKey(accountID),
		Payload:     payload,
		MaxAttempts: 5,
	})
	return err
}

type backfillTuning struct {
	batchSize   int
	sliceBudget time.Duration
	deferDelay  time.Duration
	maxBatches  int
	beforeBatch func(context.Context, string, string, int) error
}

func resolveBackfillTuning(
	raw backfillTuning,
	defaultBatchSize int,
	defaultSliceBudget, defaultDeferDelay time.Duration,
) (int, time.Duration, time.Duration, int, func(context.Context, string, string, int) error) {
	if raw.batchSize <= 0 {
		raw.batchSize = defaultBatchSize
	}
	if raw.sliceBudget <= 0 {
		raw.sliceBudget = defaultSliceBudget
	}
	if raw.deferDelay <= 0 {
		raw.deferDelay = defaultDeferDelay
	}
	return raw.batchSize, raw.sliceBudget, raw.deferDelay, raw.maxBatches, raw.beforeBatch
}

func (s *Service) viewsBackfillSettings() (int, time.Duration, time.Duration, int, func(context.Context, string, string, int) error) {
	s.mu.Lock()
	raw := backfillTuning{
		batchSize:   s.viewsBackfillBatchSize,
		sliceBudget: s.viewsBackfillSliceBudget,
		deferDelay:  s.viewsBackfillDeferDelay,
		maxBatches:  s.viewsBackfillMaxBatchesPerSlice,
		beforeBatch: s.beforeViewsBackfillBatch,
	}
	s.mu.Unlock()
	return resolveBackfillTuning(raw, defaultViewsBackfillBatchSize, defaultViewsBackfillSliceBudget, defaultViewsBackfillDeferDelay)
}

// runMailViewsBackfillJob runs strictly locally over stored mail_messages for
// one Mail Account: populates blank view_override_key and has_calendar_invite
// columns (checking cached blobs on disk only when body_structure_json is empty,
// never making IMAP network calls), materializes auto memberships while
// respecting mail_view_overrides, tracks durable progress in
// mail_views_backfill_state without ever bumping mail_accounts.version, and
// exits quietly if the account is removed mid-run.
func (s *Service) runMailViewsBackfillJob(ctx context.Context, rc jobs.RunContext) error {
	if s.store == nil {
		return nil
	}
	var payload viewsBackfillPayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil || payload.AccountID == "" {
		return jobs.Permanent(errors.New("invalid mail views backfill payload"))
	}
	workspaceID := rc.Job.WorkspaceID
	accountID := payload.AccountID

	opCtx, stopOp := s.trackAccountOp(ctx, workspaceID, accountID)
	defer stopOp()

	checkCancelled := func() error {
		if err := opCtx.Err(); err != nil {
			return err
		}
		if rc.CancelRequested != nil && rc.CancelRequested() {
			return jobs.ErrJobCancelled
		}
		return nil
	}
	if err := checkCancelled(); err != nil {
		return err
	}

	acct, err := s.store.Queries().GetMailAccountForSync(opCtx, sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: workspaceID,
		ID:          accountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if acct.UserStatus != "active" {
		return nil
	}

	state, err := s.store.Queries().GetMailViewsBackfillState(opCtx, sqlcgen.GetMailViewsBackfillStateParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		state = sqlcgen.MailViewsBackfillState{
			MailAccountID: accountID,
			WorkspaceID:   workspaceID,
			Status:        viewsBackfillStatusPending,
		}
	} else if err != nil {
		return err
	}
	if state.Status == viewsBackfillStatusCompleted {
		return nil
	}

	var bs *BlobStore
	if opened, berr := s.BlobStore(); berr == nil {
		bs = opened
	}

	batchSize, sliceBudget, deferDelay, maxBatches, beforeBatch := s.viewsBackfillSettings()
	sliceStart := s.clock.Now()
	batchesInSlice := 0

	var totalBatches, totalClassified int64
	if len(rc.Job.Progress) > 0 {
		var prev viewsBackfillProgress
		if json.Unmarshal(rc.Job.Progress, &prev) == nil {
			totalBatches = prev.Batches
			totalClassified = prev.Classified
		}
	}

	touchedViews := map[string]bool{}
	notifyChanges := func(changes []wsync.Change) {
		if s.syncSvc != nil {
			for _, ch := range changes {
				s.syncSvc.NotifyChange(ch)
			}
		}
	}

	for {
		if err := checkCancelled(); err != nil {
			return err
		}
		if beforeBatch != nil {
			if err := beforeBatch(opCtx, workspaceID, accountID, batchesInSlice); err != nil {
				return err
			}
		}

		rows, err := s.store.Queries().ListMailViewsBackfillBatch(opCtx, sqlcgen.ListMailViewsBackfillBatchParams{
			WorkspaceID:      workspaceID,
			MailAccountID:    accountID,
			CursorReceivedAt: state.CursorReceivedAt,
			CursorMessageID:  state.CursorMessageID,
			BatchLimit:       int64(batchSize),
		})
		if err != nil {
			return err
		}

		if len(rows) == 0 {
			nowStr := db.FormatTime(s.clock.Now().UTC())
			progress := viewsBackfillProgress{
				Processed:  state.ProcessedCount,
				Classified: totalClassified,
				Batches:    totalBatches,
				Done:       true,
			}
			progressJSON, err := json.Marshal(progress)
			if err != nil {
				return err
			}
			var changes []wsync.Change
			var gone bool
			err = s.store.WriteTx(opCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
				changes = changes[:0]
				gone = false
				fresh, gerr := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
					WorkspaceID: workspaceID,
					ID:          accountID,
				})
				if errors.Is(gerr, sql.ErrNoRows) || (gerr == nil && fresh.UserStatus != "active") {
					gone = true
					return nil
				}
				if gerr != nil {
					return gerr
				}
				if err := q.UpsertMailViewsBackfillState(ctx, sqlcgen.UpsertMailViewsBackfillStateParams{
					MailAccountID:    accountID,
					WorkspaceID:      workspaceID,
					Status:           viewsBackfillStatusCompleted,
					ProcessedCount:   state.ProcessedCount,
					CursorReceivedAt: state.CursorReceivedAt,
					CursorMessageID:  state.CursorMessageID,
					UpdatedAt:        nowStr,
				}); err != nil {
					return err
				}
				for _, vid := range sortedKeys(touchedViews) {
					ch, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
						WorkspaceID:  workspaceID,
						Pillar:       "mail",
						ResourceType: "mail_view",
						ResourceID:   vid,
						Op:           wsync.OpUpsert,
					})
					if cerr != nil {
						return cerr
					}
					changes = append(changes, ch)
				}
				if rc.UpdateProgressTx != nil {
					return rc.UpdateProgressTx(ctx, q, progressJSON)
				}
				return nil
			})
			if err != nil {
				return err
			}
			if gone {
				return nil
			}
			if rc.UpdateProgressTx == nil && rc.UpdateProgress != nil {
				if err := rc.UpdateProgress(opCtx, progressJSON); err != nil {
					return err
				}
			}
			notifyChanges(changes)
			if len(touchedViews) > 0 {
				s.publishViewCounts(opCtx, workspaceID, accountID)
			}
			return nil
		}

		if rc.RenewLease != nil {
			if err := rc.RenewLease(opCtx); err != nil {
				return err
			}
		}

		// Compute calendar invite flags and Purchases base scores outside WriteTx
		// (reading local cached blobs only when available on disk; never IMAP).
		type preparedRow struct {
			msgID             string
			hasCalendarInvite int64
			purchase          PurchaseClassificationResult
			hasRawHTML        bool
		}
		prepared := make([]preparedRow, 0, len(rows))
		for _, r := range rows {
			if err := checkCancelled(); err != nil {
				return err
			}
			m := r.MailMessage
			hasInvite := m.HasCalendarInvite
			if hasInvite == 0 && attachmentsOrBodyStructureHasCalendarPart(m.AttachmentsJson, m.BodyStructureJson) {
				hasInvite = 1
			}
			var (
				schemaSignals PurchaseSchemaSignals
				hasRawHTML    bool
			)
			if bs != nil && m.BodyFetched != 0 && m.ArchivedText == 0 && m.RawBlobSha256 != "" {
				needCalFromBlob := hasInvite == 0 && (m.BodyStructureJson == "" || m.BodyStructureJson == "{}")
				needHTMLFromBlob := m.HasHtml != 0 || needCalFromBlob
				if needHTMLFromBlob {
					release := s.holdBlob(workspaceID, m.RawBlobSha256)
					raw, getErr := bs.Get(workspaceID, m.RawBlobSha256)
					release()
					if getErr == nil && len(raw) > 0 {
						if rawHTML, ok := findHTMLBody(raw); ok {
							schemaSignals = ExtractPurchaseSchemaSignals(rawHTML)
							hasRawHTML = true
						}
						if needCalFromBlob {
							parsed, _ := ParseMIME(raw)
							if parsed.HasCalendarInvite {
								hasInvite = 1
							}
						}
					}
				}
			}
			purchaseRes := ClassifyPurchase(PurchaseClassificationInput{
				FromAddress:       m.FromAddress,
				Subject:           m.Subject,
				TextBody:          m.TextBody,
				ListID:            m.ListID,
				ListUnsubscribe:   m.ListUnsubscribe,
				AttachmentsJSON:   m.AttachmentsJson,
				BodyStructureJSON: m.BodyStructureJson,
				Schema:            schemaSignals,
			})
			prepared = append(prepared, preparedRow{
				msgID:             m.ID,
				hasCalendarInvite: hasInvite,
				purchase:          purchaseRes,
				hasRawHTML:        hasRawHTML,
			})
		}

		last := rows[len(rows)-1].MailMessage
		done := len(rows) < batchSize
		nextStatus := viewsBackfillStatusRunning
		if done {
			nextStatus = viewsBackfillStatusCompleted
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		var (
			batchClassified int64
			batchTouched    []string
			changes         []wsync.Change
			gone            bool
			progress        viewsBackfillProgress
			progressJSON    []byte
		)
		err = s.store.WriteTx(opCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
			batchClassified = 0
			batchTouched = batchTouched[:0]
			changes = changes[:0]
			gone = false

			fresh, gerr := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
				WorkspaceID: workspaceID,
				ID:          accountID,
			})
			if errors.Is(gerr, sql.ErrNoRows) || (gerr == nil && fresh.UserStatus != "active") {
				gone = true
				return nil
			}
			if gerr != nil {
				return gerr
			}

			batchIDs := make([]string, 0, len(prepared))
			for _, pr := range prepared {
				batchIDs = append(batchIDs, pr.msgID)
			}
			liveRows, lerr := q.ListMailTriageMessagesByIDs(ctx, sqlcgen.ListMailTriageMessagesByIDsParams{
				WorkspaceID: workspaceID,
				Ids:         batchIDs,
			})
			if lerr != nil {
				return lerr
			}
			liveByID := make(map[string]sqlcgen.ListMailTriageMessagesByIDsRow, len(liveRows))
			for _, lr := range liveRows {
				liveByID[lr.MailMessage.ID] = lr
			}

			enabledViewRules, rerr := loadEnabledRulesForViewsTx(ctx, q, workspaceID)
			if rerr != nil {
				return rerr
			}

			batchViewSet := map[string]bool{}
			for _, pr := range prepared {
				live, exists := liveByID[pr.msgID]
				if !exists {
					// Message was deleted or expunged between the read and this WriteTx.
					continue
				}
				msg := live.MailMessage
				overrideKey := ensureMessageViewOverrideKey(msg)
				hasInvite := msg.HasCalendarInvite
				if hasInvite == 0 && pr.hasCalendarInvite != 0 {
					hasInvite = pr.hasCalendarInvite
				}
				if (msg.ViewOverrideKey == "" && overrideKey != "") || (msg.HasCalendarInvite == 0 && hasInvite != 0) {
					if err := q.BackfillMailMessageViewColumns(ctx, sqlcgen.BackfillMailMessageViewColumnsParams{
						ViewOverrideKey:   overrideKey,
						HasCalendarInvite: hasInvite,
						WorkspaceID:       workspaceID,
						ID:                msg.ID,
					}); err != nil {
						return err
					}
					msg.ViewOverrideKey = overrideKey
					msg.HasCalendarInvite = hasInvite
				}
				wantPurchaseScore := int64(pr.purchase.PurchaseBaseScore)
				wantShippingScore := int64(pr.purchase.ShippingBaseScore)
				wantKind := pr.purchase.PurchaseKind
				if !pr.hasRawHTML {
					// When the backfill did not inspect a raw HTML blob (e.g. archived_text=1
					// or unfetched body), never downgrade scores that were already computed
					// with raw-HTML schema.org signals during ingest or search_all_mail.
					if msg.PurchaseBaseScore > wantPurchaseScore {
						wantPurchaseScore = msg.PurchaseBaseScore
					}
					if msg.ShippingBaseScore > wantShippingScore {
						wantShippingScore = msg.ShippingBaseScore
					}
					wantKind = PurchaseKindNone
					switch {
					case wantPurchaseScore >= PurchasesScoreThreshold:
						wantKind = PurchaseKindReceipt
					case wantShippingScore >= PurchasesScoreThreshold:
						wantKind = PurchaseKindShipping
					}
				}
				if msg.PurchaseBaseScore != wantPurchaseScore ||
					msg.ShippingBaseScore != wantShippingScore ||
					msg.PurchaseKind != wantKind {
					if err := q.UpdateMailMessagePurchaseScores(ctx, sqlcgen.UpdateMailMessagePurchaseScoresParams{
						PurchaseBaseScore: wantPurchaseScore,
						ShippingBaseScore: wantShippingScore,
						PurchaseKind:      wantKind,
						WorkspaceID:       workspaceID,
						ID:                msg.ID,
					}); err != nil {
						return err
					}
					msg.PurchaseBaseScore = wantPurchaseScore
					msg.ShippingBaseScore = wantShippingScore
					msg.PurchaseKind = wantKind
				}
				if msg.IsDraft != 0 || isRuleViewExcludedFolderRole(live.FolderRole) {
					continue
				}
				changedViews, cerr := s.classifyAndSyncMessageViewsWithRulesTx(ctx, q, workspaceID, msg, live.FolderRole, enabledViewRules, nowStr)
				if cerr != nil {
					return cerr
				}
				if len(changedViews) > 0 {
					batchClassified++
					for _, vid := range changedViews {
						batchViewSet[vid] = true
					}
				}
			}

			nextProcessed := state.ProcessedCount + int64(len(prepared))
			if err := q.UpsertMailViewsBackfillState(ctx, sqlcgen.UpsertMailViewsBackfillStateParams{
				MailAccountID:    accountID,
				WorkspaceID:      workspaceID,
				Status:           nextStatus,
				ProcessedCount:   nextProcessed,
				CursorReceivedAt: last.ReceivedAt,
				CursorMessageID:  last.ID,
				UpdatedAt:        nowStr,
			}); err != nil {
				return err
			}

			for vid := range batchViewSet {
				batchTouched = append(batchTouched, vid)
			}
			slices.Sort(batchTouched)
			if done {
				allTouched := make(map[string]bool, len(touchedViews)+len(batchTouched))
				for vid := range touchedViews {
					allTouched[vid] = true
				}
				for _, vid := range batchTouched {
					allTouched[vid] = true
				}
				for _, vid := range sortedKeys(allTouched) {
					ch, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
						WorkspaceID:  workspaceID,
						Pillar:       "mail",
						ResourceType: "mail_view",
						ResourceID:   vid,
						Op:           wsync.OpUpsert,
					})
					if cerr != nil {
						return cerr
					}
					changes = append(changes, ch)
				}
			}

			progress = viewsBackfillProgress{
				Processed:  nextProcessed,
				Classified: totalClassified + batchClassified,
				Batches:    totalBatches + 1,
				Done:       done,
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
		if gone {
			return nil
		}
		if rc.UpdateProgressTx == nil && rc.UpdateProgress != nil {
			if err := rc.UpdateProgress(opCtx, progressJSON); err != nil {
				return err
			}
		}

		state.ProcessedCount = progress.Processed
		state.CursorReceivedAt = last.ReceivedAt
		state.CursorMessageID = last.ID
		state.Status = nextStatus
		totalBatches = progress.Batches
		totalClassified = progress.Classified
		batchesInSlice++
		for _, vid := range batchTouched {
			touchedViews[vid] = true
		}

		if done {
			notifyChanges(changes)
			if len(touchedViews) > 0 {
				s.publishViewCounts(opCtx, workspaceID, accountID)
			}
			return nil
		}

		if (maxBatches > 0 && batchesInSlice >= maxBatches) || s.clock.Now().Sub(sliceStart) >= sliceBudget {
			if len(touchedViews) > 0 {
				s.publishViewCounts(opCtx, workspaceID, accountID)
			}
			return jobs.DeferWithProgress(deferDelay, nil)
		}
	}
}

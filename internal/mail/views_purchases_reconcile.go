package mail

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// KindReconcilePurchases re-evaluates local auto Purchases and Notifications
// memberships in SQLite (zero IMAP fetches, zero blob re-parsing, preserving
// all manual_add / manual_remove overrides) after mail_purchases_include_shipping
// flips or Reset Purchases learning runs.
const KindReconcilePurchases = "mail.reconcile_purchases"

const defaultPurchasesReconcileBatchSize = 200

type reconcilePurchasesPayload struct {
	WorkspaceID string `json:"workspace_id"`
}

// reconcilePurchasesProgress stores strictly opaque integer counts for Admin
// Jobs inspection (never subjects, senders, or message content).
type reconcilePurchasesProgress struct {
	Processed int64 `json:"processed"`
	Updated   int64 `json:"updated"`
	Batches   int64 `json:"batches"`
	Done      bool  `json:"done,omitempty"`
}

// ResetPurchasesLearningResult is returned by POST /api/v1/mail/purchases/reset-learning.
type ResetPurchasesLearningResult struct {
	ClearedSenders int64 `json:"cleared_senders" doc:"Number of learned sender feedback entries removed for this Workspace."`
	Queued         bool  `json:"queued" doc:"True when a background reconciliation job was enqueued to re-evaluate automatic Purchases memberships."`
}

func reconcilePurchasesDedupeKey(workspaceID string) string {
	return KindReconcilePurchases + ":" + workspaceID
}

func (s *Service) registerPurchasesReconcileJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	return mgr.Register(KindReconcilePurchases, jobs.PoolIO, s.runReconcilePurchasesJob)
}

// EnqueueReconcilePurchasesTx enqueues a deduped mail.reconcile_purchases job
// on jobs.PoolIO inside the caller's SQLite write transaction (for example
// settings.Service.UpdatePreferences when mail_purchases_include_shipping flips).
func (s *Service) EnqueueReconcilePurchasesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error {
	if s == nil || s.jobs == nil || workspaceID == "" {
		return nil
	}
	payload, err := json.Marshal(reconcilePurchasesPayload{WorkspaceID: workspaceID})
	if err != nil {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Pool:        jobs.PoolIO,
		Kind:        KindReconcilePurchases,
		DedupeKey:   reconcilePurchasesDedupeKey(workspaceID),
		Payload:     payload,
		MaxAttempts: 5,
	})
	return err
}

// ResetPurchasesLearning clears all exact-sender feedback learning in
// mail_purchase_sender_feedback for workspaceID and enqueues a deduped
// mail.reconcile_purchases job on jobs.PoolIO, while preserving every
// per-message manual override in mail_view_overrides.
func (s *Service) ResetPurchasesLearning(ctx context.Context, workspaceID, userID string) (ResetPurchasesLearningResult, error) {
	var res ResetPurchasesLearningResult
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		cleared, err := q.DeleteAllMailPurchaseSenderFeedback(ctx, workspaceID)
		if err != nil {
			return err
		}
		if err := s.EnqueueReconcilePurchasesTx(ctx, q, workspaceID); err != nil {
			return err
		}
		res = ResetPurchasesLearningResult{
			ClearedSenders: cleared,
			Queued:         s.jobs != nil,
		}
		return nil
	})
	if err != nil {
		return ResetPurchasesLearningResult{}, err
	}
	return res, nil
}

type purchasesReconcileSnapshot struct {
	includeShipping bool
	feedback        map[string]int
	feedbackDigest  string
}

func loadPurchasesReconcileSnapshotTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (purchasesReconcileSnapshot, error) {
	includeShipping, err := readMailPurchasesIncludeShippingTx(ctx, q, workspaceID)
	if err != nil {
		return purchasesReconcileSnapshot{}, err
	}
	rows, err := q.ListMailPurchaseSenderFeedback(ctx, workspaceID)
	if err != nil {
		return purchasesReconcileSnapshot{}, err
	}
	feedback := make(map[string]int, len(rows))
	h := sha256.New()
	for _, r := range rows {
		feedback[r.SenderAddress] = int(r.BiasLevel)
		h.Write([]byte(r.SenderAddress))
		h.Write([]byte{0})
		h.Write([]byte(strconv.FormatInt(r.BiasLevel, 10)))
		h.Write([]byte{0})
	}
	return purchasesReconcileSnapshot{
		includeShipping: includeShipping,
		feedback:        feedback,
		feedbackDigest:  hex.EncodeToString(h.Sum(nil)),
	}, nil
}

func (s *Service) reconcilePurchasesBatchSize() (int, func(context.Context, string, int) error) {
	s.mu.Lock()
	batchSize := s.reconcilePurchasesBatch
	beforeBatch := s.beforeReconcilePurchasesBatch
	s.mu.Unlock()
	if batchSize <= 0 {
		batchSize = defaultPurchasesReconcileBatchSize
	}
	return batchSize, beforeBatch
}

// runReconcilePurchasesJob walks active incoming messages for the Workspace in
// keyset-paginated SQLite batches (zero IMAP calls, zero blob re-parsing),
// recomputing auto Purchases and Notifications memberships from stored base
// scores, exact-sender feedback, and mail_purchases_include_shipping without
// touching manual_add or manual_remove overrides.
//
// Before calling CompleteTx in its final WriteTx, it re-reads the preference
// and feedback snapshot under the SQLite writer lock. If a rapid toggle or
// reset occurred mid-run, it restarts from the top so rapid toggles always
// converge to the final state without losing a deduped enqueue.
func (s *Service) runReconcilePurchasesJob(ctx context.Context, rc jobs.RunContext) error {
	if s.store == nil {
		return nil
	}
	workspaceID := rc.Job.WorkspaceID
	if workspaceID == "" {
		var p reconcilePurchasesPayload
		if json.Unmarshal(rc.Job.Payload, &p) == nil {
			workspaceID = p.WorkspaceID
		}
	}
	if workspaceID == "" {
		return jobs.Permanent(fmt.Errorf("invalid mail.reconcile_purchases payload"))
	}

	opCtx, stopOp := s.trackAccountOp(ctx, workspaceID, "")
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

	batchSize, beforeBatch := s.reconcilePurchasesBatchSize()
	var (
		totalProcessed int64
		totalUpdated   int64
		totalBatches   int64
		batchCallIdx   int
		touchedViews   = map[string]bool{}
	)

	for {
		if err := checkCancelled(); err != nil {
			return err
		}
		var (
			active       int64
			passSnapshot purchasesReconcileSnapshot
		)
		if err := s.store.ReadTx(opCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			active, err = q.MailWorkspaceActive(ctx, workspaceID)
			if err != nil || active == 0 {
				return err
			}
			passSnapshot, err = loadPurchasesReconcileSnapshotTx(ctx, q, workspaceID)
			return err
		}); err != nil {
			return err
		}
		if active == 0 {
			return nil
		}

		var cursorRowID int64
		restartPass := false

		for {
			if err := checkCancelled(); err != nil {
				return err
			}
			if beforeBatch != nil {
				if err := beforeBatch(opCtx, workspaceID, batchCallIdx); err != nil {
					return err
				}
			}
			batchCallIdx++

			if rc.RenewLease != nil {
				if err := rc.RenewLease(opCtx); err != nil {
					return err
				}
			}

			rows, err := s.store.Queries().ListMailPurchasesReconcileBatch(opCtx, sqlcgen.ListMailPurchasesReconcileBatchParams{
				WorkspaceID: workspaceID,
				CursorRowid: cursorRowID,
				BatchLimit:  int64(batchSize),
			})
			if err != nil {
				return err
			}

			doneScan := len(rows) < batchSize
			nowStr := db.FormatTime(s.clock.Now().UTC())

			var (
				batchUpdated int64
				batchTouched []string
				changes      []wsync.Change
				gone         bool
				completed    bool
				progressJSON []byte
			)

			err = s.store.WriteTx(opCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
				batchUpdated = 0
				batchTouched = batchTouched[:0]
				changes = changes[:0]
				gone = false
				completed = false
				restartPass = false

				activeNow, aerr := q.MailWorkspaceActive(ctx, workspaceID)
				if aerr != nil {
					return aerr
				}
				if activeNow == 0 {
					gone = true
					return nil
				}

				liveSnap, serr := loadPurchasesReconcileSnapshotTx(ctx, q, workspaceID)
				if serr != nil {
					return serr
				}

				batchViewSet := map[string]bool{}
				if len(rows) > 0 {
					batchIDs := make([]string, 0, len(rows))
					for _, r := range rows {
						batchIDs = append(batchIDs, r.MailMessage.ID)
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

					for _, r := range rows {
						live, exists := liveByID[r.MailMessage.ID]
						if !exists {
							continue
						}
						msg := live.MailMessage
						if msg.IsDraft != 0 || isViewExcludedFolderRole(live.FolderRole) {
							continue
						}
						changedViews, cerr := s.syncPurchasesAndNotificationsForMessageTx(
							ctx, q, workspaceID, msg, liveSnap.includeShipping, liveSnap.feedback, nowStr,
						)
						if cerr != nil {
							return cerr
						}
						if len(changedViews) > 0 {
							batchUpdated++
							for _, vid := range changedViews {
								batchViewSet[vid] = true
							}
						}
					}
				}

				for vid := range batchViewSet {
					batchTouched = append(batchTouched, vid)
				}
				slices.Sort(batchTouched)

				nextProcessed := totalProcessed + int64(len(rows))
				nextUpdated := totalUpdated + batchUpdated
				nextBatches := totalBatches + 1

				// If we reached the end of the scan, verify neither the preference
				// nor feedback table changed since pass start before finalizing.
				if doneScan {
					if liveSnap.includeShipping != passSnapshot.includeShipping || liveSnap.feedbackDigest != passSnapshot.feedbackDigest {
						restartPass = true
					} else {
						completed = true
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
				}

				progress := reconcilePurchasesProgress{
					Processed: nextProcessed,
					Updated:   nextUpdated,
					Batches:   nextBatches,
					Done:      completed,
				}
				var merr error
				progressJSON, merr = json.Marshal(progress)
				if merr != nil {
					return merr
				}
				if completed && rc.CompleteTx != nil {
					return rc.CompleteTx(ctx, q, progressJSON)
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
			if !completed && rc.UpdateProgressTx == nil && rc.UpdateProgress != nil && len(progressJSON) > 0 {
				if err := rc.UpdateProgress(opCtx, progressJSON); err != nil {
					return err
				}
			}

			totalProcessed += int64(len(rows))
			totalUpdated += batchUpdated
			totalBatches++
			for _, vid := range batchTouched {
				touchedViews[vid] = true
			}

			if completed {
				if s.syncSvc != nil {
					for _, ch := range changes {
						s.syncSvc.NotifyChange(ch)
					}
				}
				if len(touchedViews) > 0 {
					s.publishViewCounts(opCtx, workspaceID, "")
				}
				return nil
			}
			if restartPass {
				break
			}
			if len(rows) > 0 {
				cursorRowID = rows[len(rows)-1].MessageRowid
			}
		}
	}
}

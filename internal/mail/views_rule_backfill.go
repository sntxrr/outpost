package mail

import (
	"context"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"hash/fnv"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// KindRuleViewBackfill populates or reconciles auto memberships for a single
// Rule-backed Mail View over local active non-Trash/Spam/Drafts mail on the
// maintenance worker pool (deduped per rule_id, preserving manual overrides,
// zero IMAP fetches, zero mail_accounts.version bumps).
const KindRuleViewBackfill = "maintenance.mail_rule_view_backfill"

const (
	defaultRuleViewBackfillBatchSize   = 64
	defaultRuleViewBackfillSliceBudget = 25 * time.Second
	defaultRuleViewBackfillDeferDelay  = 250 * time.Millisecond
)

type ruleViewBackfillPayload struct {
	RuleID    string `json:"rule_id"`
	AccountID string `json:"account_id,omitempty"`
}

// ruleViewBackfillProgress is the privacy-safe progress payload stored in
// jobs.progress_json for maintenance.mail_rule_view_backfill. Every field is
// strictly an opaque integer (or done bool) — never message IDs, timestamps,
// subjects, addresses, rule names, folder names, or body text.
type ruleViewBackfillProgress struct {
	Processed   int64  `json:"processed"`
	Matched     int64  `json:"matched"`
	Changed     int64  `json:"changed"`
	Batches     int64  `json:"batches"`
	RulesHash   uint64 `json:"rules_hash,omitempty"`
	CursorRowID int64  `json:"cursor_rowid,omitempty"`
	Done        bool   `json:"done,omitempty"`
}

func ruleViewBackfillDedupeKey(ruleID string) string {
	return KindRuleViewBackfill + ":" + ruleID
}

// computeRuleViewBackfillHash computes an opaque 64-bit FNV-1a fingerprint
// over targetRule and every enabled rule in priority order up to targetRule.
// Any edit to targetRule or any higher-priority rule (conditions, account scope,
// stop_processing, enabled state, deletion, or reorder) changes the hash so an
// already-running backfill restarts cleanly from the top.
func computeRuleViewBackfillHash(target sqlcgen.MailRule, enabledRows []sqlcgen.MailRule) uint64 {
	h := fnv.New64a()
	writeInt := func(v int64) {
		var buf [8]byte
		binary.LittleEndian.PutUint64(buf[:], uint64(v))
		_, _ = h.Write(buf[:])
	}
	writeRule := func(r sqlcgen.MailRule) {
		_, _ = h.Write([]byte(r.ID))
		_, _ = h.Write([]byte{0})
		writeInt(r.Position)
		writeInt(r.Version)
		if r.Enabled {
			writeInt(1)
		} else {
			writeInt(0)
		}
		if r.StopProcessing {
			writeInt(1)
		} else {
			writeInt(0)
		}
		writeInt(r.ShowAsView)
	}
	writeRule(target)
	for _, r := range enabledRows {
		if r.ID == target.ID {
			break
		}
		if r.Position > target.Position || (r.Position == target.Position && r.ID > target.ID) {
			break
		}
		writeRule(r)
	}
	sum := h.Sum64()
	if sum == 0 {
		return 1
	}
	return sum
}

func (s *Service) registerRuleViewBackfillJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	return mgr.Register(KindRuleViewBackfill, jobs.PoolMaintenance, s.endsQuietlyOnRemoval(s.runMailRuleViewBackfillJob))
}

func cleanupRuleViewStateTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, ruleID, nowStr string) error {
	if _, err := q.DeleteMailViewMembershipsForView(ctx, sqlcgen.DeleteMailViewMembershipsForViewParams{
		WorkspaceID: workspaceID,
		ViewID:      ruleID,
	}); err != nil {
		return err
	}
	if _, err := q.DeleteMailViewOverridesForView(ctx, sqlcgen.DeleteMailViewOverridesForViewParams{
		WorkspaceID: workspaceID,
		ViewID:      ruleID,
	}); err != nil {
		return err
	}
	_, err := q.CancelQueuedRuleViewBackfillJob(ctx, sqlcgen.CancelQueuedRuleViewBackfillJobParams{
		UpdatedAt:   nowStr,
		WorkspaceID: sql.NullString{String: workspaceID, Valid: true},
		DedupeKey:   sql.NullString{String: ruleViewBackfillDedupeKey(ruleID), Valid: true},
	})
	return err
}

func (s *Service) enqueueRuleViewBackfillTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, ruleID, accountID string) error {
	if s.jobs == nil {
		return nil
	}
	payload, err := json.Marshal(ruleViewBackfillPayload{
		RuleID:    ruleID,
		AccountID: accountID,
	})
	if err != nil {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Pool:        jobs.PoolMaintenance,
		Kind:        KindRuleViewBackfill,
		DedupeKey:   ruleViewBackfillDedupeKey(ruleID),
		Payload:     payload,
		MaxAttempts: 5,
	})
	return err
}

func (s *Service) enqueueLowerRuleViewBackfillsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	afterPosition int64,
	afterRuleID string,
) (bool, error) {
	if s.jobs == nil {
		return false, nil
	}
	rows, err := q.ListEnabledMailRules(ctx, workspaceID)
	if err != nil {
		return false, err
	}
	enqueued := false
	for _, row := range rows {
		if row.ShowAsView == 0 {
			continue
		}
		if row.Position < afterPosition || (row.Position == afterPosition && row.ID <= afterRuleID) {
			continue
		}
		if err := s.enqueueRuleViewBackfillTx(ctx, q, workspaceID, row.ID, row.MailAccountID); err != nil {
			return false, err
		}
		enqueued = true
	}
	return enqueued, nil
}

func (s *Service) ruleViewBackfillSettings() (batchSize int, sliceBudget, deferDelay time.Duration, maxBatches int, beforeBatch func(context.Context, string, string, int) error) {
	s.mu.Lock()
	batchSize = s.ruleViewBackfillBatchSize
	sliceBudget = s.ruleViewBackfillSliceBudget
	deferDelay = s.ruleViewBackfillDeferDelay
	maxBatches = s.ruleViewBackfillMaxBatchesPerSlice
	beforeBatch = s.beforeRuleViewBackfillBatch
	s.mu.Unlock()
	if batchSize <= 0 {
		batchSize = defaultRuleViewBackfillBatchSize
	}
	if sliceBudget <= 0 {
		sliceBudget = defaultRuleViewBackfillSliceBudget
	}
	if deferDelay <= 0 {
		deferDelay = defaultRuleViewBackfillDeferDelay
	}
	return batchSize, sliceBudget, deferDelay, maxBatches, beforeBatch
}

// runMailRuleViewBackfillJob scans local active non-Trash/Spam/Drafts mail for
// one Rule-backed Mail View, honoring mail_account_id, position ASC, and
// stop_processing, replacing stale auto rows while preserving manual_add and
// manual_remove overrides, making zero IMAP fetches and zero
// mail_accounts.version bumps, and exiting quietly if the rule or target
// account is removed mid-run.
func (s *Service) runMailRuleViewBackfillJob(ctx context.Context, rc jobs.RunContext) error {
	if s.store == nil {
		return nil
	}
	var payload ruleViewBackfillPayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil || !id.IsValid(id.PrefixMailRule, payload.RuleID) {
		return jobs.Permanent(errors.New("invalid mail rule view backfill payload"))
	}
	workspaceID := rc.Job.WorkspaceID
	ruleID := payload.RuleID
	if workspaceID == "" {
		return jobs.Permanent(errors.New("missing workspace_id in mail rule view backfill job"))
	}

	// Load initial rule to determine current account scope for active-op tracking.
	initialRule, err := s.store.Queries().GetMailRule(ctx, sqlcgen.GetMailRuleParams{
		WorkspaceID: workspaceID,
		ID:          ruleID,
	})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && initialRule.ShowAsView == 0) {
		return nil
	}
	if err != nil {
		return err
	}

	trackedAcct := initialRule.MailAccountID
	if trackedAcct == "" {
		trackedAcct = payload.AccountID
	}
	opCtx, stopOp := s.trackAccountOp(ctx, workspaceID, trackedAcct)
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

	var prog ruleViewBackfillProgress
	if len(rc.Job.Progress) > 0 {
		var saved ruleViewBackfillProgress
		if json.Unmarshal(rc.Job.Progress, &saved) == nil {
			prog = saved
		}
	}

	batchSize, sliceBudget, deferDelay, maxBatches, beforeBatch := s.ruleViewBackfillSettings()
	sliceStart := s.clock.Now()
	batchesInSlice := 0
	sliceChanged := false
	notifyAccountID := initialRule.MailAccountID

	for {
		if err := checkCancelled(); err != nil {
			return err
		}
		if beforeBatch != nil {
			if err := beforeBatch(opCtx, workspaceID, ruleID, batchesInSlice); err != nil {
				return err
			}
		}

		if rc.RenewLease != nil {
			if err := rc.RenewLease(opCtx); err != nil {
				return err
			}
		}

		var (
			done         bool
			quietExit    bool
			restarted    bool
			batchChanged int64
			change       wsync.Change
			nextProg     = prog
			progressJSON []byte
		)
		nowStr := db.FormatTime(s.clock.Now().UTC())

		err := s.store.WriteTx(opCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
			done = false
			quietExit = false
			restarted = false
			batchChanged = 0
			change = wsync.Change{}
			nextProg = prog

			ruleRow, rerr := requireRuleTx(ctx, q, workspaceID, ruleID)
			if errors.Is(rerr, ErrRuleNotFound) || (rerr == nil && ruleRow.ShowAsView == 0) {
				quietExit = true
				return nil
			}
			if rerr != nil {
				return rerr
			}

			// Verify workspace user is still active, and target account (when scoped) still exists.
			if ruleRow.MailAccountID != "" {
				acct, aerr := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
					WorkspaceID: workspaceID,
					ID:          ruleRow.MailAccountID,
				})
				if errors.Is(aerr, sql.ErrNoRows) || (aerr == nil && acct.UserStatus != "active") {
					quietExit = true
					return nil
				}
				if aerr != nil {
					return aerr
				}
				notifyAccountID = ruleRow.MailAccountID
			} else {
				active, werr := q.MailWorkspaceActive(ctx, workspaceID)
				if werr != nil {
					return werr
				}
				if active == 0 {
					quietExit = true
					return nil
				}
				notifyAccountID = ""
			}

			enabledRows, lerr := q.ListEnabledMailRules(ctx, workspaceID)
			if lerr != nil {
				return lerr
			}
			currentHash := computeRuleViewBackfillHash(ruleRow, enabledRows)
			if nextProg.RulesHash == 0 {
				nextProg.RulesHash = currentHash
			} else if nextProg.RulesHash != currentHash {
				// Target rule or a higher-priority rule changed mid-run (edit,
				// stop_processing flip, deletion, or reorder): reset cursor and
				// restart cleanly from the top while preserving the Changed tally
				// so completion still emits item.changed if earlier work mutated state.
				nextProg = ruleViewBackfillProgress{
					Changed:   nextProg.Changed,
					RulesHash: currentHash,
				}
				var merr error
				progressJSON, merr = json.Marshal(nextProg)
				if merr != nil {
					return merr
				}
				if rc.UpdateProgressTx != nil {
					if err := rc.UpdateProgressTx(ctx, q, progressJSON); err != nil {
						return err
					}
				}
				restarted = true
				return nil
			}

			// At the start of a fresh pass, drop stale auto rows from excluded
			// folders or other accounts (never touching manual_add/manual_remove).
			if nextProg.CursorRowID == 0 {
				deleted, derr := q.DeleteStaleRuleViewAutoMemberships(ctx, sqlcgen.DeleteStaleRuleViewAutoMembershipsParams{
					WorkspaceID:   workspaceID,
					ViewID:        ruleID,
					MailAccountID: ruleRow.MailAccountID,
				})
				if derr != nil {
					return derr
				}
				batchChanged += deleted
			}

			enabledRules := make([]MailRuleResource, len(enabledRows))
			for i, er := range enabledRows {
				enabledRules[i] = ruleFromRow(er, nil)
			}
			targetRule := ruleFromRow(ruleRow, nil)

			rows, berr := q.ListMailRuleViewBackfillBatch(ctx, sqlcgen.ListMailRuleViewBackfillBatchParams{
				WorkspaceID:   workspaceID,
				MailAccountID: ruleRow.MailAccountID,
				CursorRowid:   nextProg.CursorRowID,
				BatchLimit:    int64(batchSize),
			})
			if berr != nil {
				return berr
			}

			var batchMatched int64
			for _, r := range rows {
				msg := r.MailMessage
				overrideKey := ensureMessageViewOverrideKey(msg)
				if msg.ViewOverrideKey == "" && overrideKey != "" {
					if err := q.BackfillMailMessageViewColumns(ctx, sqlcgen.BackfillMailMessageViewColumnsParams{
						ViewOverrideKey:   overrideKey,
						HasCalendarInvite: msg.HasCalendarInvite,
						WorkspaceID:       workspaceID,
						ID:                msg.ID,
					}); err != nil {
						return err
					}
					msg.ViewOverrideKey = overrideKey
				}

				desired := ""
				if overrideKey != "" {
					ov, oerr := q.GetMailViewOverride(ctx, sqlcgen.GetMailViewOverrideParams{
						WorkspaceID:     workspaceID,
						MailAccountID:   msg.MailAccountID,
						ViewID:          ruleID,
						ViewOverrideKey: overrideKey,
					})
					if oerr == nil {
						desired = ov.Action
					} else if !errors.Is(oerr, sql.ErrNoRows) {
						return oerr
					}
				}
				if desired == "" && ruleMatchesForBackfill(enabledRules, targetRule, msg) {
					desired = MailViewSourceAuto
				}
				if desired == MailViewSourceAuto || desired == MailViewSourceManualAdd {
					batchMatched++
				}

				currentSource := ""
				cur, cerr := q.GetMailViewMembershipSource(ctx, sqlcgen.GetMailViewMembershipSourceParams{
					WorkspaceID: workspaceID,
					ViewID:      ruleID,
					MessageID:   msg.ID,
				})
				if cerr == nil {
					currentSource = cur
				} else if !errors.Is(cerr, sql.ErrNoRows) {
					return cerr
				}

				if desired == currentSource {
					continue
				}
				if desired == "" {
					// Preserve manual overrides if any existed without an override row,
					// only deleting prior auto rows.
					if currentSource == MailViewSourceAuto {
						if _, err := q.DeleteMailViewAutoMembership(ctx, sqlcgen.DeleteMailViewAutoMembershipParams{
							WorkspaceID: workspaceID,
							ViewID:      ruleID,
							MessageID:   msg.ID,
						}); err != nil {
							return err
						}
						batchChanged++
					}
				} else {
					if err := q.UpsertMailViewMembership(ctx, sqlcgen.UpsertMailViewMembershipParams{
						WorkspaceID: workspaceID,
						ViewID:      ruleID,
						MessageID:   msg.ID,
						Source:      desired,
						CreatedAt:   nowStr,
						UpdatedAt:   nowStr,
					}); err != nil {
						return err
					}
					batchChanged++
				}
			}

			done = len(rows) < batchSize
			nextProg.Processed += int64(len(rows))
			nextProg.Matched += batchMatched
			nextProg.Changed += batchChanged
			nextProg.Batches++
			if len(rows) > 0 && !done {
				nextProg.CursorRowID = rows[len(rows)-1].MessageRowid
			}
			if done {
				nextProg.CursorRowID = 0
				nextProg.RulesHash = 0
				nextProg.Done = true
				if ruleRow.Enabled && nextProg.Changed > 0 {
					ch, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
						WorkspaceID:  workspaceID,
						Pillar:       "mail",
						ResourceType: "mail_view",
						ResourceID:   ruleID,
						Op:           wsync.OpUpsert,
					})
					if cerr != nil {
						return cerr
					}
					change = ch
				}
			}

			var merr error
			progressJSON, merr = json.Marshal(nextProg)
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
		if quietExit {
			return nil
		}
		if rc.UpdateProgressTx == nil && rc.UpdateProgress != nil && len(progressJSON) > 0 {
			if err := rc.UpdateProgress(opCtx, progressJSON); err != nil {
				return err
			}
		}

		prog = nextProg
		if batchChanged > 0 {
			sliceChanged = true
		}
		if restarted {
			continue
		}
		batchesInSlice++

		if done {
			if change.Seq != 0 && s.syncSvc != nil {
				s.syncSvc.NotifyChange(change)
			}
			if prog.Changed > 0 {
				s.publishViewCounts(opCtx, workspaceID, notifyAccountID)
			}
			return nil
		}

		if (maxBatches > 0 && batchesInSlice >= maxBatches) || s.clock.Now().Sub(sliceStart) >= sliceBudget {
			if sliceChanged {
				s.publishViewCounts(opCtx, workspaceID, notifyAccountID)
			}
			return jobs.DeferWithProgress(deferDelay, nil)
		}
	}
}

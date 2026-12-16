package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// KindRunRule processes a manual Mail Rule Run-Now across Inboxes larger
	// than MaxRuleRunScanLimit (2,000 messages) in 200-message keyset-paginated
	// chunks on the interactive I/O worker pool.
	KindRunRule = "mail.run_rule"

	runRuleMaxAttempts = 5
	recentRuleRunsCap  = 50
)

// MailRuleRunResource describes a recent completed or failed background Mail
// Rule run surfaced in the Workspace Header Notification Bell.
type MailRuleRunResource struct {
	ID             string `json:"id" doc:"Background Mail Rule run identifier (mrr_...)."`
	RuleID         string `json:"rule_id,omitempty" doc:"Mail Rule identifier (mrl_...), omitted if the rule was deleted."`
	RuleName       string `json:"rule_name" doc:"Name of the Mail Rule when the run started."`
	DestFolderID   string `json:"dest_folder_id,omitempty" doc:"Destination Mail Folder identifier (mfl_...) for move_to_folder rules when the folder still exists."`
	DestFolderName string `json:"dest_folder_name,omitempty" doc:"Display name of the destination Mail Folder when available."`
	Status         string `json:"status" enum:"completed,failed" doc:"Terminal status of the background rule run."`
	AppliedCount   int64  `json:"applied_count" doc:"Number of matching Inbox messages the rule was applied to."`
	SkippedCount   int64  `json:"skipped_count" doc:"Number of matching Inbox messages skipped."`
	CompletedAt    string `json:"completed_at" doc:"Timestamp when the run completed or failed."`
	CreatedAt      string `json:"created_at" doc:"Timestamp when the run was queued."`
}

type runRuleJobPayload struct {
	RunID     string `json:"run_id"`
	RuleID    string `json:"rule_id"`
	AccountID string `json:"account_id,omitempty"`
	UserID    string `json:"user_id"`
}

// runRuleJobProgress is checkpointed to jobs.progress_json after each chunk so
// lease recovery resumes cleanly from the last committed keyset cursor. It
// holds strictly opaque IDs, timestamps, and counts — never Workspace content.
type runRuleJobProgress struct {
	RunID            string `json:"run_id"`
	CursorReceivedAt string `json:"cursor_received_at,omitempty"`
	CursorMessageID  string `json:"cursor_message_id,omitempty"`
	MatchedCount     int64  `json:"matched_count"`
	AppliedCount     int64  `json:"applied_count"`
	SkippedCount     int64  `json:"skipped_count"`
}

func (s *Service) registerRuleJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	if err := mgr.Register(KindRunRule, jobs.PoolIO, s.runMailRuleJob); err != nil {
		return err
	}
	return mgr.RegisterOnFailed(KindRunRule, s.onMailRuleRunFailedTx)
}

// ListRuleRuns returns recent completed and failed background Mail Rule runs
// for workspaceID (newest completed first) to hydrate the Notification Bell.
func (s *Service) ListRuleRuns(ctx context.Context, workspaceID string) ([]MailRuleRunResource, error) {
	rows, err := s.store.Queries().ListRecentMailRuleRuns(ctx, sqlcgen.ListRecentMailRuleRunsParams{
		WorkspaceID: workspaceID,
		PageLimit:   recentRuleRunsCap,
	})
	if err != nil {
		return nil, err
	}
	out := make([]MailRuleRunResource, 0, len(rows))
	for _, r := range rows {
		out = append(out, MailRuleRunResource{
			ID:             r.ID,
			RuleID:         r.RuleID.String,
			RuleName:       r.RuleName,
			DestFolderID:   r.LiveDestFolderID,
			DestFolderName: r.LiveDestFolderName,
			Status:         r.Status,
			AppliedCount:   r.AppliedCount,
			SkippedCount:   r.SkippedCount,
			CompletedAt:    r.CompletedAt.String,
			CreatedAt:      r.CreatedAt,
		})
	}
	return out, nil
}

func resolveRuleRunDestFolderID(rule MailRuleResource, folders ruleFolderIndex) string {
	for _, act := range rule.Actions {
		if act.Type != RuleActionMoveToFolder {
			continue
		}
		if dest, ok := folders.resolveMoveTarget(act, rule.MailAccountID); ok {
			return dest.ID
		}
		return ""
	}
	return ""
}

func (s *Service) enqueueBackgroundRuleRun(ctx context.Context, workspaceID, userID, ruleID string) (RunMailRuleResult, error) {
	if s.jobs == nil {
		return RunMailRuleResult{}, errors.New("mail: background jobs unavailable")
	}
	var runID string
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		row, err := requireRuleTx(ctx, q, workspaceID, ruleID)
		if err != nil {
			return err
		}
		folders, err := buildRuleFolderIndexTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		rule := ruleFromRow(row, folders.byID)

		generatedID, err := id.New(id.PrefixMailRuleRun)
		if err != nil {
			return err
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		if _, err := q.InsertMailRuleRun(ctx, sqlcgen.InsertMailRuleRunParams{
			ID:           generatedID,
			WorkspaceID:  workspaceID,
			RuleID:       sql.NullString{String: rule.ID, Valid: true},
			RuleName:     rule.Name,
			DestFolderID: resolveRuleRunDestFolderID(rule, folders),
			Status:       "queued",
			AppliedCount: 0,
			SkippedCount: 0,
			CompletedAt:  sql.NullString{},
			CreatedAt:    nowStr,
		}); err != nil {
			return err
		}

		payloadBytes, err := json.Marshal(runRuleJobPayload{
			RunID:     generatedID,
			RuleID:    rule.ID,
			AccountID: rule.MailAccountID,
			UserID:    userID,
		})
		if err != nil {
			return fmt.Errorf("marshal mail.run_rule payload: %w", err)
		}
		if _, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
			WorkspaceID: workspaceID,
			Pool:        jobs.PoolIO,
			Kind:        KindRunRule,
			DedupeKey:   KindRunRule + ":" + generatedID,
			Payload:     payloadBytes,
			MaxAttempts: runRuleMaxAttempts,
		}); err != nil {
			return err
		}
		runID = generatedID
		return nil
	})
	if err != nil {
		return RunMailRuleResult{}, err
	}
	return RunMailRuleResult{
		Truncated:  true,
		Background: true,
		RunID:      runID,
	}, nil
}

func (s *Service) runMailRuleJob(ctx context.Context, rc jobs.RunContext) error {
	var payload runRuleJobPayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil {
		return jobs.Permanent(fmt.Errorf("mail.run_rule: decode payload: %w", err))
	}
	wsID := rc.Job.WorkspaceID
	if wsID == "" || !id.IsValid(id.PrefixMailRuleRun, payload.RunID) || !id.IsValid(id.PrefixMailRule, payload.RuleID) {
		return jobs.Permanent(errors.New("mail.run_rule: invalid job payload"))
	}

	prog := runRuleJobProgress{RunID: payload.RunID}
	if len(rc.Job.Progress) > 0 {
		var saved runRuleJobProgress
		if err := json.Unmarshal(rc.Job.Progress, &saved); err == nil && saved.RunID == payload.RunID {
			prog = saved
		}
	}

	chunkIndex := 0
	for {
		if rc.CancelRequested() {
			return jobs.ErrJobCancelled
		}
		if err := ctx.Err(); err != nil {
			return err
		}

		s.mu.Lock()
		beforeChunk := s.beforeRunRuleChunk
		s.mu.Unlock()
		if beforeChunk != nil {
			if err := beforeChunk(ctx, wsID, payload.RunID, chunkIndex); err != nil {
				return err
			}
		}

		var (
			run       *triageRun
			done      bool
			quietExit bool
			nextProg  = prog
		)

		err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := ensureActiveWorkspaceTx(ctx, q, payload.UserID, wsID); err != nil {
				return jobs.Permanent(err)
			}

			runRow, err := q.GetMailRuleRun(ctx, sqlcgen.GetMailRuleRunParams{
				WorkspaceID: wsID,
				ID:          payload.RunID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				quietExit = true
				return nil
			}
			if err != nil {
				return err
			}
			if runRow.Status != "queued" && runRow.Status != "running" {
				quietExit = true
				return nil
			}
			if runRow.Status == "queued" {
				if _, err := q.MarkMailRuleRunRunning(ctx, sqlcgen.MarkMailRuleRunRunningParams{
					WorkspaceID: wsID,
					ID:          payload.RunID,
				}); err != nil {
					return err
				}
			}

			if payload.AccountID != "" {
				if _, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
					WorkspaceID: wsID,
					ID:          payload.AccountID,
				}); errors.Is(err, sql.ErrNoRows) {
					if _, derr := q.DeleteIncompleteMailRuleRun(ctx, sqlcgen.DeleteIncompleteMailRuleRunParams{
						WorkspaceID: wsID,
						ID:          payload.RunID,
					}); derr != nil {
						return derr
					}
					quietExit = true
					return nil
				} else if err != nil {
					return err
				}
			}

			ruleRow, err := requireRuleTx(ctx, q, wsID, payload.RuleID)
			if errors.Is(err, ErrRuleNotFound) {
				if nextProg.AppliedCount > 0 || nextProg.SkippedCount > 0 {
					completedAt := db.FormatTime(s.clock.Now().UTC())
					if _, ferr := q.FinishMailRuleRun(ctx, sqlcgen.FinishMailRuleRunParams{
						Status:       "completed",
						AppliedCount: nextProg.AppliedCount,
						SkippedCount: nextProg.SkippedCount,
						CompletedAt:  sql.NullString{String: completedAt, Valid: true},
						WorkspaceID:  wsID,
						ID:           payload.RunID,
					}); ferr != nil {
						return ferr
					}
					ch, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
						WorkspaceID:  wsID,
						Pillar:       "mail",
						ResourceType: "mail_rule_run",
						ResourceID:   payload.RunID,
						Op:           wsync.OpUpsert,
					})
					if cerr != nil {
						return cerr
					}
					if s.syncSvc != nil {
						db.AfterCommit(ctx, func() { s.syncSvc.NotifyChange(ch) })
					}
				} else {
					if _, derr := q.DeleteIncompleteMailRuleRun(ctx, sqlcgen.DeleteIncompleteMailRuleRunParams{
						WorkspaceID: wsID,
						ID:          payload.RunID,
					}); derr != nil {
						return derr
					}
				}
				quietExit = true
				return nil
			}
			if err != nil {
				return err
			}

			if ruleRow.MailAccountID != "" && ruleRow.MailAccountID != payload.AccountID {
				if _, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
					WorkspaceID: wsID,
					ID:          ruleRow.MailAccountID,
				}); errors.Is(err, sql.ErrNoRows) {
					if _, derr := q.DeleteIncompleteMailRuleRun(ctx, sqlcgen.DeleteIncompleteMailRuleRunParams{
						WorkspaceID: wsID,
						ID:          payload.RunID,
					}); derr != nil {
						return derr
					}
					quietExit = true
					return nil
				} else if err != nil {
					return err
				}
			}

			folders, err := buildRuleFolderIndexTx(ctx, q, wsID)
			if err != nil {
				return err
			}
			rule := ruleFromRow(ruleRow, folders.byID)
			if len(rule.Actions) == 0 {
				if nextProg.AppliedCount > 0 || nextProg.SkippedCount > 0 {
					completedAt := db.FormatTime(s.clock.Now().UTC())
					if _, ferr := q.FinishMailRuleRun(ctx, sqlcgen.FinishMailRuleRunParams{
						Status:       "completed",
						AppliedCount: nextProg.AppliedCount,
						SkippedCount: nextProg.SkippedCount,
						CompletedAt:  sql.NullString{String: completedAt, Valid: true},
						WorkspaceID:  wsID,
						ID:           payload.RunID,
					}); ferr != nil {
						return ferr
					}
					ch, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
						WorkspaceID:  wsID,
						Pillar:       "mail",
						ResourceType: "mail_rule_run",
						ResourceID:   payload.RunID,
						Op:           wsync.OpUpsert,
					})
					if cerr != nil {
						return cerr
					}
					if s.syncSvc != nil {
						db.AfterCommit(ctx, func() { s.syncSvc.NotifyChange(ch) })
					}
				} else {
					if _, derr := q.DeleteIncompleteMailRuleRun(ctx, sqlcgen.DeleteIncompleteMailRuleRunParams{
						WorkspaceID: wsID,
						ID:          payload.RunID,
					}); derr != nil {
						return derr
					}
				}
				quietExit = true
				return nil
			}

			page, err := q.ListMailInboxMessagesForRuleRunPage(ctx, sqlcgen.ListMailInboxMessagesForRuleRunPageParams{
				WorkspaceID:     wsID,
				MailAccountID:   rule.MailAccountID,
				AfterReceivedAt: nextProg.CursorReceivedAt,
				AfterID:         nextProg.CursorMessageID,
				PageLimit:       ruleRunChunkSize,
			})
			if err != nil {
				return err
			}

			if len(page) > 0 {
				lastRow := page[len(page)-1]
				nextProg.CursorReceivedAt = lastRow.ReceivedAt
				nextProg.CursorMessageID = lastRow.ID

				run = s.newTriageRun(q, wsID)
				batch, err := executePlannedRulesTx(ctx, run, []MailRuleResource{rule}, page, folders, true)
				if err != nil {
					return err
				}
				nextProg.MatchedCount += batch.MatchedCount
				nextProg.AppliedCount += batch.AppliedCount
				nextProg.SkippedCount += batch.SkippedCount
				if err := run.refreshCounts(ctx); err != nil {
					return err
				}
			}

			done = len(page) < ruleRunChunkSize
			progBytes, err := json.Marshal(nextProg)
			if err != nil {
				return fmt.Errorf("marshal mail.run_rule progress: %w", err)
			}

			if !done {
				if err := q.UpdateMailRuleRunCounts(ctx, sqlcgen.UpdateMailRuleRunCountsParams{
					AppliedCount: nextProg.AppliedCount,
					SkippedCount: nextProg.SkippedCount,
					WorkspaceID:  wsID,
					ID:           payload.RunID,
				}); err != nil {
					return err
				}
				if rc.UpdateProgressTx != nil {
					if err := rc.UpdateProgressTx(ctx, q, progBytes); err != nil {
						return err
					}
				}
				return nil
			}

			completedAt := db.FormatTime(s.clock.Now().UTC())
			if _, err := q.FinishMailRuleRun(ctx, sqlcgen.FinishMailRuleRunParams{
				Status:       "completed",
				AppliedCount: nextProg.AppliedCount,
				SkippedCount: nextProg.SkippedCount,
				CompletedAt:  sql.NullString{String: completedAt, Valid: true},
				WorkspaceID:  wsID,
				ID:           payload.RunID,
			}); err != nil {
				return err
			}

			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  wsID,
				Pillar:       "mail",
				ResourceType: "mail_rule_run",
				ResourceID:   payload.RunID,
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			if s.syncSvc != nil {
				db.AfterCommit(ctx, func() { s.syncSvc.NotifyChange(ch) })
			}

			if rc.CompleteTx != nil {
				if err := rc.CompleteTx(ctx, q, progBytes); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			return err
		}

		prog = nextProg
		if run != nil {
			run.publishCounts(ctx)
			if run.last.Seq != 0 && s.syncSvc != nil {
				s.syncSvc.NotifyChange(run.last)
			}
		}
		if quietExit || done {
			return nil
		}

		chunkIndex++
		if rc.RenewLease != nil {
			if err := rc.RenewLease(ctx); err != nil {
				return err
			}
		}
	}
}

// onMailRuleRunFailedTx runs inside the same database write transaction that
// marks a mail.run_rule job terminally failed (final/permanent error, panic,
// expired lease at max attempts, or Admin cancel), marking the mail_rule_runs
// row failed and emitting item.changed so the Notification Bell updates live.
// Registering this hook also blocks raw Admin job retry (jobs.ErrJobNotRetryable).
func (s *Service) onMailRuleRunFailedTx(ctx context.Context, q *sqlcgen.Queries, job jobs.Job, _ error) error {
	if job.WorkspaceID == "" || len(job.Payload) == 0 {
		return nil
	}
	var payload runRuleJobPayload
	if err := json.Unmarshal(job.Payload, &payload); err != nil {
		return nil
	}
	if !id.IsValid(id.PrefixMailRuleRun, payload.RunID) {
		return nil
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	affected, err := q.FailMailRuleRun(ctx, sqlcgen.FailMailRuleRunParams{
		CompletedAt: sql.NullString{String: nowStr, Valid: true},
		WorkspaceID: job.WorkspaceID,
		ID:          payload.RunID,
	})
	if err != nil || affected == 0 {
		return err
	}
	ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  job.WorkspaceID,
		Pillar:       "mail",
		ResourceType: "mail_rule_run",
		ResourceID:   payload.RunID,
		Op:           wsync.OpUpsert,
	})
	if err != nil {
		return err
	}
	if s.syncSvc != nil {
		db.AfterCommit(ctx, func() { s.syncSvc.NotifyChange(ch) })
	}
	return nil
}

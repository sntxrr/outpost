package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// MaxRuleRunScanLimit bounds how many current Inbox messages a manual
// "Run now" call inspects in a single request.
const (
	MaxRuleRunScanLimit = 2000
	ruleRunChunkSize    = 200
)

// RunMailRuleResult is returned by POST /api/v1/mail/rules/{id}/run.
type RunMailRuleResult struct {
	MatchedCount int64  `json:"matched_count" doc:"Number of scanned Inbox messages that matched the rule (0 when queued in background)."`
	AppliedCount int64  `json:"applied_count" doc:"Number of matching messages the rule was applied to (0 when dry_run or background is true)."`
	SkippedCount int64  `json:"skipped_count" doc:"Number of matching messages skipped because they were mid-move or had an unresolvable destination folder."`
	Truncated    bool   `json:"truncated" doc:"True when more than 2,000 Inbox messages exist."`
	Background   bool   `json:"background" doc:"True when more than 2,000 Inbox messages exist and execution was queued as a durable background job."`
	RunID        string `json:"run_id,omitempty" doc:"Background Mail Rule run identifier (mrr_...) when background is true."`
}

// RuleMessageOutcome describes what rule execution did to one message.
// Callers such as incremental sync inspect MarkedRead, Archived, and Trashed
// to suppress new-mail notifications cleanly.
type RuleMessageOutcome struct {
	MessageID      string
	MatchedRuleIDs []string
	Applied        bool
	Skipped        bool
	MarkedRead     bool
	Starred        bool
	Pinned         bool
	Moved          bool
	MovedToFolder  string
	Archived       bool
	Trashed        bool
	MoveSkipped    bool
}

// SuppressNotification reports whether rule execution already handled the
// message in a way that should suppress new-mail notifications (marked read,
// archived, or trashed).
func (o RuleMessageOutcome) SuppressNotification() bool {
	return o.Applied && (o.MarkedRead || o.Archived || o.Trashed)
}

// RuleExecBatchResult summarizes a batch of messages run through Mail Rules.
type RuleExecBatchResult struct {
	Outcomes     []RuleMessageOutcome
	MatchedCount int64
	AppliedCount int64
	SkippedCount int64
}

type accountRoleKey struct {
	accountID string
	role      string
}

type ruleFolderIndex struct {
	byID          map[string]sqlcgen.MailFolder
	byAccountRole map[accountRoleKey]sqlcgen.MailFolder
}

func buildRuleFolderIndexTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (ruleFolderIndex, error) {
	rows, err := q.ListMailFolders(ctx, sqlcgen.ListMailFoldersParams{
		WorkspaceID: workspaceID,
		AccountID:   "",
	})
	if err != nil {
		return ruleFolderIndex{}, err
	}
	idx := ruleFolderIndex{
		byID:          make(map[string]sqlcgen.MailFolder, len(rows)),
		byAccountRole: make(map[accountRoleKey]sqlcgen.MailFolder),
	}
	for _, f := range rows {
		idx.byID[f.ID] = f
		if f.Selectable && f.Role != "" {
			key := accountRoleKey{accountID: f.MailAccountID, role: f.Role}
			if _, exists := idx.byAccountRole[key]; !exists {
				idx.byAccountRole[key] = f
			}
		}
	}
	return idx, nil
}

func (idx ruleFolderIndex) resolveMoveTarget(action MailRuleAction, accountID string) (sqlcgen.MailFolder, bool) {
	switch action.Type {
	case RuleActionMoveToFolder:
		f, ok := idx.byID[action.FolderID]
		if !ok || !f.Selectable || f.MailAccountID != accountID || isForbiddenRuleTargetRole(f.Role) {
			return sqlcgen.MailFolder{}, false
		}
		return f, true
	case RuleActionArchive:
		f, ok := idx.byAccountRole[accountRoleKey{accountID: accountID, role: RoleArchive}]
		return f, ok
	case RuleActionTrash:
		f, ok := idx.byAccountRole[accountRoleKey{accountID: accountID, role: RoleTrash}]
		return f, ok
	default:
		return sqlcgen.MailFolder{}, false
	}
}

func ruleEvalMessageFromRow(m sqlcgen.MailMessage) RuleEvalMessage {
	return RuleEvalMessage{
		FromName:        m.FromName,
		FromAddress:     m.FromAddress,
		From:            decodeAddressSlice(m.FromJson),
		To:              decodeAddressSlice(m.ToJson),
		Cc:              decodeAddressSlice(m.CcJson),
		Subject:         m.Subject,
		TextBody:        m.TextBody,
		BodyUnavailable: m.BodyFetched == 0 && m.TextBody == "",
		HasAttachments:  m.HasAttachments != 0,
		ListID:          m.ListID,
		ListUnsubscribe: m.ListUnsubscribe,
	}
}

type ruleMessagePlan struct {
	MatchedRuleIDs   []string
	EffectiveRuleIDs []string
	ViewOnlyRuleIDs  []string
	MarkRead         bool
	Star             bool
	Pin              bool
	MoveAction       string
	MoveDest         *sqlcgen.MailFolder
	MoveSkipped      bool
}

func (p ruleMessagePlan) matched() bool {
	return len(p.MatchedRuleIDs) > 0
}

func (p ruleMessagePlan) hasAnyExecutableAction() bool {
	return p.MarkRead || p.Star || p.Pin || p.MoveDest != nil
}

// planRuleActionsForMessage evaluates rules in slice order (assumed sorted by
// position) against msg and aggregates non-conflicting flag actions plus the
// first resolvable folder-moving action. Evaluation stops early when a
// matching rule sets stop_processing or moves msg out of its current folder,
// dropping any earlier pin per ADR-0015.
func planRuleActionsForMessage(rules []MailRuleResource, msg sqlcgen.MailMessage, folders ruleFolderIndex, includeDisabled bool) ruleMessagePlan {
	var plan ruleMessagePlan
	evalMsg := ruleEvalMessageFromRow(msg)

	for _, rule := range rules {
		if !includeDisabled && !rule.Enabled {
			continue
		}
		if !MatchesRuleAccount(rule.MailAccountID, msg.MailAccountID) {
			continue
		}
		if !MatchRuleConditions(rule.MatchMode, rule.Conditions, evalMsg) {
			continue
		}

		plan.MatchedRuleIDs = append(plan.MatchedRuleIDs, rule.ID)

		ruleHasAction := false
		movedOutOfInbox := false
		for _, act := range rule.Actions {
			switch act.Type {
			case RuleActionMarkRead:
				plan.MarkRead = true
				ruleHasAction = true
			case RuleActionStar:
				plan.Star = true
				ruleHasAction = true
			case RuleActionPin:
				plan.Pin = true
				ruleHasAction = true
			case RuleActionMoveToFolder, RuleActionArchive, RuleActionTrash:
				if plan.MoveDest != nil {
					continue
				}
				dest, ok := folders.resolveMoveTarget(act, msg.MailAccountID)
				if !ok {
					plan.MoveSkipped = true
					continue
				}
				if dest.ID == msg.FolderID {
					// Already in the destination folder (e.g. move_to_folder targeting
					// Inbox): treat as a no-op so it never blocks a later rule's move.
					continue
				}
				destCopy := dest
				plan.MoveDest = &destCopy
				plan.MoveAction = act.Type
				ruleHasAction = true
				movedOutOfInbox = true
			}
		}

		if plan.MoveDest != nil && plan.MoveDest.ID != msg.FolderID {
			// Leaving Inbox always unpins (ADR-0015).
			plan.Pin = false
		}
		if ruleHasAction {
			plan.EffectiveRuleIDs = append(plan.EffectiveRuleIDs, rule.ID)
		} else if rule.ShowAsView && len(rule.Actions) == 0 {
			plan.ViewOnlyRuleIDs = append(plan.ViewOnlyRuleIDs, rule.ID)
		}
		if rule.StopProcessing || movedOutOfInbox {
			break
		}
	}

	return plan
}

// executePlannedRulesTx evaluates rules against messages inside run's open
// write transaction, applies actions per message with skip-and-report
// semantics, and records match_count / last_matched_at for matched rules.
func executePlannedRulesTx(
	ctx context.Context,
	run *triageRun,
	rules []MailRuleResource,
	messages []sqlcgen.MailMessage,
	folders ruleFolderIndex,
	includeDisabled bool,
) (RuleExecBatchResult, error) {
	var out RuleExecBatchResult
	if len(rules) == 0 || len(messages) == 0 {
		return out, nil
	}

	type pendingEntry struct {
		outcomeIdx int
		plan       ruleMessagePlan
	}

	out.Outcomes = make([]RuleMessageOutcome, len(messages))
	specs := make([]ruleMessageActionSpec, 0, len(messages))
	entries := make([]pendingEntry, 0, len(messages))

	ruleMatchCounts := make(map[string]int64)
	var ruleOrder []string
	recordMatchedRule := func(ruleID string) {
		if _, seen := ruleMatchCounts[ruleID]; !seen {
			ruleOrder = append(ruleOrder, ruleID)
		}
		ruleMatchCounts[ruleID]++
	}

	for i, m := range messages {
		plan := planRuleActionsForMessage(rules, m, folders, includeDisabled)
		outcome := RuleMessageOutcome{
			MessageID:      m.ID,
			MatchedRuleIDs: plan.MatchedRuleIDs,
			MoveSkipped:    plan.MoveSkipped,
		}
		if !plan.matched() {
			out.Outcomes[i] = outcome
			continue
		}

		out.MatchedCount++

		if !plan.hasAnyExecutableAction() {
			for _, ruleID := range plan.ViewOnlyRuleIDs {
				recordMatchedRule(ruleID)
			}
			if len(plan.ViewOnlyRuleIDs) == 0 || plan.MoveSkipped {
				outcome.Skipped = true
				out.SkippedCount++
			}
			out.Outcomes[i] = outcome
			continue
		}
		if m.Uidvalidity == 0 {
			for _, ruleID := range plan.ViewOnlyRuleIDs {
				recordMatchedRule(ruleID)
			}
			outcome.Skipped = true
			out.SkippedCount++
			out.Outcomes[i] = outcome
			continue
		}

		out.Outcomes[i] = outcome
		specs = append(specs, ruleMessageActionSpec{
			Message:  m,
			MarkRead: plan.MarkRead,
			Star:     plan.Star,
			Pin:      plan.Pin,
			MoveDest: plan.MoveDest,
		})
		entries = append(entries, pendingEntry{outcomeIdx: i, plan: plan})
	}

	applyResults, err := run.applyRuleActions(ctx, specs)
	if err != nil {
		return RuleExecBatchResult{}, err
	}

	for j, res := range applyResults {
		entry := entries[j]
		o := &out.Outcomes[entry.outcomeIdx]
		for _, ruleID := range entry.plan.ViewOnlyRuleIDs {
			recordMatchedRule(ruleID)
		}
		if res.Skipped || !res.Applied {
			o.Skipped = true
			out.SkippedCount++
			continue
		}

		o.Applied = true
		o.MarkedRead = entry.plan.MarkRead
		o.Starred = entry.plan.Star
		o.Pinned = entry.plan.Pin && !res.Moved
		o.Moved = res.Moved
		if res.Moved && entry.plan.MoveDest != nil {
			o.MovedToFolder = entry.plan.MoveDest.ID
			o.Archived = entry.plan.MoveAction == RuleActionArchive || entry.plan.MoveDest.Role == RoleArchive
			o.Trashed = entry.plan.MoveAction == RuleActionTrash || entry.plan.MoveDest.Role == RoleTrash
		}
		out.AppliedCount++

		for _, ruleID := range entry.plan.EffectiveRuleIDs {
			recordMatchedRule(ruleID)
		}
	}

	for _, ruleID := range ruleOrder {
		if err := run.q.RecordMailRuleMatches(ctx, sqlcgen.RecordMailRuleMatchesParams{
			MatchDelta:    ruleMatchCounts[ruleID],
			LastMatchedAt: sql.NullString{String: run.nowStr, Valid: true},
			WorkspaceID:   run.ws,
			ID:            ruleID,
		}); err != nil {
			return RuleExecBatchResult{}, err
		}
	}

	return out, nil
}

func dedupeMessageIDs(messageIDs []string) []string {
	deduped := make([]string, 0, len(messageIDs))
	seen := make(map[string]struct{}, len(messageIDs))
	for _, mid := range messageIDs {
		if mid == "" {
			continue
		}
		if _, dup := seen[mid]; dup {
			continue
		}
		seen[mid] = struct{}{}
		deduped = append(deduped, mid)
	}
	return deduped
}

func (s *Service) executeRulesChunkTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	chunkIDs []string,
) (run *triageRun, chunkRes RuleExecBatchResult, noRules bool, err error) {
	ruleRows, err := q.ListEnabledMailRules(ctx, workspaceID)
	if err != nil {
		return nil, RuleExecBatchResult{}, false, err
	}
	if len(ruleRows) == 0 {
		return nil, RuleExecBatchResult{}, true, nil
	}
	folders, err := buildRuleFolderIndexTx(ctx, q, workspaceID)
	if err != nil {
		return nil, RuleExecBatchResult{}, false, err
	}
	rules := make([]MailRuleResource, len(ruleRows))
	for i, row := range ruleRows {
		rules[i] = ruleFromRow(row, folders.byID)
	}
	triageRows, err := q.ListMailTriageMessagesByIDs(ctx, sqlcgen.ListMailTriageMessagesByIDsParams{
		WorkspaceID: workspaceID,
		Ids:         chunkIDs,
	})
	if err != nil {
		return nil, RuleExecBatchResult{}, false, err
	}
	byID := make(map[string]sqlcgen.ListMailTriageMessagesByIDsRow, len(triageRows))
	for _, row := range triageRows {
		byID[row.MailMessage.ID] = row
	}
	inboxMsgs := make([]sqlcgen.MailMessage, 0, len(chunkIDs))
	for _, mid := range chunkIDs {
		row, ok := byID[mid]
		if !ok || row.FolderRole != RoleInbox || row.MailMessage.IsDraft != 0 {
			continue
		}
		inboxMsgs = append(inboxMsgs, row.MailMessage)
	}
	if len(inboxMsgs) == 0 {
		return nil, RuleExecBatchResult{}, false, nil
	}
	run = s.newTriageRun(q, workspaceID)
	chunkRes, err = executePlannedRulesTx(ctx, run, rules, inboxMsgs, folders, false)
	if err != nil {
		return nil, RuleExecBatchResult{}, false, err
	}
	if err := run.refreshCounts(ctx); err != nil {
		return nil, RuleExecBatchResult{}, false, err
	}
	return run, chunkRes, false, nil
}

// ExecuteRulesOnMessages evaluates all enabled Mail Rules in workspaceID
// against the named Inbox messages in position order, applying actions per
// message without aborting the batch on mid-move messages or deleted folders.
// Large batches are processed in bounded write transactions (ruleRunChunkSize
// per commit). Designed for direct service callers and tests.
func (s *Service) ExecuteRulesOnMessages(ctx context.Context, workspaceID string, messageIDs []string) (RuleExecBatchResult, error) {
	deduped := dedupeMessageIDs(messageIDs)
	if len(deduped) == 0 {
		return RuleExecBatchResult{}, nil
	}

	var total RuleExecBatchResult
	for start := 0; start < len(deduped); start += ruleRunChunkSize {
		end := min(start+ruleRunChunkSize, len(deduped))
		chunkIDs := deduped[start:end]

		var (
			chunkRes RuleExecBatchResult
			run      *triageRun
			noRules  bool
		)
		err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var cerr error
			run, chunkRes, noRules, cerr = s.executeRulesChunkTx(ctx, q, workspaceID, chunkIDs)
			return cerr
		})
		if err != nil {
			return total, err
		}
		if noRules {
			return total, nil
		}
		total.Outcomes = append(total.Outcomes, chunkRes.Outcomes...)
		total.MatchedCount += chunkRes.MatchedCount
		total.AppliedCount += chunkRes.AppliedCount
		total.SkippedCount += chunkRes.SkippedCount
		if run != nil {
			run.publishCounts(ctx)
			if run.last.Seq != 0 && s.syncSvc != nil {
				s.syncSvc.NotifyChange(run.last)
			}
		}
	}
	return total, nil
}

// enabledRuleProfileForAccount inspects enabled Mail Rules applicable to
// accountID in one query, reporting whether any enabled rule applies and
// whether any matching rule inspects message body text. Errors are logged and
// treated as (false, false) so incremental sync never aborts.
func (s *Service) enabledRuleProfileForAccount(ctx context.Context, workspaceID, accountID string) (hasRules, hasBodyRules bool) {
	rows, err := s.store.Queries().ListEnabledMailRules(ctx, workspaceID)
	if err != nil {
		s.logger.Warn("mail: check enabled rules before incremental fetch failed",
			"workspace_id", workspaceID, "account_id", accountID, "error", err)
		return false, false
	}
	for _, row := range rows {
		if !MatchesRuleAccount(row.MailAccountID, accountID) {
			continue
		}
		hasRules = true
		for _, cond := range decodeRuleConditions(row.ConditionsJson) {
			if cond.Field == RuleFieldBody {
				hasBodyRules = true
				return true, true
			}
		}
	}
	return hasRules, false
}

type arrivalRuleResult struct {
	suppressed  map[string]bool
	movedFolder map[string]string
	touched     map[string]map[string]bool
	lastChange  wsync.Change
}

// executeArrivalRulesSavepoint runs enabled Mail Rules against newly arrived
// Inbox messages inside the caller's open WriteTx, wrapped in a SQLite
// SAVEPOINT. Executing rules in the same transaction as the arrival insert
// guarantees no concurrent reader (such as the UI or MailLiveHost responding
// to sync.status) can observe a rule-suppressed message sitting unread in
// Inbox before rules archive, trash, or mark it read.
//
// Rule execution errors roll back the savepoint (discarding partial rule
// writes and queued job callbacks) and are logged cleanly without failing the
// outer arrival commit. Only a savepoint-management failure (ErrSavepointFailed,
// such as a cancelled transaction context) is returned as a fatal error.
func (s *Service) executeArrivalRulesSavepoint(ctx context.Context, workspaceID string, messageIDs []string) (arrivalRuleResult, error) {
	deduped := dedupeMessageIDs(messageIDs)
	if len(deduped) == 0 {
		return arrivalRuleResult{}, nil
	}
	var spOut arrivalRuleResult
	err := db.Savepoint(ctx, "mail_arrival_rules", func(spCtx context.Context, q *sqlcgen.Queries) error {
		spOut = arrivalRuleResult{}
		if s.beforeExecArrivalRules != nil {
			if err := s.beforeExecArrivalRules(workspaceID, deduped); err != nil {
				return err
			}
		}
		run, chunkRes, noRules, err := s.executeRulesChunkTx(spCtx, q, workspaceID, deduped)
		if err != nil {
			return err
		}
		if noRules || run == nil {
			return nil
		}
		spOut.touched = run.touched
		spOut.lastChange = run.last
		for _, o := range chunkRes.Outcomes {
			if o.SuppressNotification() {
				if spOut.suppressed == nil {
					spOut.suppressed = make(map[string]bool)
				}
				spOut.suppressed[o.MessageID] = true
			}
			if o.Applied && o.Moved && o.MovedToFolder != "" {
				if spOut.movedFolder == nil {
					spOut.movedFolder = make(map[string]string)
				}
				spOut.movedFolder[o.MessageID] = o.MovedToFolder
			}
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, db.ErrSavepointFailed) {
			return arrivalRuleResult{}, err
		}
		s.logger.Warn("mail: automatic rule execution on new arrivals failed",
			"workspace_id", workspaceID, "count", len(deduped), "error", err)
		return arrivalRuleResult{}, nil
	}
	return spOut, nil
}

// RunRule previews or applies a single Mail Rule against current RoleInbox
// messages for the rule's target account(s). When dryRun is true it scans up
// to MaxRuleRunScanLimit (2,000) newest Inbox messages without mutating
// messages or rule statistics. When dryRun is false it runs synchronously in
// 200-message chunks when 2,000 or fewer Inbox messages exist, or enqueues a
// durable mail.run_rule background job walking all Inbox messages in
// 200-message keyset-paginated chunks when more than 2,000 exist.
func (s *Service) RunRule(ctx context.Context, workspaceID, userID, ruleID string, dryRun bool) (RunMailRuleResult, error) {
	var (
		out        RunMailRuleResult
		matchedIDs []string
	)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		row, err := requireRuleTx(ctx, q, workspaceID, ruleID)
		if err != nil {
			return err
		}
		rule := ruleFromRow(row, nil)
		if len(rule.Actions) == 0 {
			return fmt.Errorf("%w: this rule has no Inbox actions to run", ErrInvalidRule)
		}
		if !dryRun {
			count, err := q.CountMailInboxMessagesUpToLimit(ctx, sqlcgen.CountMailInboxMessagesUpToLimitParams{
				WorkspaceID:   workspaceID,
				MailAccountID: rule.MailAccountID,
				ScanLimit:     MaxRuleRunScanLimit + 1,
			})
			if err != nil {
				return err
			}
			if count > MaxRuleRunScanLimit {
				out.Truncated = true
				return nil
			}
		}
		msgs, err := q.ListMailInboxMessagesForRuleRun(ctx, sqlcgen.ListMailInboxMessagesForRuleRunParams{
			WorkspaceID:   workspaceID,
			MailAccountID: rule.MailAccountID,
			ScanLimit:     MaxRuleRunScanLimit + 1,
		})
		if err != nil {
			return err
		}
		if len(msgs) > MaxRuleRunScanLimit {
			out.Truncated = true
			msgs = msgs[:MaxRuleRunScanLimit]
		}
		for _, m := range msgs {
			if MatchesRuleAccount(rule.MailAccountID, m.MailAccountID) &&
				MatchRuleConditions(rule.MatchMode, rule.Conditions, ruleEvalMessageFromRow(m)) {
				out.MatchedCount++
				if !dryRun {
					matchedIDs = append(matchedIDs, m.ID)
				}
			}
		}
		return nil
	})
	if err != nil || dryRun {
		return out, err
	}
	if out.Truncated {
		return s.enqueueBackgroundRuleRun(ctx, workspaceID, userID, ruleID)
	}
	if len(matchedIDs) == 0 {
		return out, nil
	}

	// Reset MatchedCount and accumulate exact live counts across chunks so
	// messages that concurrently moved out of Inbox between scan and chunk
	// execution are accounted for cleanly without holding SQLite's write lock
	// for the whole 2,000-message batch.
	out.MatchedCount = 0
	for start := 0; start < len(matchedIDs); start += ruleRunChunkSize {
		end := min(start+ruleRunChunkSize, len(matchedIDs))
		chunkIDs := matchedIDs[start:end]

		var (
			chunkBatch RuleExecBatchResult
			run        *triageRun
		)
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
			triageRows, err := q.ListMailTriageMessagesByIDs(ctx, sqlcgen.ListMailTriageMessagesByIDsParams{
				WorkspaceID: workspaceID,
				Ids:         chunkIDs,
			})
			if err != nil {
				return err
			}
			byID := make(map[string]sqlcgen.ListMailTriageMessagesByIDsRow, len(triageRows))
			for _, tr := range triageRows {
				byID[tr.MailMessage.ID] = tr
			}
			chunkMsgs := make([]sqlcgen.MailMessage, 0, len(chunkIDs))
			for _, mid := range chunkIDs {
				tr, ok := byID[mid]
				if !ok || tr.FolderRole != RoleInbox || tr.MailMessage.IsDraft != 0 {
					continue
				}
				chunkMsgs = append(chunkMsgs, tr.MailMessage)
			}
			if len(chunkMsgs) == 0 {
				return nil
			}
			run = s.newTriageRun(q, workspaceID)
			chunkBatch, err = executePlannedRulesTx(ctx, run, []MailRuleResource{rule}, chunkMsgs, folders, true)
			if err != nil {
				return err
			}
			return run.refreshCounts(ctx)
		})
		if err != nil {
			return out, err
		}
		out.MatchedCount += chunkBatch.MatchedCount
		out.AppliedCount += chunkBatch.AppliedCount
		out.SkippedCount += chunkBatch.SkippedCount
		if run != nil {
			run.publishCounts(ctx)
			if run.last.Seq != 0 && s.syncSvc != nil {
				s.syncSvc.NotifyChange(run.last)
			}
		}
	}
	return out, nil
}

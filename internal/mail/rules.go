package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	maxRuleName           = 100
	minRuleConditions     = 1
	maxRuleConditions     = 20
	maxRuleConditionValue = 500
	minRuleActions        = 1
	maxRuleActions        = 6
	maxRulesPerWorkspace  = 500
)

var (
	ErrRuleNotFound = errors.New("Mail rule not found.")
	ErrInvalidRule  = errors.New("This mail rule can't be saved as it is")
)

// MailRuleResource is a Workspace-scoped Mail Rule (mrl_...) that matches
// incoming messages in priority order and runs actions and/or backs a Mail View.
type MailRuleResource struct {
	ID             string              `json:"id" doc:"Mail Rule identifier (mrl_...)."`
	MailAccountID  string              `json:"mail_account_id" doc:"Target Mail Account identifier (mac_...), or empty string for all accounts."`
	Name           string              `json:"name" doc:"User-chosen name for the rule."`
	Enabled        bool                `json:"enabled" doc:"Whether the rule runs automatically on incoming mail."`
	Position       int64               `json:"position" doc:"Zero-based evaluation priority order."`
	MatchMode      string              `json:"match_mode" enum:"all,any" doc:"Whether all conditions or any single condition must match."`
	Conditions     []MailRuleCondition `json:"conditions" nullable:"false" doc:"Conditions evaluated against each message."`
	Actions        []MailRuleAction    `json:"actions" nullable:"false" doc:"Actions applied when the rule matches."`
	StopProcessing bool                `json:"stop_processing" doc:"Stop evaluating lower-priority rules when this rule matches."`
	ShowAsView     bool                `json:"show_as_view" doc:"When true, matching mail is shown as a Rule-backed Mail View in Views: mail in the Inbox, plus mail in the folder the rule moves mail into (or Archive when the rule archives)."`
	ViewName       string              `json:"view_name" doc:"Optional display name for the Rule-backed Mail View (defaults to the rule name when blank)."`
	MatchCount     int64               `json:"match_count" doc:"Total messages matched by this rule."`
	LastMatchedAt  *string             `json:"last_matched_at" doc:"Timestamp of the most recent match, or null if never matched."`
	MissingFolder  bool                `json:"missing_folder" doc:"True when a move_to_folder target folder no longer exists or cannot hold messages."`
	ETag           string              `json:"etag"`
	CreatedAt      string              `json:"created_at"`
	UpdatedAt      string              `json:"updated_at"`
}

// CreateMailRuleParams are the fields of a new Mail Rule.
type CreateMailRuleParams struct {
	MailAccountID  string
	Name           string
	Enabled        *bool
	MatchMode      string
	Conditions     []MailRuleCondition
	Actions        []MailRuleAction
	StopProcessing bool
	ShowAsView     bool
	ViewName       string
}

// UpdateMailRulePatch changes the fields of a Mail Rule that are set.
type UpdateMailRulePatch struct {
	MailAccountID  *string
	Name           *string
	Enabled        *bool
	MatchMode      *string
	Conditions     *[]MailRuleCondition
	Actions        *[]MailRuleAction
	StopProcessing *bool
	ShowAsView     *bool
	ViewName       *string
}

func effectiveRuleViewName(viewName, ruleName string) string {
	if trimmed := strings.TrimSpace(viewName); trimmed != "" {
		return trimmed
	}
	return ruleName
}

func mailRuleETag(ruleID string, version int64) string {
	return fmt.Sprintf(`"%s-%d"`, ruleID, version)
}

type validatedRuleFields struct {
	mailAccountID  string
	name           string
	enabled        bool
	matchMode      string
	conditions     []MailRuleCondition
	actions        []MailRuleAction
	stopProcessing bool
	showAsView     bool
	viewName       string
	conditionsJSON string
	actionsJSON    string
	moveFolderID   string
}

func validateRuleStructure(
	mailAccountID, name string,
	enabled bool,
	matchMode string,
	conditions []MailRuleCondition,
	actions []MailRuleAction,
	stopProcessing bool,
	showAsView bool,
	viewName string,
) (validatedRuleFields, error) {
	var out validatedRuleFields
	if !utf8.ValidString(name) || !utf8.ValidString(mailAccountID) || !utf8.ValidString(viewName) {
		return out, fmt.Errorf("%w: the text is not valid UTF-8", ErrInvalidRule)
	}
	out.name = cleanHeaderText(name)
	if out.name == "" {
		return out, fmt.Errorf("%w: enter a name for the rule", ErrInvalidRule)
	}
	if utf8.RuneCountInString(out.name) > maxRuleName {
		return out, fmt.Errorf("%w: the name is longer than %d characters", ErrInvalidRule, maxRuleName)
	}
	out.mailAccountID = strings.TrimSpace(mailAccountID)
	out.enabled = enabled
	out.stopProcessing = stopProcessing
	out.showAsView = showAsView
	if showAsView {
		out.viewName = cleanHeaderText(viewName)
		if utf8.RuneCountInString(out.viewName) > maxRuleName {
			return out, fmt.Errorf("%w: the view name is longer than %d characters", ErrInvalidRule, maxRuleName)
		}
	}

	switch matchMode {
	case RuleMatchAll, RuleMatchAny:
		out.matchMode = matchMode
	default:
		return out, fmt.Errorf("%w: match_mode must be \"all\" or \"any\"", ErrInvalidRule)
	}

	if len(conditions) < minRuleConditions || len(conditions) > maxRuleConditions {
		return out, fmt.Errorf("%w: a rule must have between %d and %d conditions", ErrInvalidRule, minRuleConditions, maxRuleConditions)
	}
	normConds := make([]MailRuleCondition, 0, len(conditions))
	for i, c := range conditions {
		nc, err := validateRuleCondition(c, i)
		if err != nil {
			return out, err
		}
		normConds = append(normConds, nc)
	}
	out.conditions = normConds

	minActions := minRuleActions
	if showAsView {
		minActions = 0
	}
	if len(actions) < minActions || len(actions) > maxRuleActions {
		if showAsView {
			return out, fmt.Errorf("%w: a rule can have at most %d actions", ErrInvalidRule, maxRuleActions)
		}
		return out, fmt.Errorf("%w: a rule must have between %d and %d actions", ErrInvalidRule, minRuleActions, maxRuleActions)
	}
	seenActions := make(map[string]struct{}, len(actions))
	moveActionCount := 0
	hasPin := false
	normActions := make([]MailRuleAction, 0, len(actions))
	for i, a := range actions {
		na, err := validateRuleAction(a, i)
		if err != nil {
			return out, err
		}
		if _, dup := seenActions[na.Type]; dup {
			return out, fmt.Errorf("%w: action %q cannot appear more than once in the same rule", ErrInvalidRule, na.Type)
		}
		seenActions[na.Type] = struct{}{}
		if isFolderMoveAction(na.Type) {
			moveActionCount++
			if na.Type == RuleActionMoveToFolder {
				out.moveFolderID = na.FolderID
			}
		}
		if na.Type == RuleActionPin {
			hasPin = true
		}
		normActions = append(normActions, na)
	}
	if moveActionCount > 1 {
		return out, fmt.Errorf("%w: a rule can have at most one folder-moving action (move_to_folder, archive, or trash)", ErrInvalidRule)
	}
	if hasPin && moveActionCount > 0 {
		return out, fmt.Errorf("%w: pin cannot be combined with a folder-moving action because leaving Inbox always unpins", ErrInvalidRule)
	}
	if out.moveFolderID != "" && out.mailAccountID == "" {
		return out, fmt.Errorf("%w: choose a specific mail account when using move_to_folder", ErrInvalidRule)
	}
	out.actions = normActions

	condBytes, err := json.Marshal(out.conditions)
	if err != nil {
		return out, fmt.Errorf("marshal rule conditions: %w", err)
	}
	actBytes, err := json.Marshal(out.actions)
	if err != nil {
		return out, fmt.Errorf("marshal rule actions: %w", err)
	}
	out.conditionsJSON = string(condBytes)
	out.actionsJSON = string(actBytes)
	return out, nil
}

func validateRuleCondition(c MailRuleCondition, idx int) (MailRuleCondition, error) {
	if !utf8.ValidString(c.Value) {
		return MailRuleCondition{}, fmt.Errorf("%w: condition %d value is not valid UTF-8", ErrInvalidRule, idx+1)
	}
	switch c.Field {
	case RuleFieldFrom, RuleFieldToCC, RuleFieldSubject, RuleFieldBody:
		if !isTextOperator(c.Operator) {
			return MailRuleCondition{}, fmt.Errorf("%w: condition %d operator %q is not valid for %s", ErrInvalidRule, idx+1, c.Operator, c.Field)
		}
		val := strings.TrimSpace(c.Value)
		if val == "" {
			return MailRuleCondition{}, fmt.Errorf("%w: condition %d needs a non-empty value", ErrInvalidRule, idx+1)
		}
		if utf8.RuneCountInString(val) > maxRuleConditionValue {
			return MailRuleCondition{}, fmt.Errorf("%w: condition %d value is longer than %d characters", ErrInvalidRule, idx+1, maxRuleConditionValue)
		}
		return MailRuleCondition{Field: c.Field, Operator: c.Operator, Value: val}, nil

	case RuleFieldHasAttachment:
		if !isBoolOperator(c.Operator) {
			return MailRuleCondition{}, fmt.Errorf("%w: condition %d operator %q is not valid for has_attachment", ErrInvalidRule, idx+1, c.Operator)
		}
		return MailRuleCondition{Field: c.Field, Operator: c.Operator}, nil

	case RuleFieldMailingList:
		if isBoolOperator(c.Operator) {
			return MailRuleCondition{Field: c.Field, Operator: c.Operator}, nil
		}
		if isTextOperator(c.Operator) {
			val := strings.TrimSpace(c.Value)
			if val == "" {
				return MailRuleCondition{}, fmt.Errorf("%w: condition %d needs a non-empty value", ErrInvalidRule, idx+1)
			}
			if utf8.RuneCountInString(val) > maxRuleConditionValue {
				return MailRuleCondition{}, fmt.Errorf("%w: condition %d value is longer than %d characters", ErrInvalidRule, idx+1, maxRuleConditionValue)
			}
			return MailRuleCondition{Field: c.Field, Operator: c.Operator, Value: val}, nil
		}
		return MailRuleCondition{}, fmt.Errorf("%w: condition %d operator %q is not valid for mailing_list", ErrInvalidRule, idx+1, c.Operator)

	default:
		return MailRuleCondition{}, fmt.Errorf("%w: condition %d has unknown field %q", ErrInvalidRule, idx+1, c.Field)
	}
}

func validateRuleAction(a MailRuleAction, idx int) (MailRuleAction, error) {
	folderID := strings.TrimSpace(a.FolderID)
	switch a.Type {
	case RuleActionMoveToFolder:
		if folderID == "" {
			return MailRuleAction{}, fmt.Errorf("%w: action %d (move_to_folder) requires a target folder_id", ErrInvalidRule, idx+1)
		}
		return MailRuleAction{Type: a.Type, FolderID: folderID}, nil
	case RuleActionArchive, RuleActionTrash, RuleActionMarkRead, RuleActionStar, RuleActionPin:
		if folderID != "" {
			return MailRuleAction{}, fmt.Errorf("%w: action %d (%s) cannot specify folder_id", ErrInvalidRule, idx+1, a.Type)
		}
		return MailRuleAction{Type: a.Type}, nil
	default:
		return MailRuleAction{}, fmt.Errorf("%w: action %d has unknown type %q", ErrInvalidRule, idx+1, a.Type)
	}
}

func validateRuleRefsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, fields validatedRuleFields) error {
	if fields.mailAccountID != "" {
		if !id.IsValid(id.PrefixMailAccount, fields.mailAccountID) {
			return ErrAccountNotFound
		}
		if _, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
			WorkspaceID: workspaceID,
			ID:          fields.mailAccountID,
		}); errors.Is(err, sql.ErrNoRows) {
			return ErrAccountNotFound
		} else if err != nil {
			return err
		}
	}
	if fields.moveFolderID != "" {
		if !id.IsValid(id.PrefixMailFolder, fields.moveFolderID) {
			return ErrFolderNotFound
		}
		folder, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
			WorkspaceID: workspaceID,
			ID:          fields.moveFolderID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrFolderNotFound
		}
		if err != nil {
			return err
		}
		if folder.MailAccountID != fields.mailAccountID {
			return fmt.Errorf("%w: target folder does not belong to the selected mail account", ErrInvalidRule)
		}
		if !folder.Selectable {
			return fmt.Errorf("%w: target folder cannot hold messages", ErrInvalidRule)
		}
		if isForbiddenRuleTargetRole(folder.Role) {
			return fmt.Errorf("%w: rules cannot move messages to %s", ErrInvalidRule, folder.DisplayName)
		}
	}
	return nil
}

func isForbiddenRuleTargetRole(role string) bool {
	return role == RoleSnoozed || role == RoleDrafts || role == RoleSent
}

func decodeRuleConditions(raw string) []MailRuleCondition {
	var out []MailRuleCondition
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out == nil {
		return []MailRuleCondition{}
	}
	return out
}

func decodeRuleActions(raw string) []MailRuleAction {
	var out []MailRuleAction
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out == nil {
		return []MailRuleAction{}
	}
	return out
}

func workspaceFoldersByIDTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (map[string]sqlcgen.MailFolder, error) {
	rows, err := q.ListMailFolders(ctx, sqlcgen.ListMailFoldersParams{
		WorkspaceID: workspaceID,
		AccountID:   "",
	})
	if err != nil {
		return nil, err
	}
	out := make(map[string]sqlcgen.MailFolder, len(rows))
	for _, f := range rows {
		out[f.ID] = f
	}
	return out, nil
}

func ruleHasMissingFolder(mailAccountID string, actions []MailRuleAction, foldersByID map[string]sqlcgen.MailFolder) bool {
	for _, a := range actions {
		if a.Type != RuleActionMoveToFolder {
			continue
		}
		f, ok := foldersByID[a.FolderID]
		if !ok || !f.Selectable || f.MailAccountID != mailAccountID || isForbiddenRuleTargetRole(f.Role) {
			return true
		}
	}
	return false
}

func ruleFromRow(r sqlcgen.MailRule, foldersByID map[string]sqlcgen.MailFolder) MailRuleResource {
	conditions := decodeRuleConditions(r.ConditionsJson)
	actions := decodeRuleActions(r.ActionsJson)
	var lastMatchedAt *string
	if r.LastMatchedAt.Valid && r.LastMatchedAt.String != "" {
		v := r.LastMatchedAt.String
		lastMatchedAt = &v
	}
	return MailRuleResource{
		ID:             r.ID,
		MailAccountID:  r.MailAccountID,
		Name:           r.Name,
		Enabled:        r.Enabled,
		Position:       r.Position,
		MatchMode:      r.MatchMode,
		Conditions:     conditions,
		Actions:        actions,
		StopProcessing: r.StopProcessing,
		ShowAsView:     r.ShowAsView != 0,
		ViewName:       r.ViewName,
		MatchCount:     r.MatchCount,
		LastMatchedAt:  lastMatchedAt,
		MissingFolder:  ruleHasMissingFolder(r.MailAccountID, actions, foldersByID),
		ETag:           mailRuleETag(r.ID, r.Version),
		CreatedAt:      r.CreatedAt,
		UpdatedAt:      r.UpdatedAt,
	}
}

func requireRuleTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, ruleID string) (sqlcgen.MailRule, error) {
	if !id.IsValid(id.PrefixMailRule, ruleID) {
		return sqlcgen.MailRule{}, ErrRuleNotFound
	}
	row, err := q.GetMailRule(ctx, sqlcgen.GetMailRuleParams{
		WorkspaceID: workspaceID,
		ID:          ruleID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return row, ErrRuleNotFound
	}
	return row, err
}

// ListRules returns every Mail Rule in workspaceID in priority order.
func (s *Service) ListRules(ctx context.Context, workspaceID string) ([]MailRuleResource, error) {
	q := s.store.Queries()
	rows, err := q.ListMailRules(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	foldersByID, err := workspaceFoldersByIDTx(ctx, q, workspaceID)
	if err != nil {
		return nil, err
	}
	out := make([]MailRuleResource, len(rows))
	for i, r := range rows {
		out[i] = ruleFromRow(r, foldersByID)
	}
	return out, nil
}

// CreateRule validates and appends a new Mail Rule at the end of workspaceID's priority order.
func (s *Service) CreateRule(ctx context.Context, workspaceID, userID string, in CreateMailRuleParams) (MailRuleResource, error) {
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	fields, err := validateRuleStructure(
		in.MailAccountID,
		in.Name,
		enabled,
		in.MatchMode,
		in.Conditions,
		in.Actions,
		in.StopProcessing,
		in.ShowAsView,
		in.ViewName,
	)
	if err != nil {
		return MailRuleResource{}, err
	}
	var (
		out         MailRuleResource
		viewChange  wsync.Change
		emitCounts  bool
		countsAcct  string
		wakeBackjob bool
	)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		viewChange = wsync.Change{}
		emitCounts = false
		wakeBackjob = false
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		ruleCount, err := q.CountMailRules(ctx, workspaceID)
		if err != nil {
			return err
		}
		if ruleCount >= maxRulesPerWorkspace {
			return fmt.Errorf("%w: a workspace can have at most %d mail rules", ErrInvalidRule, maxRulesPerWorkspace)
		}
		if err := validateRuleRefsTx(ctx, q, workspaceID, fields); err != nil {
			return err
		}
		pos, err := q.NextMailRulePosition(ctx, workspaceID)
		if err != nil {
			return err
		}
		ruleID, err := id.New(id.PrefixMailRule)
		if err != nil {
			return err
		}
		now := db.FormatTime(s.clock.Now().UTC())
		row, err := q.CreateMailRule(ctx, sqlcgen.CreateMailRuleParams{
			ID:             ruleID,
			WorkspaceID:    workspaceID,
			MailAccountID:  fields.mailAccountID,
			Name:           fields.name,
			Enabled:        fields.enabled,
			Position:       pos,
			MatchMode:      fields.matchMode,
			ConditionsJson: fields.conditionsJSON,
			ActionsJson:    fields.actionsJSON,
			StopProcessing: fields.stopProcessing,
			ShowAsView:     boolToInt64(fields.showAsView),
			ViewName:       fields.viewName,
			CreatedAt:      now,
			UpdatedAt:      now,
		})
		if err != nil {
			return err
		}
		if fields.showAsView {
			if err := s.enqueueRuleViewBackfillTx(ctx, q, workspaceID, row.ID, fields.mailAccountID); err != nil {
				return err
			}
			wakeBackjob = true
			if fields.enabled {
				ch, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
					WorkspaceID:  workspaceID,
					Pillar:       "mail",
					ResourceType: "mail_view",
					ResourceID:   row.ID,
					Op:           wsync.OpUpsert,
				})
				if cerr != nil {
					return cerr
				}
				viewChange = ch
				emitCounts = true
				countsAcct = fields.mailAccountID
			}
		}
		foldersByID, err := workspaceFoldersByIDTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		out = ruleFromRow(row, foldersByID)
		return nil
	})
	if err != nil {
		return MailRuleResource{}, err
	}
	if wakeBackjob && s.jobs != nil {
		s.jobs.Wake()
	}
	if viewChange.Seq != 0 && s.syncSvc != nil {
		s.syncSvc.NotifyChange(viewChange)
	}
	if emitCounts {
		s.publishViewCounts(ctx, workspaceID, countsAcct)
	}
	return out, nil
}

// UpdateRule changes the patched fields of a Mail Rule. ifMatch must carry its current ETag.
func (s *Service) UpdateRule(ctx context.Context, workspaceID, userID, ruleID, ifMatch string, patch UpdateMailRulePatch) (MailRuleResource, error) {
	var (
		out         MailRuleResource
		viewChange  wsync.Change
		emitCounts  bool
		countsAcct  string
		wakeBackjob bool
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		viewChange = wsync.Change{}
		emitCounts = false
		countsAcct = ""
		wakeBackjob = false
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		current, err := requireRuleTx(ctx, q, workspaceID, ruleID)
		if err != nil {
			return err
		}
		if strings.TrimSpace(ifMatch) == "" {
			return ErrIfMatchRequired
		}
		currentETag := mailRuleETag(current.ID, current.Version)
		if !etagMatches(ifMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}

		currentShowAsView := current.ShowAsView != 0
		mailAccountID := current.MailAccountID
		name := current.Name
		enabled := current.Enabled
		matchMode := current.MatchMode
		conditions := decodeRuleConditions(current.ConditionsJson)
		actions := decodeRuleActions(current.ActionsJson)
		stopProcessing := current.StopProcessing
		showAsView := currentShowAsView
		viewName := current.ViewName

		refsChanged := false
		if patch.MailAccountID != nil {
			mailAccountID = *patch.MailAccountID
			refsChanged = true
		}
		if patch.Name != nil {
			name = *patch.Name
		}
		if patch.Enabled != nil {
			enabled = *patch.Enabled
		}
		if patch.MatchMode != nil {
			matchMode = *patch.MatchMode
		}
		if patch.Conditions != nil {
			conditions = *patch.Conditions
		}
		if patch.Actions != nil {
			actions = *patch.Actions
			refsChanged = true
		}
		if patch.StopProcessing != nil {
			stopProcessing = *patch.StopProcessing
		}
		if patch.ShowAsView != nil {
			showAsView = *patch.ShowAsView
		}
		if patch.ViewName != nil {
			viewName = *patch.ViewName
		}

		fields, err := validateRuleStructure(
			mailAccountID,
			name,
			enabled,
			matchMode,
			conditions,
			actions,
			stopProcessing,
			showAsView,
			viewName,
		)
		if err != nil {
			return err
		}
		// Validate account and folder references whenever the patch changes
		// mail_account_id or actions. Unchanged refs on a broken rule (for
		// example, toggling enabled off after its folder was deleted) are
		// allowed so the user can still disable or rename it.
		if refsChanged {
			if err := validateRuleRefsTx(ctx, q, workspaceID, fields); err != nil {
				return err
			}
		}

		nowStr := db.FormatTime(s.clock.Now().UTC())
		row, err := q.UpdateMailRule(ctx, sqlcgen.UpdateMailRuleParams{
			MailAccountID:  fields.mailAccountID,
			Name:           fields.name,
			Enabled:        fields.enabled,
			MatchMode:      fields.matchMode,
			ConditionsJson: fields.conditionsJSON,
			ActionsJson:    fields.actionsJSON,
			StopProcessing: fields.stopProcessing,
			ShowAsView:     boolToInt64(fields.showAsView),
			ViewName:       fields.viewName,
			UpdatedAt:      nowStr,
			WorkspaceID:    workspaceID,
			ID:             current.ID,
			Version:        current.Version,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		if err != nil {
			return err
		}

		matchingFieldsChanged := fields.mailAccountID != current.MailAccountID ||
			fields.matchMode != current.MatchMode ||
			fields.conditionsJSON != current.ConditionsJson ||
			fields.stopProcessing != current.StopProcessing
		viewDisplayChanged := effectiveRuleViewName(fields.viewName, fields.name) != effectiveRuleViewName(current.ViewName, current.Name)
		// The rule's actions decide which folders its view shows besides
		// Inbox, so changing them changes the view's rows and unread count.
		viewScopeChanged := fields.actionsJSON != current.ActionsJson
		enabledChanged := fields.enabled != current.Enabled
		turnedViewOn := !currentShowAsView && fields.showAsView
		turnedViewOff := currentShowAsView && !fields.showAsView
		reenabledRule := enabledChanged && fields.enabled
		disabledRule := enabledChanged && !fields.enabled

		switch {
		case turnedViewOff:
			// Unchecking show_as_view atomically cleans up memberships and overrides.
			if err := cleanupRuleViewStateTx(ctx, q, workspaceID, current.ID, nowStr); err != nil {
				return err
			}
			ch, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "mail",
				ResourceType: "mail_view",
				ResourceID:   current.ID,
				Op:           wsync.OpDelete,
			})
			if cerr != nil {
				return cerr
			}
			viewChange = ch
			emitCounts = true
			countsAcct = current.MailAccountID
		case fields.showAsView:
			// Enqueue deduped local backfill when turning show_as_view on, when
			// re-enabling (to catch up mail received while disabled, preserving
			// manual overrides), or when matching-relevant fields changed.
			// Disabling a rule preserves saved memberships/overrides without running backfill.
			shouldBackfill := !disabledRule && (turnedViewOn || reenabledRule || matchingFieldsChanged)
			if shouldBackfill {
				if err := s.enqueueRuleViewBackfillTx(ctx, q, workspaceID, row.ID, fields.mailAccountID); err != nil {
					return err
				}
				wakeBackjob = true
			}
			if enabledChanged || turnedViewOn || viewDisplayChanged || matchingFieldsChanged || viewScopeChanged {
				op := wsync.OpUpsert
				if !fields.enabled {
					op = wsync.OpDelete
				}
				ch, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
					WorkspaceID:  workspaceID,
					Pillar:       "mail",
					ResourceType: "mail_view",
					ResourceID:   row.ID,
					Op:           op,
				})
				if cerr != nil {
					return cerr
				}
				viewChange = ch
				emitCounts = true
				countsAcct = fields.mailAccountID
			}
		}

		// If this rule's stop_processing behavior changed (or an enabled
		// stop_processing rule changed its matching/enabled state), refresh
		// lower-priority enabled rule-backed views so they respect stop_processing.
		if (current.StopProcessing || fields.stopProcessing) && (matchingFieldsChanged || enabledChanged) {
			enqueued, err := s.enqueueLowerRuleViewBackfillsTx(ctx, q, workspaceID, row.Position, row.ID)
			if err != nil {
				return err
			}
			if enqueued {
				wakeBackjob = true
			}
		}

		foldersByID, err := workspaceFoldersByIDTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		out = ruleFromRow(row, foldersByID)
		return nil
	})
	if err != nil {
		return MailRuleResource{}, err
	}
	if wakeBackjob && s.jobs != nil {
		s.jobs.Wake()
	}
	if viewChange.Seq != 0 && s.syncSvc != nil {
		s.syncSvc.NotifyChange(viewChange)
	}
	if emitCounts {
		s.publishViewCounts(ctx, workspaceID, countsAcct)
	}
	return out, nil
}

// DeleteRule removes a Mail Rule from workspaceID. ifMatch, when set, must match its current ETag.
func (s *Service) DeleteRule(ctx context.Context, workspaceID, userID, ruleID, ifMatch string) error {
	var (
		viewChange  wsync.Change
		emitCounts  bool
		countsAcct  string
		wakeBackjob bool
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		viewChange = wsync.Change{}
		emitCounts = false
		countsAcct = ""
		wakeBackjob = false
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		current, err := requireRuleTx(ctx, q, workspaceID, ruleID)
		if err != nil {
			return err
		}
		currentETag := mailRuleETag(current.ID, current.Version)
		if strings.TrimSpace(ifMatch) != "" && !etagMatches(ifMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		if current.ShowAsView != 0 {
			if err := cleanupRuleViewStateTx(ctx, q, workspaceID, current.ID, nowStr); err != nil {
				return err
			}
		}
		n, err := q.DeleteMailRule(ctx, sqlcgen.DeleteMailRuleParams{
			WorkspaceID: workspaceID,
			ID:          current.ID,
			Version:     current.Version,
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		if current.ShowAsView != 0 {
			ch, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "mail",
				ResourceType: "mail_view",
				ResourceID:   current.ID,
				Op:           wsync.OpDelete,
			})
			if cerr != nil {
				return cerr
			}
			viewChange = ch
			emitCounts = true
			countsAcct = current.MailAccountID
		}
		if current.Enabled && current.StopProcessing {
			enqueued, err := s.enqueueLowerRuleViewBackfillsTx(ctx, q, workspaceID, current.Position, current.ID)
			if err != nil {
				return err
			}
			if enqueued {
				wakeBackjob = true
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if wakeBackjob && s.jobs != nil {
		s.jobs.Wake()
	}
	if viewChange.Seq != 0 && s.syncSvc != nil {
		s.syncSvc.NotifyChange(viewChange)
	}
	if emitCounts {
		s.publishViewCounts(ctx, workspaceID, countsAcct)
	}
	return nil
}

// ReorderRules sets the priority positions of every Mail Rule in workspaceID
// in one atomic transaction. ruleIDs must contain every Mail Rule belonging to
// workspaceID exactly once; unknown or cross-Workspace IDs return ErrRuleNotFound
// without mutating any Workspace.
func (s *Service) ReorderRules(ctx context.Context, workspaceID, userID string, ruleIDs []string) ([]MailRuleResource, error) {
	if len(ruleIDs) == 0 {
		return nil, fmt.Errorf("%w: provide at least one mail rule ID", ErrInvalidRule)
	}
	seen := make(map[string]struct{}, len(ruleIDs))
	for _, rid := range ruleIDs {
		if _, dup := seen[rid]; dup {
			return nil, fmt.Errorf("%w: rule_ids must not contain duplicates", ErrInvalidRule)
		}
		seen[rid] = struct{}{}
	}

	var (
		out         []MailRuleResource
		viewChange  wsync.Change
		emitCounts  bool
		wakeBackjob bool
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		viewChange = wsync.Change{}
		emitCounts = false
		wakeBackjob = false
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		existingRows, err := q.ListMailRules(ctx, workspaceID)
		if err != nil {
			return err
		}
		existingByID := make(map[string]sqlcgen.MailRule, len(existingRows))
		for _, row := range existingRows {
			existingByID[row.ID] = row
		}
		for _, rid := range ruleIDs {
			if _, ok := existingByID[rid]; !ok {
				return ErrRuleNotFound
			}
		}
		if len(ruleIDs) != len(existingRows) {
			return fmt.Errorf("%w: rule_ids must include every mail rule in the Workspace", ErrInvalidRule)
		}

		foldersByID, err := workspaceFoldersByIDTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		out = make([]MailRuleResource, 0, len(ruleIDs))
		positionChanged := false
		hasStopProcessing := false
		var firstEnabledRuleViewID string
		var enabledRuleViews []sqlcgen.MailRule
		for pos, rid := range ruleIDs {
			cur := existingByID[rid]
			row := cur
			if cur.Position != int64(pos) {
				positionChanged = true
				updated, err := q.UpdateMailRulePosition(ctx, sqlcgen.UpdateMailRulePositionParams{
					Position:    int64(pos),
					UpdatedAt:   nowStr,
					WorkspaceID: workspaceID,
					ID:          rid,
				})
				if err != nil {
					return err
				}
				row = updated
			}
			if row.Enabled && row.StopProcessing {
				hasStopProcessing = true
			}
			if row.Enabled && row.ShowAsView != 0 {
				if firstEnabledRuleViewID == "" {
					firstEnabledRuleViewID = row.ID
				}
				enabledRuleViews = append(enabledRuleViews, row)
			}
			out = append(out, ruleFromRow(row, foldersByID))
		}
		if positionChanged && firstEnabledRuleViewID != "" {
			ch, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "mail",
				ResourceType: "mail_view",
				ResourceID:   firstEnabledRuleViewID,
				Op:           wsync.OpUpsert,
			})
			if cerr != nil {
				return cerr
			}
			viewChange = ch
			emitCounts = true
			if hasStopProcessing {
				for _, rv := range enabledRuleViews {
					if err := s.enqueueRuleViewBackfillTx(ctx, q, workspaceID, rv.ID, rv.MailAccountID); err != nil {
						return err
					}
					wakeBackjob = true
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if wakeBackjob && s.jobs != nil {
		s.jobs.Wake()
	}
	if viewChange.Seq != 0 && s.syncSvc != nil {
		s.syncSvc.NotifyChange(viewChange)
	}
	if emitCounts {
		s.publishViewCounts(ctx, workspaceID, "")
	}
	return out, nil
}

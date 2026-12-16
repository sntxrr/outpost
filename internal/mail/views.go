package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var (
	// ErrMailViewNotFound indicates no enabled or recognized Mail View matches the requested ID.
	ErrMailViewNotFound = errors.New("Mail view not found.")
	// ErrInvalidMailView indicates invalid parameters or unsupported action on a Mail View request.
	ErrInvalidMailView = errors.New("Invalid mail view request.")
)

// MailViewResource describes one Mail View and its live unread counts.
type MailViewResource struct {
	ID                  string `json:"id" doc:"Mail View identifier: built-in slug (vip, invites, notifications, newsletters, purchases) or backing Mail Rule ID (mrl_...)."`
	Kind                string `json:"kind" enum:"builtin,rule" doc:"Whether this view is a Built-in Mail View or a Rule-backed Mail View."`
	Name                string `json:"name" doc:"Human-readable display name for the Mail View."`
	Hidden              bool   `json:"hidden" doc:"True when a Built-in Mail View is hidden via the mail_hidden_views preference."`
	SupportsOverrides   bool   `json:"supports_overrides" doc:"True when manual_add and manual_remove overrides are supported on this view."`
	UnreadMessages      int64  `json:"unread_messages" doc:"Live unread active message count in this view."`
	UnreadConversations int64  `json:"unread_conversations" doc:"Live distinct unread active conversation count in this view."`
}

// MailViewListResponse is returned by GET /api/v1/mail/views.
type MailViewListResponse struct {
	Items []MailViewResource `json:"items" nullable:"false"`
}

// ListViewMessagesParams filters and paginates GET /api/v1/mail/views/{id}/messages.
type ListViewMessagesParams struct {
	ViewID        string
	AccountID     string
	Unread        bool
	Starred       bool
	HasAttachment bool
	Cursor        string
	Limit         int
}

// ListViewConversationsParams filters and paginates GET /api/v1/mail/views/{id}/conversations.
type ListViewConversationsParams struct {
	ViewID        string
	AccountID     string
	Unread        bool
	Starred       bool
	HasAttachment bool
	Cursor        string
	Limit         int
}

// ApplyViewOverrideParams applies a manual override to messages or conversations in one Mail View.
type ApplyViewOverrideParams struct {
	ViewID          string
	Action          string
	MessageIDs      []string
	ConversationIDs []string
}

// MailViewOverridePreviousState captures the prior override state of one
// message/key so Undo can restore exact manual_add / manual_remove / auto state.
type MailViewOverridePreviousState struct {
	AccountID        string `json:"account_id" doc:"Mail Account identifier (mac_...)."`
	MessageID        string `json:"message_id" doc:"Representative message identifier (msg_...)."`
	ViewOverrideKey  string `json:"view_override_key" doc:"Move-resilient key for this message."`
	PreviousOverride string `json:"previous_override" enum:",manual_add,manual_remove" doc:"Override stored before this action (empty when automatic classification applied)."`
}

// MailViewOverrideResult is returned by POST /api/v1/mail/views/{id}/overrides
// and POST /api/v1/mail/views/{id}/overrides/undo.
type MailViewOverrideResult struct {
	ViewID     string                          `json:"view_id" doc:"Mail View identifier that was updated."`
	Action     string                          `json:"action" enum:"manual_add,manual_remove,clear,undo" doc:"Applied override action."`
	MessageIDs []string                        `json:"message_ids" nullable:"false" doc:"Every active message (msg_...) whose view membership was updated."`
	Previous   []MailViewOverridePreviousState `json:"previous" nullable:"false" doc:"Per-message previous override states for Undo."`
}

// UndoViewOverrideItem names one prior override state to restore via Undo.
type UndoViewOverrideItem struct {
	AccountID        string `json:"account_id,omitempty" maxLength:"64" doc:"Optional Mail Account identifier (mac_...) fallback if the message moved externally."`
	MessageID        string `json:"message_id,omitempty" maxLength:"64" doc:"Message identifier (msg_...) to restore."`
	ViewOverrideKey  string `json:"view_override_key,omitempty" maxLength:"512" doc:"Optional move-resilient key fallback if the message moved externally."`
	PreviousOverride string `json:"previous_override" enum:",manual_add,manual_remove" doc:"Prior override to restore (empty restores automatic classification)."`
}

// UndoViewOverrideParams restores prior override states for one Mail View.
type UndoViewOverrideParams struct {
	ViewID string
	Items  []UndoViewOverrideItem
}

// ensureMessageViewOverrideKey returns msg.ViewOverrideKey, computing it from
// immutable envelope headers when blank.
func ensureMessageViewOverrideKey(msg sqlcgen.MailMessage) string {
	if msg.ViewOverrideKey != "" {
		return msg.ViewOverrideKey
	}
	return ComputeViewOverrideKey(
		msg.MessageIDHeader,
		msg.FromAddress,
		decodeAddressSlice(msg.ToJson),
		msg.SentAt,
		msg.Subject,
		msg.InReplyTo,
	)
}

func loadEnabledRulesForViewsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) ([]MailRuleResource, error) {
	rows, err := q.ListEnabledMailRules(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	out := make([]MailRuleResource, len(rows))
	for i, row := range rows {
		out[i] = ruleFromRow(row, nil)
	}
	return out, nil
}

// classifyAndSyncMessageViewsTx evaluates built-in Mail Views (on active
// incoming folders) and enabled Rule-backed Mail Views (on active
// non-Trash/Spam/Drafts folders) for one message inside the caller's write
// transaction, honoring surviving mail_view_overrides rows keyed by
// (workspace_id, mail_account_id, view_override_key).
func (s *Service) classifyAndSyncMessageViewsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	msg sqlcgen.MailMessage,
	folderRole string,
	nowStr string,
) ([]string, error) {
	if msg.IsDraft != 0 || isRuleViewExcludedFolderRole(folderRole) {
		return nil, nil
	}
	enabledRules, err := loadEnabledRulesForViewsTx(ctx, q, workspaceID)
	if err != nil {
		return nil, err
	}
	return s.classifyAndSyncMessageViewsWithRulesTx(ctx, q, workspaceID, msg, folderRole, enabledRules, nowStr)
}

func (s *Service) classifyAndSyncMessageViewsWithRulesTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	msg sqlcgen.MailMessage,
	folderRole string,
	enabledRules []MailRuleResource,
	nowStr string,
) ([]string, error) {
	if msg.IsDraft != 0 || isRuleViewExcludedFolderRole(folderRole) {
		return nil, nil
	}
	overrideKey := ensureMessageViewOverrideKey(msg)
	if overrideKey == "" {
		return nil, nil
	}

	overrides, err := q.ListMailViewOverridesForKey(ctx, sqlcgen.ListMailViewOverridesForKeyParams{
		WorkspaceID:     workspaceID,
		MailAccountID:   msg.MailAccountID,
		ViewOverrideKey: overrideKey,
	})
	if err != nil {
		return nil, err
	}
	overrideByView := make(map[string]string, len(overrides))
	for _, ov := range overrides {
		overrideByView[ov.ViewID] = ov.Action
	}

	builtInExcluded := isViewExcludedFolderRole(folderRole)
	autoSet := make(map[string]bool, len(builtInMaterializedViewIDs)+len(enabledRules))
	if !builtInExcluded {
		autoList := ClassifyBuiltInViews(BuiltInViewClassificationInput{
			HasCalendarInvite: msg.HasCalendarInvite != 0,
			FromAddress:       msg.FromAddress,
			ListID:            msg.ListID,
			ListUnsubscribe:   msg.ListUnsubscribe,
			AutoSubmittedKind: msg.AutoSubmittedKind,
		})
		for _, vid := range autoList {
			autoSet[vid] = true
		}
	}
	for _, ruleViewID := range evaluateRuleViewsForMessage(enabledRules, msg) {
		autoSet[ruleViewID] = true
	}

	existingRows, err := q.ListMailViewMembershipsForMessage(ctx, sqlcgen.ListMailViewMembershipsForMessageParams{
		WorkspaceID: workspaceID,
		MessageID:   msg.ID,
	})
	if err != nil {
		return nil, err
	}
	existingByView := make(map[string]string, len(existingRows))
	for _, row := range existingRows {
		existingByView[row.ViewID] = row.Source
	}

	candidateViews := make([]string, 0, len(builtInMaterializedViewIDs)+len(enabledRules)+len(overrideByView))
	seen := make(map[string]bool, len(builtInMaterializedViewIDs)+len(enabledRules)+len(overrideByView))
	if !builtInExcluded {
		for _, vid := range builtInMaterializedViewIDs {
			seen[vid] = true
			candidateViews = append(candidateViews, vid)
		}
	}
	for _, rule := range enabledRules {
		if rule.Enabled && rule.ShowAsView && !seen[rule.ID] {
			seen[rule.ID] = true
			candidateViews = append(candidateViews, rule.ID)
		}
	}
	for vid := range overrideByView {
		if builtInExcluded && !id.IsValid(id.PrefixMailRule, vid) {
			continue
		}
		if !seen[vid] {
			seen[vid] = true
			candidateViews = append(candidateViews, vid)
		}
	}

	var changed []string
	for _, vid := range candidateViews {
		desired := ""
		if action, hasOverride := overrideByView[vid]; hasOverride {
			desired = action
		} else if autoSet[vid] {
			desired = MailViewSourceAuto
		}

		current := existingByView[vid]
		if desired == current {
			continue
		}
		if desired == "" {
			if _, err := q.DeleteMailViewMembership(ctx, sqlcgen.DeleteMailViewMembershipParams{
				WorkspaceID: workspaceID,
				ViewID:      vid,
				MessageID:   msg.ID,
			}); err != nil {
				return nil, err
			}
		} else {
			if err := q.UpsertMailViewMembership(ctx, sqlcgen.UpsertMailViewMembershipParams{
				WorkspaceID: workspaceID,
				ViewID:      vid,
				MessageID:   msg.ID,
				Source:      desired,
				CreatedAt:   nowStr,
				UpdatedAt:   nowStr,
			}); err != nil {
				return nil, err
			}
		}
		changed = append(changed, vid)
	}
	return changed, nil
}

func readHiddenMailViewsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (map[string]bool, error) {
	hidden := map[string]bool{}
	row, err := q.GetPreferences(ctx, workspaceID)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return hidden, nil
	case err != nil:
		return nil, err
	default:
		var doc struct {
			MailHiddenViews []string `json:"mail_hidden_views"`
		}
		if json.Unmarshal([]byte(row.Document), &doc) == nil {
			for _, slug := range doc.MailHiddenViews {
				hidden[slug] = true
			}
		}
		return hidden, nil
	}
}

// ListViews returns the Workspace's Mail Views (Built-in Mail Views in fixed
// order followed by enabled Rule-backed Mail Views in position ASC) with live
// unread message and conversation counts. When includeHidden is false, built-in
// views listed in the user's mail_hidden_views preference are omitted.
func (s *Service) ListViews(ctx context.Context, workspaceID string, includeHidden bool) (MailViewListResponse, error) {
	var (
		countRows []sqlcgen.CountUnreadMailViewsRow
		ruleViews []sqlcgen.ListEnabledRuleViewsRow
		vipCounts sqlcgen.CountUnreadVIPMailRow
		hidden    map[string]bool
	)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		countRows, err = q.CountUnreadMailViews(ctx, workspaceID)
		if err != nil {
			return err
		}
		ruleViews, err = q.ListEnabledRuleViews(ctx, workspaceID)
		if err != nil {
			return err
		}
		_, vipEmails, vipEmailsJSON, err := resolveWorkspaceVIPsTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		if len(vipEmails) > 0 {
			vipCounts, err = q.CountUnreadVIPMail(ctx, sqlcgen.CountUnreadVIPMailParams{
				WorkspaceID:   workspaceID,
				VipEmailsJson: vipEmailsJSON,
			})
			if err != nil {
				return err
			}
		}
		hidden, err = readHiddenMailViewsTx(ctx, q, workspaceID)
		return err
	})
	if err != nil {
		return MailViewListResponse{}, err
	}

	byView := make(map[string]sqlcgen.CountUnreadMailViewsRow, len(countRows))
	for _, r := range countRows {
		byView[r.ViewID] = r
	}

	items := make([]MailViewResource, 0, 1+len(builtInMaterializedViewIDs)+len(ruleViews))
	if vipHidden := hidden[MailViewVIP]; includeHidden || !vipHidden {
		items = append(items, MailViewResource{
			ID:                  MailViewVIP,
			Kind:                MailViewKindBuiltIn,
			Name:                builtInViewNames[MailViewVIP],
			Hidden:              vipHidden,
			SupportsOverrides:   false,
			UnreadMessages:      vipCounts.UnreadMessages,
			UnreadConversations: vipCounts.UnreadConversations,
		})
	}
	for _, viewID := range builtInMaterializedViewIDs {
		isHidden := hidden[viewID]
		if !includeHidden && isHidden {
			continue
		}
		counts := byView[viewID]
		items = append(items, MailViewResource{
			ID:                  viewID,
			Kind:                MailViewKindBuiltIn,
			Name:                builtInViewNames[viewID],
			Hidden:              isHidden,
			SupportsOverrides:   true,
			UnreadMessages:      counts.UnreadMessages,
			UnreadConversations: counts.UnreadConversations,
		})
	}
	for _, rv := range ruleViews {
		counts := byView[rv.ID]
		items = append(items, MailViewResource{
			ID:                  rv.ID,
			Kind:                MailViewKindRule,
			Name:                effectiveRuleViewName(rv.ViewName, rv.Name),
			Hidden:              false,
			SupportsOverrides:   true,
			UnreadMessages:      counts.UnreadMessages,
			UnreadConversations: counts.UnreadConversations,
		})
	}
	return MailViewListResponse{Items: items}, nil
}

// listViewCounts returns live unread counts for all built-in views (VIP +
// materialized views) and enabled Rule-backed views in workspaceID, including
// zero counts so open clients decrement badges to 0.
func (s *Service) listViewCounts(ctx context.Context, workspaceID string) ([]sse.MailViewCounts, error) {
	var (
		rows      []sqlcgen.CountUnreadMailViewsRow
		ruleViews []sqlcgen.ListEnabledRuleViewsRow
		vipCounts sqlcgen.CountUnreadVIPMailRow
	)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		rows, err = q.CountUnreadMailViews(ctx, workspaceID)
		if err != nil {
			return err
		}
		ruleViews, err = q.ListEnabledRuleViews(ctx, workspaceID)
		if err != nil {
			return err
		}
		_, vipEmails, vipEmailsJSON, err := resolveWorkspaceVIPsTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		if len(vipEmails) > 0 {
			vipCounts, err = q.CountUnreadVIPMail(ctx, sqlcgen.CountUnreadVIPMailParams{
				WorkspaceID:   workspaceID,
				VipEmailsJson: vipEmailsJSON,
			})
			if err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	byView := make(map[string]sqlcgen.CountUnreadMailViewsRow, len(rows))
	for _, r := range rows {
		byView[r.ViewID] = r
	}
	out := make([]sse.MailViewCounts, 0, 1+len(builtInMaterializedViewIDs)+len(ruleViews))
	out = append(out, sse.MailViewCounts{
		ViewID:              MailViewVIP,
		UnreadMessages:      vipCounts.UnreadMessages,
		UnreadConversations: vipCounts.UnreadConversations,
	})
	for _, viewID := range builtInMaterializedViewIDs {
		c := byView[viewID]
		out = append(out, sse.MailViewCounts{
			ViewID:              viewID,
			UnreadMessages:      c.UnreadMessages,
			UnreadConversations: c.UnreadConversations,
		})
	}
	for _, rv := range ruleViews {
		c := byView[rv.ID]
		out = append(out, sse.MailViewCounts{
			ViewID:              rv.ID,
			UnreadMessages:      c.UnreadMessages,
			UnreadConversations: c.UnreadConversations,
		})
	}
	return out, nil
}

// publishViewCounts emits an additive mail.counts_updated SSE frame carrying
// Workspace-wide Mail View unread counts (never message content, never bumping
// mail_accounts.version).
func (s *Service) publishViewCounts(ctx context.Context, workspaceID, accountID string) {
	if s == nil || s.sse == nil || workspaceID == "" {
		return
	}
	viewCounts, err := s.listViewCounts(ctx, workspaceID)
	if err != nil || len(viewCounts) == 0 {
		return
	}
	s.sse.PublishMailCountsUpdated(workspaceID, sse.MailCountsUpdatedEvent{
		AccountID: accountID,
		Folders:   []sse.MailFolderCounts{},
		Views:     viewCounts,
	})
}

func requireEnabledRuleViewTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, viewID string) error {
	row, err := requireRuleTx(ctx, q, workspaceID, viewID)
	if errors.Is(err, ErrRuleNotFound) {
		return ErrMailViewNotFound
	}
	if err != nil {
		return err
	}
	if !row.Enabled || row.ShowAsView == 0 {
		return ErrMailViewNotFound
	}
	return nil
}

func (s *Service) resolveViewListFilter(
	ctx context.Context,
	workspaceID, viewID, accountID, cursor string,
) (normViewID, normAccountID, beforeSortAt, beforeID string, isRuleView bool, err error) {
	normViewID = strings.TrimSpace(viewID)
	switch {
	case isValidBuiltInListViewID(normViewID):
		isRuleView = false
	case id.IsValid(id.PrefixMailRule, normViewID):
		if err := requireEnabledRuleViewTx(ctx, s.store.Queries(), workspaceID, normViewID); err != nil {
			return "", "", "", "", false, err
		}
		isRuleView = true
	default:
		return "", "", "", "", false, ErrMailViewNotFound
	}
	normAccountID = strings.TrimSpace(accountID)
	if normAccountID != "" {
		if _, err := s.GetAccount(ctx, workspaceID, normAccountID); err != nil {
			return "", "", "", "", false, err
		}
	}
	beforeSortAt, beforeID = firstPageReceivedAt, firstPageID
	if strings.TrimSpace(cursor) != "" {
		c, cerr := pagination.DecodeCursor(cursor)
		if cerr != nil || !id.IsValid(id.PrefixMessage, c.ID) || strings.HasPrefix(c.Timestamp, pinnedCursorPrefix) {
			return "", "", "", "", false, fmt.Errorf("%w: invalid pagination cursor", ErrInvalidMailView)
		}
		beforeSortAt, beforeID = c.Timestamp, c.ID
	}
	return normViewID, normAccountID, beforeSortAt, beforeID, isRuleView, nil
}

// ListViewMessages returns a keyset-paginated slice of active messages
// belonging to params.ViewID across all Mail Accounts (or one account),
// matching All Mail filter chips (unread, starred, has_attachment).
func (s *Service) ListViewMessages(ctx context.Context, workspaceID string, params ListViewMessagesParams) (pagination.Page[MailMessageSummary], error) {
	normLimit, err := pagination.NormalizeLimit(params.Limit)
	if err != nil {
		return pagination.Page[MailMessageSummary]{}, fmt.Errorf("%w: %v", ErrInvalidMailView, err)
	}
	viewID, accountID, beforeSortAt, beforeID, isRuleView, err := s.resolveViewListFilter(ctx, workspaceID, params.ViewID, params.AccountID, params.Cursor)
	if err != nil {
		return pagination.Page[MailMessageSummary]{}, err
	}

	var (
		rows          []sqlcgen.MailMessage
		draftByThread map[string]threadDraftSummary
	)
	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		q := sqlcgen.New(tx)
		var qerr error
		if viewID == MailViewVIP {
			_, vipEmails, vipEmailsJSON, verr := resolveWorkspaceVIPsTx(ctx, q, workspaceID)
			if verr != nil {
				return verr
			}
			if len(vipEmails) == 0 {
				return nil
			}
			rows, qerr = q.ListVIPMailMessagesBefore(ctx, sqlcgen.ListVIPMailMessagesBeforeParams{
				WorkspaceID:       workspaceID,
				AccountID:         accountID,
				VipEmailsJson:     vipEmailsJSON,
				OnlyUnread:        boolToInt64(params.Unread),
				OnlyStarred:       boolToInt64(params.Starred),
				OnlyHasAttachment: boolToInt64(params.HasAttachment),
				BeforeSortAt:      beforeSortAt,
				BeforeID:          beforeID,
				PageSize:          int64(normLimit + 1),
			})
		} else {
			rows, qerr = q.ListMailViewMessagesBefore(ctx, sqlcgen.ListMailViewMessagesBeforeParams{
				ViewID:            viewID,
				WorkspaceID:       workspaceID,
				AccountID:         accountID,
				ExcludeSent:       boolToInt64(!isRuleView),
				OnlyUnread:        boolToInt64(params.Unread),
				OnlyStarred:       boolToInt64(params.Starred),
				OnlyHasAttachment: boolToInt64(params.HasAttachment),
				BeforeSortAt:      beforeSortAt,
				BeforeID:          beforeID,
				PageSize:          int64(normLimit + 1),
			})
		}
		if qerr != nil {
			return qerr
		}
		var draftThreads []string
		for _, r := range rows {
			if r.IsDraft == 0 && r.ThreadID != "" && r.DraftBumpedAt != "" {
				draftThreads = append(draftThreads, r.ThreadID)
			}
		}
		if len(draftThreads) > 0 {
			draftByThread, qerr = listThreadDraftSummariesTx(ctx, tx, workspaceID, draftThreads)
			if qerr != nil {
				return qerr
			}
		}
		return nil
	})
	if err != nil {
		return pagination.Page[MailMessageSummary]{}, err
	}

	items := make([]MailMessageSummary, 0, len(rows))
	for _, r := range rows {
		sum := messageSummaryFromRow(r)
		if r.IsDraft == 0 && r.DraftBumpedAt != "" {
			if ds, ok := draftByThread[r.ThreadID]; ok {
				sum.HasDraft = true
				sum.DraftID = ds.DraftID
				sum.DraftSnippet = ds.Snippet
				sum.DraftUpdatedAt = ds.UpdatedAt
			}
		}
		items = append(items, sum)
	}
	return pagination.BuildPage(items, normLimit, func(m MailMessageSummary) pagination.Cursor {
		return encodeMailCursor(false, "", m.SortAt, m.ID)
	})
}

// ListViewConversations returns a keyset-paginated slice of conversations with
// at least one active matching message in params.ViewID, matching All Mail
// filter chips (unread, starred, has_attachment).
func (s *Service) ListViewConversations(ctx context.Context, workspaceID string, params ListViewConversationsParams) (pagination.Page[MailConversationSummary], error) {
	normLimit, err := pagination.NormalizeLimit(params.Limit)
	if err != nil {
		return pagination.Page[MailConversationSummary]{}, fmt.Errorf("%w: %v", ErrInvalidMailView, err)
	}
	viewID, accountID, beforeSortAt, beforeID, isRuleView, err := s.resolveViewListFilter(ctx, workspaceID, params.ViewID, params.AccountID, params.Cursor)
	if err != nil {
		return pagination.Page[MailConversationSummary]{}, err
	}

	var (
		headRows       []sqlcgen.MailMessage
		threadIDs      []string
		byThread       = map[string][]sqlcgen.ListMailConversationStatsRow{}
		draftByThread  map[string]threadDraftSummary
		canMoveToInbox map[string]bool
	)
	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		q := sqlcgen.New(tx)
		var qerr error
		if viewID == MailViewVIP {
			_, vipEmails, vipEmailsJSON, verr := resolveWorkspaceVIPsTx(ctx, q, workspaceID)
			if verr != nil {
				return verr
			}
			if len(vipEmails) == 0 {
				return nil
			}
			headRows, qerr = q.ListVIPMailConversationHeadsBefore(ctx, sqlcgen.ListVIPMailConversationHeadsBeforeParams{
				WorkspaceID:       workspaceID,
				AccountID:         accountID,
				VipEmailsJson:     vipEmailsJSON,
				OnlyUnread:        boolToInt64(params.Unread),
				OnlyStarred:       boolToInt64(params.Starred),
				OnlyHasAttachment: boolToInt64(params.HasAttachment),
				BeforeSortAt:      beforeSortAt,
				BeforeID:          beforeID,
				PageSize:          int64(normLimit + 1),
			})
		} else {
			headRows, qerr = q.ListMailViewConversationHeadsBefore(ctx, sqlcgen.ListMailViewConversationHeadsBeforeParams{
				ViewID:            viewID,
				WorkspaceID:       workspaceID,
				AccountID:         accountID,
				ExcludeSent:       boolToInt64(!isRuleView),
				OnlyUnread:        boolToInt64(params.Unread),
				OnlyStarred:       boolToInt64(params.Starred),
				OnlyHasAttachment: boolToInt64(params.HasAttachment),
				BeforeSortAt:      beforeSortAt,
				BeforeID:          beforeID,
				PageSize:          int64(normLimit + 1),
			})
		}
		if qerr != nil {
			return qerr
		}
		threadIDs = make([]string, 0, len(headRows))
		for _, r := range headRows {
			if r.ThreadID != "" {
				threadIDs = append(threadIDs, r.ThreadID)
			}
		}
		for _, chunk := range chunks(threadIDs) {
			statsRows, serr := q.ListMailConversationStats(ctx, sqlcgen.ListMailConversationStatsParams{
				WorkspaceID:   workspaceID,
				ThreadIds:     chunk,
				IncludeHidden: 0,
			})
			if serr != nil {
				return serr
			}
			for _, sr := range statsRows {
				byThread[sr.ThreadID] = append(byThread[sr.ThreadID], sr)
			}
		}
		if len(threadIDs) > 0 {
			draftByThread, qerr = listThreadDraftSummariesTx(ctx, tx, workspaceID, threadIDs)
			if qerr != nil {
				return qerr
			}
			sc := triageScope{view: ViewAllMail}
			canMoveToInbox = map[string]bool{}
			for _, chunk := range chunks(threadIDs) {
				triageRows, terr := q.ListMailTriageMessagesByThreads(ctx, sqlcgen.ListMailTriageMessagesByThreadsParams{
					WorkspaceID: workspaceID,
					ThreadIds:   chunk,
				})
				if terr != nil {
					return terr
				}
				for _, tr := range triageRows {
					if sc.holds(tr.MailMessage, tr.FolderRole) && moveSourceAllowed(ActionMoveToInbox, tr.FolderRole) {
						canMoveToInbox[tr.MailMessage.ThreadID] = true
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		return pagination.Page[MailConversationSummary]{}, err
	}

	items := make([]MailConversationSummary, 0, len(headRows))
	for _, r := range headRows {
		stats := byThread[r.ThreadID]
		item := conversationSummary(r, stats)
		item.CanMoveToInbox = canMoveToInbox[r.ThreadID]
		if r.IsDraft == 0 || len(stats) > 0 {
			if ds, ok := draftByThread[r.ThreadID]; ok {
				item.HasDraft = true
				item.DraftCount = ds.Count
				item.DraftID = ds.DraftID
				item.DraftSnippet = ds.Snippet
				item.DraftUpdatedAt = ds.UpdatedAt
			}
		}
		items = append(items, item)
	}
	return pagination.BuildPage(items, normLimit, func(c MailConversationSummary) pagination.Cursor {
		return encodeMailCursor(false, "", c.SortAt, c.LatestID)
	})
}

// ApplyViewOverride applies a manual_add, manual_remove, or clear override for
// params.ViewID across the named messages and/or conversations. Manual
// overrides are stored in mail_view_overrides keyed by view_override_key so
// they survive local moves, external IMAP moves, and UIDVALIDITY resets.
func (s *Service) ApplyViewOverride(ctx context.Context, workspaceID, userID string, params ApplyViewOverrideParams) (MailViewOverrideResult, error) {
	viewID := strings.TrimSpace(params.ViewID)
	if viewID == MailViewVIP {
		return MailViewOverrideResult{}, fmt.Errorf("%w: VIP is managed via VIP senders, not manual message overrides", ErrInvalidMailView)
	}
	isRuleView := false
	switch {
	case isValidMaterializedBuiltInViewID(viewID):
	case id.IsValid(id.PrefixMailRule, viewID):
		isRuleView = true
	default:
		return MailViewOverrideResult{}, ErrMailViewNotFound
	}
	switch params.Action {
	case MailViewOverrideAdd, MailViewOverrideRemove, MailViewOverrideClear:
	default:
		return MailViewOverrideResult{}, fmt.Errorf("%w: unsupported override action %q", ErrInvalidMailView, params.Action)
	}
	if len(params.MessageIDs) == 0 && len(params.ConversationIDs) == 0 {
		return MailViewOverrideResult{}, fmt.Errorf("%w: name at least one message or conversation", ErrInvalidMailView)
	}
	for _, mid := range params.MessageIDs {
		if !id.IsValid(id.PrefixMessage, mid) {
			return MailViewOverrideResult{}, ErrMessageNotFound
		}
	}
	for _, tid := range params.ConversationIDs {
		if !id.IsValid(id.PrefixThread, tid) {
			return MailViewOverrideResult{}, ErrConversationNotFound
		}
	}

	isExcludedRole := isViewExcludedFolderRole
	if isRuleView {
		isExcludedRole = isRuleViewExcludedFolderRole
	}

	var (
		res    MailViewOverrideResult
		change wsync.Change
	)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		if isRuleView {
			if err := requireEnabledRuleViewTx(ctx, q, workspaceID, viewID); err != nil {
				return err
			}
		}

		var targets []sqlcgen.MailMessage
		seenMsg := make(map[string]bool)
		addTarget := func(m sqlcgen.MailMessage) {
			if seenMsg[m.ID] {
				return
			}
			seenMsg[m.ID] = true
			targets = append(targets, m)
		}

		if len(params.MessageIDs) > 0 {
			got, err := q.ListMailTriageMessagesByIDs(ctx, sqlcgen.ListMailTriageMessagesByIDsParams{
				WorkspaceID: workspaceID,
				Ids:         params.MessageIDs,
			})
			if err != nil {
				return err
			}
			byID := make(map[string]sqlcgen.ListMailTriageMessagesByIDsRow, len(got))
			for _, g := range got {
				byID[g.MailMessage.ID] = g
			}
			for _, mid := range params.MessageIDs {
				g, ok := byID[mid]
				if !ok {
					return ErrMessageNotFound
				}
				if g.MailMessage.IsDraft != 0 || isExcludedRole(g.FolderRole) {
					if isRuleView {
						return fmt.Errorf("%w: messages in Trash, Spam, or Drafts cannot be modified in Rule-backed Mail Views", ErrInvalidMailView)
					}
					return fmt.Errorf("%w: messages in Trash, Spam, Drafts, or Sent cannot be modified in incoming Mail Views", ErrInvalidMailView)
				}
				addTarget(g.MailMessage)
			}
		}

		for _, tid := range params.ConversationIDs {
			resolvedTID, err := resolveThreadIDForOverrideTx(ctx, q, workspaceID, tid)
			if err != nil {
				return err
			}
			rows, err := q.ListActiveThreadMessagesForView(ctx, sqlcgen.ListActiveThreadMessagesForViewParams{
				ViewID:      viewID,
				WorkspaceID: workspaceID,
				ThreadID:    resolvedTID,
				ExcludeSent: boolToInt64(!isRuleView),
			})
			if err != nil {
				return err
			}
			if len(rows) == 0 {
				continue
			}
			switch params.Action {
			case MailViewOverrideAdd:
				// Grouped Add targets the newest active eligible message in the thread.
				addTarget(rows[0].MailMessage)
			case MailViewOverrideRemove:
				// Grouped Remove writes manual_remove on every active message currently in the view
				// so the conversation reliably leaves the view.
				for _, r := range rows {
					if r.MembershipSource == MailViewSourceAuto || r.MembershipSource == MailViewSourceManualAdd {
						addTarget(r.MailMessage)
					}
				}
			case MailViewOverrideClear:
				for _, r := range rows {
					addTarget(r.MailMessage)
				}
			}
		}

		type keyRef struct {
			accountID string
			key       string
		}
		seenKeys := make(map[keyRef]bool, len(targets))
		updatedMsgIDs := make([]string, 0, len(targets))
		updatedMsgSet := make(map[string]bool, len(targets))
		previous := make([]MailViewOverridePreviousState, 0, len(targets))

		enabledViewRules, err := loadEnabledRulesForViewsTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}

		for _, msg := range targets {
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
			kr := keyRef{accountID: msg.MailAccountID, key: overrideKey}
			if seenKeys[kr] {
				continue
			}
			seenKeys[kr] = true

			prevOverride := ""
			if existingOv, err := q.GetMailViewOverride(ctx, sqlcgen.GetMailViewOverrideParams{
				WorkspaceID:     workspaceID,
				MailAccountID:   msg.MailAccountID,
				ViewID:          viewID,
				ViewOverrideKey: overrideKey,
			}); err == nil {
				prevOverride = existingOv.Action
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			previous = append(previous, MailViewOverridePreviousState{
				AccountID:        msg.MailAccountID,
				MessageID:        msg.ID,
				ViewOverrideKey:  overrideKey,
				PreviousOverride: prevOverride,
			})

			if params.Action == MailViewOverrideClear {
				if _, err := q.DeleteMailViewOverride(ctx, sqlcgen.DeleteMailViewOverrideParams{
					WorkspaceID:     workspaceID,
					MailAccountID:   msg.MailAccountID,
					ViewID:          viewID,
					ViewOverrideKey: overrideKey,
				}); err != nil {
					return err
				}
			} else {
				if err := q.UpsertMailViewOverride(ctx, sqlcgen.UpsertMailViewOverrideParams{
					WorkspaceID:     workspaceID,
					MailAccountID:   msg.MailAccountID,
					ViewID:          viewID,
					ViewOverrideKey: overrideKey,
					Action:          params.Action,
					UpdatedAt:       nowStr,
				}); err != nil {
					return err
				}
			}

			copies, err := q.ListMailMessagesByViewOverrideKey(ctx, sqlcgen.ListMailMessagesByViewOverrideKeyParams{
				WorkspaceID:     workspaceID,
				MailAccountID:   msg.MailAccountID,
				ViewOverrideKey: overrideKey,
			})
			if err != nil {
				return err
			}
			for _, cp := range copies {
				if cp.MailMessage.IsDraft != 0 || isExcludedRole(cp.FolderRole) {
					continue
				}
				if _, err := s.classifyAndSyncMessageViewsWithRulesTx(ctx, q, workspaceID, cp.MailMessage, cp.FolderRole, enabledViewRules, nowStr); err != nil {
					return err
				}
				if !updatedMsgSet[cp.MailMessage.ID] {
					updatedMsgSet[cp.MailMessage.ID] = true
					updatedMsgIDs = append(updatedMsgIDs, cp.MailMessage.ID)
				}
			}
		}

		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_view",
			ResourceID:   viewID,
			Op:           wsync.OpUpsert,
		})
		if err != nil {
			return err
		}
		change = ch
		res = MailViewOverrideResult{
			ViewID:     viewID,
			Action:     params.Action,
			MessageIDs: updatedMsgIDs,
			Previous:   previous,
		}
		return nil
	})
	if err != nil {
		return MailViewOverrideResult{}, err
	}
	if s.syncSvc != nil && change.Seq != 0 {
		s.syncSvc.NotifyChange(change)
	}
	s.publishViewCounts(ctx, workspaceID, singleOverrideAccountID(res.Previous))
	return res, nil
}

// UndoViewOverride restores exact prior override states (manual_add,
// manual_remove, or cleared auto classification) returned by ApplyViewOverride.
func (s *Service) UndoViewOverride(ctx context.Context, workspaceID, userID string, params UndoViewOverrideParams) (MailViewOverrideResult, error) {
	viewID := strings.TrimSpace(params.ViewID)
	if viewID == MailViewVIP {
		return MailViewOverrideResult{}, fmt.Errorf("%w: VIP is managed via VIP senders, not manual message overrides", ErrInvalidMailView)
	}
	isRuleView := false
	switch {
	case isValidMaterializedBuiltInViewID(viewID):
	case id.IsValid(id.PrefixMailRule, viewID):
		isRuleView = true
	default:
		return MailViewOverrideResult{}, ErrMailViewNotFound
	}
	if len(params.Items) == 0 {
		return MailViewOverrideResult{}, fmt.Errorf("%w: provide at least one item to undo", ErrInvalidMailView)
	}
	for _, it := range params.Items {
		switch it.PreviousOverride {
		case "", MailViewOverrideAdd, MailViewOverrideRemove:
		default:
			return MailViewOverrideResult{}, fmt.Errorf("%w: invalid previous_override %q", ErrInvalidMailView, it.PreviousOverride)
		}
		if it.MessageID != "" && !id.IsValid(id.PrefixMessage, it.MessageID) {
			return MailViewOverrideResult{}, ErrMessageNotFound
		}
		if it.MessageID == "" {
			if !id.IsValid(id.PrefixMailAccount, it.AccountID) {
				return MailViewOverrideResult{}, ErrAccountNotFound
			}
			if strings.TrimSpace(it.ViewOverrideKey) == "" {
				return MailViewOverrideResult{}, fmt.Errorf("%w: provide message_id or account_id + view_override_key", ErrInvalidMailView)
			}
		}
	}

	isExcludedRole := isViewExcludedFolderRole
	if isRuleView {
		isExcludedRole = isRuleViewExcludedFolderRole
	}

	var (
		res    MailViewOverrideResult
		change wsync.Change
	)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		if isRuleView {
			if err := requireEnabledRuleViewTx(ctx, q, workspaceID, viewID); err != nil {
				return err
			}
		}

		updatedMsgIDs := make([]string, 0, len(params.Items))
		updatedMsgSet := make(map[string]bool, len(params.Items))
		previous := make([]MailViewOverridePreviousState, 0, len(params.Items))

		enabledViewRules, err := loadEnabledRulesForViewsTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}

		for _, it := range params.Items {
			var accountID, overrideKey, repMsgID string
			if it.MessageID != "" {
				msg, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
					WorkspaceID: workspaceID,
					ID:          it.MessageID,
				})
				if err == nil {
					accountID = msg.MailAccountID
					overrideKey = ensureMessageViewOverrideKey(msg)
					repMsgID = msg.ID
					if msg.ViewOverrideKey == "" && overrideKey != "" {
						if err := q.BackfillMailMessageViewColumns(ctx, sqlcgen.BackfillMailMessageViewColumnsParams{
							ViewOverrideKey:   overrideKey,
							HasCalendarInvite: msg.HasCalendarInvite,
							WorkspaceID:       workspaceID,
							ID:                msg.ID,
						}); err != nil {
							return err
						}
					}
				} else if errors.Is(err, sql.ErrNoRows) && it.AccountID != "" && strings.TrimSpace(it.ViewOverrideKey) != "" {
					if !id.IsValid(id.PrefixMailAccount, it.AccountID) {
						return ErrMessageNotFound
					}
					if _, aerr := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
						WorkspaceID: workspaceID,
						ID:          it.AccountID,
					}); errors.Is(aerr, sql.ErrNoRows) {
						return ErrMessageNotFound
					} else if aerr != nil {
						return aerr
					}
					accountID = it.AccountID
					overrideKey = strings.TrimSpace(it.ViewOverrideKey)
					repMsgID = it.MessageID
				} else if errors.Is(err, sql.ErrNoRows) {
					return ErrMessageNotFound
				} else {
					return err
				}
			} else {
				if _, aerr := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
					WorkspaceID: workspaceID,
					ID:          it.AccountID,
				}); errors.Is(aerr, sql.ErrNoRows) {
					return ErrAccountNotFound
				} else if aerr != nil {
					return aerr
				}
				accountID = it.AccountID
				overrideKey = strings.TrimSpace(it.ViewOverrideKey)
			}

			currentOverride := ""
			if existingOv, err := q.GetMailViewOverride(ctx, sqlcgen.GetMailViewOverrideParams{
				WorkspaceID:     workspaceID,
				MailAccountID:   accountID,
				ViewID:          viewID,
				ViewOverrideKey: overrideKey,
			}); err == nil {
				currentOverride = existingOv.Action
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			previous = append(previous, MailViewOverridePreviousState{
				AccountID:        accountID,
				MessageID:        repMsgID,
				ViewOverrideKey:  overrideKey,
				PreviousOverride: currentOverride,
			})

			if it.PreviousOverride == "" {
				if _, err := q.DeleteMailViewOverride(ctx, sqlcgen.DeleteMailViewOverrideParams{
					WorkspaceID:     workspaceID,
					MailAccountID:   accountID,
					ViewID:          viewID,
					ViewOverrideKey: overrideKey,
				}); err != nil {
					return err
				}
			} else {
				if err := q.UpsertMailViewOverride(ctx, sqlcgen.UpsertMailViewOverrideParams{
					WorkspaceID:     workspaceID,
					MailAccountID:   accountID,
					ViewID:          viewID,
					ViewOverrideKey: overrideKey,
					Action:          it.PreviousOverride,
					UpdatedAt:       nowStr,
				}); err != nil {
					return err
				}
			}

			copies, err := q.ListMailMessagesByViewOverrideKey(ctx, sqlcgen.ListMailMessagesByViewOverrideKeyParams{
				WorkspaceID:     workspaceID,
				MailAccountID:   accountID,
				ViewOverrideKey: overrideKey,
			})
			if err != nil {
				return err
			}
			for _, cp := range copies {
				if cp.MailMessage.IsDraft != 0 || isExcludedRole(cp.FolderRole) {
					continue
				}
				if _, err := s.classifyAndSyncMessageViewsWithRulesTx(ctx, q, workspaceID, cp.MailMessage, cp.FolderRole, enabledViewRules, nowStr); err != nil {
					return err
				}
				if !updatedMsgSet[cp.MailMessage.ID] {
					updatedMsgSet[cp.MailMessage.ID] = true
					updatedMsgIDs = append(updatedMsgIDs, cp.MailMessage.ID)
				}
			}
		}

		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_view",
			ResourceID:   viewID,
			Op:           wsync.OpUpsert,
		})
		if err != nil {
			return err
		}
		change = ch
		res = MailViewOverrideResult{
			ViewID:     viewID,
			Action:     "undo",
			MessageIDs: updatedMsgIDs,
			Previous:   previous,
		}
		return nil
	})
	if err != nil {
		return MailViewOverrideResult{}, err
	}
	if s.syncSvc != nil && change.Seq != 0 {
		s.syncSvc.NotifyChange(change)
	}
	s.publishViewCounts(ctx, workspaceID, singleOverrideAccountID(res.Previous))
	return res, nil
}

func singleOverrideAccountID(items []MailViewOverridePreviousState) string {
	var acctID string
	for _, it := range items {
		if it.AccountID == "" {
			continue
		}
		if acctID == "" {
			acctID = it.AccountID
		} else if acctID != it.AccountID {
			return ""
		}
	}
	return acctID
}

func resolveThreadIDForOverrideTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, threadID string) (string, error) {
	rows, err := q.ListMailTriageMessagesByThreads(ctx, sqlcgen.ListMailTriageMessagesByThreadsParams{
		WorkspaceID: workspaceID,
		ThreadIds:   []string{threadID},
	})
	if err != nil {
		return "", err
	}
	if len(rows) > 0 {
		return threadID, nil
	}
	target, err := q.GetMailThreadAlias(ctx, sqlcgen.GetMailThreadAliasParams{
		WorkspaceID: workspaceID,
		OldThreadID: threadID,
	})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && target == threadID) {
		return "", ErrConversationNotFound
	}
	if err != nil {
		return "", err
	}
	rows, err = q.ListMailTriageMessagesByThreads(ctx, sqlcgen.ListMailTriageMessagesByThreadsParams{
		WorkspaceID: workspaceID,
		ThreadIds:   []string{target},
	})
	if err != nil {
		return "", err
	}
	if len(rows) == 0 {
		return "", ErrConversationNotFound
	}
	return target, nil
}

// activeViewsForMessagesTx loads active Mail View IDs for the given message IDs.
func activeViewsForMessagesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, messageIDs []string) (map[string][]string, error) {
	out := make(map[string][]string)
	if len(messageIDs) == 0 {
		return out, nil
	}
	unique := slices.Clone(messageIDs)
	slices.Sort(unique)
	unique = slices.Compact(unique)
	hasRuleView := false
	for _, chunk := range chunks(unique) {
		rows, err := q.ListActiveMailViewIDsForMessages(ctx, sqlcgen.ListActiveMailViewIDsForMessagesParams{
			WorkspaceID: workspaceID,
			MessageIds:  chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			if id.IsValid(id.PrefixMailRule, r.ViewID) {
				hasRuleView = true
			}
			out[r.MessageID] = append(out[r.MessageID], r.ViewID)
		}
	}
	var ruleRank map[string]int
	if hasRuleView {
		rvRows, err := q.ListEnabledRuleViews(ctx, workspaceID)
		if err != nil {
			return nil, err
		}
		ruleRank = make(map[string]int, len(rvRows))
		for i, rv := range rvRows {
			ruleRank[rv.ID] = i
		}
	}
	for mid, vids := range out {
		out[mid] = sortMailViewIDsWithRuleRank(vids, ruleRank)
	}
	return out, nil
}

func sortMailViewIDsWithRuleRank(ids []string, ruleRank map[string]int) []string {
	if len(ids) <= 1 {
		return ids
	}
	builtInRank := func(viewID string) int {
		switch viewID {
		case MailViewVIP:
			return 0
		case MailViewInvites:
			return 1
		case MailViewNotifications:
			return 2
		case MailViewNewsletters:
			return 3
		case MailViewPurchases:
			return 4
		default:
			return 5
		}
	}
	slices.SortFunc(ids, func(a, b string) int {
		ra, rb := builtInRank(a), builtInRank(b)
		if ra != rb {
			return ra - rb
		}
		if ra == 5 && ruleRank != nil {
			pa, oka := ruleRank[a]
			pb, okb := ruleRank[b]
			if oka && okb && pa != pb {
				return pa - pb
			}
		}
		return strings.Compare(a, b)
	})
	return slices.Compact(ids)
}

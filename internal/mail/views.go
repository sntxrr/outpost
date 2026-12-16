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
	UnreadMessages      int64  `json:"unread_messages" doc:"Live unread message count in this view, counting only mail the view shows (Inbox mail, plus a Rule-backed view's destination folder)."`
	UnreadConversations int64  `json:"unread_conversations" doc:"Live count of distinct unread conversations in this view, counting only mail the view shows (Inbox mail, plus a Rule-backed view's destination folder)."`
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
	ViewID              string
	Action              string
	MessageIDs          []string
	ConversationIDs     []string
	SkipLearningSenders []string
}

// MailViewOverridePreviousState captures the prior override state of one
// message/key so Undo can restore exact manual_add / manual_remove / auto state.
type MailViewOverridePreviousState struct {
	AccountID        string `json:"account_id" doc:"Mail Account identifier (mac_...)."`
	MessageID        string `json:"message_id" doc:"Representative message identifier (msg_...)."`
	ViewOverrideKey  string `json:"view_override_key" doc:"Move-resilient key for this message."`
	PreviousOverride string `json:"previous_override" enum:",manual_add,manual_remove" doc:"Override stored before this action (empty when automatic classification applied)."`
}

// MailPurchaseSenderFeedbackPreviousState captures the prior exact-sender
// Purchases learning bias level so Undo can restore both bias_level and
// auto memberships cleanly.
type MailPurchaseSenderFeedbackPreviousState struct {
	SenderAddress     string `json:"sender_address" maxLength:"320" doc:"Normalized exact sender email address whose Purchases learning bias changed."`
	PreviousBiasLevel int    `json:"previous_bias_level" minimum:"-2" maximum:"2" doc:"Bias level (-2..+2, 0 for neutral) stored before this action."`
}

// MailViewOverrideResult is returned by POST /api/v1/mail/views/{id}/overrides
// and POST /api/v1/mail/views/{id}/overrides/undo.
type MailViewOverrideResult struct {
	ViewID                 string                                    `json:"view_id" doc:"Mail View identifier that was updated."`
	Action                 string                                    `json:"action" enum:"manual_add,manual_remove,clear,undo" doc:"Applied override action."`
	MessageIDs             []string                                  `json:"message_ids" nullable:"false" doc:"Every active message (msg_...) whose view membership was updated."`
	Previous               []MailViewOverridePreviousState           `json:"previous" nullable:"false" doc:"Per-message previous override states for Undo."`
	SenderFeedbackPrevious []MailPurchaseSenderFeedbackPreviousState `json:"sender_feedback_previous,omitempty" doc:"Prior exact-sender Purchases learning bias levels for Undo."`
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
	ViewID         string
	Items          []UndoViewOverrideItem
	SenderFeedback []MailPurchaseSenderFeedbackPreviousState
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

// classifyAndSyncMessageViewsTx evaluates built-in Mail Views (on
// non-Trash/Spam/Drafts/Sent folders) and enabled Rule-backed Mail Views (on
// non-Trash/Spam/Drafts folders) for one message inside the caller's write
// transaction, honoring surviving mail_view_overrides rows keyed by
// (workspace_id, mail_account_id, view_override_key). Memberships are kept
// for mail outside Inbox so it reappears when moved back; the list and count
// queries show only Inbox mail (plus a rule's own filing folder for its view).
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
		includeShipping, perr := readMailPurchasesIncludeShippingTx(ctx, q, workspaceID)
		if perr != nil {
			return nil, perr
		}
		biasLevel, ferr := getPurchaseSenderFeedbackTx(ctx, q, workspaceID, msg.FromAddress)
		if ferr != nil {
			return nil, ferr
		}
		autoPurchases, shippingToNotif := EvaluatePurchaseDecision(
			msg.FromAddress,
			int(msg.PurchaseBaseScore),
			int(msg.ShippingBaseScore),
			biasLevel,
			includeShipping,
		)
		switch overrideByView[MailViewPurchases] {
		case MailViewSourceManualAdd:
			shippingToNotif = false
		case MailViewSourceManualRemove:
			autoPurchases = false
		}
		autoList := ClassifyBuiltInViews(BuiltInViewClassificationInput{
			HasCalendarInvite:             msg.HasCalendarInvite != 0,
			FromAddress:                   msg.FromAddress,
			ListID:                        msg.ListID,
			ListUnsubscribe:               msg.ListUnsubscribe,
			AutoSubmittedKind:             msg.AutoSubmittedKind,
			AutoMatchedPurchases:          autoPurchases,
			ShippingRoutedToNotifications: shippingToNotif,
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

func readMailPurchasesIncludeShippingTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (bool, error) {
	row, err := q.GetPreferences(ctx, workspaceID)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return true, nil
	case err != nil:
		return false, err
	default:
		var doc struct {
			MailPurchasesIncludeShipping *bool `json:"mail_purchases_include_shipping"`
		}
		if json.Unmarshal([]byte(row.Document), &doc) == nil && doc.MailPurchasesIncludeShipping != nil {
			return *doc.MailPurchasesIncludeShipping, nil
		}
		return true, nil
	}
}

func getPurchaseSenderFeedbackTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, fromAddr string) (int, error) {
	sender := normalizePurchaseFeedbackSender(fromAddr)
	if sender == "" {
		return 0, nil
	}
	row, err := q.GetMailPurchaseSenderFeedback(ctx, sqlcgen.GetMailPurchaseSenderFeedbackParams{
		WorkspaceID:   workspaceID,
		SenderAddress: sender,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return int(row.BiasLevel), nil
}

// syncPurchasesAndNotificationsForMessageTx re-evaluates ONLY Purchases and
// Notifications memberships for one active incoming message using its stored
// base scores, includeShipping, and preloaded feedbackMap, preserving every
// manual_add and manual_remove override in mail_view_overrides.
func (s *Service) syncPurchasesAndNotificationsForMessageTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	msg sqlcgen.MailMessage,
	includeShipping bool,
	feedbackMap map[string]int,
	nowStr string,
) ([]string, error) {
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

	sender := normalizePurchaseFeedbackSender(msg.FromAddress)
	biasLevel := 0
	if feedbackMap != nil {
		biasLevel = feedbackMap[sender]
	} else if sender != "" {
		var ferr error
		biasLevel, ferr = getPurchaseSenderFeedbackTx(ctx, q, workspaceID, sender)
		if ferr != nil {
			return nil, ferr
		}
	}

	autoPurchases, shippingToNotif := EvaluatePurchaseDecision(
		msg.FromAddress,
		int(msg.PurchaseBaseScore),
		int(msg.ShippingBaseScore),
		biasLevel,
		includeShipping,
	)
	switch overrideByView[MailViewPurchases] {
	case MailViewSourceManualAdd:
		shippingToNotif = false
	case MailViewSourceManualRemove:
		autoPurchases = false
	}
	autoList := ClassifyBuiltInViews(BuiltInViewClassificationInput{
		HasCalendarInvite:             msg.HasCalendarInvite != 0,
		FromAddress:                   msg.FromAddress,
		ListID:                        msg.ListID,
		ListUnsubscribe:               msg.ListUnsubscribe,
		AutoSubmittedKind:             msg.AutoSubmittedKind,
		AutoMatchedPurchases:          autoPurchases,
		ShippingRoutedToNotifications: shippingToNotif,
	})
	autoSet := make(map[string]bool, len(autoList))
	for _, vid := range autoList {
		autoSet[vid] = true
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

	var changed []string
	for _, vid := range []string{MailViewPurchases, MailViewNotifications} {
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

// ListViewMessages returns a keyset-paginated slice of messages belonging to
// params.ViewID across all Mail Accounts (or one account), matching All Mail
// filter chips (unread, starred, has_attachment). Built-in views list Inbox
// mail only; a Rule-backed view also lists mail in the folder its rule files
// mail into.
func (s *Service) ListViewMessages(ctx context.Context, workspaceID string, params ListViewMessagesParams) (pagination.Page[MailMessageSummary], error) {
	normLimit, err := pagination.NormalizeLimit(params.Limit)
	if err != nil {
		return pagination.Page[MailMessageSummary]{}, fmt.Errorf("%w: %v", ErrInvalidMailView, err)
	}
	viewID, accountID, beforeSortAt, beforeID, _, err := s.resolveViewListFilter(ctx, workspaceID, params.ViewID, params.AccountID, params.Cursor)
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
// at least one matching message in params.ViewID's folder scope (see
// ListViewMessages), matching All Mail filter chips (unread, starred,
// has_attachment).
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
		}
		// Move to Inbox applies only to Rule-backed views, whose rows can live in
		// the folder the rule files mail into. Built-in views show Inbox mail
		// only, so their rows never offer it.
		if len(threadIDs) > 0 && isRuleView {
			ruleRow, rerr := requireRuleTx(ctx, q, workspaceID, viewID)
			if errors.Is(rerr, ErrRuleNotFound) {
				// The rule was deleted after the view was resolved.
				return ErrMailViewNotFound
			}
			if rerr != nil {
				return rerr
			}
			viewScope := ruleViewScopeFromActions(decodeRuleActions(ruleRow.ActionsJson))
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
					if tr.FolderRole != RoleInbox &&
						tr.MailMessage.IsDraft == 0 &&
						viewScope.shows(tr.MailMessage.FolderID, tr.FolderRole) &&
						sc.holds(tr.MailMessage, tr.FolderRole) &&
						moveSourceAllowed(ActionMoveToInbox, tr.FolderRole) {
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
		res     MailViewOverrideResult
		changes []wsync.Change
	)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changes = changes[:0]
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		var ruleScope ruleViewScope
		if isRuleView {
			if err := requireEnabledRuleViewTx(ctx, q, workspaceID, viewID); err != nil {
				return err
			}
			ruleRow, err := requireRuleTx(ctx, q, workspaceID, viewID)
			if err != nil {
				return err
			}
			ruleScope = ruleViewScopeFromActions(decodeRuleActions(ruleRow.ActionsJson))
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
				if isRuleView {
					if g.MailMessage.IsDraft != 0 || !ruleScope.shows(g.MailMessage.FolderID, g.FolderRole) {
						return fmt.Errorf("%w: only messages in Inbox or in the folder this rule files mail into can be modified in its Mail View", ErrInvalidMailView)
					}
				} else if g.MailMessage.IsDraft != 0 || !builtInViewShowsFolderRole(g.FolderRole) {
					return fmt.Errorf("%w: only messages in Inbox can be modified in built-in Mail Views", ErrInvalidMailView)
				}
				addTarget(g.MailMessage)
			}
		}

		conversationInView := false
		for _, tid := range params.ConversationIDs {
			resolvedTID, err := resolveThreadIDForOverrideTx(ctx, q, workspaceID, tid)
			if err != nil {
				return err
			}
			rows, err := q.ListActiveThreadMessagesForView(ctx, sqlcgen.ListActiveThreadMessagesForViewParams{
				ViewID:      viewID,
				WorkspaceID: workspaceID,
				ThreadID:    resolvedTID,
			})
			if err != nil {
				return err
			}
			if len(rows) == 0 {
				continue
			}
			conversationInView = true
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
		// A conversation with no message the view can show (all of it archived
		// or filed in another folder) cannot be changed here. Refuse it rather
		// than answer success for a change that did nothing.
		if len(params.ConversationIDs) > 0 && !conversationInView && len(params.MessageIDs) == 0 {
			if isRuleView {
				return fmt.Errorf("%w: only conversations in Inbox or in the folder this rule files mail into can be modified in its Mail View", ErrInvalidMailView)
			}
			return fmt.Errorf("%w: only conversations in Inbox can be modified in built-in Mail Views", ErrInvalidMailView)
		}

		type keyRef struct {
			accountID string
			key       string
		}
		seenKeys := make(map[keyRef]bool, len(targets))
		updatedMsgIDs := make([]string, 0, len(targets))
		updatedMsgSet := make(map[string]bool, len(targets))
		previous := make([]MailViewOverridePreviousState, 0, len(targets))
		touchedViewSet := map[string]bool{viewID: true}

		// Exact-sender Purchases feedback learning (1 step per unique sender per bulk action).
		var senderFeedbackPrev []MailPurchaseSenderFeedbackPreviousState
		var updatedSenders []string
		updatedSenderBias := map[string]int{}
		if viewID == MailViewPurchases && (params.Action == MailViewOverrideAdd || params.Action == MailViewOverrideRemove) {
			skipSenders := make(map[string]bool, len(params.SkipLearningSenders))
			for _, rawSender := range params.SkipLearningSenders {
				if norm := normalizePurchaseFeedbackSender(rawSender); norm != "" {
					skipSenders[norm] = true
				}
			}
			seenSenders := make(map[string]bool, len(targets))
			for _, msg := range targets {
				sender := normalizePurchaseFeedbackSender(msg.FromAddress)
				if sender == "" || seenSenders[sender] || skipSenders[sender] {
					continue
				}
				seenSenders[sender] = true
				curBias, ferr := getPurchaseSenderFeedbackTx(ctx, q, workspaceID, sender)
				if ferr != nil {
					return ferr
				}
				nextBias := NextPurchaseFeedbackBias(sender, curBias, params.Action)
				senderFeedbackPrev = append(senderFeedbackPrev, MailPurchaseSenderFeedbackPreviousState{
					SenderAddress:     sender,
					PreviousBiasLevel: curBias,
				})
				if nextBias != curBias {
					if nextBias == 0 {
						if _, derr := q.DeleteMailPurchaseSenderFeedback(ctx, sqlcgen.DeleteMailPurchaseSenderFeedbackParams{
							WorkspaceID:   workspaceID,
							SenderAddress: sender,
						}); derr != nil {
							return derr
						}
					} else {
						if uerr := q.UpsertMailPurchaseSenderFeedback(ctx, sqlcgen.UpsertMailPurchaseSenderFeedbackParams{
							WorkspaceID:   workspaceID,
							SenderAddress: sender,
							BiasLevel:     int64(nextBias),
							UpdatedAt:     nowStr,
						}); uerr != nil {
							return uerr
						}
					}
					updatedSenders = append(updatedSenders, sender)
					updatedSenderBias[sender] = nextBias
				}
			}
		}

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
				changedViews, cerr := s.classifyAndSyncMessageViewsWithRulesTx(ctx, q, workspaceID, cp.MailMessage, cp.FolderRole, enabledViewRules, nowStr)
				if cerr != nil {
					return cerr
				}
				for _, vid := range changedViews {
					touchedViewSet[vid] = true
				}
				if !updatedMsgSet[cp.MailMessage.ID] {
					updatedMsgSet[cp.MailMessage.ID] = true
					updatedMsgIDs = append(updatedMsgIDs, cp.MailMessage.ID)
				}
			}
		}

		// Immediate local auto re-score for each sender whose Purchases learning
		// bias changed (never overwriting per-message manual overrides).
		if len(updatedSenders) > 0 {
			includeShipping, perr := readMailPurchasesIncludeShippingTx(ctx, q, workspaceID)
			if perr != nil {
				return perr
			}
			for _, sender := range updatedSenders {
				senderRows, serr := q.ListActiveIncomingMailMessagesBySender(ctx, sqlcgen.ListActiveIncomingMailMessagesBySenderParams{
					WorkspaceID:   workspaceID,
					SenderAddress: sender,
				})
				if serr != nil {
					return serr
				}
				for _, sr := range senderRows {
					changedViews, cerr := s.syncPurchasesAndNotificationsForMessageTx(
						ctx, q, workspaceID, sr.MailMessage, includeShipping, updatedSenderBias, nowStr,
					)
					if cerr != nil {
						return cerr
					}
					for _, vid := range changedViews {
						touchedViewSet[vid] = true
					}
					if len(changedViews) > 0 && !updatedMsgSet[sr.MailMessage.ID] {
						updatedMsgSet[sr.MailMessage.ID] = true
						updatedMsgIDs = append(updatedMsgIDs, sr.MailMessage.ID)
					}
				}
			}
		}

		for _, vid := range sortedKeys(touchedViewSet) {
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "mail",
				ResourceType: "mail_view",
				ResourceID:   vid,
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			changes = append(changes, ch)
		}
		res = MailViewOverrideResult{
			ViewID:                 viewID,
			Action:                 params.Action,
			MessageIDs:             updatedMsgIDs,
			Previous:               previous,
			SenderFeedbackPrevious: senderFeedbackPrev,
		}
		return nil
	})
	if err != nil {
		return MailViewOverrideResult{}, err
	}
	if s.syncSvc != nil {
		for _, ch := range changes {
			if ch.Seq != 0 {
				s.syncSvc.NotifyChange(ch)
			}
		}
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

	for _, fb := range params.SenderFeedback {
		if fb.PreviousBiasLevel < -2 || fb.PreviousBiasLevel > 2 {
			return MailViewOverrideResult{}, fmt.Errorf("%w: invalid previous_bias_level %d", ErrInvalidMailView, fb.PreviousBiasLevel)
		}
	}

	isExcludedRole := isViewExcludedFolderRole
	if isRuleView {
		isExcludedRole = isRuleViewExcludedFolderRole
	}

	var (
		res     MailViewOverrideResult
		changes []wsync.Change
	)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changes = changes[:0]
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
		touchedViewSet := map[string]bool{viewID: true}

		enabledViewRules, err := loadEnabledRulesForViewsTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}

		type undoneCopy struct {
			msg        sqlcgen.MailMessage
			folderRole string
		}
		var undoneCopies []undoneCopy
		undoneSenders := make(map[string]bool, len(params.Items))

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
					if s := normalizePurchaseFeedbackSender(msg.FromAddress); s != "" {
						undoneSenders[s] = true
					}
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
				if s := normalizePurchaseFeedbackSender(cp.MailMessage.FromAddress); s != "" {
					undoneSenders[s] = true
				}
				if cp.MailMessage.IsDraft != 0 || isExcludedRole(cp.FolderRole) {
					continue
				}
				undoneCopies = append(undoneCopies, undoneCopy{msg: cp.MailMessage, folderRole: cp.FolderRole})
			}
		}

		// Restore prior Purchases sender feedback bias ONLY for senders belonging to
		// messages actually undone in this request.
		var restoredSenders []string
		restoredSenderBias := map[string]int{}
		var senderFeedbackPrev []MailPurchaseSenderFeedbackPreviousState
		if viewID == MailViewPurchases && len(params.SenderFeedback) > 0 {
			seenSenders := make(map[string]bool, len(params.SenderFeedback))
			for _, fb := range params.SenderFeedback {
				sender := normalizePurchaseFeedbackSender(fb.SenderAddress)
				if sender == "" || seenSenders[sender] || !undoneSenders[sender] {
					continue
				}
				seenSenders[sender] = true
				curBias, ferr := getPurchaseSenderFeedbackTx(ctx, q, workspaceID, sender)
				if ferr != nil {
					return ferr
				}
				senderFeedbackPrev = append(senderFeedbackPrev, MailPurchaseSenderFeedbackPreviousState{
					SenderAddress:     sender,
					PreviousBiasLevel: curBias,
				})
				wantBias := ClampPurchaseFeedbackBias(sender, fb.PreviousBiasLevel)
				if wantBias == 0 {
					if _, derr := q.DeleteMailPurchaseSenderFeedback(ctx, sqlcgen.DeleteMailPurchaseSenderFeedbackParams{
						WorkspaceID:   workspaceID,
						SenderAddress: sender,
					}); derr != nil {
						return derr
					}
				} else {
					if uerr := q.UpsertMailPurchaseSenderFeedback(ctx, sqlcgen.UpsertMailPurchaseSenderFeedbackParams{
						WorkspaceID:   workspaceID,
						SenderAddress: sender,
						BiasLevel:     int64(wantBias),
						UpdatedAt:     nowStr,
					}); uerr != nil {
						return uerr
					}
				}
				restoredSenders = append(restoredSenders, sender)
				restoredSenderBias[sender] = wantBias
			}
		}

		for _, uc := range undoneCopies {
			changedViews, cerr := s.classifyAndSyncMessageViewsWithRulesTx(ctx, q, workspaceID, uc.msg, uc.folderRole, enabledViewRules, nowStr)
			if cerr != nil {
				return cerr
			}
			for _, vid := range changedViews {
				touchedViewSet[vid] = true
			}
			if !updatedMsgSet[uc.msg.ID] {
				updatedMsgSet[uc.msg.ID] = true
				updatedMsgIDs = append(updatedMsgIDs, uc.msg.ID)
			}
		}

		// Re-score all local active incoming messages for senders whose Purchases
		// feedback bias was restored by Undo.
		if len(restoredSenders) > 0 {
			includeShipping, perr := readMailPurchasesIncludeShippingTx(ctx, q, workspaceID)
			if perr != nil {
				return perr
			}
			for _, sender := range restoredSenders {
				senderRows, serr := q.ListActiveIncomingMailMessagesBySender(ctx, sqlcgen.ListActiveIncomingMailMessagesBySenderParams{
					WorkspaceID:   workspaceID,
					SenderAddress: sender,
				})
				if serr != nil {
					return serr
				}
				for _, sr := range senderRows {
					changedViews, cerr := s.syncPurchasesAndNotificationsForMessageTx(
						ctx, q, workspaceID, sr.MailMessage, includeShipping, restoredSenderBias, nowStr,
					)
					if cerr != nil {
						return cerr
					}
					for _, vid := range changedViews {
						touchedViewSet[vid] = true
					}
					if len(changedViews) > 0 && !updatedMsgSet[sr.MailMessage.ID] {
						updatedMsgSet[sr.MailMessage.ID] = true
						updatedMsgIDs = append(updatedMsgIDs, sr.MailMessage.ID)
					}
				}
			}
		}

		for _, vid := range sortedKeys(touchedViewSet) {
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "mail",
				ResourceType: "mail_view",
				ResourceID:   vid,
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			changes = append(changes, ch)
		}
		res = MailViewOverrideResult{
			ViewID:                 viewID,
			Action:                 "undo",
			MessageIDs:             updatedMsgIDs,
			Previous:               previous,
			SenderFeedbackPrevious: senderFeedbackPrev,
		}
		return nil
	})
	if err != nil {
		return MailViewOverrideResult{}, err
	}
	if s.syncSvc != nil {
		for _, ch := range changes {
			if ch.Seq != 0 {
				s.syncSvc.NotifyChange(ch)
			}
		}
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

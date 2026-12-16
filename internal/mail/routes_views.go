package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	mailViewsPath                 = "/api/v1/mail/views"
	mailPurchasesResetLearningURL = "/api/v1/mail/purchases/reset-learning"
)

type listMailViewsInput struct {
	IncludeHidden bool `query:"include_hidden" required:"false" doc:"When true, include Built-in Mail Views hidden by mail_hidden_views with hidden=true."`
}

type listMailViewsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailViewListResponse
}

type listMailViewMessagesInput struct {
	ID            string `path:"id" doc:"Mail View identifier (e.g. vip, invites, notifications, newsletters, purchases, or backing rule ID)."`
	AccountID     string `query:"account_id" maxLength:"64" required:"false" doc:"Optional Mail Account identifier (mac_...) to filter to one account."`
	Unread        bool   `query:"unread" required:"false" doc:"Return only unread messages."`
	Starred       bool   `query:"starred" required:"false" doc:"Return only starred/flagged messages."`
	HasAttachment bool   `query:"has_attachment" required:"false" doc:"Return only messages with attachments."`
	Cursor        string `query:"cursor" maxLength:"256" required:"false" doc:"Opaque keyset pagination cursor from the previous page."`
	Limit         int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Maximum messages per page (default 50, max 200)."`
}

type listMailViewConversationsInput struct {
	ID            string `path:"id" doc:"Mail View identifier (e.g. vip, invites, notifications, newsletters, purchases, or backing rule ID)."`
	AccountID     string `query:"account_id" maxLength:"64" required:"false" doc:"Optional Mail Account identifier (mac_...) to filter to one account."`
	Unread        bool   `query:"unread" required:"false" doc:"Return only conversations with an unread matching message."`
	Starred       bool   `query:"starred" required:"false" doc:"Return only conversations with a starred matching message."`
	HasAttachment bool   `query:"has_attachment" required:"false" doc:"Return only conversations with a matching message that has attachments."`
	Cursor        string `query:"cursor" maxLength:"256" required:"false" doc:"Opaque keyset pagination cursor from the previous page."`
	Limit         int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Maximum conversations per page (default 50, max 200)."`
}

type applyMailViewOverrideInput struct {
	ID   string `path:"id" doc:"Mail View identifier (e.g. invites, notifications, newsletters, purchases, or backing rule ID)."`
	Body struct {
		Action              string   `json:"action" enum:"manual_add,manual_remove,clear" doc:"Manual override action: manual_add, manual_remove, or clear (restores automatic classification)."`
		MessageIDs          []string `json:"message_ids,omitempty" maxItems:"200" doc:"Message identifiers (msg_...) to update."`
		ConversationIDs     []string `json:"conversation_ids,omitempty" maxItems:"200" doc:"Conversation identifiers (thr_...) to update."`
		SkipLearningSenders []string `json:"skip_learning_senders,omitempty" maxItems:"1000" doc:"Normalized sender addresses already learned in an earlier batch of the same bulk action."`
	}
}

type undoMailViewOverrideInput struct {
	ID   string `path:"id" doc:"Mail View identifier (e.g. invites, notifications, newsletters, purchases, or backing rule ID)."`
	Body struct {
		Items          []UndoViewOverrideItem                    `json:"items" minItems:"1" maxItems:"200" doc:"Prior override states returned by POST /api/v1/mail/views/{id}/overrides to restore."`
		SenderFeedback []MailPurchaseSenderFeedbackPreviousState `json:"sender_feedback,omitempty" maxItems:"200" doc:"Optional prior exact-sender Purchases learning bias levels to restore."`
	}
}

type resetMailPurchasesLearningInput struct{}

type resetMailPurchasesLearningOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         ResetPurchasesLearningResult
}

type mailViewOverrideOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailViewOverrideResult
}

type listMailViewMessagesOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[MailMessageSummary]
}

type listMailViewConversationsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[MailConversationSummary]
}

// registerViewRoutes mounts /api/v1/mail/views listing, filtered message and
// conversation lists, and manual override / Undo endpoints.
func registerViewRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailViews",
		http.MethodGet,
		mailViewsPath,
		"List enabled Mail Views with live unread message and conversation counts",
	), func(ctx context.Context, in *listMailViewsInput) (*listMailViewsOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ListViews(ctx, principal.WorkspaceID, in.IncludeHidden)
		if err != nil {
			return nil, mapViewError(ctx, deps, err)
		}
		return &listMailViewsOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailViewMessages",
		http.MethodGet,
		mailViewsPath+"/{id}/messages",
		"List keyset-paginated messages in a Mail View (Inbox mail, plus a Rule-backed view's destination folder) with optional All Mail filter chips",
	), func(ctx context.Context, in *listMailViewMessagesInput) (*listMailViewMessagesOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListViewMessages(ctx, principal.WorkspaceID, ListViewMessagesParams{
			ViewID:        in.ID,
			AccountID:     in.AccountID,
			Unread:        in.Unread,
			Starred:       in.Starred,
			HasAttachment: in.HasAttachment,
			Cursor:        in.Cursor,
			Limit:         in.Limit,
		})
		if err != nil {
			return nil, mapViewError(ctx, deps, err)
		}
		return &listMailViewMessagesOutput{CacheControl: privateNoStore, Body: page}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailViewConversations",
		http.MethodGet,
		mailViewsPath+"/{id}/conversations",
		"List keyset-paginated conversations in a Mail View (Inbox mail, plus a Rule-backed view's destination folder) with optional All Mail filter chips",
	), func(ctx context.Context, in *listMailViewConversationsInput) (*listMailViewConversationsOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListViewConversations(ctx, principal.WorkspaceID, ListViewConversationsParams{
			ViewID:        in.ID,
			AccountID:     in.AccountID,
			Unread:        in.Unread,
			Starred:       in.Starred,
			HasAttachment: in.HasAttachment,
			Cursor:        in.Cursor,
			Limit:         in.Limit,
		})
		if err != nil {
			return nil, mapViewError(ctx, deps, err)
		}
		return &listMailViewConversationsOutput{CacheControl: privateNoStore, Body: page}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"applyMailViewOverride",
		http.MethodPost,
		mailViewsPath+"/{id}/overrides",
		"Apply or clear move-resilient manual overrides (manual_add, manual_remove, clear) on messages or conversations in a Mail View",
	), func(ctx context.Context, in *applyMailViewOverrideInput) (*mailViewOverrideOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ApplyViewOverride(ctx, principal.WorkspaceID, principal.UserID, ApplyViewOverrideParams{
			ViewID:              in.ID,
			Action:              in.Body.Action,
			MessageIDs:          in.Body.MessageIDs,
			ConversationIDs:     in.Body.ConversationIDs,
			SkipLearningSenders: in.Body.SkipLearningSenders,
		})
		if err != nil {
			return nil, mapViewError(ctx, deps, err)
		}
		return &mailViewOverrideOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"undoMailViewOverride",
		http.MethodPost,
		mailViewsPath+"/{id}/overrides/undo",
		"Restore prior manual override states returned by applyMailViewOverride",
	), func(ctx context.Context, in *undoMailViewOverrideInput) (*mailViewOverrideOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.UndoViewOverride(ctx, principal.WorkspaceID, principal.UserID, UndoViewOverrideParams{
			ViewID:         in.ID,
			Items:          in.Body.Items,
			SenderFeedback: in.Body.SenderFeedback,
		})
		if err != nil {
			return nil, mapViewError(ctx, deps, err)
		}
		return &mailViewOverrideOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"resetMailPurchasesLearning",
		http.MethodPost,
		mailPurchasesResetLearningURL,
		"Clear exact-sender Purchases learning feedback for this Workspace and reconcile automatic Purchases memberships while preserving per-message manual overrides",
	), func(ctx context.Context, _ *resetMailPurchasesLearningInput) (*resetMailPurchasesLearningOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ResetPurchasesLearning(ctx, principal.WorkspaceID, principal.UserID)
		if err != nil {
			return nil, mapViewError(ctx, deps, err)
		}
		return &resetMailPurchasesLearningOutput{CacheControl: privateNoStore, Body: res}, nil
	})
}

func mapViewError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrMailViewNotFound), errors.Is(err, ErrMessageNotFound), errors.Is(err, ErrConversationNotFound), errors.Is(err, ErrAccountNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, ErrInvalidMailView):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	default:
		return mapMailError(ctx, deps.Logger, err)
	}
}

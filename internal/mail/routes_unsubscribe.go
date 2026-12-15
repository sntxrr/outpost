package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const mailUnsubscribesPath = "/api/v1/mail/unsubscribes"

type unsubscribeMailMessageInput struct {
	ID   string `path:"id" doc:"Mail message identifier (msg_...)."`
	Body struct {
		Method string `json:"method,omitempty" enum:",one_click_post,mailto,manual_web" doc:"Optional method override: omit for the server-evaluated best mode, mailto for manual fallback, or manual_web to record a manual web unsubscribe."`
	}
}

type undoMailMessageUnsubscribeInput struct {
	ID string `path:"id" doc:"Mail message identifier (msg_...)."`
}

type executeMailMessageUnsubscribeNowInput struct {
	ID string `path:"id" doc:"Mail message identifier (msg_...)."`
}

type listMailUnsubscribesInput struct {
	AccountID string `query:"account_id" maxLength:"64" required:"false" doc:"Optional Mail Account filter (mac_...)."`
	After     string `query:"after" maxLength:"256" required:"false" doc:"Opaque pagination cursor from the previous page."`
	Limit     int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Maximum unsubscribe records per page (default 50, max 200)."`
}

type createManualMailUnsubscribeInput struct {
	Body struct {
		MessageID string `json:"message_id" minLength:"1" maxLength:"64" doc:"Mail message identifier (msg_...) whose mailing list was unsubscribed manually in the browser."`
	}
}

type deleteMailUnsubscribeInput struct {
	ID string `path:"id" doc:"Mail unsubscribe record identifier (mun_...)."`
}

type mailUnsubscribeOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailUnsubscribeResource
}

type mailUnsubscribeCreateOutput struct {
	Status       int
	CacheControl string `header:"Cache-Control"`
	Body         MailUnsubscribeResource
}

type mailUnsubscribeListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[MailUnsubscribeResource]
}

func registerUnsubscribeRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"unsubscribeMailMessage",
		http.MethodPost,
		mailMessagesPath+"/{id}/unsubscribe",
		"Unsubscribe from a verified mailing list via RFC 8058 one-click POST, mailto Outbox fallback, or manual web opt-in",
	), func(ctx context.Context, in *unsubscribeMailMessageInput) (*mailUnsubscribeOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.UnsubscribeMessage(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.Body.Method)
		if err != nil {
			return nil, mapUnsubscribeError(ctx, deps, err)
		}
		return &mailUnsubscribeOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	undoOp := mailOperation(
		"undoMailMessageUnsubscribe",
		http.MethodDelete,
		mailMessagesPath+"/{id}/unsubscribe",
		"Undo a pending unsubscribe for this message's mailing list before its Undo hold expires",
	)
	undoOp.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, undoOp, func(ctx context.Context, in *undoMailMessageUnsubscribeInput) (*struct{}, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.UndoMessageUnsubscribe(ctx, principal.WorkspaceID, principal.UserID, in.ID); err != nil {
			return nil, mapUnsubscribeError(ctx, deps, err)
		}
		return nil, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"executeMailMessageUnsubscribeNow",
		http.MethodPost,
		mailMessagesPath+"/{id}/unsubscribe/now",
		"Send a pending unsubscribe immediately without waiting out the Undo hold",
	), func(ctx context.Context, in *executeMailMessageUnsubscribeNowInput) (*mailUnsubscribeOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ExecuteMessageUnsubscribeNow(ctx, principal.WorkspaceID, principal.UserID, in.ID)
		if err != nil {
			return nil, mapUnsubscribeError(ctx, deps, err)
		}
		return &mailUnsubscribeOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailUnsubscribes",
		http.MethodGet,
		mailUnsubscribesPath,
		"List per-Mail Account unsubscribed lists in the Workspace",
	), func(ctx context.Context, in *listMailUnsubscribesInput) (*mailUnsubscribeListOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListUnsubscribes(ctx, principal.WorkspaceID, ListUnsubscribesParams{
			AccountID: in.AccountID,
			After:     in.After,
			Limit:     in.Limit,
		})
		if err != nil {
			return nil, mapUnsubscribeError(ctx, deps, err)
		}
		return &mailUnsubscribeListOutput{CacheControl: privateNoStore, Body: page}, nil
	})

	createOp := mailOperation(
		"createManualMailUnsubscribe",
		http.MethodPost,
		mailUnsubscribesPath,
		"Record an opt-in manual web unsubscribe for a verified mailing list message",
	)
	createOp.DefaultStatus = http.StatusCreated
	createOp.Responses = map[string]*huma.Response{"200": {
		Description: "An existing unsubscribe record for this list was updated.",
		Content: map[string]*huma.MediaType{"application/json": {
			Schema: &huma.Schema{Ref: "#/components/schemas/MailUnsubscribeResource"},
		}},
		Headers: map[string]*huma.Header{"Cache-Control": {Schema: &huma.Schema{Type: huma.TypeString}}},
	}}
	huma.Register(deps.AuthedAPI, createOp, func(ctx context.Context, in *createManualMailUnsubscribeInput) (*mailUnsubscribeCreateOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, created, err := svc.RecordManualWebUnsubscribe(ctx, principal.WorkspaceID, principal.UserID, in.Body.MessageID)
		if err != nil {
			return nil, mapUnsubscribeError(ctx, deps, err)
		}
		status := http.StatusOK
		if created {
			status = http.StatusCreated
		}
		return &mailUnsubscribeCreateOutput{
			Status:       status,
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	deleteOp := mailOperation(
		"deleteMailUnsubscribe",
		http.MethodDelete,
		mailUnsubscribesPath+"/{id}",
		"Clear an unsubscribed-list record from the Workspace",
	)
	deleteOp.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, deleteOp, func(ctx context.Context, in *deleteMailUnsubscribeInput) (*struct{}, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteUnsubscribe(ctx, principal.WorkspaceID, principal.UserID, in.ID); err != nil {
			return nil, mapUnsubscribeError(ctx, deps, err)
		}
		return nil, nil
	})
}

func mapUnsubscribeError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrMessageNotFound), errors.Is(err, ErrUnsubscribeNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, ErrUnsubscribeNotAvailable):
		return newProblem(ctx, http.StatusUnprocessableEntity, "unsubscribe_not_available", err.Error())
	case errors.Is(err, ErrUnsubscribeAlreadySent), errors.Is(err, ErrOutboxAlreadySent):
		return newProblem(ctx, http.StatusConflict, "unsubscribe_already_sent", err.Error())
	case errors.Is(err, ErrOutboxBusy):
		return newProblem(ctx, http.StatusConflict, "outbox_busy", err.Error())
	case errors.Is(err, ErrInvalidUnsubscribe), errors.Is(err, ErrInvalidCompose):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	default:
		return mapMailError(ctx, deps.Logger, err)
	}
}

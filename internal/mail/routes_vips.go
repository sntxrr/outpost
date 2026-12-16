package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

const mailVIPsPath = "/api/v1/mail/vips"

type listMailVIPsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailVIPListResponse
}

type createMailVIPInput struct {
	Body struct {
		ContactID    string `json:"contact_id,omitempty" maxLength:"64" doc:"Active Contact identifier (cnt_...) to add as a VIP. Mutually exclusive with email_address."`
		EmailAddress string `json:"email_address,omitempty" maxLength:"320" doc:"Email address to add as a VIP (normalized lowercase). Mutually exclusive with contact_id."`
	}
}

type createMailVIPOutput struct {
	Location     string `header:"Location"`
	CacheControl string `header:"Cache-Control"`
	Body         MailVIPResource
}

type deleteMailVIPInput struct {
	ID string `path:"id" doc:"VIP identifier (mvp_...)."`
}

// registerVIPRoutes mounts /api/v1/mail/vips list, create, and delete endpoints.
func registerVIPRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailVIPs",
		http.MethodGet,
		mailVIPsPath,
		"List active Mail VIP entries with live-resolved Contact metadata and email addresses",
	), func(ctx context.Context, _ *struct{}) (*listMailVIPsOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ListVIPs(ctx, principal.WorkspaceID)
		if err != nil {
			return nil, mapVIPError(ctx, deps, err)
		}
		return &listMailVIPsOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	createOp := mailOperation(
		"createMailVIP",
		http.MethodPost,
		mailVIPsPath,
		"Add a Mail VIP entry linked to an active Contact or a raw email address",
	)
	createOp.DefaultStatus = http.StatusCreated
	huma.Register(deps.AuthedAPI, createOp, func(ctx context.Context, in *createMailVIPInput) (*createMailVIPOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		created, err := svc.CreateVIP(ctx, principal.WorkspaceID, principal.UserID, CreateMailVIPParams{
			ContactID:    in.Body.ContactID,
			EmailAddress: in.Body.EmailAddress,
		})
		if err != nil {
			return nil, mapVIPError(ctx, deps, err)
		}
		return &createMailVIPOutput{
			Location:     mailVIPsPath + "/" + created.ID,
			CacheControl: privateNoStore,
			Body:         created,
		}, nil
	})

	deleteOp := mailOperation(
		"deleteMailVIP",
		http.MethodDelete,
		mailVIPsPath+"/{id}",
		"Remove a Mail VIP entry from the authenticated Workspace",
	)
	deleteOp.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, deleteOp, func(ctx context.Context, in *deleteMailVIPInput) (*struct{}, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteVIP(ctx, principal.WorkspaceID, principal.UserID, in.ID); err != nil {
			return nil, mapVIPError(ctx, deps, err)
		}
		return nil, nil
	})
}

func mapVIPError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrMailVIPNotFound), errors.Is(err, ErrVIPContactNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, ErrMailVIPExists):
		return newProblem(ctx, http.StatusConflict, "mail_vip_exists", err.Error())
	case errors.Is(err, ErrInvalidMailVIP):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	default:
		return mapMailError(ctx, deps.Logger, err)
	}
}

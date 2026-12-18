package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const adminTag = "Administration"

type adminUserInput struct {
	Body auth.NewAccount
}

type adminUserUpdateInput struct {
	ID   string `path:"id"`
	Body auth.AdminUserPatch
}

type adminUserRepresentation struct {
	auth.User
	ETag string `json:"etag"`
}

type adminUserOutput struct {
	ETag string `header:"ETag"`
	Body adminUserRepresentation
}

func adminUserResponse(user auth.User) *adminUserOutput {
	etag := resourceETag(user)
	return &adminUserOutput{ETag: etag, Body: adminUserRepresentation{User: user, ETag: etag}}
}

type adminUserPageInput struct {
	Cursor string `query:"cursor" required:"false"`
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"200"`
	Search string `query:"search" required:"false" maxLength:"254"`
}

type adminUserPageOutput struct {
	Body pagination.Page[adminUserRepresentation]
}

type createInviteInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional retry key, retained for 24 hours."`
	Body           struct {
		Email     string                  `json:"email" format:"email" maxLength:"254"`
		SendEmail *bool                   `json:"send_email,omitempty" doc:"Whether to email the invite link when outbound SMTP is configured. Defaults to true when SMTP is configured."`
		Storage   *auth.StorageAssignment `json:"storage,omitempty" doc:"Optional Storage Backend override for the invited User. Requires recent Step-up Re-authentication when assigning local or S3 storage. Omit or use backend \"default\" for the Instance default."`
	}
}

type renewInviteInput struct {
	ID             string `path:"id"`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional retry key, retained for 24 hours."`
	Body           *struct {
		SendEmail *bool `json:"send_email,omitempty" doc:"Whether to email the renewed invite link when outbound SMTP is configured. Defaults to true when SMTP is configured."`
	}
}

type InviteRepresentation struct {
	auth.Invite
	ETag string `json:"etag"`
}

type inviteCreatedOutput struct {
	CacheControl string `header:"Cache-Control"`
	ETag         string `header:"ETag"`
	Body         struct {
		InviteRepresentation
		URL           string             `json:"url"`
		EmailDelivery auth.EmailDelivery `json:"email_delivery"`
	}
}

type invitePageOutput struct {
	Body pagination.Page[InviteRepresentation]
}

type createResetLinkInput struct {
	ID   string `path:"id"`
	Body struct {
		Kind      string `json:"kind" enum:"password,totp"`
		SendEmail *bool  `json:"send_email,omitempty" doc:"Whether to email the reset link when outbound SMTP is configured. Defaults to true when SMTP is configured."`
	}
}

type resetLinkOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         auth.ResetLink
}

type registerUserInput struct {
	Body struct {
		Email       string `json:"email,omitempty" format:"email" maxLength:"254"`
		Username    string `json:"username,omitempty" maxLength:"64"`
		DisplayName string `json:"display_name,omitempty" maxLength:"128"`
		Password    string `json:"password" minLength:"8" maxLength:"1024"`
		InviteToken string `json:"invite_token,omitempty" maxLength:"128"`
	}
}

type requestPasswordResetInput struct {
	Body struct {
		Email string `json:"email" format:"email" maxLength:"254" doc:"Account email address."`
	}
}

type requestPasswordResetOutput struct {
	Body struct {
		Message string `json:"message" doc:"Uniform confirmation message."`
	}
}

type redeemResetLinkInput struct {
	Kind string `path:"kind" enum:"password,totp"`
	Body struct {
		Token    string `json:"token" minLength:"1" maxLength:"128"`
		Password string `json:"password,omitempty" maxLength:"1024"`
	}
}

func registerAdminUsers(adminAPI, stepUpAPI huma.API, deps Dependencies) {
	const path = "/api/v1/admin/users"

	huma.Register(adminAPI, accountOperation("listAdminUsers", http.MethodGet, path, "List Users", adminTag), func(ctx context.Context, input *adminUserPageInput) (*adminUserPageOutput, error) {
		svc, _, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListUsers(ctx, input.Cursor, input.Limit, input.Search)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		out := pagination.Page[adminUserRepresentation]{
			Items:   make([]adminUserRepresentation, 0, len(page.Items)),
			HasMore: page.HasMore, NextCursor: page.NextCursor,
		}
		for _, user := range page.Items {
			out.Items = append(out.Items, adminUserRepresentation{User: user, ETag: resourceETag(user)})
		}
		return &adminUserPageOutput{Body: out}, nil
	})

	create := accountOperation("createAdminUser", http.MethodPost, path, "Create a User directly", adminTag)
	create.Description = "Requires recent Step-up Re-authentication. Optionally assigns a local directory or dedicated S3-compatible Storage Backend override at creation time. S3 assignments require ListBucket and GetObject at the effective prefix; Write and Delete are optional, and Delete requires Write."
	create.DefaultStatus = http.StatusCreated
	create.Errors = []int{http.StatusConflict, http.StatusUnprocessableEntity, http.StatusBadGateway, http.StatusServiceUnavailable}
	huma.Register(stepUpAPI, create, func(ctx context.Context, input *adminUserInput) (*adminUserOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		user, err := svc.CreateUser(ctx, p, input.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapWorkspaceStorageError(ctx, deps, err)
		}
		return adminUserResponse(user), nil
	})

	update := accountOperation("updateAdminUser", http.MethodPatch, path+"/{id}", "Change User role or suspension status", adminTag)
	update.Errors = []int{http.StatusNotFound, http.StatusConflict}
	huma.Register(stepUpAPI, update, func(ctx context.Context, input *adminUserUpdateInput) (*adminUserOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		user, err := svc.UpdateUser(ctx, p, input.ID, input.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return adminUserResponse(user), nil
	})

	remove := accountOperation("deleteAdminUser", http.MethodDelete, path+"/{id}", "Delete a User and Workspace metadata", adminTag)
	remove.DefaultStatus = http.StatusNoContent
	remove.Errors = []int{http.StatusNotFound, http.StatusConflict}
	huma.Register(stepUpAPI, remove, func(ctx context.Context, input *resourceIDInput) (*struct{}, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteUser(ctx, p, input.ID, ClientInfoFromContext(ctx).IP); err != nil {
			if errors.Is(err, drive.ErrStorageBusy) {
				return nil, mapDriveError(ctx, deps, err)
			}
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})

	revokeShares := accountOperation("revokeAdminUserShareLinks", http.MethodPost, path+"/{id}/share-links/revoke", "Permanently revoke a User's Share Links", adminTag)
	revokeShares.Description = "Requires recent Step-up Re-authentication. Revokes the User's existing links and unlocks without exposing Share Link or Workspace contents."
	revokeShares.DefaultStatus = http.StatusNoContent
	revokeShares.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound}
	huma.Register(stepUpAPI, revokeShares, func(ctx context.Context, input *resourceIDInput) (*struct{}, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.RevokeUserShareLinks(ctx, p, input.ID, ClientInfoFromContext(ctx).IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})

	reset := accountOperation("createAdminUserResetLink", http.MethodPost, path+"/{id}/reset-links", "Issue a single-use password or TOTP reset link", adminTag)
	reset.DefaultStatus = http.StatusCreated
	huma.Register(stepUpAPI, reset, func(ctx context.Context, input *createResetLinkInput) (*resetLinkOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		link, err := svc.CreateResetLink(ctx, p, input.ID, auth.ResetKind(input.Body.Kind), input.Body.SendEmail, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return &resetLinkOutput{CacheControl: "no-store", Body: link}, nil
	})
}

func registerAdminInvites(adminAPI huma.API, deps Dependencies) {
	const path = "/api/v1/admin/invites"

	huma.Register(adminAPI, accountOperation("listAdminInvites", http.MethodGet, path, "List invites", adminTag), func(ctx context.Context, input *cursorPageInput) (*invitePageOutput, error) {
		svc, _, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListInvites(ctx, input.Cursor, input.Limit)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		out := pagination.Page[InviteRepresentation]{
			Items:   make([]InviteRepresentation, 0, len(page.Items)),
			HasMore: page.HasMore, NextCursor: page.NextCursor,
		}
		for _, invite := range page.Items {
			out.Items = append(out.Items, InviteRepresentation{Invite: invite, ETag: resourceETag(invite)})
		}
		return &invitePageOutput{Body: out}, nil
	})

	inviteWriter := func(_ string) creationWriter {
		if deps.Store == nil || deps.Store() == nil {
			return nil
		}
		store := deps.Store()
		return func(ctx context.Context, fn func(context.Context, *sqlcgen.Queries) error) error {
			if auth.PreparedInviteStorageFromContext(ctx) != nil {
				svc, err := availableAuth(deps)
				if err != nil {
					return err
				}
				return svc.WithInviteStorageLock(func() error {
					return store.WriteTx(ctx, fn)
				})
			}
			return store.WriteTx(ctx, fn)
		}
	}
	inviteErrMapper := func(ctx context.Context, err error) *Problem {
		return mapWorkspaceStorageProblem(ctx, deps, err)
	}

	create := accountOperation("createAdminInvite", http.MethodPost, path, "Create a single-use invite", adminTag)
	create.Description = "Optionally assigns a local directory or dedicated S3-compatible Storage Backend override to the invite. Plain default-storage invites do not require Step-up Re-authentication; local or S3 assignments require a recent web-session Step-up Re-authentication (including Idempotency-Key replays)."
	create.DefaultStatus = http.StatusCreated
	problemContent := map[string]*huma.MediaType{
		ProblemContentType: {Schema: registerNamedSchema[Problem](adminAPI.OpenAPI().Components.Schemas, "Problem")},
	}
	create.Responses = map[string]*huma.Response{
		"default": {Description: "Error", Content: problemContent},
		"403":     {Description: "Forbidden", Content: problemContent},
		"409":     {Description: "Conflict", Content: problemContent},
		"422":     {Description: "Unprocessable Entity", Content: problemContent},
		"502":     {Description: "Bad Gateway", Content: problemContent},
		"503":     {Description: "Service Unavailable", Content: problemContent},
	}
	create.Middlewares = huma.Middlewares{transactionalCreationWithOptions(deps, true, false, creationOptions{
		writer:             inviteWriter,
		protectRequestHash: true,
		requireStepUp: func(_ context.Context, _ *sqlcgen.Queries, _ *http.Request, rawBody []byte, _ bool) (bool, error) {
			return inviteCreateNeedsStepUp(rawBody), nil
		},
		beforeTx: func(ctx context.Context, principal *authctx.Principal, _ *http.Request, rawBody []byte) (context.Context, error) {
			var body struct {
				Email   string                  `json:"email"`
				Storage *auth.StorageAssignment `json:"storage"`
			}
			if err := json.Unmarshal(rawBody, &body); err != nil {
				return ctx, nil
			}
			if body.Storage == nil || body.Storage.IsDefault() {
				return ctx, nil
			}
			svc, err := availableAuth(deps)
			if err != nil {
				return nil, err
			}
			prepared, err := svc.PrepareCreateInviteStorage(ctx, principal, body.Email, *body.Storage)
			if err != nil {
				return nil, err
			}
			return auth.WithPreparedInviteStorage(ctx, prepared), nil
		},
		mapError: inviteErrMapper,
	})}
	huma.Register(adminAPI, create, func(ctx context.Context, input *createInviteInput) (*inviteCreatedOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		prepared := auth.PreparedInviteStorageFromContext(ctx)
		if input.Body.Storage != nil && !input.Body.Storage.IsDefault() && prepared == nil {
			return nil, mapWorkspaceStorageError(ctx, deps, auth.ErrValidation)
		}
		invite, err := svc.CreateInviteWithStorageTx(ctx, q, p, input.Body.Email, input.Body.SendEmail, prepared, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapWorkspaceStorageError(ctx, deps, err)
		}
		return inviteCreatedResponse(invite), nil
	})

	renew := accountOperation("renewAdminInvite", http.MethodPost, path+"/{id}/renew", "Renew a pending or expired invite", adminTag)
	renew.Description = "Preserves any pre-assigned local or S3 storage on the invite (re-verifying storage outside the database transaction when renewing an expired invite). Renewing a custom-storage invite requires recent Step-up Re-authentication."
	renew.DefaultStatus = http.StatusCreated
	renew.Responses = map[string]*huma.Response{
		"default": {Description: "Error", Content: problemContent},
		"403":     {Description: "Forbidden", Content: problemContent},
		"404":     {Description: "Not Found", Content: problemContent},
		"409":     {Description: "Conflict", Content: problemContent},
		"422":     {Description: "Unprocessable Entity", Content: problemContent},
		"502":     {Description: "Bad Gateway", Content: problemContent},
		"503":     {Description: "Service Unavailable", Content: problemContent},
	}
	renew.Middlewares = huma.Middlewares{transactionalCreationWithOptions(deps, true, false, creationOptions{
		writer: inviteWriter,
		requireStepUp: func(ctx context.Context, q *sqlcgen.Queries, r *http.Request, _ []byte, isReplay bool) (bool, error) {
			svc, err := availableAuth(deps)
			if err != nil {
				return false, err
			}
			return svc.InviteHasCustomStorage(ctx, q, chi.URLParam(r, "id"), isReplay)
		},
		beforeTx: func(ctx context.Context, principal *authctx.Principal, r *http.Request, _ []byte) (context.Context, error) {
			svc, err := availableAuth(deps)
			if err != nil {
				return nil, err
			}
			prepared, err := svc.PrepareRenewInviteStorage(ctx, principal, chi.URLParam(r, "id"))
			if err != nil {
				return nil, err
			}
			if prepared == nil {
				return ctx, nil
			}
			return auth.WithPreparedInviteStorage(ctx, prepared), nil
		},
		mapError: inviteErrMapper,
	})}
	huma.Register(adminAPI, renew, func(ctx context.Context, input *renewInviteInput) (*inviteCreatedOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		var sendEmail *bool
		if input.Body != nil {
			sendEmail = input.Body.SendEmail
		}
		invite, err := svc.RenewInviteWithStorageTx(ctx, q, p, input.ID, sendEmail, auth.PreparedInviteStorageFromContext(ctx), ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapWorkspaceStorageError(ctx, deps, err)
		}
		return inviteCreatedResponse(invite), nil
	})

	remove := accountOperation("revokeAdminInvite", http.MethodDelete, path+"/{id}", "Revoke a pending invite", adminTag)
	remove.DefaultStatus = http.StatusNoContent
	huma.Register(adminAPI, remove, func(ctx context.Context, input *resourceIDInput) (*struct{}, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.RevokeInvite(ctx, p, input.ID, ClientInfoFromContext(ctx).IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})
}

func inviteCreateNeedsStepUp(rawBody []byte) bool {
	var body struct {
		Storage *auth.StorageAssignment `json:"storage"`
	}
	if err := json.Unmarshal(rawBody, &body); err != nil {
		return false
	}
	return body.Storage != nil && !body.Storage.IsDefault()
}

func inviteCreatedResponse(invite auth.CreatedInvite) *inviteCreatedOutput {
	etag := resourceETag(invite.Invite)
	out := &inviteCreatedOutput{CacheControl: "no-store", ETag: etag}
	out.Body.InviteRepresentation = InviteRepresentation{Invite: invite.Invite, ETag: etag}
	out.Body.URL = invite.URL
	out.Body.EmailDelivery = invite.EmailDelivery
	return out
}

func registerPublicAccountRoutes(api huma.API, deps Dependencies) {
	httpsAPI := newHTTPSEnforcedGroup(api, deps.Config)

	register := accountOperation("registerUser", http.MethodPost, "/api/v1/auth/register", "Register or redeem an invite", "Authentication")
	register.Security = nil
	register.DefaultStatus = http.StatusCreated
	register.Errors = []int{http.StatusForbidden, http.StatusConflict, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(httpsAPI, register, func(ctx context.Context, input *registerUserInput) (*adminUserOutput, error) {
		svc, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		body := input.Body
		user, err := svc.RegisterUser(ctx, auth.NewAccount{
			Email: body.Email, Username: body.Username, DisplayName: body.DisplayName, Password: body.Password,
		}, body.InviteToken, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return adminUserResponse(user), nil
	})

	requestReset := accountOperation("requestPasswordReset", http.MethodPost, "/api/v1/auth/password-reset/request", "Request a self-service password reset email", "Authentication")
	requestReset.Security = nil
	requestReset.DefaultStatus = http.StatusAccepted
	requestReset.Errors = []int{http.StatusForbidden, http.StatusUnprocessableEntity, http.StatusTooManyRequests}
	huma.Register(httpsAPI, requestReset, func(ctx context.Context, input *requestPasswordResetInput) (*requestPasswordResetOutput, error) {
		svc, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		if err := svc.RequestPasswordReset(ctx, input.Body.Email, ClientInfoFromContext(ctx).IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		out := &requestPasswordResetOutput{}
		out.Body.Message = auth.PasswordResetRequestMessage
		return out, nil
	})

	reset := accountOperation("redeemResetLink", http.MethodPost, "/api/v1/auth/reset/{kind}", "Redeem a password or TOTP reset link", "Authentication")
	reset.Security = nil
	reset.DefaultStatus = http.StatusNoContent
	reset.Errors = []int{http.StatusUnprocessableEntity, http.StatusTooManyRequests}
	huma.Register(httpsAPI, reset, func(ctx context.Context, input *redeemResetLinkInput) (*struct{}, error) {
		svc, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		if err := svc.RedeemResetLink(ctx, auth.ResetKind(input.Kind), input.Body.Token, input.Body.Password, ClientInfoFromContext(ctx).IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})
}

package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
)

type oauthConsentIDInput struct {
	ID string `path:"id" doc:"Opaque single-use OAuth approval token issued by GET /api/v1/oauth/authorize."`
}

type oauthConsentOutput struct {
	CacheControl   string `header:"Cache-Control"`
	Pragma         string `header:"Pragma"`
	ReferrerPolicy string `header:"Referrer-Policy"`
	Body           auth.OAuthConsentResource
}

type updateOAuthConsentDraftInput struct {
	ID   string `path:"id" doc:"Opaque single-use OAuth approval token issued by GET /api/v1/oauth/authorize."`
	Body auth.OAuthConsentDraftPatch
}

type submitOAuthConsentInput struct {
	ID   string `path:"id" doc:"Opaque single-use OAuth approval token issued by GET /api/v1/oauth/authorize."`
	Body auth.OAuthConsentDecisionInput
}

type submitOAuthConsentOutput struct {
	CacheControl   string `header:"Cache-Control"`
	Pragma         string `header:"Pragma"`
	ReferrerPolicy string `header:"Referrer-Policy"`
	Body           auth.OAuthConsentDecisionResult
}

func oauthConsentOperation(id, method, path, summary string) huma.Operation {
	op := accountOperation(id, method, path, summary, "OAuth")
	op.Security = sessionSecurity
	return op
}

// registerOAuthConsentRoutes exposes the single-use JSON consent API backing
// React /oauth/consent for both MCP (CIMD / DCR) and built-in native Outpost apps.
func registerOAuthConsentRoutes(authedAPI huma.API, deps Dependencies) {
	if authedAPI == nil {
		return
	}
	const consentPath = auth.OAuthConsentPath + "/{id}"

	getOp := oauthConsentOperation("getOAuthConsent", http.MethodGet, consentPath, "Inspect a pending OAuth consent request")
	getOp.Description = "Returns session-bound consent details for a pending MCP (CIMD or DCR) or built-in native Outpost app authorization request, including verified CIMD origin vs. DCR unverified badge metadata, redirect host and loopback flag, sanitized device_name for mandatory first-party mobile consent, live Admin ceiling, User MCP state, Sending Identity options, and saved draft selections."
	getOp.Errors = []int{http.StatusUnauthorized, http.StatusNotFound, http.StatusServiceUnavailable}
	huma.Register(authedAPI, getOp, func(ctx context.Context, input *oauthConsentIDInput) (*oauthConsentOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.GetOAuthConsent(ctx, p, input.ID)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return &oauthConsentOutput{
			CacheControl:   "no-store",
			Pragma:         "no-cache",
			ReferrerPolicy: "no-referrer",
			Body:           res,
		}, nil
	})

	patchOp := oauthConsentOperation("updateOAuthConsentDraft", http.MethodPatch, consentPath, "Save draft MCP consent selections across Step-up round-trips")
	patchOp.Description = "Updates selected MCP permissions, optional Sending Identity allowlist, and display name on a pending 10-minute MCP OAuth approval without consuming it so User selections survive an OIDC Step-up redirect."
	patchOp.Errors = []int{http.StatusUnauthorized, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(authedAPI, patchOp, func(ctx context.Context, input *updateOAuthConsentDraftInput) (*oauthConsentOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.UpdateOAuthConsentDraft(ctx, p, input.ID, input.Body)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return &oauthConsentOutput{
			CacheControl:   "no-store",
			Pragma:         "no-cache",
			ReferrerPolicy: "no-referrer",
			Body:           res,
		}, nil
	})

	postOp := oauthConsentOperation("submitOAuthConsent", http.MethodPost, consentPath, "Approve or cancel a pending OAuth consent request")
	postOp.Description = "Consumes a single-use OAuth approval and returns the validated client redirect URL (including RFC 9207 iss and state). First-party outpost-mobile authorizations always require explicit Allow or Deny confirmation (never auto-skipped) and propagate sanitized device_name onto the issued code. Allow on MCP approvals requires Step-up Re-authentication (returning 403 step_up_required without consuming the approval while preserving submitted draft selections), User MCP enabled (403 mcp_user_disabled), a non-empty Admin ceiling (403 mcp_admin_ceiling_empty), and at least one permitted capability (422 mcp_no_permissions_selected). Deny consumes the approval without Step-up and returns an access_denied redirect URL."
	postOp.Errors = []int{http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(authedAPI, postOp, func(ctx context.Context, input *submitOAuthConsentInput) (*submitOAuthConsentOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.SubmitOAuthConsent(ctx, p, input.ID, input.Body)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return &submitOAuthConsentOutput{
			CacheControl:   "no-store",
			Pragma:         "no-cache",
			ReferrerPolicy: "no-referrer",
			Body:           res,
		}, nil
	})
}

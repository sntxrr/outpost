package httpapi

import (
	"bytes"
	"context"
	"html/template"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
)

var oauthConsentPage = template.Must(template.New("oauth-consent").Parse(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Authorize {{.Client}}</title>
  <style>
    body { font: 1rem/1.5 system-ui, sans-serif; margin: 0; }
    main { max-inline-size: 32rem; margin-inline: auto; padding: clamp(1.25rem, 6vw, 3rem); }
    h1 { line-height: 1.15; }
    ul { padding-inline-start: 1.5rem; }
    form { display: flex; flex-wrap: wrap; gap: .75rem; margin-block-start: 1.5rem; }
    button { min-block-size: 3rem; padding-inline: 1rem; font: inherit; }
  </style>
</head>
<body>
  <main>
    <h1>Authorize {{.Client}}</h1>
    <p>Allow these permissions if you just requested them from the app.</p>
    <ul>{{range .Permissions}}<li>{{.}}</li>{{end}}</ul>
    <form method="post" action="{{.Action}}">
      <input type="hidden" name="approval" value="{{.Approval}}">
      <button type="submit" name="decision" value="deny">Deny access</button>
      <button type="submit" name="decision" value="allow">Allow access</button>
    </form>
  </main>
</body>
</html>`))

var oauthClientLabels = map[string]string{
	"outpost-desktop": "Outpost Desktop",
	"outpost-mobile":  "Outpost Mobile",
}

var oauthPermissionLabels = map[string]string{
	auth.ScopeRead:   "Read your Workspace",
	auth.ScopeWrite:  "Make changes to your Workspace",
	auth.ScopeAdmin:  "Act on your behalf as an Instance Admin",
	"dav":            "Access your calendars and contacts through DAV",
	"offline_access": "Keep access after you close the browser",
	auth.ScopeMCP:    "Access your Workspace through MCP",
}

func writeOAuthConsent(w http.ResponseWriter, approval string, client auth.OAuthClientInfo, scopes string) {
	clientLabel := strings.TrimSpace(client.ClientName)
	if clientLabel == "" {
		clientLabel = oauthClientLabels[client.ID]
	}
	if clientLabel == "" {
		clientLabel = client.ID
	}
	fields := struct {
		Action, Approval, Client string
		Permissions              []string
	}{Action: auth.OAuthAuthorizePath, Approval: approval, Client: clientLabel}
	for _, scope := range strings.Fields(scopes) {
		if label := oauthPermissionLabels[scope]; label != "" {
			fields.Permissions = append(fields.Permissions, label)
		}
	}

	var page bytes.Buffer
	if err := oauthConsentPage.Execute(&page, fields); err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error")
		return
	}
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
	// A navigation POST from a no-referrer page sends Origin: null.
	w.Header().Set("Referrer-Policy", "same-origin")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write(page.Bytes())
}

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
	getOp.Description = "Returns session-bound consent details for a pending MCP (CIMD or DCR) or built-in native Outpost app authorization request, including verified CIMD origin vs. DCR unverified badge metadata, redirect host and loopback flag, live Admin ceiling, User MCP state, Sending Identity options, and saved draft selections."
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
	postOp.Description = "Consumes a single-use OAuth approval and returns the validated client redirect URL (including RFC 9207 iss and state). Allow on MCP approvals requires Step-up Re-authentication (returning 403 step_up_required without consuming the approval while preserving submitted draft selections), User MCP enabled (403 mcp_user_disabled), a non-empty Admin ceiling (403 mcp_admin_ceiling_empty), and at least one permitted capability (422 mcp_no_permissions_selected). Deny consumes the approval without Step-up and returns an access_denied redirect URL."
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

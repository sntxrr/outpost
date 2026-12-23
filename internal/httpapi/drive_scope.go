package httpapi

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

type driveRouteKey struct {
	method  string
	pattern string
}

// driveRouteAllowlist is the explicit deny-by-default HTTP allowlist for
// least-privilege Outpost Drive OAuth tokens (drive:read / drive:write, ADR-0039).
// Every authenticated route omitted from this table — including permanent Trash
// purge (DELETE /api/v1/drive/trash*), Share Link password reveal,
// /api/v1/me/devices*, /api/v1/auth/logout, and all Mail, Calendar, Contacts,
// Tasks, Notes-only, DAV, MCP, and Admin routes — is rejected with 403.
var driveRouteAllowlist = map[driveRouteKey]string{
	// Drive reads (drive:read)
	{http.MethodGet, "/api/v1/drive/items"}:                auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/items/{id}"}:           auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/items/{id}/summary"}:   auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/items/{id}/metadata"}:  auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/items/{id}/content"}:   auth.ScopeDriveRead,
	{http.MethodHead, "/api/v1/drive/items/{id}/content"}:  auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/items/{id}/download"}:  auth.ScopeDriveRead,
	{http.MethodHead, "/api/v1/drive/items/{id}/download"}: auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/downloads"}:            auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/items/{id}/thumbnail"}: auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/items/{id}/preview"}:   auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/search"}:               auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/tags"}:                 auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/trash"}:                auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/watch"}:                auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/drive/jobs"}:                 auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/shares"}:                     auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/shares/{id}"}:                auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/jobs/{id}"}:                  auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/sync/changes"}:               auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/events"}:                     auth.ScopeDriveRead,
	{http.MethodGet, "/api/v1/me/capabilities"}:            auth.ScopeDriveRead,

	// Drive writes (drive:write)
	{http.MethodPost, "/api/v1/drive/items/folders"}:       auth.ScopeDriveWrite,
	{http.MethodPatch, "/api/v1/drive/items/{id}"}:         auth.ScopeDriveWrite,
	{http.MethodPost, "/api/v1/drive/items/transfer"}:      auth.ScopeDriveWrite,
	{http.MethodPost, "/api/v1/drive/items/upload"}:        auth.ScopeDriveWrite,
	{http.MethodPost, "/api/v1/drive/trash"}:               auth.ScopeDriveWrite,
	{http.MethodPost, "/api/v1/drive/trash/impact"}:        auth.ScopeDriveWrite,
	{http.MethodPost, "/api/v1/drive/trash/{id}/restore"}:  auth.ScopeDriveWrite,
	{http.MethodPut, "/api/v1/drive/items/stars"}:          auth.ScopeDriveWrite,
	{http.MethodPut, "/api/v1/drive/items/{id}/layout"}:    auth.ScopeDriveWrite,
	{http.MethodPut, "/api/v1/drive/items/{id}/tags"}:      auth.ScopeDriveWrite,
	{http.MethodPost, "/api/v1/drive/items/tags"}:          auth.ScopeDriveWrite,
	{http.MethodPost, "/api/v1/drive/jobs/{id}/retry"}:     auth.ScopeDriveWrite,
	{http.MethodPost, "/api/v1/drive/rescan"}:              auth.ScopeDriveWrite,
	{http.MethodOptions, "/api/v1/uploads"}:                auth.ScopeDriveWrite,
	{http.MethodPost, "/api/v1/uploads"}:                   auth.ScopeDriveWrite,
	{http.MethodHead, "/api/v1/uploads/{id}"}:              auth.ScopeDriveWrite,
	{http.MethodPatch, "/api/v1/uploads/{id}"}:             auth.ScopeDriveWrite,
	{http.MethodDelete, "/api/v1/uploads/{id}"}:            auth.ScopeDriveWrite,
	{http.MethodPost, "/api/v1/shares"}:                    auth.ScopeDriveWrite,
	{http.MethodPatch, "/api/v1/shares/{id}"}:              auth.ScopeDriveWrite,
	{http.MethodDelete, "/api/v1/shares/{id}"}:             auth.ScopeDriveWrite,
}

func driveRouteRequiredScope(r *http.Request) (string, bool) {
	if r == nil {
		return "", false
	}
	rctx := chi.RouteContext(r.Context())
	if rctx == nil {
		return "", false
	}
	pattern := rctx.RoutePattern()
	if pattern == "" {
		return "", false
	}
	scope, ok := driveRouteAllowlist[driveRouteKey{method: r.Method, pattern: pattern}]
	return scope, ok
}

func checkBearerScope(r *http.Request, principal *authctx.Principal) *Problem {
	if principal == nil || principal.AuthKind != authctx.AuthKindOAuthBearer {
		return nil
	}
	if principal.IsDriveScoped() {
		scope, allowed := driveRouteRequiredScope(r)
		if !allowed {
			p := NewProblem(http.StatusForbidden, "insufficient_scope", "this OAuth token is not permitted to access this endpoint").
				WithHeader("WWW-Authenticate", `Bearer error="insufficient_scope"`)
			p.RequestID = logging.RequestIDFromContext(r.Context())
			return p
		}
		if !principal.HasScope(scope) {
			p := NewProblem(http.StatusForbidden, "insufficient_scope", "the OAuth token lacks the required scope").
				WithHeader("WWW-Authenticate", `Bearer error="insufficient_scope", scope="`+scope+`"`)
			p.RequestID = logging.RequestIDFromContext(r.Context())
			return p
		}
		return nil
	}
	if scope := requiredBearerScope(r); scope != "" && !principal.HasScope(scope) {
		p := NewProblem(http.StatusForbidden, "insufficient_scope", "the OAuth token lacks the required scope").
			WithHeader("WWW-Authenticate", `Bearer error="insufficient_scope", scope="`+scope+`"`)
		p.RequestID = logging.RequestIDFromContext(r.Context())
		return p
	}
	return nil
}

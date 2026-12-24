package httpapi

import (
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

func authenticateRequest(r *http.Request, authFn func() authctx.Authenticator, cfgFn func() *config.Config) (*authctx.Principal, *Problem) {
	var cfg *config.Config
	if cfgFn != nil {
		cfg = cfgFn()
	}
	if prob := enforceHTTPSProblem(r, cfg); prob != nil {
		return nil, prob
	}
	if prob := checkDualProtocolHeadersProblem(r); prob != nil {
		return nil, prob
	}
	if prob := checkOptionalMobileProtocolHeaderProblem(r); prob != nil {
		return nil, prob
	}
	if prob := checkOptionalDriveProtocolHeaderProblem(r); prob != nil {
		return nil, prob
	}

	var authenticator authctx.Authenticator = authctx.DenyAllAuthenticator{}
	if authFn != nil {
		if resolved := authFn(); resolved != nil {
			authenticator = resolved
		}
	}

	principal, err := authenticator.Authenticate(r.Context(), r)
	if err == nil && principal != nil && principal.WorkspaceID != "" {
		if principal.AuthKind == authctx.AuthKindMCP {
			p := NewProblem(http.StatusUnauthorized, "unauthenticated", "authentication required")
			p.RequestID = logging.RequestIDFromContext(r.Context())
			p.WithHeader("WWW-Authenticate", `Bearer error="invalid_token"`)
			return nil, p
		}
		if principal.AuthKind == authctx.AuthKindOAuthBearer && principal.OAuthClientID == auth.ClientIDDrive {
			if prob := checkRequiredDriveProtocolHeaderProblem(r); prob != nil {
				return nil, prob
			}
		}
		if principal.AuthKind == authctx.AuthKindSession {
			if csrfProb := verifyCookieCSRF(r, cfgFn); csrfProb != nil {
				return nil, csrfProb
			}
		}
		if prob := checkBearerScope(r, principal); prob != nil {
			return nil, prob
		}
		return principal, nil
	}

	reqID := logging.RequestIDFromContext(r.Context())
	var authErr authctx.AuthError
	if err != nil && errors.As(err, &authErr) {
		p := NewProblem(authErr.HTTPStatus(), authErr.ProblemCode(), authErr.Error())
		p.RequestID = reqID
		return nil, p
	}

	p := NewProblem(http.StatusUnauthorized, "unauthenticated", "authentication required")
	p.RequestID = reqID
	p.WithHeader("WWW-Authenticate", "Bearer")
	if fields := strings.Fields(r.Header.Get("Authorization")); len(fields) > 0 && strings.EqualFold(fields[0], "Bearer") {
		p.WithHeader("WWW-Authenticate", `Bearer error="invalid_token"`)
	}
	return nil, p
}

// RequireAuthMiddleware authenticates raw chi HTTP handlers using authFn,
// enforcing Origin/Sec-Fetch-Site CSRF protection on cookie-authenticated
// unsafe methods and writing an RFC 9457 Problem Details response on failure.
func RequireAuthMiddleware(authFn func() authctx.Authenticator, cfgFn func() *config.Config) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			p, prob := authenticateRequest(r, authFn, cfgFn)
			if prob != nil {
				WriteProblem(w, r, prob)
				return
			}
			reissueLegacySessionCookie(w, r, p, authFn, cfgFn)
			next.ServeHTTP(w, r.WithContext(authctx.WithPrincipal(r.Context(), p)))
		})
	}
}

func humaAuthMiddleware(api huma.API, authFn func() authctx.Authenticator, cfgFn func() *config.Config) func(ctx huma.Context, next func(huma.Context)) {
	return func(ctx huma.Context, next func(huma.Context)) {
		r, w := humachi.Unwrap(ctx)
		p, prob := authenticateRequest(r, authFn, cfgFn)
		if prob != nil {
			writeHumaProblem(api, ctx, prob)
			return
		}
		reissueLegacySessionCookie(w, r, p, authFn, cfgFn)
		next(huma.WithContext(ctx, authctx.WithPrincipal(ctx.Context(), p)))
	}
}

// clockProvider is implemented by auth.Service so legacy session cookie reissue
// reuses the authenticator's clock (including FakeClock in tests) without
// changing middleware signatures. Any wrapper around auth.Service must forward
// Clock() to preserve deterministic cookie Max-Age calculations.
type clockProvider interface {
	Clock() clock.Clock
}

func reissueLegacySessionCookie(w http.ResponseWriter, r *http.Request, p *authctx.Principal, authFn func() authctx.Authenticator, cfgFn func() *config.Config) {
	if cfgFn == nil {
		return
	}
	var clk clock.Clock
	if authFn != nil {
		if cp, ok := authFn().(clockProvider); ok {
			clk = cp.Clock()
		}
	}
	reissueLegacySessionCookieWithClock(w, r, p, cfgFn(), clk)
}

func reissueLegacySessionCookieWithClock(w http.ResponseWriter, r *http.Request, p *authctx.Principal, cfg *config.Config, clk clock.Clock) {
	if w == nil || r == nil || p == nil || p.AuthKind != authctx.AuthKindSession {
		return
	}
	cookieExp := p.SessionCookieExpiresAt
	if cookieExp == nil {
		cookieExp = p.ExpiresAt
	}
	if cookieExp == nil {
		return
	}
	if r.URL != nil && r.URL.Path == "/api/v1/auth/logout" {
		return
	}
	if !auth.UseSecureCookies(r, cfg) {
		return
	}
	token, isLegacy, ok := auth.ResolveSessionCookieToken(r, true)
	if !ok || !isLegacy {
		return
	}
	http.SetCookie(w, buildSessionCookie(true, clk, token, *cookieExp))
	http.SetCookie(w, buildClearCookie(auth.SessionCookieName, true))
}

// humaStepUpMiddleware enforces User-level 15-minute step-up re-authentication
// on sensitive security mutations, returning RFC 9457 403 (code: step_up_required)
// when step-up authentication is missing or expired.
func humaStepUpMiddleware(api huma.API, clk clock.Clock) func(ctx huma.Context, next func(huma.Context)) {
	if clk == nil {
		clk = clock.RealClock{}
	}
	return func(ctx huma.Context, next func(huma.Context)) {
		principal, ok := authctx.FromContext(ctx.Context())
		if !ok || principal == nil {
			p := NewProblem(http.StatusUnauthorized, "unauthenticated", "authentication required")
			p.RequestID = logging.RequestIDFromContext(ctx.Context())
			_ = huma.WriteErr(api, ctx, p.Status, p.Detail, p)
			return
		}
		if !auth.IsStepUpValidAt(principal, clk.Now()) {
			p := NewProblem(http.StatusForbidden, "step_up_required", "recent re-authentication required for this action")
			p.RequestID = logging.RequestIDFromContext(ctx.Context())
			_ = huma.WriteErr(api, ctx, p.Status, p.Detail, p)
			return
		}
		next(ctx)
	}
}

func requiredBearerScope(r *http.Request) string {
	if r.URL.Path == "/api/v1/auth/logout" {
		return ""
	}
	if r.URL.Path == "/api/v1/admin" || strings.HasPrefix(r.URL.Path, "/api/v1/admin/") {
		return auth.ScopeAdmin
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return auth.ScopeRead
	default:
		return auth.ScopeWrite
	}
}

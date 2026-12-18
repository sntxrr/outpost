package httpapi

import (
	"context"
	"net/http"
	"net/url"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auth"
)

const (
	oidcSettingsPath = "/api/v1/admin/settings/oidc"
	oidcIdentityPath = "/api/v1/me/oidc"
	oidcStepUpPath   = "/api/v1/auth/oidc/step-up"
)

type oidcSettingsInput struct {
	Body auth.OIDCSettingsPatch
}

type oidcSettingsOutput struct {
	Body auth.OIDCSettingsView
}

type oidcIdentitiesOutput struct {
	Body struct {
		Items []auth.OIDCIdentity `json:"items"`
	}
}

type oidcUnlinkInput struct {
	Issuer string `query:"issuer" doc:"Issuer to unlink. Defaults to the current configured provider."`
}

type oidcStartInput struct {
	Next string `query:"next" maxLength:"4096" doc:"Same-origin path to return to after OIDC authentication."`
}

type oidcStartOutput struct {
	SetCookie    []string `header:"Set-Cookie"`
	CacheControl string   `header:"Cache-Control"`
	Body         struct {
		AuthorizationURL string `json:"authorization_url"`
	}
}

func registerOIDCRoutes(root chi.Router, authedAPI, stepUpAPI, adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
	httpsRoot := root.With(RequireHTTPSMiddleware(deps.Config))
	httpsRoot.Get(auth.OIDCStartPath, func(w http.ResponseWriter, r *http.Request) {
		authFlowNoStore(w)
		svc := routeAuthService(deps)
		if svc == nil {
			WriteProblem(w, r, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "auth service unavailable"))
			return
		}
		query, err := url.ParseQuery(r.URL.RawQuery)
		if err != nil || !singleFormValues(query) || len(query.Get("next")) > 4096 {
			WriteProblem(w, r, mapAuthError(r.Context(), deps.Logger, auth.ErrOIDCFlow))
			return
		}
		start, err := svc.BeginOIDC(r.Context(), auth.OIDCLogin, nil, query.Get("next"))
		if err != nil {
			WriteProblem(w, r, mapAuthError(r.Context(), deps.Logger, err))
			return
		}
		http.SetCookie(w, oidcStateCookie(auth.UseSecureCookies(r, deps.Config()), start.State, start.BrowserToken, int(start.ExpiresAt.Sub(deps.Clock.Now()).Seconds())))
		http.Redirect(w, r, start.URL, http.StatusFound)
	})

	httpsRoot.Get(auth.OIDCCallbackPath, func(w http.ResponseWriter, r *http.Request) {
		authFlowNoStore(w)
		svc := routeAuthService(deps)
		if svc == nil {
			WriteProblem(w, r, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "auth service unavailable"))
			return
		}
		query, err := url.ParseQuery(r.URL.RawQuery)
		state := query.Get("state")
		if err != nil || !singleFormValues(query) || !auth.ValidOpaqueToken(state) {
			WriteProblem(w, r, mapAuthError(r.Context(), deps.Logger, auth.ErrOIDCFlow))
			return
		}
		cookie, err := r.Cookie(auth.OIDCStateCookiePrefix + state)
		if err != nil {
			WriteProblem(w, r, mapAuthError(r.Context(), deps.Logger, auth.ErrOIDCFlow))
			return
		}
		secureCookies := auth.UseSecureCookies(r, deps.Config())
		http.SetCookie(w, oidcStateCookie(secureCookies, state, "", -1))
		p, _ := svc.AuthenticateSession(r.Context(), r)
		ci := ClientInfoFromContext(r.Context())
		code := query.Get("code")
		if query.Get("error") != "" {
			code = ""
		}
		result, err := svc.FinishOIDC(r.Context(), auth.OIDCCallback{
			State: state, BrowserToken: cookie.Value, Code: code, Principal: p, ClientIP: ci.IP, UserAgent: ci.UserAgent,
		})
		if err != nil && result.RedirectTo != "" {
			// A failed Admin test sign-in goes back to the Admin screen, which explains it.
			_ = mapAuthError(r.Context(), deps.Logger, err)
			http.Redirect(w, r, result.RedirectTo, http.StatusFound)
			return
		}
		if err != nil {
			WriteProblem(w, r, mapAuthError(r.Context(), deps.Logger, err))
			return
		}
		if result.Session != nil {
			http.SetCookie(w, buildSessionCookie(secureCookies, deps.Clock, result.Session.SessionToken, result.Session.SessionExpires))
		} else if p != nil {
			reissueLegacySessionCookieWithClock(w, r, p, deps.Config(), deps.Clock)
		}
		http.Redirect(w, r, result.RedirectTo, http.StatusFound)
	})

	huma.Register(adminAPI, accountOperation("getOIDCSettings", http.MethodGet, oidcSettingsPath, "Get OIDC provider settings", adminTag),
		func(_ context.Context, _ *struct{}) (*oidcSettingsOutput, error) {
			return &oidcSettingsOutput{Body: auth.OIDCSettings(deps.Config())}, nil
		})
	patch := accountOperation("patchOIDCSettings", http.MethodPatch, oidcSettingsPath, "Update OIDC provider settings", adminTag)
	patch.Errors = []int{http.StatusConflict, http.StatusUnprocessableEntity, http.StatusBadGateway}
	huma.Register(adminStepUpAPI, patch, func(ctx context.Context, in *oidcSettingsInput) (*oidcSettingsOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		view, err := svc.UpdateOIDCSettings(ctx, p, in.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return &oidcSettingsOutput{Body: view}, nil
	})

	testOp := oidcSessionOperation("startOIDCTest", http.MethodPost, oidcSettingsPath+"/test", "Start an Admin test sign-in with the OIDC provider")
	testOp.Tags = []string{adminTag}
	testOp.Description = "Works once an issuer and client ID are saved, before anyone else can sign in with the provider. " +
		"Success links the Admin's provider account, clears awaiting_test and, when login_mode is built_in, turns on hybrid. " +
		"Needs recent verification unless the Admin is already linked to the configured issuer. " +
		"A failed test returns to next with an sso_error reason: denied, conflict, provider or failed."
	// Not on adminStepUpAPI: BeginOIDC asks for recent verification only when
	// the test would link a new account (see auth.Service.BeginOIDC).
	huma.Register(adminAPI, testOp, oidcStartHandler(deps, auth.OIDCTest, "/admin/sign-in"))

	huma.Register(authedAPI, oidcSessionOperation("listOIDCIdentities", http.MethodGet, oidcIdentityPath, "List linked OIDC identities"),
		func(ctx context.Context, _ *struct{}) (*oidcIdentitiesOutput, error) {
			svc, p, err := accountService(ctx, deps)
			if err != nil {
				return nil, err
			}
			items, err := svc.OIDCIdentities(ctx, p)
			if err != nil {
				return nil, mapAuthError(ctx, deps.Logger, err)
			}
			out := &oidcIdentitiesOutput{}
			out.Body.Items = items
			return out, nil
		})
	huma.Register(stepUpAPI, oidcSessionOperation("startOIDCLink", http.MethodPost, oidcIdentityPath+"/link", "Start linking an OIDC identity"), oidcStartHandler(deps, auth.OIDCLink, "/settings/security"))
	huma.Register(authedAPI, oidcSessionOperation("startOIDCStepUp", http.MethodPost, oidcStepUpPath, "Start fresh OIDC re-authentication"), oidcStartHandler(deps, auth.OIDCStepUp, "/settings/security"))
	huma.Register(adminAPI, oidcSessionOperation("startOIDCMasterKeyDownload", http.MethodPost, oidcStepUpPath+"/master-key-download", "Verify with OIDC for Master Key download"), oidcStartHandler(deps, auth.OIDCMasterKeyDownload, "/admin"))

	unlink := oidcSessionOperation("unlinkOIDCIdentity", http.MethodDelete, oidcIdentityPath, "Unlink an OIDC identity")
	unlink.DefaultStatus = http.StatusNoContent
	unlink.Errors = []int{http.StatusNotFound, http.StatusConflict}
	huma.Register(stepUpAPI, unlink, func(ctx context.Context, in *oidcUnlinkInput) (*struct{}, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.UnlinkOIDC(ctx, p, in.Issuer, ClientInfoFromContext(ctx).IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})
}

func oidcSessionOperation(id, method, path, summary string) huma.Operation {
	op := accountOperation(id, method, path, summary, "Auth")
	op.Security = sessionSecurity
	return op
}

func oidcStartHandler(deps Dependencies, purpose auth.OIDCPurpose, defaultNext string) func(context.Context, *oidcStartInput) (*oidcStartOutput, error) {
	return func(ctx context.Context, in *oidcStartInput) (*oidcStartOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if purpose == auth.OIDCMasterKeyDownload {
			if err := requireMasterKeyHTTPS(ctx); err != nil {
				return nil, err
			}
		}
		next := in.Next
		if next == "" {
			next = defaultNext
		}
		start, err := svc.BeginOIDC(ctx, purpose, p, next)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		cookie := oidcStateCookie(auth.UseSecureCookiesContext(ctx, deps.Config()), start.State, start.BrowserToken, int(start.ExpiresAt.Sub(deps.Clock.Now()).Seconds()))
		out := &oidcStartOutput{SetCookie: []string{cookie.String()}, CacheControl: "no-store"}
		out.Body.AuthorizationURL = start.URL
		return out, nil
	}
}

func oidcStateCookie(secure bool, state, value string, maxAge int) *http.Cookie {
	return &http.Cookie{
		Name: auth.OIDCStateCookiePrefix + state, Value: value, Path: auth.OIDCCallbackPath,
		MaxAge: maxAge, HttpOnly: true, Secure: secure, SameSite: http.SameSiteLaxMode,
	}
}

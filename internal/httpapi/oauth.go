package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
)

func registerOAuthRoutes(root chi.Router, authedAPI huma.API, deps Dependencies) {
	registerOAuthDiscoveryRoutes(root, deps)
	registerOAuthConsentRoutes(authedAPI, deps)

	root.Get(auth.OAuthAuthorizePath, func(w http.ResponseWriter, r *http.Request) {
		authFlowNoStore(w)
		svc := routeAuthService(deps)
		if svc == nil {
			writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable")
			return
		}
		query, err := url.ParseQuery(r.URL.RawQuery)
		if len(r.URL.RawQuery) > 4096 || err != nil || !singleFormValues(query) {
			writeOAuthError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		clientID, redirect := query.Get("client_id"), query.Get("redirect_uri")
		if clientID == "" {
			writeOAuthError(w, http.StatusBadRequest, "invalid_client")
			return
		}
		if redirect == "" {
			writeOAuthError(w, http.StatusBadRequest, "invalid_request")
			return
		}

		// Require an authenticated browser session BEFORE performing any
		// client resolution or outbound CIMD metadata fetch.
		p, err := svc.AuthenticateSession(r.Context(), r)
		if err != nil {
			next := auth.OAuthAuthorizePath + "?" + query.Encode()
			http.Redirect(w, r, "/login?"+url.Values{"next": {next}}.Encode(), http.StatusFound)
			return
		}
		reissueLegacySessionCookieWithClock(w, r, p, deps.Config(), deps.Clock)

		clientIP := ClientInfoFromContext(r.Context()).IP
		resolved, err := svc.ResolveOAuthAuthorizeClient(r.Context(), clientID, redirect, clientIP)
		if err != nil {
			var rlErr *auth.RateLimitedError
			if errors.As(err, &rlErr) {
				secs := int(rlErr.RetryAfter.Seconds())
				if secs < 1 {
					secs = 1
				}
				w.Header().Set("Retry-After", strconv.Itoa(secs))
				writeOAuthError(w, http.StatusTooManyRequests, "rate_limited")
				return
			}
			status, code := oauthError(err)
			writeOAuthError(w, status, code)
			return
		}
		client := resolved.Client

		issuer := canonicalPublicURL(deps.Config())
		state := query.Get("state")
		switch query.Get("response_type") {
		case "":
			oauthRedirect(w, r, issuer, redirect, state, "error", "invalid_request")
			return
		case "code":
		default:
			oauthRedirect(w, r, issuer, redirect, state, "error", "unsupported_response_type")
			return
		}
		challenge := query.Get("code_challenge")
		if query.Get("code_challenge_method") != "S256" || !auth.ValidOpaqueToken(challenge) {
			oauthRedirect(w, r, issuer, redirect, state, "error", "invalid_request")
			return
		}
		scopes, err := auth.NormalizeOAuthScopesForPurpose(client.Purpose, query.Get("scope"))
		if err != nil {
			oauthRedirect(w, r, issuer, redirect, state, "error", "invalid_scope")
			return
		}
		resource, err := auth.ValidateOAuthResource(client.Purpose, query.Get("resource"), issuer)
		if err != nil {
			oauthRedirect(w, r, issuer, redirect, state, "error", "invalid_target")
			return
		}

		approval, err := svc.BeginOAuthApproval(r.Context(), p, auth.OAuthAuthorization{
			ClientID:         clientID,
			RedirectURI:      redirect,
			Challenge:        challenge,
			Scopes:           scopes,
			State:            state,
			Purpose:          client.Purpose,
			Resource:         resource,
			CIMDMetadataJSON: resolved.CIMDMetadataJSON,
			DisplayName:      client.ClientName,
		})
		if err != nil {
			oauthRedirect(w, r, issuer, redirect, state, "error", "server_error")
			return
		}
		writeOAuthConsent(w, approval, client, scopes)
	})
	root.Post(auth.OAuthAuthorizePath, func(w http.ResponseWriter, r *http.Request) {
		authFlowNoStore(w)
		svc := routeAuthService(deps)
		if svc == nil {
			writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable")
			return
		}
		p, err := svc.AuthenticateSession(r.Context(), r)
		if err != nil {
			WriteProblem(w, r, mapAuthError(r.Context(), deps.Logger, err))
			return
		}
		if problem := verifyCookieCSRF(r, deps.Config); problem != nil {
			WriteProblem(w, r, problem)
			return
		}
		reissueLegacySessionCookieWithClock(w, r, p, deps.Config(), deps.Clock)
		form := oauthPostedForm(w, r)
		if form == nil {
			writeOAuthError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		decision := form.Get("decision")
		if decision != "allow" && decision != "deny" {
			writeOAuthError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		issuer := canonicalPublicURL(deps.Config())
		result, err := svc.FinishOAuthApproval(r.Context(), p, form.Get("approval"), decision == "allow")
		switch {
		case errors.Is(err, auth.ErrOAuthGrant):
			writeOAuthError(w, http.StatusBadRequest, "invalid_request")
		case errors.Is(err, auth.ErrStepUpRequired), errors.Is(err, auth.ErrAdminRequired), errors.Is(err, authctx.ErrUnauthenticated),
			errors.Is(err, auth.ErrMCPDisabled), errors.Is(err, auth.ErrMCPUserDisabled),
			errors.Is(err, auth.ErrMCPAdminCeilingEmpty), errors.Is(err, auth.ErrMCPNoPermissionsSelected):
			oauthRedirect(w, r, issuer, result.RedirectURI, result.State, "error", "access_denied")
		case err != nil:
			writeOAuthError(w, http.StatusInternalServerError, "server_error")
		case decision == "deny":
			oauthRedirect(w, r, issuer, result.RedirectURI, result.State, "error", "access_denied")
		default:
			oauthRedirect(w, r, issuer, result.RedirectURI, result.State, "code", result.Code)
		}
	})

	root.Post(auth.OAuthTokenPath, oauthFormHandler(deps, true, true, func(ctx context.Context, svc *auth.Service, form url.Values) (any, error) {
		clientID := form.Get("client_id")
		resource := form.Get("resource")
		switch form.Get("grant_type") {
		case "authorization_code":
			if form.Get("code") == "" || form.Get("redirect_uri") == "" || form.Get("code_verifier") == "" {
				return nil, oauthRequestError("invalid_request")
			}
			return svc.ExchangeOAuthCode(ctx, clientID, form.Get("redirect_uri"), form.Get("code"), form.Get("code_verifier"), resource)
		case "refresh_token":
			if form.Get("refresh_token") == "" {
				return nil, oauthRequestError("invalid_request")
			}
			return svc.RefreshOAuth(ctx, clientID, form.Get("refresh_token"), form.Get("scope"), resource)
		case "":
			return nil, oauthRequestError("invalid_request")
		default:
			return nil, oauthRequestError("unsupported_grant_type")
		}
	}))

	root.Post(auth.OAuthRevokePath, oauthFormHandler(deps, false, false, func(ctx context.Context, svc *auth.Service, form url.Values) (any, error) {
		if form.Get("token") == "" {
			return nil, oauthRequestError("invalid_request")
		}
		return nil, svc.RevokeOAuthToken(ctx, form.Get("client_id"), form.Get("token"))
	}))

	root.Post(auth.OAuthRegisterPath, func(w http.ResponseWriter, r *http.Request) {
		authFlowNoStore(w)
		svc := routeAuthService(deps)
		if svc == nil {
			writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable")
			return
		}
		enabled, err := svc.IsDCREnabled(r.Context())
		if err != nil {
			writeOAuthError(w, http.StatusInternalServerError, "server_error")
			return
		}
		if !enabled {
			WriteProblem(w, r, NewProblem(http.StatusNotFound, "not_found", "dynamic client registration is not available"))
			return
		}
		if !checkWellKnownOrigin(r, deps.Config) {
			writeOAuthError(w, http.StatusForbidden, "access_denied")
			return
		}

		mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || (mediaType != "application/json" && !(strings.HasPrefix(mediaType, "application/") && strings.HasSuffix(mediaType, "+json"))) {
			writeOAuthErrorDescription(w, http.StatusBadRequest, "invalid_client_metadata", "Content-Type must be application/json")
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
		var req auth.DCRRegistrationRequest
		dec := json.NewDecoder(r.Body)
		if err := dec.Decode(&req); err != nil {
			writeOAuthErrorDescription(w, http.StatusBadRequest, "invalid_client_metadata", "malformed JSON request body")
			return
		}
		var trailing any
		if err := dec.Decode(&trailing); err != io.EOF {
			writeOAuthErrorDescription(w, http.StatusBadRequest, "invalid_client_metadata", "unexpected trailing JSON data")
			return
		}

		clientIP := ClientInfoFromContext(r.Context()).IP
		resp, err := svc.RegisterDCRClient(r.Context(), req, clientIP)
		if err != nil {
			var rlErr *auth.RateLimitedError
			switch {
			case errors.Is(err, auth.ErrDCRDisabled):
				WriteProblem(w, r, NewProblem(http.StatusNotFound, "not_found", "dynamic client registration is not available"))
			case errors.As(err, &rlErr):
				secs := int(rlErr.RetryAfter.Seconds())
				if secs < 1 {
					secs = 1
				}
				w.Header().Set("Retry-After", strconv.Itoa(secs))
				writeOAuthErrorDescription(w, http.StatusTooManyRequests, "rate_limited", rlErr.Error())
			case errors.Is(err, auth.ErrDCRClientCapReached):
				writeOAuthErrorDescription(w, http.StatusTooManyRequests, "too_many_clients", err.Error())
			case errors.Is(err, auth.ErrDCRInvalidRedirectURI):
				writeOAuthErrorDescription(w, http.StatusBadRequest, "invalid_redirect_uri", err.Error())
			case errors.Is(err, auth.ErrDCRInvalidMetadata):
				writeOAuthErrorDescription(w, http.StatusBadRequest, "invalid_client_metadata", err.Error())
			default:
				writeOAuthError(w, http.StatusInternalServerError, "server_error")
			}
			return
		}
		writeJSON(w, http.StatusCreated, resp)
	})
}

func routeAuthService(deps Dependencies) *auth.Service {
	if deps.Auth == nil {
		return nil
	}
	return deps.Auth()
}

type oauthRequestError string

func (e oauthRequestError) Error() string { return string(e) }

func oauthFormHandler(deps Dependencies, rateLimitAuthFailures, enforceMCPHTTPS bool, handle func(context.Context, *auth.Service, url.Values) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		authFlowNoStore(w)
		svc := routeAuthService(deps)
		if svc == nil {
			writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable")
			return
		}
		clientIP := ClientInfoFromContext(r.Context()).IP
		if rateLimitAuthFailures {
			if err := svc.CheckMCPAuthRateLimit(r.Context(), clientIP, "oauth_token"); err != nil {
				var rlErr *auth.RateLimitedError
				if errors.As(err, &rlErr) {
					secs := int(rlErr.RetryAfter.Seconds())
					if secs < 1 {
						secs = 1
					}
					w.Header().Set("Retry-After", strconv.Itoa(secs))
					writeOAuthError(w, http.StatusTooManyRequests, "rate_limited")
					return
				}
			}
		}
		form := oauthPostedForm(w, r)
		if form == nil {
			writeOAuthError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		// Public clients only ("none"): reject Authorization headers and non-empty
		// client_secret values, while treating an empty client_secret= as absent.
		if r.Header.Get("Authorization") != "" || form.Get("client_secret") != "" {
			if rateLimitAuthFailures {
				svc.RecordMCPAuthFailure(clientIP)
			}
			writeOAuthError(w, http.StatusBadRequest, "invalid_client")
			return
		}
		client, err := svc.LookupOAuthClient(r.Context(), form.Get("client_id"))
		if err != nil {
			if rateLimitAuthFailures {
				svc.RecordMCPAuthFailure(clientIP)
			}
			status, code := oauthError(err)
			writeOAuthError(w, status, code)
			return
		}
		if enforceMCPHTTPS && client.Purpose == "mcp" && !mcpTokenTransportAllowed(r, deps.Config()) {
			writeOAuthErrorDescription(w, http.StatusForbidden, "invalid_request", "HTTPS is required for MCP OAuth token requests")
			return
		}
		body, err := handle(r.Context(), svc, form)
		if err != nil {
			if rateLimitAuthFailures && (errors.Is(err, auth.ErrOAuthGrant) || errors.Is(err, auth.ErrOAuthClient)) {
				svc.RecordMCPAuthFailure(clientIP)
			}
			status, code := oauthError(err)
			writeOAuthError(w, status, code)
			return
		}
		if body == nil {
			w.WriteHeader(http.StatusOK)
			return
		}
		writeJSON(w, http.StatusOK, body)
	}
}

func oauthPostedForm(w http.ResponseWriter, r *http.Request) url.Values {
	r.Body = http.MaxBytesReader(w, r.Body, 8<<10)
	mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if mediaType != "application/x-www-form-urlencoded" || r.ParseForm() != nil || !singleFormValues(r.PostForm) {
		return nil
	}
	return r.PostForm
}

func singleFormValues(values url.Values) bool {
	for _, list := range values {
		if len(list) != 1 {
			return false
		}
	}
	return true
}

func oauthError(err error) (int, string) {
	var requestErr oauthRequestError
	switch {
	case errors.As(err, &requestErr):
		return http.StatusBadRequest, requestErr.Error()
	case errors.Is(err, auth.ErrOAuthClient):
		return http.StatusBadRequest, "invalid_client"
	case errors.Is(err, auth.ErrOAuthRedirect):
		return http.StatusBadRequest, "invalid_request"
	case errors.Is(err, auth.ErrOAuthScope):
		return http.StatusBadRequest, "invalid_scope"
	case errors.Is(err, auth.ErrOAuthTarget):
		return http.StatusBadRequest, "invalid_target"
	case errors.Is(err, auth.ErrOAuthGrant):
		return http.StatusBadRequest, "invalid_grant"
	default:
		return http.StatusInternalServerError, "server_error"
	}
}

func authFlowNoStore(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Referrer-Policy", "no-referrer")
}

func writeOAuthError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

func writeOAuthErrorDescription(w http.ResponseWriter, status int, code, description string) {
	writeJSON(w, status, map[string]string{"error": code, "error_description": description})
}

func oauthRedirect(w http.ResponseWriter, r *http.Request, issuer, redirect, state, key, value string) {
	query := url.Values{key: {value}}
	if issuer != "" {
		query.Set("iss", issuer)
	}
	if state != "" {
		query.Set("state", state)
	}
	status := http.StatusFound
	if r.Method == http.MethodPost {
		status = http.StatusSeeOther
	}
	http.Redirect(w, r, appendOAuthRedirectParams(redirect, query), status)
}

func appendOAuthRedirectParams(redirect string, params url.Values) string {
	base, _, _ := strings.Cut(redirect, "#")
	encoded := params.Encode()
	if encoded == "" {
		return base
	}
	sep := "?"
	if strings.Contains(base, "?") {
		if strings.HasSuffix(base, "?") || strings.HasSuffix(base, "&") {
			sep = ""
		} else {
			sep = "&"
		}
	}
	return base + sep + encoded
}

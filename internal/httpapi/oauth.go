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
	"github.com/tumbleweedlabs/outpost/internal/config"
)

func registerOAuthRoutes(root chi.Router, authedAPI huma.API, deps Dependencies) {
	registerOAuthDiscoveryRoutes(root, deps)
	registerOAuthConsentRoutes(authedAPI, deps)

	root.Get(auth.OAuthAuthorizePath, func(w http.ResponseWriter, r *http.Request) {
		authFlowNoStore(w)
		if !enforceOAuthHTTPS(w, r, deps.Config) {
			return
		}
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
		if hasDualProtocolSignals(r, query[ParamMobileProtocolRevision], query[ParamDriveProtocolRevision]) {
			writeOAuthErrorDescription(w, http.StatusBadRequest, "invalid_request", "conflicting protocol headers: mobile and Drive protocol revisions cannot both be sent")
			return
		}
		// Enforce mobile protocol revision BEFORE session auth or approval
		// creation so an outdated mobile app is refused without creating
		// consent rows or forcing a sign-in round-trip. When redirect_uri is a
		// verified registered outpost-mobile callback URI, redirect the OAuth
		// error back to the app so system-browser flows (ASWebAuthenticationSession /
		// Custom Tabs) close cleanly and show the native update screen; otherwise
		// fall back to direct JSON to avoid open redirects.
		if clientID == auth.ClientIDMobile {
			if res := CheckMobileProtocolRevision(r, query[ParamMobileProtocolRevision], true, mobileProtocolPolicy(deps)); res.Status != MobileProtocolOK {
				if svc.CheckOAuthRedirect(r.Context(), auth.ClientIDMobile, redirect) == nil {
					redirectMobileProtocolOAuthError(w, r, canonicalPublicURL(deps.Config()), redirect, query.Get("state"), res)
					return
				}
				writeMobileProtocolOAuthError(w, res)
				return
			}
		} else if len(r.Header.Values(HeaderMobileProtocolRevision)) > 0 || len(query[ParamMobileProtocolRevision]) > 0 {
			if res := CheckMobileProtocolRevision(r, query[ParamMobileProtocolRevision], false, mobileProtocolPolicy(deps)); res.Status != MobileProtocolOK {
				writeMobileProtocolOAuthError(w, res)
				return
			}
		}
		// Enforce Outpost Drive protocol revision pre-auth whenever present, and
		// require it on outpost-drive authorize calls.
		if clientID == auth.ClientIDDrive {
			if res := CheckDriveProtocolRevision(r, query[ParamDriveProtocolRevision], true, driveProtocolPolicy(deps)); res.Status != MobileProtocolOK {
				if svc.CheckOAuthRedirect(r.Context(), auth.ClientIDDrive, redirect) == nil {
					redirectDriveProtocolOAuthError(w, r, canonicalPublicURL(deps.Config()), redirect, query.Get("state"), res)
					return
				}
				writeDriveProtocolOAuthError(w, res)
				return
			}
		} else if len(r.Header.Values(HeaderDriveProtocolRevision)) > 0 || len(query[ParamDriveProtocolRevision]) > 0 {
			if res := CheckDriveProtocolRevision(r, query[ParamDriveProtocolRevision], false, driveProtocolPolicy(deps)); res.Status != MobileProtocolOK {
				writeDriveProtocolOAuthError(w, res)
				return
			}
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
		scopes, err := auth.NormalizeOAuthScopesForClient(client.ID, client.Purpose, query.Get("scope"))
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
			DeviceName:       query.Get("device_name"),
			DevicePlatform:   query.Get("device_platform"),
			AppVersion:       query.Get("app_version"),
		})
		if err != nil {
			oauthRedirect(w, r, issuer, redirect, state, "error", "server_error")
			return
		}
		http.Redirect(w, r, "/oauth/consent?"+url.Values{"approval": {approval}}.Encode(), http.StatusFound)
	})

	root.Post(auth.OAuthTokenPath, oauthFormHandler(deps, true, true, true, func(ctx context.Context, svc *auth.Service, form url.Values) (any, error) {
		clientID := form.Get("client_id")
		resource := form.Get("resource")
		clientIP := ClientInfoFromContext(ctx).IP
		meta := auth.OAuthDeviceMetadata{
			DeviceName:     form.Get("device_name"),
			DevicePlatform: form.Get("device_platform"),
			AppVersion:     form.Get("app_version"),
		}
		switch form.Get("grant_type") {
		case "authorization_code":
			if form.Get("code") == "" || form.Get("redirect_uri") == "" || form.Get("code_verifier") == "" {
				return nil, oauthRequestError("invalid_request")
			}
			return svc.ExchangeOAuthCode(ctx, clientID, form.Get("redirect_uri"), form.Get("code"), form.Get("code_verifier"), resource, meta, clientIP)
		case "refresh_token":
			if form.Get("refresh_token") == "" {
				return nil, oauthRequestError("invalid_request")
			}
			return svc.RefreshOAuth(ctx, clientID, form.Get("refresh_token"), form.Get("scope"), resource, form.Get("attempt_id"), meta, clientIP)
		case "":
			return nil, oauthRequestError("invalid_request")
		default:
			return nil, oauthRequestError("unsupported_grant_type")
		}
	}))

	root.Post(auth.OAuthRevokePath, oauthFormHandler(deps, false, false, false, func(ctx context.Context, svc *auth.Service, form url.Values) (any, error) {
		if form.Get("token") == "" {
			return nil, oauthRequestError("invalid_request")
		}
		return nil, svc.RevokeOAuthToken(ctx, form.Get("client_id"), form.Get("token"), ClientInfoFromContext(ctx).IP)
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
		if !enforceOAuthHTTPS(w, r, deps.Config) {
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

func oauthFormHandler(deps Dependencies, rateLimitAuthFailures, enforceMCPHTTPS, enforceMobileProtocol bool, handle func(context.Context, *auth.Service, url.Values) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		authFlowNoStore(w)
		if !enforceOAuthHTTPS(w, r, deps.Config) {
			return
		}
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
		if enforceMobileProtocol {
			if hasDualProtocolSignals(r, form[ParamMobileProtocolRevision], form[ParamDriveProtocolRevision]) {
				writeOAuthErrorDescription(w, http.StatusBadRequest, "invalid_request", "conflicting protocol headers: mobile and Drive protocol revisions cannot both be sent")
				return
			}
			if len(r.Header.Values(HeaderDriveProtocolRevision)) > 0 || len(form[ParamDriveProtocolRevision]) > 0 {
				if res := CheckDriveProtocolRevision(r, form[ParamDriveProtocolRevision], false, driveProtocolPolicy(deps)); res.Status != MobileProtocolOK {
					writeDriveProtocolOAuthError(w, res)
					return
				}
			}
			if len(r.Header.Values(HeaderMobileProtocolRevision)) > 0 || len(form[ParamMobileProtocolRevision]) > 0 {
				if res := CheckMobileProtocolRevision(r, form[ParamMobileProtocolRevision], false, mobileProtocolPolicy(deps)); res.Status != MobileProtocolOK {
					writeMobileProtocolOAuthError(w, res)
					return
				}
			}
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
		// Check mobile and Drive protocol revisions strictly BEFORE code exchange
		// or refresh-token validation so app_too_old refuses without consuming
		// auth codes or revoking the token family.
		if enforceMobileProtocol && client.ID == auth.ClientIDMobile {
			if res := CheckMobileProtocolRevision(r, form[ParamMobileProtocolRevision], true, mobileProtocolPolicy(deps)); res.Status != MobileProtocolOK {
				writeMobileProtocolOAuthError(w, res)
				return
			}
		}
		if enforceMobileProtocol && client.ID == auth.ClientIDDrive {
			if res := CheckDriveProtocolRevision(r, form[ParamDriveProtocolRevision], true, driveProtocolPolicy(deps)); res.Status != MobileProtocolOK {
				writeDriveProtocolOAuthError(w, res)
				return
			}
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
	case errors.Is(err, auth.ErrOAuthRedirect), errors.Is(err, auth.ErrOAuthRequest):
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

func enforceOAuthHTTPS(w http.ResponseWriter, r *http.Request, cfgFn func() *config.Config) bool {
	var cfg *config.Config
	if cfgFn != nil {
		cfg = cfgFn()
	}
	if !EvaluateHTTPSPolicy(r, cfg).Allowed {
		writeOAuthErrorDescription(w, http.StatusForbidden, "invalid_request", "HTTPS is required")
		return false
	}
	return true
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

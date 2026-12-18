package app_test

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"maps"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const oidcStart = "/api/v1/auth/oidc/start"
const oidcCallback = "/api/v1/auth/oidc/callback"
const oidcSettings = "/api/v1/admin/settings/oidc"
const oidcLink = "/api/v1/me/oidc"
const oidcAdminTest = oidcSettings + "/test"
const oidcClientSecret = "fixture-only-client-secret"

func TestOIDCModeAndExplicitBinding(t *testing.T) {
	t.Parallel()
	idp := newOIDCProvider(t)
	ti := testutil.NewTestInstance(t, testutil.WithOIDCHTTPClient(idp.server.Client()))
	const password = "correct horse battery staple"
	admin, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)
	resp, body := oauthNavigate(t, ti, oidcStart)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "oidc_disabled")
	meta := fetchMeta(t, ti)
	if len(meta.LoginModes) != 1 || meta.LoginModes[0] != "built_in" {
		t.Fatalf("built-in login modes: %v", meta.LoginModes)
	}

	patch := map[string]any{"login_mode": "hybrid", "issuer": idp.server.URL, "client_id": "outpost",
		"client_secret": oidcClientSecret, "display_name": "Test identity provider"}
	ti.Clock.Advance(15 * time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPatch, oidcSettings, patch, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")
	stepUpAccount(t, ti, session, password)
	resp, body = doJSONReq(t, ti, http.MethodPatch, oidcSettings, patch, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), oidcClientSecret) {
		t.Fatal("admin settings exposed the client secret")
	}
	markOIDCTested(t, ti)

	claims := map[string]any{"sub": "admin-identity", "email": admin.Email, "email_verified": true}
	resp, body = idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil, claims)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "oidc_identity_unlinked")
	flow := idp.start(t, ti, oidcLink+"/link", session)
	resp, body = idp.finish(t, ti, flow, session, claims)
	assertAccountStatus(t, resp, body, http.StatusFound, "")

	claims["email"] = "changed@example.test"
	flow = idp.start(t, ti, oidcStart+"?next=%2Fnotes", nil)
	resp, body = idp.finish(t, ti, flow, nil, claims)
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	if resp.Header.Get("Location") != "/notes" {
		t.Fatalf("OIDC resume location %q", resp.Header.Get("Location"))
	}
	oidcSession := findCookie(resp, sessionCookieName(ti))
	if oidcSession == nil {
		t.Fatal("OIDC callback did not issue a session")
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, oidcSession, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if !strings.Contains(string(body), admin.ID) {
		t.Fatal("OIDC binding changed when the provider email changed")
	}
	resp, body = doJSONReq(t, ti, http.MethodDelete, oidcLink, nil, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	resp, body = idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil, claims)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "oidc_identity_unlinked")
}

type oidcFixture struct {
	server *httptest.Server
	key    *rsa.PrivateKey
	mu     sync.Mutex
	grants map[string]oidcFixtureGrant
}
type oidcFixtureGrant struct {
	claims, userInfo map[string]any
	challenge        string
}

type oidcTestFlow struct {
	url     *url.URL
	cookies []*http.Cookie
}

var sharedOIDCTestRSAKey = sync.OnceValues(func() (*rsa.PrivateKey, error) {
	return rsa.GenerateKey(rand.Reader, 2048)
})

func newOIDCProvider(t *testing.T) *oidcFixture {
	t.Helper()
	key, err := sharedOIDCTestRSAKey()
	if err != nil {
		t.Fatal(err)
	}
	p := &oidcFixture{key: key, grants: make(map[string]oidcFixtureGrant)}
	router := http.NewServeMux()
	router.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		jsonResponse(w, map[string]any{"issuer": p.server.URL, "authorization_endpoint": p.server.URL + "/authorize",
			"token_endpoint": p.server.URL + "/token", "jwks_uri": p.server.URL + "/jwks",
			"end_session_endpoint": p.server.URL + "/logout", "userinfo_endpoint": p.server.URL + "/userinfo", "id_token_signing_alg_values_supported": []string{"RS256"}})
	})
	router.HandleFunc("GET /jwks", func(w http.ResponseWriter, _ *http.Request) {
		jsonResponse(w, map[string]any{"keys": []map[string]string{{
			"kty": "RSA", "alg": "RS256", "kid": "test-key", "use": "sig",
			"n": base64.RawURLEncoding.EncodeToString(p.key.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(p.key.E)).Bytes()),
		}}})
	})
	router.HandleFunc("GET /authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		query := url.Values{"code": {q.Get("nonce")}, "state": {q.Get("state")}}
		http.Redirect(w, r, q.Get("redirect_uri")+"?"+query.Encode(), http.StatusFound)
	})
	router.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, "invalid form", http.StatusBadRequest)
			return
		}
		clientID, secret, ok := r.BasicAuth()
		if !ok || clientID != "outpost" || secret != oidcClientSecret {
			http.Error(w, "invalid client", http.StatusUnauthorized)
			return
		}
		p.mu.Lock()
		code := r.PostForm.Get("code")
		grant := p.grants[code]
		p.mu.Unlock()
		verifierHash := sha256.Sum256([]byte(r.PostForm.Get("code_verifier")))
		if grant.claims == nil || grant.challenge != base64.RawURLEncoding.EncodeToString(verifierHash[:]) {
			http.Error(w, "invalid grant", http.StatusBadRequest)
			return
		}
		header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","kid":"test-key"}`))
		payload, _ := json.Marshal(grant.claims)
		message := header + "." + base64.RawURLEncoding.EncodeToString(payload)
		digest := sha256.Sum256([]byte(message))
		sig, err := rsa.SignPKCS1v15(rand.Reader, p.key, crypto.SHA256, digest[:])
		if err != nil {
			http.Error(w, "signing failed", http.StatusInternalServerError)
			return
		}
		jsonResponse(w, map[string]any{"access_token": code, "token_type": "Bearer",
			"id_token": message + "." + base64.RawURLEncoding.EncodeToString(sig)})
	})
	router.HandleFunc("GET /userinfo", func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		grant := p.grants[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")]
		p.mu.Unlock()
		if grant.userInfo == nil {
			jsonResponse(w, map[string]any{"sub": grant.claims["sub"]})
			return
		}
		jsonResponse(w, grant.userInfo)
	})
	router.HandleFunc("GET /logout", func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		if query.Get("id_token_hint") == "" || query.Get("post_logout_redirect_uri") == "" {
			http.Error(w, "invalid logout request", http.StatusBadRequest)
			return
		}
		http.Redirect(w, r, query.Get("post_logout_redirect_uri"), http.StatusFound)
	})
	p.server = httptest.NewTLSServer(router)
	t.Cleanup(p.server.Close)
	return p
}

func jsonResponse(w http.ResponseWriter, body any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(body)
}

func (p *oidcFixture) start(t *testing.T, ti *testutil.TestInstance, path string, session *http.Cookie, requestHeaders ...map[string]string) oidcTestFlow {
	t.Helper()
	headers := sameOriginHeaders(ti)
	if len(requestHeaders) > 0 {
		headers = requestHeaders[0]
	}
	var dest string
	var cookies []*http.Cookie
	if strings.HasPrefix(path, oidcStart) {
		resp, body := oauthNavigate(t, ti, path)
		assertAccountStatus(t, resp, body, http.StatusFound, "")
		dest, cookies = resp.Header.Get("Location"), resp.Cookies()
	} else {
		resp, body := doJSONReq(t, ti, http.MethodPost, path, nil, session, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		var output struct {
			URL string `json:"authorization_url"`
		}
		if err := json.Unmarshal(body, &output); err != nil {
			t.Fatal(err)
		}
		dest, cookies = output.URL, resp.Cookies()
	}
	u, err := url.Parse(dest)
	if err != nil || u.Scheme != "https" || u.Query().Get("nonce") == "" || len(cookies) == 0 {
		t.Fatalf("invalid OIDC authorization URL or missing browser cookie")
	}
	return oidcTestFlow{url: u, cookies: cookies}
}

func (p *oidcFixture) finish(t *testing.T, ti *testutil.TestInstance, flow oidcTestFlow, session *http.Cookie, identity map[string]any, userInfo ...map[string]any) (*http.Response, []byte) {
	t.Helper()
	nonce := flow.url.Query().Get("nonce")
	claims := map[string]any{"iss": p.server.URL, "aud": "outpost", "nonce": nonce,
		"iat": ti.Clock.Now().Unix(), "exp": ti.Clock.Now().Add(time.Minute).Unix()}
	for key, value := range identity {
		claims[key] = value
	}
	p.mu.Lock()
	grant := oidcFixtureGrant{claims: claims, challenge: flow.url.Query().Get("code_challenge")}
	if len(userInfo) != 0 {
		grant.userInfo = userInfo[0]
	}
	p.grants[nonce] = grant
	p.mu.Unlock()
	client := *p.server.Client()
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Get(flow.url.String())
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	dest, err := resp.Location()
	if err != nil || dest.Path != oidcCallback || !strings.HasPrefix(dest.String(), ti.Instance.Config().PublicURL+"/") {
		t.Fatalf("provider redirect did not use the canonical callback: %v", err)
	}
	cookies := append([]*http.Cookie(nil), flow.cookies...)
	if session != nil {
		cookies = append(cookies, session)
	}
	return oauthNavigate(t, ti, dest.RequestURI(), cookies...)
}

func TestOIDCPoliciesAndOIDCOnlyStepUp(t *testing.T) {
	t.Parallel()
	idp := newOIDCProvider(t)
	ti := testutil.NewTestInstance(t, testutil.WithOIDCHTTPClient(idp.server.Client()), testutil.WithEnv(map[string]string{"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32"}))
	const password = "correct horse battery staple"
	owner, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)
	updateOIDC(t, ti, admin, map[string]any{
		"login_mode": "hybrid", "issuer": idp.server.URL, "client_id": "outpost", "client_secret": oidcClientSecret,
		"allowed_groups": []string{"members"}, "admin_groups": []string{"operators"}, "jit_provisioning": true,
	})
	markOIDCTested(t, ti)
	ownerClaims := map[string]any{"sub": "owner", "email": owner.Email, "email_verified": true, "groups": []string{"members"}}
	resp, body := idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil, ownerClaims)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "oidc_identity_unlinked")

	updateOIDC(t, ti, admin, map[string]any{"auto_link_email": true})
	ownerClaims["email_verified"] = false
	resp, body = idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil, ownerClaims)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "oidc_identity_unlinked")
	ownerClaims["email_verified"] = true
	ownerClaims["groups"] = []string{"outsiders"}
	resp, body = idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil, ownerClaims)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "oidc_access_denied")
	ownerClaims["groups"] = []string{"members"}
	resp, body = idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil, ownerClaims)
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	ownerSSO := findCookie(resp, sessionCookieName(ti))
	if !oidcProfile(t, ti, ownerSSO).IsAdmin {
		t.Fatal("default group policy changed the existing Admin role")
	}
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, ownerSSO, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	if resp.Header.Get("Location") != "" {
		t.Fatal("default logout returned an external location")
	}

	login := idp.start(t, ti, oidcStart, nil)
	resp, body = idp.finish(t, ti, login, nil, map[string]any{"sub": "operator"},
		map[string]any{"sub": "wrong-subject", "email": "op@example.test", "email_verified": true, "groups": []string{"members"}})
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "oidc_invalid_identity")

	operator := map[string]any{"sub": "operator", "email": "admin@other.example.test", "email_verified": true, "groups": []string{"members", "operators"}}
	resp, body = idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil, operator)
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	memberSession := findCookie(resp, sessionCookieName(ti))
	member := oidcProfile(t, ti, memberSession)
	if member.IsAdmin || member.Email != operator["email"] || member.ID == owner.ID {
		t.Fatalf("unexpected JIT profile: %#v", member)
	}

	secret := enrollOAuthTOTP(t, ti, admin)
	pendingMFA, _ := startOAuthPasswordLogin(t, ti, password)
	ti.Clock.Advance(30 * time.Second)
	updateOIDC(t, ti, admin, map[string]any{"sync_admin_groups": true, "rp_initiated_logout": true, "login_mode": "oidc_only"})
	complete := map[string]string{"mfa_token": pendingMFA, "code": oauthTOTPCode(t, ti, secret)}
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login/totp", complete, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "login_mode_disabled")
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/step-up",
		map[string]string{"password": password}, admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "login_mode_disabled")
	resp, body = oauthBrowserSubmit(t, ti, "/api/v1/auth/logout", memberSession, nil, ti.URL)
	assertAccountStatus(t, resp, body, http.StatusSeeOther, "")
	meta := fetchMeta(t, ti)
	if !meta.OIDC.Available || meta.OIDC.StartEndpoint != ti.Instance.Config().PublicURL+oidcStart ||
		len(meta.LoginModes) != 1 || meta.LoginModes[0] != "oidc" {
		t.Fatalf("OIDC-only discovery: %#v", meta)
	}
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]string{"identifier": "admin", "password": password}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "login_mode_disabled")
	resp, body = idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil, ownerClaims)
	assertAccountStatus(t, resp, body, http.StatusConflict, "cannot_remove_last_admin")

	authorize := "/api/v1/oauth/authorize?" + oauthAuthorization("workspace:read offline_access").Encode()
	resp, _ = oauthNavigate(t, ti, authorize)
	next := redirectValues(t, resp).Get("next")
	if resp.StatusCode != http.StatusFound || next != authorize {
		t.Fatalf("OAuth login continuation status %d and next %q", resp.StatusCode, next)
	}
	login = idp.start(t, ti, oidcStart+"?"+url.Values{"next": {next}}.Encode(), nil)
	resp, body = idp.finish(t, ti, login, nil, map[string]any{"sub": "operator"},
		map[string]any{"sub": "operator", "groups": []string{"members", "operators"}})
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	if resp.Header.Get("Location") != authorize {
		t.Fatal("OIDC callback lost the OAuth authorize continuation")
	}
	oidcSession := findCookie(resp, sessionCookieName(ti))
	if !oidcProfile(t, ti, oidcSession).IsAdmin {
		t.Fatal("opt-in group sync did not grant Admin")
	}
	tokenStatus, tokens := oauthPost(t, ti, "token", oauthCode(t, ti, oidcSession, "workspace:read offline_access"))
	if tokenStatus != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OIDC-only OAuth grant status %d error %q", tokenStatus, tokens.Error)
	}

	resp, body = doJSONReq(t, ti, http.MethodPatch, oidcSettings, map[string]any{"display_name": "Enterprise SSO"}, oidcSession, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")
	stepUp := idp.start(t, ti, "/api/v1/auth/oidc/step-up", oidcSession)
	if stepUp.url.Query().Get("prompt") != "login" || stepUp.url.Query().Get("max_age") != "0" {
		t.Fatal("step-up did not request fresh provider authentication")
	}
	operator["auth_time"] = ti.Clock.Now().Add(-time.Minute).Unix()
	resp, body = idp.finish(t, ti, stepUp, oidcSession, operator)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "oidc_invalid_identity")
	stepUp = idp.start(t, ti, "/api/v1/auth/oidc/step-up", oidcSession)
	operator["auth_time"] = ti.Clock.Now().Unix()
	ti.Clock.Advance(2 * time.Minute)
	resp, body = idp.finish(t, ti, stepUp, oidcSession, operator)
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	updateOIDC(t, ti, oidcSession, map[string]any{"display_name": "Enterprise SSO"})
	resp, body = doJSONReq(t, ti, http.MethodDelete, oidcLink, nil, oidcSession, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "oidc_login_method_required")

	downloadHeaders := sameOriginHeaders(ti)
	downloadHeaders["X-Forwarded-Proto"] = "https"
	downloadHeaders["Origin"] = strings.Replace(downloadHeaders["Origin"], "http://", "https://", 1)
	const download = "/api/v1/admin/master-key/backup-notice/download"
	resp, body = doJSONReq(t, ti, http.MethodPost, download, nil, oidcSession, downloadHeaders)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")
	downloadFlow := idp.start(t, ti, "/api/v1/auth/oidc/step-up/master-key-download", oidcSession, downloadHeaders)
	resp, body = idp.finish(t, ti, downloadFlow, oidcSession, operator)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "oidc_invalid_identity")
	downloadFlow = idp.start(t, ti, "/api/v1/auth/oidc/step-up/master-key-download", oidcSession, downloadHeaders)
	operator["auth_time"] = ti.Clock.Now().Unix()
	resp, body = idp.finish(t, ti, downloadFlow, oidcSession, operator)
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	resp, body = doJSONReq(t, ti, http.MethodPost, download, nil, oidcSession, downloadHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	ti.Clock.Advance(15 * time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPatch, oidcSettings, map[string]any{"display_name": "Stale SSO"}, oidcSession, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	resp, body = oauthBrowserSubmit(t, ti, "/api/v1/auth/logout", oidcSession, nil, ti.URL)
	assertAccountStatus(t, resp, body, http.StatusSeeOther, "")
	loc, err := resp.Location()
	if err != nil || loc.Host != login.url.Host || loc.Path != "/logout" ||
		loc.Query().Get("post_logout_redirect_uri") != ti.Instance.Config().PublicURL+"/login" ||
		strings.Count(loc.Query().Get("id_token_hint"), ".") != 2 {
		t.Fatal("logout did not return a valid provider sign-out URL")
	}
	logoutClient := *idp.server.Client()
	logoutClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	providerResp, err := logoutClient.Get(loc.String())
	if err != nil {
		t.Fatal(err)
	}
	_ = providerResp.Body.Close()
	if providerResp.StatusCode != http.StatusFound || providerResp.Header.Get("Location") != ti.Instance.Config().PublicURL+"/login" {
		t.Fatal("provider logout did not return to the Instance")
	}
	tokenStatus, rejected := oauthPost(t, ti, "token", refreshForm(tokens.Refresh))
	if tokenStatus != http.StatusBadRequest || rejected.Error != "invalid_grant" {
		t.Fatal("browser logout left an OAuth family refreshable")
	}

	operator["groups"] = []string{"members"}
	resp, body = idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil, operator)
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	if oidcProfile(t, ti, findCookie(resp, sessionCookieName(ti))).IsAdmin {
		t.Fatal("group sync did not demote the User when group membership changed")
	}
}

func TestOIDCRejectsInvalidCallbacksAndIssuerChanges(t *testing.T) {
	t.Parallel()
	idp := newOIDCProvider(t)
	ti := testutil.NewTestInstance(t, testutil.WithOIDCHTTPClient(idp.server.Client()))
	owner, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	resp, body := doJSONReq(t, ti, http.MethodPatch, oidcSettings,
		map[string]any{"login_mode": "hybrid", "issuer": "http://localhost:1234", "client_id": "outpost"}, admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	initial := map[string]any{"login_mode": "oidc_only", "issuer": idp.server.URL,
		"client_id": "outpost", "client_secret": oidcClientSecret}
	resp, body = doJSONReq(t, ti, http.MethodPatch, oidcSettings, initial, admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	initial["login_mode"] = "hybrid"
	updateOIDC(t, ti, admin, initial)
	markOIDCTested(t, ti)
	meta := fetchMeta(t, ti)
	if !meta.OIDC.Available || len(meta.LoginModes) != 2 {
		t.Fatalf("hybrid discovery: %#v", meta)
	}
	flow := idp.start(t, ti, oidcLink+"/link", admin)
	resp, body = oauthNavigate(t, ti, oidcCallback+"?"+url.Values{
		"state": {flow.url.Query().Get("state")}, "code": {"missing-browser-cookie"},
	}.Encode())
	assertAccountStatus(t, resp, body, http.StatusBadRequest, "oidc_invalid_request")

	claims := map[string]any{"sub": "owner", "email": owner.Email, "email_verified": true}
	resp, body = idp.finish(t, ti, flow, admin, claims)
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	resp, body = idp.finish(t, ti, flow, admin, claims)
	assertAccountStatus(t, resp, body, http.StatusBadRequest, "oidc_invalid_request")

	for _, field := range []string{"iss", "aud", "nonce"} {
		claims[field] = "wrong-value"
		resp, body = idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil, claims)
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "oidc_invalid_identity")
		delete(claims, field)
	}
	flow = idp.start(t, ti, oidcStart, nil)
	updateOIDC(t, ti, admin, map[string]any{"display_name": "Changed mid-flow"})
	resp, body = idp.finish(t, ti, flow, nil, claims)
	assertAccountStatus(t, resp, body, http.StatusBadRequest, "oidc_invalid_request")

	other := newOIDCProvider(t)
	updateOIDC(t, ti, admin, map[string]any{"issuer": other.server.URL, "client_secret": oidcClientSecret})
	resp, body = oauthNavigate(t, ti, oidcStart)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "oidc_disabled")
	markOIDCTested(t, ti)
	resp, body = other.finish(t, ti, other.start(t, ti, oidcStart, nil), nil, claims)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "oidc_identity_unlinked")
}

// markOIDCTested clears the awaiting-test record as a passing Admin test
// sign-in does, for tests about other single sign-on behaviour.
func markOIDCTested(t *testing.T, ti *testutil.TestInstance) {
	t.Helper()
	if err := ti.DB.WriteQueries().DeleteSetting(t.Context(), config.OIDCAwaitingTestKey); err != nil {
		t.Fatal(err)
	}
	if err := ti.Instance.ReloadConfig(t.Context()); err != nil {
		t.Fatal(err)
	}
}

// TestOIDCButtonWaitsForAdminTestSignIn: saving a provider shows nobody a
// single sign-on button. Only an Admin's passing test sign-in puts it on the
// sign-in page, and a later change to the provider hides it until the next.
func TestOIDCButtonWaitsForAdminTestSignIn(t *testing.T) {
	t.Parallel()
	idp := newOIDCProvider(t)
	ti := testutil.NewTestInstance(t, testutil.WithOIDCHTTPClient(idp.server.Client()))
	const password = "correct horse battery staple"
	owner, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)
	const back = "/admin/sign-in?sso=setup"
	testPath := oidcAdminTest + "?" + url.Values{"next": {back}}.Encode()
	claims := map[string]any{"sub": "owner", "email": owner.Email, "email_verified": true, "groups": []string{"members"}}
	// fresh stamps a sign-in the provider did just now (auth_time), which
	// every test sign-in needs.
	fresh := func(c map[string]any) map[string]any {
		c["auth_time"] = ti.Clock.Now().Unix()
		return c
	}

	updateOIDC(t, ti, admin, map[string]any{"issuer": idp.server.URL, "client_id": "outpost",
		"client_secret": oidcClientSecret, "display_name": "Example ID", "allowed_groups": []string{"members"}})
	assertOIDCOffered(t, ti, false)
	if view := oidcSettingsView(t, ti, admin); view.LoginMode != "built_in" || !view.AwaitingTest {
		t.Fatalf("after saving the provider: login_mode %q, awaiting_test %v", view.LoginMode, view.AwaitingTest)
	}
	resp, body := oauthNavigate(t, ti, oidcStart)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "oidc_disabled")
	resp, body = doJSONReq(t, ti, http.MethodPatch, oidcSettings, map[string]any{"login_mode": "oidc_only"}, admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	resp, body = doJSONReq(t, ti, http.MethodPost, oidcAdminTest, nil, nil, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "")

	// A failed test returns to Admin with the reason and changes nothing.
	resp, body = idp.finish(t, ti, idp.start(t, ti, testPath, admin), admin,
		map[string]any{"sub": "owner", "email": owner.Email, "groups": []string{"outsiders"}})
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	if got := resp.Header.Get("Location"); got != back+"&sso_error=denied" {
		t.Fatalf("failed test returned to %q", got)
	}
	assertOIDCOffered(t, ti, false)

	// The first test links an account, so it needs recent verification.
	ti.Clock.Advance(15 * time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPost, testPath, nil, admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")
	stepUpAccount(t, ti, admin, password)

	// A passing test links the Admin and turns single sign-on on beside passwords.
	resp, body = idp.finish(t, ti, idp.start(t, ti, testPath, admin), admin, fresh(claims))
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	if got := resp.Header.Get("Location"); got != back {
		t.Fatalf("passing test returned to %q", got)
	}
	assertOIDCOffered(t, ti, true)
	if view := oidcSettingsView(t, ti, admin); view.LoginMode != "hybrid" || view.AwaitingTest {
		t.Fatalf("after a passing test: login_mode %q, awaiting_test %v", view.LoginMode, view.AwaitingTest)
	}
	resp, body = idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil, claims)
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	if oidcProfile(t, ti, findCookie(resp, sessionCookieName(ti))).ID != owner.ID {
		t.Fatal("the test sign-in did not link the Admin's provider account")
	}

	// Renaming the button changes nothing that decides whether sign-in works.
	updateOIDC(t, ti, admin, map[string]any{"display_name": "Company account"})
	assertOIDCOffered(t, ti, true)

	// A new client secret hides the button until the next passing test.
	updateOIDC(t, ti, admin, map[string]any{"client_secret": oidcClientSecret})
	assertOIDCOffered(t, ti, false)
	if view := oidcSettingsView(t, ti, admin); view.LoginMode != "hybrid" || !view.AwaitingTest {
		t.Fatalf("after a new secret: login_mode %q, awaiting_test %v", view.LoginMode, view.AwaitingTest)
	}
	// Once linked, the Admin re-tests without verifying again (they may have no
	// password), and the provider is asked for a fresh sign-in.
	ti.Clock.Advance(15 * time.Minute)
	retest := idp.start(t, ti, testPath, admin)
	if retest.url.Query().Get("prompt") != "login" || retest.url.Query().Get("max_age") != "0" {
		t.Fatalf("test sign-in did not ask the provider for a fresh sign-in: %s", retest.url.RawQuery)
	}
	// A provider session from before the test does not pass it, even when the
	// provider ignored prompt=login.
	stale := maps.Clone(claims)
	stale["auth_time"] = ti.Clock.Now().Add(-time.Hour).Unix()
	resp, body = idp.finish(t, ti, retest, admin, stale)
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	if got := resp.Header.Get("Location"); got != back+"&sso_error=provider" {
		t.Fatalf("test with an old provider sign-in returned to %q", got)
	}
	assertOIDCOffered(t, ti, false)
	retest = idp.start(t, ti, testPath, admin)
	resp, body = idp.finish(t, ti, retest, admin, fresh(claims))
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	assertOIDCOffered(t, ti, true)
	stepUpAccount(t, ti, admin, password)

	// With Admin groups synced, a test outside them fails: a real sign-in would
	// take the Admin role away.
	updateOIDC(t, ti, admin, map[string]any{"client_secret": oidcClientSecret, "sync_admin_groups": true, "admin_groups": []string{"admins"}})
	resp, body = idp.finish(t, ti, idp.start(t, ti, testPath, admin), admin, fresh(claims))
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	if got := resp.Header.Get("Location"); got != back+"&sso_error=denied" {
		t.Fatalf("test outside the Admin groups returned to %q", got)
	}
	assertOIDCOffered(t, ti, false)
	claims["groups"] = []string{"members", "admins"}
	resp, body = idp.finish(t, ti, idp.start(t, ti, testPath, admin), admin, fresh(claims))
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	assertOIDCOffered(t, ti, true)

	// Turned off and straight back on through the API, it still waits for a test.
	updateOIDC(t, ti, admin, map[string]any{"login_mode": "built_in"})
	updateOIDC(t, ti, admin, map[string]any{"login_mode": "hybrid"})
	assertOIDCOffered(t, ti, false)
	resp, body = idp.finish(t, ti, idp.start(t, ti, testPath, admin), admin, fresh(claims))
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	assertOIDCOffered(t, ti, true)
	updateOIDC(t, ti, admin, map[string]any{"login_mode": "oidc_only"})

	// Untested with passwords off, the button stays; turning passwords back on
	// would hide it from people with no password, so that waits for a test.
	updateOIDC(t, ti, admin, map[string]any{"client_secret": oidcClientSecret})
	assertOIDCOffered(t, ti, true)
	resp, body = doJSONReq(t, ti, http.MethodPatch, oidcSettings, map[string]any{"login_mode": "hybrid"}, admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// A failed test started without a return address still tells Admin why.
	resp, body = idp.finish(t, ti, idp.start(t, ti, oidcAdminTest, admin), admin, map[string]any{"sub": "someone-else", "email": "other@example.test"})
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	if got := resp.Header.Get("Location"); got != "/admin/sign-in?sso=tested&sso_error=denied" {
		t.Fatalf("failed test with no return address went to %q", got)
	}
}

// assertOIDCOffered checks the sign-in page's view of single sign-on.
func assertOIDCOffered(t *testing.T, ti *testutil.TestInstance, offered bool) {
	t.Helper()
	meta := fetchMeta(t, ti)
	if meta.OIDC.Available != offered || slices.Contains(meta.LoginModes, "oidc") != offered {
		t.Fatalf("sign-in page offers single sign-on = %v, want %v (login modes %v)", meta.OIDC.Available, offered, meta.LoginModes)
	}
}

func oidcSettingsView(t *testing.T, ti *testutil.TestInstance, admin *http.Cookie) auth.OIDCSettingsView {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, oidcSettings, nil, admin, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var view auth.OIDCSettingsView
	if err := json.Unmarshal(body, &view); err != nil {
		t.Fatal(err)
	}
	return view
}

func updateOIDC(t *testing.T, ti *testutil.TestInstance, admin *http.Cookie, patch map[string]any) {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodPatch, oidcSettings, patch, admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
}

func oidcProfile(t *testing.T, ti *testutil.TestInstance, session *http.Cookie) httpapi.UserProfileResponse {
	t.Helper()
	if session == nil {
		t.Fatal("OIDC callback did not return a session")
	}
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, session, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var profile httpapi.UserProfileResponse
	if err := json.Unmarshal(body, &profile); err != nil {
		t.Fatal(err)
	}
	return profile
}

func TestOIDCSettingsPersistEncryptedAndRespectConfigLocks(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	idp := newOIDCProvider(t)
	options := []testutil.Option{
		testutil.WithDataDir(dataDir), testutil.WithOIDCHTTPClient(idp.server.Client()),
		testutil.WithEnv(map[string]string{"OUTPOST_OIDC_DISPLAY_NAME": "Managed SSO"}),
	}
	ti := testutil.NewTestInstance(t, options...)
	owner, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	updateOIDC(t, ti, admin, map[string]any{"login_mode": "hybrid", "issuer": idp.server.URL, "client_id": "outpost",
		"client_secret": oidcClientSecret, "auto_link_email": true})
	markOIDCTested(t, ti)
	resp, body := doJSONReq(t, ti, http.MethodPatch, oidcSettings, map[string]any{"display_name": "Another name"}, admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "managed_by_config")
	resp, body = doJSONReq(t, ti, http.MethodPatch, oidcSettings, map[string]any{"client_id": "other"}, admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	stored, err := ti.DB.LoadOperationalSettings(t.Context())
	if secret := stored["auth.oidc.client_secret"]; err != nil || secret == "" || strings.Contains(secret, oidcClientSecret) {
		t.Fatal("client secret was missing or persisted in plaintext")
	}
	if err := ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	ti = testutil.NewTestInstance(t, options...)
	meta := fetchMeta(t, ti)
	if !meta.OIDC.Available || meta.OIDC.DisplayName != "Managed SSO" {
		t.Fatal("OIDC metadata did not persist or ignored an environment override")
	}
	resp, body = idp.finish(t, ti, idp.start(t, ti, oidcStart, nil), nil,
		map[string]any{"sub": "owner", "email": owner.Email, "email_verified": true})
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	if strings.Contains(ti.Logs.String(), oidcClientSecret) {
		t.Fatal("OIDC client secret appeared in the request log")
	}
}

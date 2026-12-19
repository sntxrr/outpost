package app_test

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const oauthVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
const oauthRedirect = "http://127.0.0.1:49152/oauth/callback"
const mobileStoreRedirect = "com.tumbleweedlabs.outpost:/oauth/callback"
const mobileDevRedirect = "com.tumbleweedlabs.outpost.dev:/oauth/callback"

type oauthTestTokens struct {
	Access   string `json:"access_token"`
	Refresh  string `json:"refresh_token"`
	Type     string `json:"token_type"`
	Expires  int    `json:"expires_in"`
	Scope    string `json:"scope"`
	FamilyID string `json:"family_id"`
	Error    string `json:"error"`
}

func TestOAuthCodeRequiresS256AndExchangesOnce(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	query := oauthAuthorization("workspace:read offline_access")
	query.Set("code_challenge_method", "plain")
	resp, _ := oauthNavigate(t, ti, "/api/v1/oauth/authorize?"+query.Encode(), session)
	if resp.StatusCode != http.StatusFound || redirectValues(t, resp).Get("error") != "invalid_request" {
		t.Fatalf("plain challenge status %d Location %q", resp.StatusCode, resp.Header.Get("Location"))
	}
	query.Set("code_challenge_method", "S256")
	query.Del("code_challenge")
	resp, _ = oauthNavigate(t, ti, "/api/v1/oauth/authorize?"+query.Encode(), session)
	if resp.StatusCode != http.StatusFound || redirectValues(t, resp).Get("error") != "invalid_request" {
		t.Fatalf("missing challenge status %d Location %q", resp.StatusCode, resp.Header.Get("Location"))
	}

	form := oauthCode(t, ti, session, "workspace:read offline_access")
	form.Set("code_verifier", strings.Repeat("x", 43))
	status, tokens := oauthPost(t, ti, "token", form)
	if status != http.StatusBadRequest || tokens.Error != "invalid_grant" {
		t.Fatalf("incorrect verifier status %d error %q", status, tokens.Error)
	}
	form.Set("code_verifier", oauthVerifier)
	status, tokens = oauthPost(t, ti, "token", form)
	if status != http.StatusOK || tokens.Type != "Bearer" || tokens.Expires != 900 || tokens.Access == "" || tokens.Refresh == "" {
		t.Fatalf("exchange status %d error %q, expires %d, type %q", status, tokens.Error, tokens.Expires, tokens.Type)
	}
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	status, tokens = oauthPost(t, ti, "token", form)
	if status != http.StatusBadRequest || tokens.Error != "invalid_grant" {
		t.Fatalf("reused code status %d error %q", status, tokens.Error)
	}
}

func oauthAuthorization(scopes string) url.Values {
	digest := sha256.Sum256([]byte(oauthVerifier))
	return url.Values{
		"client_id": {"outpost-desktop"}, "response_type": {"code"}, "redirect_uri": {oauthRedirect},
		"scope": {scopes}, "state": {"client-state"}, "code_challenge_method": {"S256"},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(digest[:])},
	}
}

func oauthNavigate(t *testing.T, ti *testutil.TestInstance, path string, cookies ...*http.Cookie) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, ti.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, cookie := range cookies {
		req.AddCookie(cookie)
	}
	return oauthBrowserRequest(t, ti, req)
}

func oauthBrowserSubmit(t *testing.T, ti *testutil.TestInstance, path string, session *http.Cookie,
	form url.Values, origin string) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, ti.URL+path, strings.NewReader(form.Encode()))
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(session)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Origin", origin)
	return oauthBrowserRequest(t, ti, req)
}

func oauthBrowserRequest(t *testing.T, ti *testutil.TestInstance, req *http.Request) (*http.Response, []byte) {
	t.Helper()
	client := *ti.Client
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, body
}

func redirectValues(t *testing.T, resp *http.Response) url.Values {
	t.Helper()
	dest, err := resp.Location()
	if err != nil {
		t.Fatal(err)
	}
	return dest.Query()
}

func oauthCode(t *testing.T, ti *testutil.TestInstance, session *http.Cookie, scopes string) url.Values {
	t.Helper()
	approval := oauthApproval(t, ti, session, "/api/v1/oauth/authorize?"+oauthAuthorization(scopes).Encode())
	resp, body := doJSONReq(t, ti, http.MethodPost, auth.OAuthConsentPath+"/"+approval.Get("approval"), map[string]any{
		"decision": "allow",
	}, session, sameOriginHeaders(ti))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("approve status %d: %s", resp.StatusCode, body)
	}
	var decision auth.OAuthConsentDecisionResult
	if err := json.Unmarshal(body, &decision); err != nil {
		t.Fatalf("decode consent decision: %v (%s)", err, body)
	}
	dest, err := url.Parse(decision.RedirectTo)
	if err != nil {
		t.Fatal(err)
	}
	query := dest.Query()
	if query.Get("state") != "client-state" || query.Get("code") == "" {
		t.Fatalf("missing authorization result, OAuth error %q", query.Get("error"))
	}
	return url.Values{
		"grant_type": {"authorization_code"}, "client_id": {"outpost-desktop"}, "redirect_uri": {oauthRedirect},
		"code": {query.Get("code")}, "code_verifier": {oauthVerifier},
	}
}

func oauthApproval(t *testing.T, ti *testutil.TestInstance, session *http.Cookie, path string) url.Values {
	t.Helper()
	resp, _ := oauthNavigate(t, ti, path, session)
	dest, err := resp.Location()
	if resp.StatusCode != http.StatusFound || err != nil || dest.Path != "/oauth/consent" ||
		dest.Query().Get("approval") == "" || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("authorization should redirect to /oauth/consent instead of issuing a code, got status %d Location %q", resp.StatusCode, resp.Header.Get("Location"))
	}
	return url.Values{"approval": {dest.Query().Get("approval")}, "decision": {"allow"}}
}

func oauthPost(t *testing.T, ti *testutil.TestInstance, endpoint string, form url.Values) (int, oauthTestTokens) {
	t.Helper()
	resp, err := ti.Client.PostForm(ti.URL+"/api/v1/oauth/"+endpoint, form)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var result oauthTestTokens
	if endpoint == "token" || resp.StatusCode != http.StatusOK {
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
			t.Fatalf("OAuth response status %d: %v", resp.StatusCode, err)
		}
	}
	return resp.StatusCode, result
}

func bearer(token string) map[string]string {
	return map[string]string{"Authorization": "Bearer " + token}
}

func TestOAuthRefreshRetriesAndReplayRevocation(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	status, first := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	if status != http.StatusOK {
		t.Fatalf("code exchange status %d", status)
	}
	form := refreshForm(first.Refresh)
	var results [2]oauthTestTokens
	var group sync.WaitGroup
	for i := range results {
		group.Go(func() {
			status, result := oauthPost(t, ti, "token", form)
			if status != http.StatusOK {
				t.Errorf("concurrent refresh status %d error %q", status, result.Error)
			}
			results[i] = result
		})
	}
	group.Wait()
	if results[0].Access == "" || results[0].Refresh == first.Refresh || results[0] != results[1] {
		t.Fatal("concurrent retry did not return the same rotated pair")
	}
	ti.Clock.Advance(20 * time.Second)
	status, rejected := oauthPost(t, ti, "token", form)
	if status != http.StatusBadRequest || rejected.Error != "invalid_grant" {
		t.Fatalf("expired retry status %d error %q", status, rejected.Error)
	}
	for _, token := range []string{first.Access, results[0].Access} {
		resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(token))
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	}
	status, rejected = oauthPost(t, ti, "token", refreshForm(results[0].Refresh))
	if status != http.StatusBadRequest || rejected.Error != "invalid_grant" {
		t.Fatalf("revoked refresh status %d error %q", status, rejected.Error)
	}
}

func TestOAuthBearerExpirationScopesAndLogout(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	_, tokens := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/admin/users", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "insufficient_scope")

	resp = openOAuthEvents(t, ti, tokens.Access)
	ti.Clock.Advance(15 * time.Minute)
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil || !strings.Contains(string(body), "event: auth.expired\ndata: {\"reason\":\"token_expired\"}\n\n") {
		t.Fatalf("expired stream body %q, error %v", body, err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	_, rotated := oauthPost(t, ti, "token", refreshForm(tokens.Refresh))
	stream := openOAuthEvents(t, ti, rotated.Access)
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, nil, bearer(rotated.Access))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	body, err = io.ReadAll(stream.Body)
	_ = stream.Body.Close()
	if err != nil || strings.Contains(string(body), "auth.expired") {
		t.Fatalf("revoked stream body %q, error %v", body, err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(rotated.Access))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
}

func TestOAuthSuspensionRevokesTheFamily(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/users", map[string]string{
		"email": "alice@example.test", "username": "alice", "password": "another correct password",
	}, admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	var user struct{ ID string }
	if err := json.Unmarshal(body, &user); err != nil || user.ID == "" {
		t.Fatalf("created user response %s: %v", body, err)
	}
	session := loginAccount(t, ti, "alice", "another correct password")
	_, tokens := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	stream := openOAuthEvents(t, ti, tokens.Access)
	defer stream.Body.Close()

	for _, status := range []string{"suspended", "active"} {
		resp, body := doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/users/"+user.ID,
			map[string]string{"status": status}, admin, sameOriginHeaders(ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}
	if _, err := io.ReadAll(stream.Body); err != nil {
		t.Fatalf("suspended stream: %v", err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	status, rejected := oauthPost(t, ti, "token", refreshForm(tokens.Refresh))
	if status != http.StatusBadRequest || rejected.Error != "invalid_grant" {
		t.Fatalf("suspended refresh status %d error %q", status, rejected.Error)
	}
}

func refreshForm(token string) url.Values {
	return url.Values{"grant_type": {"refresh_token"}, "client_id": {"outpost-desktop"}, "refresh_token": {token}}
}

func openOAuthEvents(t *testing.T, ti *testutil.TestInstance, token string) *http.Response {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "text/event-stream" {
		_ = resp.Body.Close()
		t.Fatalf("events status %d, type %q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	return resp
}

func TestOAuthRefreshIdleAndAbsoluteLifetimes(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	_, idle := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	_, active := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	_, online := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read"))
	if online.Access == "" || online.Refresh != "" {
		t.Fatal("refresh token issued without offline_access")
	}

	for i := range 3 {
		ti.Clock.Advance(29 * 24 * time.Hour)
		status, tokens := oauthPost(t, ti, "token", refreshForm(active.Refresh))
		if status != http.StatusOK {
			t.Fatalf("refresh before idle and absolute expiry status %d error %q", status, tokens.Error)
		}
		active = tokens
		if i == 1 {
			status, tokens := oauthPost(t, ti, "token", refreshForm(idle.Refresh))
			if status != http.StatusBadRequest || tokens.Error != "invalid_grant" {
				t.Fatalf("idle-expired refresh status %d error %q", status, tokens.Error)
			}
		}
	}
	ti.Clock.Advance(3 * 24 * time.Hour)
	status, tokens := oauthPost(t, ti, "token", refreshForm(active.Refresh))
	if status != http.StatusBadRequest || tokens.Error != "invalid_grant" {
		t.Fatalf("absolutely expired refresh status %d error %q", status, tokens.Error)
	}
}

func TestOAuthRejectsUnregisteredRedirectAndRevokesTokens(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	q := oauthAuthorization("workspace:read workspace:write offline_access")
	for _, redirect := range []string{"http://localhost:49152/oauth/callback", "http://127.0.0.1:49152/other",
		"http://127.0.0.1:49152/oauth/callback?extra=true", "https://client.example.test/oauth/callback"} {
		q.Set("redirect_uri", redirect)
		resp, _ := oauthNavigate(t, ti, "/api/v1/oauth/authorize?"+q.Encode(), session)
		if resp.StatusCode != http.StatusBadRequest || resp.Header.Get("Location") != "" {
			t.Fatalf("unregistered redirect %s produced status %d", redirect, resp.StatusCode)
		}
	}
	_, tokens := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	revoke := url.Values{"client_id": {"outpost-desktop"}, "token": {tokens.Refresh}}
	for range 2 {
		if status, result := oauthPost(t, ti, "revoke", revoke); status != http.StatusOK {
			t.Fatalf("revoke status %d error %q", status, result.Error)
		}
	}
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
}

func TestOAuthConsentRequiresSameOriginAndConsumesApproval(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	const endpoint = "/api/v1/oauth/authorize"
	path := endpoint + "?" + oauthAuthorization("workspace:read").Encode()
	form := oauthApproval(t, ti, session, path)
	approvalID := form.Get("approval")

	// Legacy HTML form POST route has been removed.
	legacyResp, _ := oauthBrowserSubmit(t, ti, endpoint, session, form, ti.URL)
	if legacyResp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("legacy POST /api/v1/oauth/authorize status = %d, want 405", legacyResp.StatusCode)
	}

	// Cross-origin POST to JSON consent API is rejected by CSRF protection.
	resp, body := doJSONReq(t, ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalID, map[string]any{
		"decision": "allow",
	}, session, map[string]string{"Origin": "https://other.example.test"})
	assertAccountStatus(t, resp, body, http.StatusForbidden, "csrf_failed")

	// Deny consumes approval and returns access_denied redirect URL.
	resp, body = doJSONReq(t, ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalID, map[string]any{
		"decision": "deny",
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var decision auth.OAuthConsentDecisionResult
	if err := json.Unmarshal(body, &decision); err != nil {
		t.Fatalf("decode deny decision: %v (%s)", err, body)
	}
	dest, err := url.Parse(decision.RedirectTo)
	if err != nil || dest.Query().Get("error") != "access_denied" || dest.Query().Get("code") != "" {
		t.Fatalf("denied approval returned an unexpected redirect: %q", decision.RedirectTo)
	}

	// Replaying consumed approval returns 404 not_found.
	resp, body = doJSONReq(t, ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalID, map[string]any{
		"decision": "allow",
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Admin scope requires fresh Step-up Re-authentication.
	ti.Clock.Advance(15 * time.Minute)
	adminApproval := oauthApproval(t, ti, session, endpoint+"?"+oauthAuthorization("workspace:read admin").Encode()).Get("approval")
	resp, body = doJSONReq(t, ti, http.MethodPost, auth.OAuthConsentPath+"/"+adminApproval, map[string]any{
		"decision": "allow",
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")
}

func TestOAuthAuthorizationResumesAfterPasswordAndTOTP(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	const password = "correct horse battery staple"
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)
	secret := enrollOAuthTOTP(t, ti, session)
	mfa, next := startOAuthPasswordLogin(t, ti, password)
	ti.Clock.Advance(30 * time.Second)
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login/totp",
		map[string]string{"mfa_token": mfa, "code": oauthTOTPCode(t, ti, secret)}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var login struct {
		RedirectTo string `json:"redirect_to"`
	}
	if err := json.Unmarshal(body, &login); err != nil || login.RedirectTo != next {
		t.Fatal("TOTP login did not return the original OAuth authorization request")
	}
	session = findCookie(resp, sessionCookieName(ti))
	if session == nil {
		t.Fatal("TOTP login did not issue a session")
	}
	status, tokens := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("TOTP OAuth exchange status %d error %q", status, tokens.Error)
	}
}

func enrollOAuthTOTP(t *testing.T, ti *testutil.TestInstance, session *http.Cookie) string {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/enroll", nil, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var enrollment struct{ Secret string }
	if err := json.Unmarshal(body, &enrollment); err != nil || enrollment.Secret == "" {
		t.Fatal("TOTP enrollment did not return a secret")
	}
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/confirm",
		map[string]string{"code": oauthTOTPCode(t, ti, enrollment.Secret)}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return enrollment.Secret
}

func oauthTOTPCode(t *testing.T, ti *testutil.TestInstance, secret string) string {
	t.Helper()
	code, err := auth.ComputeTOTPCode(secret, ti.Clock.Now())
	if err != nil {
		t.Fatal(err)
	}
	return code
}

func startOAuthPasswordLogin(t *testing.T, ti *testutil.TestInstance, password string) (string, string) {
	t.Helper()
	requested := "/api/v1/oauth/authorize?" + oauthAuthorization("workspace:read").Encode()
	resp, _ := oauthNavigate(t, ti, requested)
	next := redirectValues(t, resp).Get("next")
	if next != requested {
		t.Fatal("OAuth browser handoff lost the authorization request")
	}
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login",
		map[string]string{"identifier": "admin", "password": password, "next": next}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var challenge struct {
		Token    string `json:"mfa_token"`
		Required bool   `json:"mfa_required"`
	}
	if err := json.Unmarshal(body, &challenge); err != nil || !challenge.Required || challenge.Token == "" {
		t.Fatal("password login did not return a pending MFA challenge")
	}
	return challenge.Token, next
}

func mobileOAuthAuthorization(redirectURI, scopes string) url.Values {
	digest := sha256.Sum256([]byte(oauthVerifier))
	return url.Values{
		"client_id":             {auth.ClientIDMobile},
		"response_type":         {"code"},
		"redirect_uri":          {redirectURI},
		"scope":                 {scopes},
		"state":                 {"mobile-state"},
		"code_challenge_method": {"S256"},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(digest[:])},
	}
}

func oauthPostWithHeaders(t *testing.T, ti *testutil.TestInstance, endpoint string, form url.Values, headers map[string]string) (int, oauthTestTokens) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, ti.URL+"/api/v1/oauth/"+endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var result oauthTestTokens
	if endpoint == "token" || resp.StatusCode != http.StatusOK {
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
			t.Fatalf("OAuth response status %d: %v", resp.StatusCode, err)
		}
	}
	return resp.StatusCode, result
}

func approveMobileOAuthCode(t *testing.T, ti *testutil.TestInstance, session *http.Cookie, query url.Values) (string, auth.OAuthConsentResource) {
	t.Helper()
	approval := oauthApproval(t, ti, session, auth.OAuthAuthorizePath+"?"+query.Encode())
	approvalID := approval.Get("approval")

	resp, body := doJSONReq(t, ti, http.MethodGet, auth.OAuthConsentPath+"/"+approvalID, nil, session, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var consent auth.OAuthConsentResource
	if err := json.Unmarshal(body, &consent); err != nil {
		t.Fatalf("decode consent view: %v (%s)", err, body)
	}

	resp, body = doJSONReq(t, ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalID, map[string]any{
		"decision": "allow",
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var decision auth.OAuthConsentDecisionResult
	if err := json.Unmarshal(body, &decision); err != nil {
		t.Fatalf("decode consent decision: %v (%s)", err, body)
	}
	dest, err := url.Parse(decision.RedirectTo)
	if err != nil {
		t.Fatal(err)
	}
	if dest.Query().Get("state") != query.Get("state") || dest.Query().Get("code") == "" {
		t.Fatalf("unexpected mobile consent redirect: %q", decision.RedirectTo)
	}
	return dest.Query().Get("code"), consent
}

func TestMobileOAuthScopesEnforcedAtAuthorizeExchangeAndRefresh(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")

	// 1. Authorize rejects disallowed scopes for outpost-mobile on both store and .dev URIs.
	for _, redirectURI := range []string{mobileStoreRedirect, mobileDevRedirect} {
		for _, badScope := range []string{"workspace:read admin", "workspace:read dav", "mcp", "admin", "dav"} {
			q := mobileOAuthAuthorization(redirectURI, badScope)
			resp, _ := oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+q.Encode(), session)
			if resp.StatusCode != http.StatusFound || redirectValues(t, resp).Get("error") != "invalid_scope" {
				t.Fatalf("authorize mobile (%s, %q) status=%d Location=%q, want invalid_scope",
					redirectURI, badScope, resp.StatusCode, resp.Header.Get("Location"))
			}
		}
	}

	// Desktop still accepts dav and admin scopes.
	deskResp, _ := oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+oauthAuthorization("workspace:read dav").Encode(), session)
	if deskResp.StatusCode != http.StatusFound || !strings.HasPrefix(deskResp.Header.Get("Location"), "/oauth/consent?") {
		t.Fatalf("desktop dav authorize status=%d Location=%q, want /oauth/consent", deskResp.StatusCode, deskResp.Header.Get("Location"))
	}

	// 2. Exchange refuses tampered/disallowed scopes on an outpost-mobile code without creating a family.
	badCode, _ := approveMobileOAuthCode(t, ti, session, mobileOAuthAuthorization(mobileStoreRedirect, "workspace:read offline_access"))
	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE oauth_auth_codes SET scopes = 'workspace:read admin offline_access' WHERE client_id = ?`, auth.ClientIDMobile,
	); err != nil {
		t.Fatalf("tamper auth code scope: %v", err)
	}
	status, rejected := oauthPost(t, ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {auth.ClientIDMobile},
		"redirect_uri":  {mobileStoreRedirect},
		"code":          {badCode},
		"code_verifier": {oauthVerifier},
	})
	if status != http.StatusBadRequest || rejected.Error != "invalid_scope" {
		t.Fatalf("exchange tampered mobile scope = (%d, %q), want (400, invalid_scope)", status, rejected.Error)
	}
	var famCount int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_families WHERE client_id = ?`, auth.ClientIDMobile).Scan(&famCount); err != nil || famCount != 0 {
		t.Fatalf("mobile families created after refused exchange = (%d, %v), want 0", famCount, err)
	}

	// 3. Normal mobile authorize + exchange succeeds, and refresh refuses disallowed scopes.
	goodCode, _ := approveMobileOAuthCode(t, ti, session, mobileOAuthAuthorization(mobileStoreRedirect, "workspace:read workspace:write offline_access"))
	status, tokens := oauthPost(t, ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {auth.ClientIDMobile},
		"redirect_uri":  {mobileStoreRedirect},
		"code":          {goodCode},
		"code_verifier": {oauthVerifier},
	})
	if status != http.StatusOK || tokens.Access == "" || tokens.Refresh == "" || !strings.HasPrefix(tokens.FamilyID, "oaf_") {
		t.Fatalf("mobile exchange = (%d, %+v)", status, tokens)
	}

	for _, badScope := range []string{"workspace:read admin", "workspace:read dav", "mcp"} {
		status, rej := oauthPost(t, ti, "token", url.Values{
			"grant_type":    {"refresh_token"},
			"client_id":     {auth.ClientIDMobile},
			"refresh_token": {tokens.Refresh},
			"attempt_id":    {"att-bad-scope"},
			"scope":         {badScope},
		})
		if status != http.StatusBadRequest || rej.Error != "invalid_scope" {
			t.Fatalf("mobile refresh requested %q = (%d, %q), want (400, invalid_scope)", badScope, status, rej.Error)
		}
	}

	// Tampered stored refresh token scopes for outpost-mobile are also refused on refresh.
	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE oauth_tokens SET scopes = 'workspace:read dav offline_access' WHERE family_id = ? AND kind = 'refresh'`, tokens.FamilyID,
	); err != nil {
		t.Fatalf("tamper refresh token scope: %v", err)
	}
	status, rej := oauthPost(t, ti, "token", url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {auth.ClientIDMobile},
		"refresh_token": {tokens.Refresh},
		"attempt_id":    {"att-tampered-scope"},
	})
	if status != http.StatusBadRequest || rej.Error != "invalid_scope" {
		t.Fatalf("mobile refresh with tampered stored scope = (%d, %q), want (400, invalid_scope)", status, rej.Error)
	}
}

func TestMobileOAuthFamilyLifecycleMetadataAndSurvivalPast90Days(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
	}))
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")

	// Also create a desktop family at T0 to prove PruneExpiredAuthState still expires desktop families after 90 days.
	deskStatus, deskTokens := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	if deskStatus != http.StatusOK || !strings.HasPrefix(deskTokens.FamilyID, "oaf_") {
		t.Fatalf("desktop exchange = (%d, %+v)", deskStatus, deskTokens)
	}

	// Start mobile authorize using the .dev redirect URI and unsanitized device metadata.
	// Omit app_version on /authorize so we can also prove /token fills omitted fields
	// without overriding the user-approved device_name.
	q := mobileOAuthAuthorization(mobileDevRedirect, "workspace:read workspace:write offline_access")
	q.Set("device_name", "  Maya's \x00iPhone\r\n\u202E 16  ")
	q.Set("device_platform", "iOS")
	code, consent := approveMobileOAuthCode(t, ti, session, q)
	if consent.DeviceName != "Maya's iPhone 16" {
		t.Fatalf("consent device_name = %q, want %q", consent.DeviceName, "Maya's iPhone 16")
	}

	exchangeAt := ti.Clock.Now().UTC()
	status, tokens := oauthPostWithHeaders(t, ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {auth.ClientIDMobile},
		"redirect_uri":  {mobileDevRedirect},
		"code":          {code},
		"code_verifier": {oauthVerifier},
		"device_name":   {"Spoofed Name Must Not Override Consent"},
		"app_version":   {"0.1.0\n"},
	}, map[string]string{"X-Forwarded-For": "198.51.100.10"})
	if status != http.StatusOK || tokens.Access == "" || tokens.Refresh == "" || tokens.Expires != 900 || !strings.HasPrefix(tokens.FamilyID, "oaf_") {
		t.Fatalf("mobile exchange = (%d, %+v)", status, tokens)
	}

	// Verify persisted family row: session_id = NULL, NULL expiries, consented name wins,
	// omitted app_version filled in, and refresh token uses non-empty far-future expires_at.
	var (
		sessionID, idleExp, absExp, lastSeen            sql.NullString
		createdAt, devName, devPlatform, appVer, lastIP string
	)
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT session_id, idle_expires_at, absolute_expires_at, created_at,
		       device_name, device_platform, app_version, last_seen_at, last_client_ip
		FROM oauth_families WHERE id = ?`, tokens.FamilyID,
	).Scan(&sessionID, &idleExp, &absExp, &createdAt, &devName, &devPlatform, &appVer, &lastSeen, &lastIP); err != nil {
		t.Fatalf("read mobile family: %v", err)
	}
	if sessionID.Valid || idleExp.Valid || absExp.Valid {
		t.Fatalf("mobile family expected NULL session/expiry, got session=%v idle=%v abs=%v", sessionID, idleExp, absExp)
	}
	if createdAt != db.FormatTime(exchangeAt) || devName != "Maya's iPhone 16" || devPlatform != "ios" || appVer != "0.1.0" ||
		!lastSeen.Valid || lastSeen.String != db.FormatTime(exchangeAt) || lastIP != "198.51.100.10" {
		t.Fatalf("mobile family metadata = (created=%q, name=%q, platform=%q, ver=%q, seen=%v, ip=%q)",
			createdAt, devName, devPlatform, appVer, lastSeen, lastIP)
	}
	var refreshTokenExp string
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT expires_at FROM oauth_tokens WHERE family_id = ? AND kind = 'refresh'`, tokens.FamilyID,
	).Scan(&refreshTokenExp); err != nil || refreshTokenExp != "9999-12-31T23:59:59.000000Z" {
		t.Fatalf("mobile refresh token expires_at = (%q, %v), want far-future RFC 3339 sentinel", refreshTokenExp, err)
	}

	// Desktop refresh ignores device metadata fields (mobile-only).
	deskRefStatus, _ := oauthPost(t, ti, "token", url.Values{
		"grant_type":      {"refresh_token"},
		"client_id":       {auth.ClientIDDesktop},
		"refresh_token":   {deskTokens.Refresh},
		"device_name":     {"Desktop Spoof"},
		"device_platform": {"macos"},
		"app_version":     {"9.9.9"},
	})
	if deskRefStatus != http.StatusOK {
		t.Fatalf("desktop refresh status = %d, want 200", deskRefStatus)
	}
	var deskDevName, deskDevPlatform, deskAppVer string
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT device_name, device_platform, app_version FROM oauth_families WHERE id = ?`, deskTokens.FamilyID,
	).Scan(&deskDevName, &deskDevPlatform, &deskAppVer); err != nil || deskDevName != "" || deskDevPlatform != "" || deskAppVer != "" {
		t.Fatalf("desktop family should ignore device metadata, got (%q, %q, %q, err=%v)", deskDevName, deskDevPlatform, deskAppVer, err)
	}

	// Logging out of the creator browser session must leave the mobile family signed in.
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Advance clock past 90 days (desktop max lifetime) and run PruneExpiredAuthState.
	ti.Clock.Advance(95 * 24 * time.Hour)
	if _, err := ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState: %v", err)
	}

	// Desktop family was pruned; mobile family survived.
	var deskRemaining, mobRemaining int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_families WHERE id = ?`, deskTokens.FamilyID).Scan(&deskRemaining); err != nil || deskRemaining != 0 {
		t.Fatalf("desktop family after 95d prune = (%d, %v), want 0", deskRemaining, err)
	}
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_families WHERE id = ?`, tokens.FamilyID).Scan(&mobRemaining); err != nil || mobRemaining != 1 {
		t.Fatalf("mobile family after 95d prune = (%d, %v), want 1", mobRemaining, err)
	}

	// Refresh mobile token at T0 + 95d with updated IP and metadata; succeeds with same family_id.
	refreshAt := ti.Clock.Now().UTC()
	status, refreshed := oauthPostWithHeaders(t, ti, "token", url.Values{
		"grant_type":      {"refresh_token"},
		"client_id":       {auth.ClientIDMobile},
		"refresh_token":   {tokens.Refresh},
		"attempt_id":      {"att-survival-1"},
		"device_name":     {"Maya's iPhone 16 Pro"},
		"device_platform": {"ios"},
		"app_version":     {"0.2.0"},
	}, map[string]string{"X-Forwarded-For": "203.0.113.20"})
	if status != http.StatusOK || refreshed.Access == "" || refreshed.Refresh == "" || refreshed.FamilyID != tokens.FamilyID || refreshed.Expires != 900 {
		t.Fatalf("mobile refresh at +95d = (%d, %+v), want family_id=%q", status, refreshed, tokens.FamilyID)
	}

	if err := ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT idle_expires_at, absolute_expires_at, device_name, device_platform, app_version, last_seen_at, last_client_ip
		FROM oauth_families WHERE id = ?`, tokens.FamilyID,
	).Scan(&idleExp, &absExp, &devName, &devPlatform, &appVer, &lastSeen, &lastIP); err != nil {
		t.Fatalf("read mobile family after refresh: %v", err)
	}
	if idleExp.Valid || absExp.Valid {
		t.Fatalf("mobile family expiry after refresh should remain NULL, got idle=%v abs=%v", idleExp, absExp)
	}
	if devName != "Maya's iPhone 16 Pro" || devPlatform != "ios" || appVer != "0.2.0" ||
		!lastSeen.Valid || lastSeen.String != db.FormatTime(refreshAt) || lastIP != "203.0.113.20" {
		t.Fatalf("mobile family after refresh = (name=%q, platform=%q, ver=%q, seen=%v, ip=%q)",
			devName, devPlatform, appVer, lastSeen, lastIP)
	}

	// Refreshed access token authenticates cleanly.
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(refreshed.Access))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// A subsequent refresh that omits device metadata preserves the stored values while updating last_seen_at.
	ti.Clock.Advance(1 * time.Hour)
	secondRefreshAt := ti.Clock.Now().UTC()
	status, refreshed2 := oauthPostWithHeaders(t, ti, "token", url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {auth.ClientIDMobile},
		"refresh_token": {refreshed.Refresh},
		"attempt_id":    {"att-survival-2"},
	}, map[string]string{"X-Forwarded-For": "203.0.113.21"})
	if status != http.StatusOK || refreshed2.FamilyID != tokens.FamilyID {
		t.Fatalf("second mobile refresh = (%d, %+v)", status, refreshed2)
	}
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT device_name, device_platform, app_version, last_seen_at, last_client_ip
		FROM oauth_families WHERE id = ?`, tokens.FamilyID,
	).Scan(&devName, &devPlatform, &appVer, &lastSeen, &lastIP); err != nil {
		t.Fatalf("read mobile family after second refresh: %v", err)
	}
	if devName != "Maya's iPhone 16 Pro" || devPlatform != "ios" || appVer != "0.2.0" ||
		!lastSeen.Valid || lastSeen.String != db.FormatTime(secondRefreshAt) || lastIP != "203.0.113.21" {
		t.Fatalf("mobile family after omitted-metadata refresh = (name=%q, platform=%q, ver=%q, seen=%v, ip=%q)",
			devName, devPlatform, appVer, lastSeen, lastIP)
	}

	// Replaying an already-rotated mobile refresh token past grace with a disallowed
	// scope still triggers reuse detection and revokes the family.
	ti.Clock.Advance(30 * time.Second)
	status, replayed := oauthPost(t, ti, "token", url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {auth.ClientIDMobile},
		"refresh_token": {tokens.Refresh},
		"scope":         {"workspace:read admin"},
	})
	if status != http.StatusBadRequest || replayed.Error != "invalid_grant" {
		t.Fatalf("replayed rotated token with disallowed scope = (%d, %q), want (400, invalid_grant)", status, replayed.Error)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(refreshed2.Access))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
}

func mobileRefreshForm(token, attemptID string) url.Values {
	form := url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {auth.ClientIDMobile},
		"refresh_token": {token},
	}
	if attemptID != "" {
		form.Set("attempt_id", attemptID)
	}
	return form
}

func exchangeMobileOAuthTokens(t *testing.T, ti *testutil.TestInstance, session *http.Cookie, scopes string) oauthTestTokens {
	t.Helper()
	code, _ := approveMobileOAuthCode(t, ti, session, mobileOAuthAuthorization(mobileStoreRedirect, scopes))
	status, tokens := oauthPost(t, ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {auth.ClientIDMobile},
		"redirect_uri":  {mobileStoreRedirect},
		"code":          {code},
		"code_verifier": {oauthVerifier},
	})
	if status != http.StatusOK || tokens.Access == "" || tokens.Refresh == "" || !strings.HasPrefix(tokens.FamilyID, "oaf_") {
		t.Fatalf("exchangeMobileOAuthTokens = (%d, %+v)", status, tokens)
	}
	return tokens
}

func TestMobileOAuthRefreshRetry72HourWindowAndExpiredAccessRecovery(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
	}))
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")

	// Start both a mobile family and a desktop family at T0 so we can verify
	// per-client retry-envelope TTLs during PruneExpiredAuthState.
	mob := exchangeMobileOAuthTokens(t, ti, session, "workspace:read workspace:write offline_access")
	deskStatus, desk := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	if deskStatus != http.StatusOK {
		t.Fatalf("desktop exchange status = %d", deskStatus)
	}

	const attemptID = "att-mobile-retry-72h-1"
	status, rotated := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, attemptID))
	if status != http.StatusOK || rotated.Access == "" || rotated.Refresh == "" || rotated.Refresh == mob.Refresh || rotated.FamilyID != mob.FamilyID || rotated.Expires != 900 {
		t.Fatalf("initial mobile refresh = (%d, %+v)", status, rotated)
	}
	deskRefStatus, deskRotated := oauthPost(t, ti, "token", refreshForm(desk.Refresh))
	if deskRefStatus != http.StatusOK || deskRotated.Refresh == desk.Refresh {
		t.Fatalf("initial desktop refresh = (%d, %+v)", deskRefStatus, deskRotated)
	}

	// Within the 15-minute access lifetime (T0 + 5m), retrying with the same
	// attempt_id returns the exact identical token pair with decremented expires_in.
	ti.Clock.Advance(5 * time.Minute)
	status, samePair := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, attemptID))
	if status != http.StatusOK || samePair.Access != rotated.Access || samePair.Refresh != rotated.Refresh || samePair.FamilyID != mob.FamilyID || samePair.Expires != 600 {
		t.Fatalf("retry at T0+5m = (%d, %+v), want identical pair with expires_in=600", status, samePair)
	}

	// Advance to T0 + 1h and run PruneExpiredAuthState / ClearOAuthRetryEnvelopes:
	// - desktop's 20s retry envelope MUST be cleared
	// - mobile's 72h retry envelope MUST survive (even though the 15m access token is pruned)
	ti.Clock.Advance(55 * time.Minute) // now T0 + 1h
	if _, err := ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState at T0+1h: %v", err)
	}
	var deskEnvelopes, mobEnvelopes int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_tokens WHERE family_id = ? AND retry_envelope IS NOT NULL`, desk.FamilyID).Scan(&deskEnvelopes); err != nil || deskEnvelopes != 0 {
		t.Fatalf("desktop retry envelopes after T0+1h prune = (%d, %v), want 0", deskEnvelopes, err)
	}
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_tokens WHERE family_id = ? AND retry_envelope IS NOT NULL`, mob.FamilyID).Scan(&mobEnvelopes); err != nil || mobEnvelopes != 1 {
		t.Fatalf("mobile retry envelopes after T0+1h prune = (%d, %v), want 1", mobEnvelopes, err)
	}

	// Concurrent retries at T0 + 1h (after the original 15m access token expired and was pruned)
	// recover a usable access token while keeping the EXACT same successor refresh token.
	var recoveredConcurrent [2]oauthTestTokens
	var wg sync.WaitGroup
	for i := range recoveredConcurrent {
		wg.Go(func() {
			st, tok := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, attemptID))
			if st != http.StatusOK {
				t.Errorf("concurrent mobile retry at T0+1h status=%d err=%q", st, tok.Error)
			}
			recoveredConcurrent[i] = tok
		})
	}
	wg.Wait()
	if recoveredConcurrent[0].Access == "" || recoveredConcurrent[0].Access == rotated.Access ||
		recoveredConcurrent[0].Refresh != rotated.Refresh || recoveredConcurrent[0].Expires != 900 ||
		recoveredConcurrent[0] != recoveredConcurrent[1] {
		t.Fatalf("concurrent expired-access recovery at T0+1h mismatch: [0]=%+v [1]=%+v (orig=%+v)", recoveredConcurrent[0], recoveredConcurrent[1], rotated)
	}

	// Advance to T0 + 71h59m and run PruneExpiredAuthState again: envelope still survives,
	// same attempt_id recovers usable tokens (without weakening rotation), and updates
	// last_seen_at / last_client_ip / device metadata on the family.
	ti.Clock.Advance(70*time.Hour + 59*time.Minute) // now T0 + 71h59m
	if _, err := ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState at T0+71h59m: %v", err)
	}
	lateRetryAt := ti.Clock.Now().UTC()
	lateForm := mobileRefreshForm(mob.Refresh, attemptID)
	lateForm.Set("app_version", "0.3.0")
	status, recoveredLate := oauthPostWithHeaders(t, ti, "token", lateForm, map[string]string{
		"X-Forwarded-For": "203.0.113.77",
	})
	if status != http.StatusOK || recoveredLate.Access == "" || recoveredLate.Refresh != rotated.Refresh || recoveredLate.FamilyID != mob.FamilyID || recoveredLate.Expires != 900 {
		t.Fatalf("mobile retry at T0+71h59m = (%d, %+v), want usable pair with same refresh token", status, recoveredLate)
	}
	var lateIdle, lateAbs, lateSeen sql.NullString
	var lateIP, lateAppVer string
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT idle_expires_at, absolute_expires_at, last_seen_at, last_client_ip, app_version
		FROM oauth_families WHERE id = ?`, mob.FamilyID,
	).Scan(&lateIdle, &lateAbs, &lateSeen, &lateIP, &lateAppVer); err != nil {
		t.Fatalf("read mobile family after late retry: %v", err)
	}
	if lateIdle.Valid || lateAbs.Valid || !lateSeen.Valid || lateSeen.String != db.FormatTime(lateRetryAt) || lateIP != "203.0.113.77" || lateAppVer != "0.3.0" {
		t.Fatalf("mobile family after late retry = (idle=%v, abs=%v, seen=%v, ip=%q, app=%q), want (NULL, NULL, %q, 203.0.113.77, 0.3.0)",
			lateIdle, lateAbs, lateSeen, lateIP, lateAppVer, db.FormatTime(lateRetryAt))
	}

	// Advance 2 minutes to T0 + 72h01m (WITHOUT using recoveredLate.Access):
	// recovery at T0+71h59m must NOT have extended the 72h ceiling from T0.
	ti.Clock.Advance(2 * time.Minute) // now T0 + 72h01m
	status, expiredRetry := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, attemptID))
	if status != http.StatusBadRequest || expiredRetry.Error != "invalid_grant" {
		t.Fatalf("mobile retry at T0+72h01m = (%d, %q), want (400, invalid_grant)", status, expiredRetry.Error)
	}
	// Family must be torn down on reuse past 72h: both recovered access token and successor refresh token are dead.
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(recoveredLate.Access))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	status, deadRefresh := oauthPost(t, ti, "token", mobileRefreshForm(rotated.Refresh, "att-after-teardown"))
	if status != http.StatusBadRequest || deadRefresh.Error != "invalid_grant" {
		t.Fatalf("successor refresh after 72h+1m teardown = (%d, %q), want (400, invalid_grant)", status, deadRefresh.Error)
	}

	// Verify PruneExpiredAuthState clears mobile retry envelopes once past 72h.
	mob2 := exchangeMobileOAuthTokens(t, ti, session, "workspace:read workspace:write offline_access")
	status, rot2 := oauthPost(t, ti, "token", mobileRefreshForm(mob2.Refresh, "att-prune-72h"))
	if status != http.StatusOK || rot2.Refresh == "" {
		t.Fatalf("second mobile refresh = (%d, %+v)", status, rot2)
	}
	ti.Clock.Advance(72*time.Hour + time.Minute)
	if _, err := ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState at +72h01m: %v", err)
	}
	var mob2Envelopes, mob2Attempts int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT
			SUM(CASE WHEN retry_envelope IS NOT NULL THEN 1 ELSE 0 END),
			SUM(CASE WHEN retry_attempt_id IS NOT NULL THEN 1 ELSE 0 END)
		FROM oauth_tokens WHERE family_id = ?`, mob2.FamilyID,
	).Scan(&mob2Envelopes, &mob2Attempts); err != nil || mob2Envelopes != 0 || mob2Attempts != 0 {
		t.Fatalf("mobile retry metadata after +72h01m prune = (envelopes=%d, attempts=%d, err=%v), want (0, 0)", mob2Envelopes, mob2Attempts, err)
	}
}

func TestMobileOAuthRefreshRetryAttemptIDMismatchAndValidation(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")

	t.Run("different attempt_id triggers reuse teardown and audit", func(t *testing.T) {
		mob := exchangeMobileOAuthTokens(t, ti, session, "workspace:read workspace:write offline_access")
		status, rotated := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, "att-original-1"))
		if status != http.StatusOK || rotated.Access == "" || rotated.Refresh == "" {
			t.Fatalf("initial refresh = (%d, %+v)", status, rotated)
		}

		ti.Clock.Advance(1 * time.Minute)
		status, rej := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, "att-different-2"))
		if status != http.StatusBadRequest || rej.Error != "invalid_grant" {
			t.Fatalf("replay with different attempt_id = (%d, %q), want (400, invalid_grant)", status, rej.Error)
		}

		resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(rotated.Access))
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
		status, dead := oauthPost(t, ti, "token", mobileRefreshForm(rotated.Refresh, "att-next"))
		if status != http.StatusBadRequest || dead.Error != "invalid_grant" {
			t.Fatalf("successor refresh after attempt_id mismatch teardown = (%d, %q), want (400, invalid_grant)", status, dead.Error)
		}

		var auditCount int
		if err := ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM audit_logs WHERE action = 'auth.oauth_refresh_reused' AND target_id = ?`, mob.FamilyID,
		).Scan(&auditCount); err != nil || auditCount != 1 {
			t.Fatalf("reuse audit count = (%d, %v), want 1", auditCount, err)
		}
	})

	t.Run("omitted attempt_id on rotated mobile token triggers reuse teardown", func(t *testing.T) {
		mob := exchangeMobileOAuthTokens(t, ti, session, "workspace:read workspace:write offline_access")
		status, rotated := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, "att-bound-1"))
		if status != http.StatusOK {
			t.Fatalf("initial refresh = (%d, %+v)", status, rotated)
		}

		ti.Clock.Advance(1 * time.Minute)
		status, rej := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, ""))
		if status != http.StatusBadRequest || rej.Error != "invalid_grant" {
			t.Fatalf("replay with omitted attempt_id = (%d, %q), want (400, invalid_grant)", status, rej.Error)
		}
		resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(rotated.Access))
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	})

	t.Run("missing attempt_id on unrotated mobile refresh returns invalid_request without rotating or revoking", func(t *testing.T) {
		mob := exchangeMobileOAuthTokens(t, ti, session, "workspace:read workspace:write offline_access")
		status, rej := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, ""))
		if status != http.StatusBadRequest || rej.Error != "invalid_request" {
			t.Fatalf("missing attempt_id on unrotated mobile refresh = (%d, %q), want (400, invalid_request)", status, rej.Error)
		}

		// Token was neither rotated nor revoked; retrying with a valid attempt_id succeeds cleanly.
		status, ok := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, "att-after-missing"))
		if status != http.StatusOK || ok.Access == "" || ok.Refresh == "" {
			t.Fatalf("valid refresh after missing attempt_id = (%d, %+v)", status, ok)
		}
	})

	t.Run("malformed attempt_id on unrotated refresh returns invalid_request without revoking", func(t *testing.T) {
		mob := exchangeMobileOAuthTokens(t, ti, session, "workspace:read workspace:write offline_access")
		status, rej := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, "bad attempt\n"))
		if status != http.StatusBadRequest || rej.Error != "invalid_request" {
			t.Fatalf("malformed attempt_id = (%d, %q), want (400, invalid_request)", status, rej.Error)
		}

		status, ok := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, "att-clean-1"))
		if status != http.StatusOK || ok.Access == "" || ok.Refresh == "" {
			t.Fatalf("valid refresh after malformed attempt_id = (%d, %+v)", status, ok)
		}
	})
}

func TestMobileOAuthRefreshRetryFirstUseInvalidation(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")

	t.Run("using new access token at T0+1m invalidates old refresh token so replay at T0+2m triggers reuse teardown", func(t *testing.T) {
		mob := exchangeMobileOAuthTokens(t, ti, session, "workspace:read workspace:write offline_access")
		const attemptID = "att-first-use-access"
		status, rotated := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, attemptID))
		if status != http.StatusOK || rotated.Access == "" || rotated.Refresh == "" {
			t.Fatalf("initial refresh = (%d, %+v)", status, rotated)
		}

		// Use the successor access token at T0 + 1m.
		ti.Clock.Advance(1 * time.Minute)
		resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(rotated.Access))
		assertAccountStatus(t, resp, body, http.StatusOK, "")

		// Verify both the parent retry envelope and the access token's parent link were cleared atomically.
		var envCount, attemptCount, parentCount int
		if err := ti.DB.Reader().QueryRowContext(t.Context(), `
			SELECT
				SUM(CASE WHEN retry_envelope IS NOT NULL THEN 1 ELSE 0 END),
				SUM(CASE WHEN retry_attempt_id IS NOT NULL THEN 1 ELSE 0 END),
				SUM(CASE WHEN kind = 'access' AND parent_refresh_hash IS NOT NULL THEN 1 ELSE 0 END)
			FROM oauth_tokens WHERE family_id = ?`, mob.FamilyID,
		).Scan(&envCount, &attemptCount, &parentCount); err != nil || envCount != 0 || attemptCount != 0 || parentCount != 0 {
			t.Fatalf("post-access-use retry state = (env=%d, attempt=%d, accessParent=%d, err=%v), want (0, 0, 0)", envCount, attemptCount, parentCount, err)
		}

		// Replay old refresh token at T0 + 2m with the SAME attempt_id -> reuse teardown!
		ti.Clock.Advance(1 * time.Minute)
		status, replayed := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, attemptID))
		if status != http.StatusBadRequest || replayed.Error != "invalid_grant" {
			t.Fatalf("replay after successor access use = (%d, %q), want (400, invalid_grant)", status, replayed.Error)
		}
		resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(rotated.Access))
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
		status, dead := oauthPost(t, ti, "token", mobileRefreshForm(rotated.Refresh, "att-after-reuse"))
		if status != http.StatusBadRequest || dead.Error != "invalid_grant" {
			t.Fatalf("successor refresh after reuse teardown = (%d, %q), want (400, invalid_grant)", status, dead.Error)
		}
	})

	t.Run("using successor refresh token invalidates parent retry envelope", func(t *testing.T) {
		mob := exchangeMobileOAuthTokens(t, ti, session, "workspace:read workspace:write offline_access")
		status, gen2 := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, "att-gen-1"))
		if status != http.StatusOK || gen2.Refresh == "" {
			t.Fatalf("gen1->gen2 refresh = (%d, %+v)", status, gen2)
		}

		// Never use gen2.Access; rotate gen2.Refresh directly at T0 + 20m.
		ti.Clock.Advance(20 * time.Minute)
		status, gen3 := oauthPost(t, ti, "token", mobileRefreshForm(gen2.Refresh, "att-gen-2"))
		if status != http.StatusOK || gen3.Access == "" || gen3.Refresh == "" {
			t.Fatalf("gen2->gen3 refresh = (%d, %+v)", status, gen3)
		}

		// Replaying gen1 refresh with its original attempt_id now triggers reuse teardown.
		ti.Clock.Advance(1 * time.Minute)
		status, replayed := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, "att-gen-1"))
		if status != http.StatusBadRequest || replayed.Error != "invalid_grant" {
			t.Fatalf("replay of gen1 after gen2 rotated = (%d, %q), want (400, invalid_grant)", status, replayed.Error)
		}
		resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(gen3.Access))
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
		status, dead := oauthPost(t, ti, "token", mobileRefreshForm(gen3.Refresh, "att-gen-3"))
		if status != http.StatusBadRequest || dead.Error != "invalid_grant" {
			t.Fatalf("gen3 refresh after gen1 reuse teardown = (%d, %q), want (400, invalid_grant)", status, dead.Error)
		}
	})

	t.Run("expired access token rejection does not invalidate retry envelope, while recovered access token first use does", func(t *testing.T) {
		mob := exchangeMobileOAuthTokens(t, ti, session, "workspace:read workspace:write offline_access")
		const attemptID = "att-recover-then-use"
		status, rotated := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, attemptID))
		if status != http.StatusOK {
			t.Fatalf("initial refresh = (%d, %+v)", status, rotated)
		}

		// At T0 + 16m, rotated.Access is expired; presenting it fails with 401 and must NOT invalidate the retry envelope.
		ti.Clock.Advance(16 * time.Minute)
		resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(rotated.Access))
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

		// Advance to T0 + 71h59m, prune expired access tokens, then recover usable pair with the same attempt_id.
		ti.Clock.Advance(71*time.Hour + 43*time.Minute) // total T0 + 71h59m
		if _, err := ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
			t.Fatalf("PruneExpiredAuthState: %v", err)
		}
		status, recovered := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, attemptID))
		if status != http.StatusOK || recovered.Access == "" || recovered.Access == rotated.Access || recovered.Refresh != rotated.Refresh || recovered.Expires != 900 {
			t.Fatalf("recovered pair at T0+71h59m = (%d, %+v)", status, recovered)
		}

		// Using the recovered access token succeeds AND atomically invalidates the parent retry envelope.
		ti.Clock.Advance(10 * time.Second)
		resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(recovered.Access))
		assertAccountStatus(t, resp, body, http.StatusOK, "")

		// Replaying old refresh token 10s later (still before T0 + 72h!) now triggers reuse teardown.
		ti.Clock.Advance(10 * time.Second)
		status, replayed := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, attemptID))
		if status != http.StatusBadRequest || replayed.Error != "invalid_grant" {
			t.Fatalf("replay after recovered access use = (%d, %q), want (400, invalid_grant)", status, replayed.Error)
		}
		resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(recovered.Access))
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	})

	t.Run("concurrent first use of successor access token and retry of old refresh token stays atomic", func(t *testing.T) {
		mob := exchangeMobileOAuthTokens(t, ti, session, "workspace:read workspace:write offline_access")
		const attemptID = "att-concurrent-race"
		status, rotated := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, attemptID))
		if status != http.StatusOK {
			t.Fatalf("initial refresh = (%d, %+v)", status, rotated)
		}

		var (
			meStatus    int
			retryStatus int
			retryTok    oauthTestTokens
			wg          sync.WaitGroup
		)
		wg.Go(func() {
			resp, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(rotated.Access))
			meStatus = resp.StatusCode
		})
		wg.Go(func() {
			retryStatus, retryTok = oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, attemptID))
		})
		wg.Wait()

		// Exactly two linearizable outcomes:
		// 1) /me ran first (200) -> retry saw cleared envelope and triggered reuse teardown (400 invalid_grant).
		// 2) retry ran first (200) -> /me ran second (200) and cleared the envelope, so a follow-up replay must tear down.
		switch {
		case meStatus == http.StatusOK && retryStatus == http.StatusBadRequest && retryTok.Error == "invalid_grant":
			// Already torn down; confirm access token is now revoked.
			resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(rotated.Access))
			assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
		case meStatus == http.StatusOK && retryStatus == http.StatusOK && retryTok.Refresh == rotated.Refresh:
			// /me ran after retry and invalidated the envelope; next replay MUST trigger reuse teardown.
			st, rep := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, attemptID))
			if st != http.StatusBadRequest || rep.Error != "invalid_grant" {
				t.Fatalf("follow-up replay after concurrent /me = (%d, %q), want (400, invalid_grant)", st, rep.Error)
			}
			resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(rotated.Access))
			assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
		default:
			t.Fatalf("unexpected concurrent outcome: meStatus=%d retryStatus=%d retryTok=%+v", meStatus, retryStatus, retryTok)
		}
	})
}

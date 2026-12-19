package app_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func init() {
	registerAdminContentCheck("admin_https_proxy_diagnostic", func(t *testing.T, f adminContentFixture) []byte {
		body := f.getAdmin(t, "/api/v1/admin/settings")
		var payload struct {
			HTTPSProxyDiagnostic *httpapi.HTTPSProxyDiagnostic `json:"https_proxy_diagnostic"`
		}
		if err := json.Unmarshal(body, &payload); err != nil {
			t.Fatalf("decode admin settings: %v", err)
		}
		if payload.HTTPSProxyDiagnostic == nil {
			t.Fatalf("expected https_proxy_diagnostic in GET /api/v1/admin/settings: %s", body)
		}
		return body
	})
}

func doRawHTTP(t *testing.T, client *http.Client, method, targetURL string, body any, cookie *http.Cookie, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	var bodyReader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		bodyReader = strings.NewReader(string(raw))
	}
	req, err := http.NewRequestWithContext(t.Context(), method, targetURL, bodyReader)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, targetURL, err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, targetURL, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read %s %s: %v", method, targetURL, err)
	}
	return resp, raw
}

func assertHTTPSRequiredProblem(t *testing.T, resp *http.Response, body []byte) {
	t.Helper()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status = %d, want 403; body=%s", resp.StatusCode, body)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, httpapi.ProblemContentType) {
		t.Fatalf("Content-Type = %q, want %s; body=%s", ct, httpapi.ProblemContentType, body)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	var prob httpapi.Problem
	if err := json.Unmarshal(body, &prob); err != nil {
		t.Fatalf("decode problem: %v; body=%s", err, body)
	}
	if prob.Status != http.StatusForbidden || prob.Code != "https_required" {
		t.Fatalf("problem = %+v, want status=403 code=https_required", prob)
	}
	if prob.Type != "urn:outpost:error:https_required" {
		t.Fatalf("problem.type = %q, want urn:outpost:error:https_required", prob.Type)
	}
}

func fetchMetaAt(t *testing.T, client *http.Client, baseURL string, headers map[string]string) (*http.Response, httpapi.MetaResponseBody) {
	t.Helper()
	resp, body := doRawHTTP(t, client, http.MethodGet, baseURL+"/api/v1/meta", nil, nil, headers)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/meta status = %d, want 200; body=%s", resp.StatusCode, body)
	}
	var meta httpapi.MetaResponseBody
	if err := json.Unmarshal(body, &meta); err != nil {
		t.Fatalf("decode /api/v1/meta: %v; body=%s", err, body)
	}
	return resp, meta
}

func seedGoogleWebhookChannel(t *testing.T, ti *testutil.TestInstance, workspaceID, channelID, rawToken, resourceID string) {
	t.Helper()
	connID, err := id.New("syn")
	if err != nil {
		t.Fatalf("new sync connection id: %v", err)
	}
	sum := sha256.Sum256([]byte(rawToken))
	tokenHash := hex.EncodeToString(sum[:])
	expiresAt := db.FormatTime(ti.Clock.Now().Add(24 * time.Hour))
	if err := ti.DB.WriteTx(context.Background(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID:          connID,
			WorkspaceID: workspaceID,
			Kind:        syncconn.KindGoogle,
		}); err != nil {
			return err
		}
		return q.InsertGoogleChannel(ctx, sqlcgen.InsertGoogleChannelParams{
			ID:           channelID,
			WorkspaceID:  workspaceID,
			ConnectionID: connID,
			CalendarHref: "primary",
			State:        "active",
			TokenHash:    tokenHash,
			ResourceID:   resourceID,
			Address:      "https://outpost.example.test" + syncconn.GoogleWebhookPath,
			ExpiresAt:    expiresAt,
		})
	}); err != nil {
		t.Fatalf("seed google webhook channel: %v", err)
	}
}

func TestHTTPSEnforcementWarnDefaultVsEnforceOptIn(t *testing.T) {
	t.Parallel()

	// 1. Warn mode (default): non-loopback http:// emits insecure_http_warning=true,
	// omits sign_in_refused_reason/https_url, and allows plain-HTTP sign-in & API calls.
	tiWarn := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
		"OUTPOST_PUBLIC_URL": "http://outpost.lan:8080",
	}))
	_, warnMeta := fetchMetaAt(t, tiWarn.Client, tiWarn.URL, nil)
	if !warnMeta.InsecureHTTPWarning {
		t.Fatalf("expected insecure_http_warning=true in Warn mode for non-loopback http://, got %+v", warnMeta)
	}
	if warnMeta.SignInRefusedReason != "" || warnMeta.HTTPSURL != "" {
		t.Fatalf("expected empty refusal signals in Warn mode, got %+v", warnMeta)
	}
	_, warnCookie := setupAdminHTTP(t, tiWarn, "admin@example.test", "admin", isolationPassword)
	meResp, meBody := doJSONReq(t, tiWarn, http.MethodGet, "/api/v1/me", nil, warnCookie, nil)
	assertAccountStatus(t, meResp, meBody, http.StatusOK, "")

	// 2. Enforce mode with https:// public URL and trusted proxy:
	// Setup + Bearer minting succeed over direct TLS, while every refused route
	// fails with 403 https_required on plain HTTP (direct or trusted-proxy http),
	// and every exempt route keeps answering.
	tiEnforce := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_PUBLIC_URL":        "https://outpost.example.test",
		"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1",
		"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
	}))
	adminProfile, adminCookie := setupAdminHTTP(t, tiEnforce, "admin@example.test", "admin", isolationPassword)
	adminBearer := issueAdminOAuthBearer(t, tiEnforce, adminCookie)

	const (
		validChannelID  = "gch_https_enforce_test"
		validToken      = "google-channel-secret-token"
		validResourceID = "google-resource-123"
	)
	seedGoogleWebhookChannel(t, tiEnforce, adminProfile.WorkspaceID, validChannelID, validToken, validResourceID)

	plainSrv := httptest.NewServer(tiEnforce.Instance.Handler())
	t.Cleanup(plainSrv.Close)
	plainClient := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}

	// Verify trusted proxy asserting X-Forwarded-Proto: https succeeds under Enforce.
	proxyHTTPSHeaders := map[string]string{
		"X-Forwarded-Proto": "https",
		"X-Forwarded-For":   "203.0.113.10",
		"Origin":            "https://outpost.example.test",
	}
	_, metaProxyHTTPS := fetchMetaAt(t, plainClient, plainSrv.URL, proxyHTTPSHeaders)
	if metaProxyHTTPS.SignInRefusedReason != "" || metaProxyHTTPS.HTTPSURL != "" || metaProxyHTTPS.InsecureHTTPWarning {
		t.Fatalf("expected allowed meta over trusted proxy https, got %+v", metaProxyHTTPS)
	}
	meProxyResp, meProxyBody := doRawHTTP(t, plainClient, http.MethodGet, plainSrv.URL+"/api/v1/me", nil, adminCookie, proxyHTTPSHeaders)
	assertAccountStatus(t, meProxyResp, meProxyBody, http.StatusOK, "")

	// Verify every refused auth/account route and cookie-/Bearer-authenticated /api/v1/* route
	// returns HTTP 403 RFC 9457 Problem Details (code: https_required) over plain HTTP.
	proxyHTTPHeaders := map[string]string{
		"X-Forwarded-Proto": "http",
		"X-Forwarded-For":   "203.0.113.10",
	}
	bearerHTTPHeaders := map[string]string{
		"X-Forwarded-Proto": "http",
		"X-Forwarded-For":   "203.0.113.10",
		"Authorization":     "Bearer " + adminBearer,
	}
	cookieOriginHTTPHeaders := map[string]string{
		"X-Forwarded-Proto": "http",
		"X-Forwarded-For":   "203.0.113.10",
		"Origin":            "https://outpost.example.test",
		"Sec-Fetch-Site":    "same-origin",
	}

	refusedCases := []struct {
		name    string
		method  string
		path    string
		body    any
		cookie  *http.Cookie
		headers map[string]string
	}{
		{
			name:    "POST /api/v1/auth/setup",
			method:  http.MethodPost,
			path:    "/api/v1/auth/setup",
			body:    map[string]string{"email": "new@example.test", "password": isolationPassword},
			headers: proxyHTTPHeaders,
		},
		{
			name:    "POST /api/v1/auth/login",
			method:  http.MethodPost,
			path:    "/api/v1/auth/login",
			body:    map[string]string{"identifier": "admin@example.test", "password": isolationPassword},
			headers: proxyHTTPHeaders,
		},
		{
			name:    "POST /api/v1/auth/login/totp",
			method:  http.MethodPost,
			path:    "/api/v1/auth/login/totp",
			body:    map[string]string{"mfa_token": "tok_dummy", "code": "123456"},
			headers: proxyHTTPHeaders,
		},
		{
			name:    "POST /api/v1/auth/register (open)",
			method:  http.MethodPost,
			path:    "/api/v1/auth/register",
			body:    map[string]string{"email": "bob@example.test", "username": "bob", "password": isolationPassword},
			headers: proxyHTTPHeaders,
		},
		{
			name:    "POST /api/v1/auth/register (invite)",
			method:  http.MethodPost,
			path:    "/api/v1/auth/register",
			body:    map[string]string{"invite_token": "inv_dummy", "password": isolationPassword},
			headers: proxyHTTPHeaders,
		},
		{
			name:    "POST /api/v1/auth/password-reset/request",
			method:  http.MethodPost,
			path:    "/api/v1/auth/password-reset/request",
			body:    map[string]string{"email": "admin@example.test"},
			headers: proxyHTTPHeaders,
		},
		{
			name:    "POST /api/v1/auth/reset/password",
			method:  http.MethodPost,
			path:    "/api/v1/auth/reset/password",
			body:    map[string]string{"token": "rst_dummy", "password": isolationPassword},
			headers: proxyHTTPHeaders,
		},
		{
			name:    "POST /api/v1/auth/reset/totp",
			method:  http.MethodPost,
			path:    "/api/v1/auth/reset/totp",
			body:    map[string]string{"token": "rst_dummy"},
			headers: proxyHTTPHeaders,
		},
		{
			name:    "GET /api/v1/auth/oidc/start",
			method:  http.MethodGet,
			path:    auth.OIDCStartPath,
			headers: proxyHTTPHeaders,
		},
		{
			name:    "GET /api/v1/auth/oidc/callback",
			method:  http.MethodGet,
			path:    auth.OIDCCallbackPath + "?state=abc&code=def",
			headers: proxyHTTPHeaders,
		},
		{
			name:    "GET /api/v1/sync/oauth/callback",
			method:  http.MethodGet,
			path:    "/api/v1/sync/oauth/callback?state=abc&code=def",
			cookie:  adminCookie,
			headers: proxyHTTPHeaders,
		},
		{
			name:    "POST /api/v1/auth/step-up (cookie)",
			method:  http.MethodPost,
			path:    "/api/v1/auth/step-up",
			body:    map[string]string{"password": isolationPassword},
			cookie:  adminCookie,
			headers: cookieOriginHTTPHeaders,
		},
		{
			name:    "POST /api/v1/auth/logout (cookie)",
			method:  http.MethodPost,
			path:    "/api/v1/auth/logout",
			cookie:  adminCookie,
			headers: cookieOriginHTTPHeaders,
		},
		{
			name:    "GET /api/v1/me (cookie)",
			method:  http.MethodGet,
			path:    "/api/v1/me",
			cookie:  adminCookie,
			headers: proxyHTTPHeaders,
		},
		{
			name:    "GET /api/v1/me (Bearer)",
			method:  http.MethodGet,
			path:    "/api/v1/me",
			headers: bearerHTTPHeaders,
		},
		{
			name:    "GET /api/v1/drive/items (Bearer)",
			method:  http.MethodGet,
			path:    "/api/v1/drive/items",
			headers: bearerHTTPHeaders,
		},
		{
			name:    "GET /api/v1/events (raw chi cookie)",
			method:  http.MethodGet,
			path:    "/api/v1/events",
			cookie:  adminCookie,
			headers: proxyHTTPHeaders,
		},
		{
			name:    "GET /api/v1/admin/settings (cookie)",
			method:  http.MethodGet,
			path:    "/api/v1/admin/settings",
			cookie:  adminCookie,
			headers: proxyHTTPHeaders,
		},
		{
			name:    "GET /api/v1/admin/settings (Bearer)",
			method:  http.MethodGet,
			path:    "/api/v1/admin/settings",
			headers: bearerHTTPHeaders,
		},
	}

	for _, tc := range refusedCases {
		t.Run("refused/"+tc.name, func(t *testing.T) {
			resp, body := doRawHTTP(t, plainClient, tc.method, plainSrv.URL+tc.path, tc.body, tc.cookie, tc.headers)
			assertHTTPSRequiredProblem(t, resp, body)
		})
	}

	// Verify every exempt route keeps answering over plain HTTP under Enforce.
	t.Run("exempt/healthz", func(t *testing.T) {
		resp, body := doRawHTTP(t, plainClient, http.MethodGet, plainSrv.URL+"/healthz", nil, nil, proxyHTTPHeaders)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /healthz status = %d, want 200; body=%s", resp.StatusCode, body)
		}
	})
	t.Run("exempt/readyz", func(t *testing.T) {
		resp, body := doRawHTTP(t, plainClient, http.MethodGet, plainSrv.URL+"/readyz", nil, nil, proxyHTTPHeaders)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /readyz status = %d, want 200; body=%s", resp.StatusCode, body)
		}
	})
	t.Run("exempt/meta_https_required", func(t *testing.T) {
		resp, meta := fetchMetaAt(t, plainClient, plainSrv.URL, proxyHTTPHeaders)
		if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("GET /api/v1/meta Cache-Control = %q, want no-store", cc)
		}
		if meta.SignInRefusedReason != httpapi.HTTPSRefusedReasonRequired {
			t.Fatalf("sign_in_refused_reason = %q, want %q", meta.SignInRefusedReason, httpapi.HTTPSRefusedReasonRequired)
		}
		if meta.HTTPSURL != "https://outpost.example.test" {
			t.Fatalf("https_url = %q, want https://outpost.example.test", meta.HTTPSURL)
		}
		if meta.InsecureHTTPWarning {
			t.Fatalf("expected insecure_http_warning=false under Enforce, got %+v", meta)
		}
	})
	t.Run("exempt/well_known_oauth", func(t *testing.T) {
		resp, body := doRawHTTP(t, plainClient, http.MethodGet, plainSrv.URL+auth.OAuthAuthorizationServerPath, nil, nil, proxyHTTPHeaders)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200; body=%s", auth.OAuthAuthorizationServerPath, resp.StatusCode, body)
		}
	})
	t.Run("exempt/google_webhook_unknown_channel_validates", func(t *testing.T) {
		resp, body := doRawHTTP(t, plainClient, http.MethodPost, plainSrv.URL+syncconn.GoogleWebhookPath, nil, nil, map[string]string{
			"X-Forwarded-Proto":     "http",
			"X-Goog-Channel-ID":     "unknown-channel",
			"X-Goog-Channel-Token":  "wrong-token",
			"X-Goog-Resource-ID":    "res-none",
			"X-Goog-Resource-State": "exists",
		})
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("POST %s unknown channel status = %d, want 404; body=%s", syncconn.GoogleWebhookPath, resp.StatusCode, body)
		}
	})
	t.Run("exempt/google_webhook_valid_channel_succeeds", func(t *testing.T) {
		resp, body := doRawHTTP(t, plainClient, http.MethodPost, plainSrv.URL+syncconn.GoogleWebhookPath, nil, nil, map[string]string{
			"X-Forwarded-Proto":     "http",
			"X-Goog-Channel-ID":     validChannelID,
			"X-Goog-Channel-Token":  validToken,
			"X-Goog-Resource-ID":    validResourceID,
			"X-Goog-Resource-State": "sync",
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST %s valid channel status = %d, want 200; body=%s", syncconn.GoogleWebhookPath, resp.StatusCode, body)
		}
	})

	// 3. Untrusted proxy under Enforce: X-Forwarded-Proto: https from a peer NOT
	// in OUTPOST_TRUSTED_PROXIES is never trusted, refuses with 403 https_required,
	// and /api/v1/meta reports sign_in_refused_reason="untrusted_proxy" with https_url omitted.
	tiUntrusted := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
		"OUTPOST_PUBLIC_URL":        "https://outpost.example.test",
		"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
	}))
	for _, tc := range []struct {
		name    string
		headers map[string]string
	}{
		{"X-Forwarded-Proto https", map[string]string{"X-Forwarded-Proto": "https"}},
		{"Forwarded proto=https", map[string]string{"Forwarded": "for=203.0.113.9;proto=https"}},
		{"X-Forwarded-For only", map[string]string{"X-Forwarded-For": "203.0.113.9"}},
	} {
		t.Run("untrusted_proxy/"+tc.name, func(t *testing.T) {
			_, meta := fetchMetaAt(t, tiUntrusted.Client, tiUntrusted.URL, tc.headers)
			if meta.SignInRefusedReason != httpapi.HTTPSRefusedReasonUntrustedProxy {
				t.Fatalf("sign_in_refused_reason = %q, want %q", meta.SignInRefusedReason, httpapi.HTTPSRefusedReasonUntrustedProxy)
			}
			if meta.HTTPSURL != "" {
				t.Fatalf("expected https_url omitted on untrusted_proxy to avoid redirect loop, got %q", meta.HTTPSURL)
			}
			if meta.InsecureHTTPWarning {
				t.Fatalf("expected insecure_http_warning=false under Enforce")
			}

			loginResp, loginBody := doRawHTTP(t, tiUntrusted.Client, http.MethodPost, tiUntrusted.URL+"/api/v1/auth/login", map[string]string{
				"identifier": "admin@example.test",
				"password":   isolationPassword,
			}, nil, tc.headers)
			assertHTTPSRequiredProblem(t, loginResp, loginBody)

			meResp, meBody := doRawHTTP(t, tiUntrusted.Client, http.MethodGet, tiUntrusted.URL+"/api/v1/me", nil, nil, tc.headers)
			assertHTTPSRequiredProblem(t, meResp, meBody)
		})
	}
}

func TestHTTPSEnforcementLimitedStateRefusesEvenOverTLS(t *testing.T) {
	t.Parallel()

	// Default TestInstance uses real TLS (r.TLS != nil), yet OUTPOST_PUBLIC_URL
	// is non-loopback http:// under Enforce -> limited start state refuses even over TLS.
	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_PUBLIC_URL":        "http://outpost.lan:8080",
		"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
	}))
	client := ti.Server.Client()
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

	// Exempt routes still answer in limited start state.
	for _, p := range []string{"/healthz", "/readyz", auth.OAuthAuthorizationServerPath} {
		resp, body := doRawHTTP(t, client, http.MethodGet, ti.URL+p, nil, nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s in limited state status = %d, want 200; body=%s", p, resp.StatusCode, body)
		}
	}
	webhookResp, webhookBody := doRawHTTP(t, client, http.MethodPost, ti.URL+syncconn.GoogleWebhookPath, nil, nil, map[string]string{
		"X-Goog-Channel-ID":     "unknown",
		"X-Goog-Channel-Token":  "tok",
		"X-Goog-Resource-ID":    "res",
		"X-Goog-Resource-State": "exists",
	})
	if webhookResp.StatusCode != http.StatusNotFound {
		t.Fatalf("POST %s in limited state status = %d, want 404; body=%s", syncconn.GoogleWebhookPath, webhookResp.StatusCode, webhookBody)
	}

	// /api/v1/meta reports public_url_not_https, omits https_url, and suppresses insecure_http_warning.
	_, meta := fetchMetaAt(t, client, ti.URL, nil)
	if meta.SignInRefusedReason != httpapi.HTTPSRefusedReasonPublicURLNotHTTPS {
		t.Fatalf("sign_in_refused_reason = %q, want %q", meta.SignInRefusedReason, httpapi.HTTPSRefusedReasonPublicURLNotHTTPS)
	}
	if meta.HTTPSURL != "" {
		t.Fatalf("expected empty https_url when public URL is http://, got %q", meta.HTTPSURL)
	}
	if meta.InsecureHTTPWarning {
		t.Fatalf("expected insecure_http_warning=false under Enforce even for non-loopback http://")
	}

	// Sign-in and API routes are refused even though requests arrive over direct TLS.
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPost, "/api/v1/auth/setup", map[string]string{"email": "admin@example.test", "password": isolationPassword}},
		{http.MethodPost, "/api/v1/auth/login", map[string]string{"identifier": "admin@example.test", "password": isolationPassword}},
		{http.MethodGet, "/api/v1/me", nil},
		{http.MethodGet, auth.OIDCStartPath, nil},
		{http.MethodGet, "/api/v1/sync/oauth/callback?state=abc", nil},
	} {
		resp, body := doRawHTTP(t, client, tc.method, ti.URL+tc.path, tc.body, nil, nil)
		assertHTTPSRequiredProblem(t, resp, body)
	}
}

func TestHTTPSEnforcementLoopbackExceptionAndMasterKeyNoLoopback(t *testing.T) {
	t.Parallel()

	// WithPlainHTTP sets OUTPOST_PUBLIC_URL to http://127.0.0.1:<port> (loopback HTTP).
	ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
		"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
	}))

	// Same-machine loopback sign-in and authenticated API calls are allowed under Enforce.
	_, meta := fetchMetaAt(t, ti.Client, ti.URL, nil)
	if meta.SignInRefusedReason != "" || meta.HTTPSURL != "" || meta.InsecureHTTPWarning {
		t.Fatalf("expected loopback meta allowed without warning, got %+v", meta)
	}

	_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
	meResp, meBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, adminCookie, nil)
	assertAccountStatus(t, meResp, meBody, http.StatusOK, "")

	headers := sameOriginHeaders(ti)
	stepUpResp, stepUpBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]any{
		"password": isolationPassword,
	}, adminCookie, headers)
	assertAccountStatus(t, stepUpResp, stepUpBody, http.StatusOK, "")

	// Master Key download keeps its stricter HTTPS-only rule with NO loopback exception.
	noticeResp, noticeBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/admin/master-key/backup-notice", nil, adminCookie, nil)
	assertAccountStatus(t, noticeResp, noticeBody, http.StatusOK, "")
	var notice struct {
		ShowWarning       bool `json:"show_warning"`
		DownloadAvailable bool `json:"download_available"`
	}
	if err := json.Unmarshal(noticeBody, &notice); err != nil {
		t.Fatalf("decode backup notice: %v", err)
	}
	if !notice.ShowWarning || notice.DownloadAvailable {
		t.Fatalf("expected show_warning=true and download_available=false on plain-HTTP loopback, got %+v", notice)
	}

	mkStepUpResp, mkStepUpBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]any{
		"password":            isolationPassword,
		"master_key_download": true,
	}, adminCookie, headers)
	assertAccountStatus(t, mkStepUpResp, mkStepUpBody, http.StatusForbidden, "https_required")

	mkCheckResp, mkCheckBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/master-key/backup-notice/download", nil, adminCookie, headers)
	assertAccountStatus(t, mkCheckResp, mkCheckBody, http.StatusForbidden, "https_required")

	mkGetResp, mkGetBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/admin/master-key/backup-notice/download", nil, adminCookie, nil)
	assertAccountStatus(t, mkGetResp, mkGetBody, http.StatusForbidden, "https_required")

	mkOIDCResp, mkOIDCBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/oidc/step-up/master-key-download", map[string]any{}, adminCookie, headers)
	assertAccountStatus(t, mkOIDCResp, mkOIDCBody, http.StatusForbidden, "https_required")
}

func TestAdminHTTPSProxyDiagnosticDecoupledFromMCP(t *testing.T) {
	t.Parallel()

	type adminSettingsPayload struct {
		HTTPSProxyDiagnostic *httpapi.HTTPSProxyDiagnostic `json:"https_proxy_diagnostic"`
	}

	readDiagnostic := func(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, headers map[string]string) httpapi.HTTPSProxyDiagnostic {
		t.Helper()
		resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/admin/settings", nil, cookie, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		var out adminSettingsPayload
		if err := json.Unmarshal(body, &out); err != nil {
			t.Fatalf("decode admin settings: %v", err)
		}
		if out.HTTPSProxyDiagnostic == nil {
			t.Fatalf("expected https_proxy_diagnostic in response, got %s", body)
		}
		return *out.HTTPSProxyDiagnostic
	}

	t.Run("MCP disabled still reports untrusted_proxy when https lacks TLS and trusted_proxies", func(t *testing.T) {
		t.Parallel()
		f := newSingleUserFixture(t, testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":  "https://cloud.example.test",
			"OUTPOST_MCP_ENABLED": "false",
		}))
		diag := readDiagnostic(t, f.ti, f.adminCookie, nil)
		if diag.Status != "untrusted_proxy" || !diag.Warning || !diag.UntrustedProxyDetected {
			t.Fatalf("unexpected diagnostic with MCP disabled: %+v", diag)
		}
		if !strings.Contains(diag.Fix, "OUTPOST_TRUSTED_PROXIES") {
			t.Fatalf("expected fix to name OUTPOST_TRUSTED_PROXIES, got %q", diag.Fix)
		}
	})

	t.Run("MCP enabled reports the same general untrusted_proxy diagnostic", func(t *testing.T) {
		t.Parallel()
		f := newSingleUserFixture(t, testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":  "https://cloud.example.test",
			"OUTPOST_MCP_ENABLED": "true",
		}))
		diag := readDiagnostic(t, f.ti, f.adminCookie, nil)
		if diag.Status != "untrusted_proxy" || !diag.Warning || !diag.UntrustedProxyDetected {
			t.Fatalf("unexpected diagnostic with MCP enabled: %+v", diag)
		}
	})

	t.Run("MCP disabled reports ok when trusted proxy forwards https", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":      "https://cloud.example.test",
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
			"OUTPOST_MCP_ENABLED":     "false",
		}))
		proxyHeaders := map[string]string{
			"X-Forwarded-Proto": "https",
			"X-Forwarded-For":   "203.0.113.5",
			"Origin":            "https://cloud.example.test",
		}
		setupResp, setupBody := doRawHTTP(t, ti.Client, http.MethodPost, ti.URL+"/api/v1/auth/setup", map[string]any{
			"email":    "admin@example.test",
			"username": "admin",
			"password": isolationPassword,
		}, nil, proxyHeaders)
		assertAccountStatus(t, setupResp, setupBody, http.StatusCreated, "")
		adminCookie := assertHostCookie(t, setupResp)

		diag := readDiagnostic(t, ti, adminCookie, proxyHeaders)
		if diag.Status != "ok" || diag.Warning || diag.UntrustedProxyDetected || !diag.RequestSecure || diag.TrustedProxiesCount != 1 {
			t.Fatalf("unexpected ok diagnostic: %+v", diag)
		}
	})

	t.Run("MCP disabled detects untrusted proxy headers even when trusted_proxies has another IP", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":      "https://cloud.example.test",
			"OUTPOST_TRUSTED_PROXIES": "10.0.0.1",
			"OUTPOST_MCP_ENABLED":     "false",
		}))
		_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
		diag := readDiagnostic(t, ti, adminCookie, map[string]string{
			"X-Forwarded-Proto": "https",
		})
		if diag.Status != "untrusted_proxy" || !diag.Warning || !diag.UntrustedProxyDetected || diag.RequestSecure {
			t.Fatalf("unexpected untrusted proxy diagnostic: %+v", diag)
		}
	})

	t.Run("MCP disabled reports insecure_http for non-loopback http public URL", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":  "http://outpost.lan:8080",
			"OUTPOST_MCP_ENABLED": "false",
		}))
		_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
		diag := readDiagnostic(t, ti, adminCookie, nil)
		if diag.Status != "insecure_http" || !diag.Warning {
			t.Fatalf("unexpected insecure_http diagnostic: %+v", diag)
		}
		if !strings.Contains(diag.Fix, "OUTPOST_PUBLIC_URL") {
			t.Fatalf("expected fix to name OUTPOST_PUBLIC_URL, got %q", diag.Fix)
		}
	})
}

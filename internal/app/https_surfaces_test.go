package app_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func doRawFormHTTP(t *testing.T, client *http.Client, method, targetURL string, form url.Values, cookie *http.Cookie, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	var bodyReader io.Reader
	if form != nil {
		bodyReader = strings.NewReader(form.Encode())
	}
	req, err := http.NewRequestWithContext(t.Context(), method, targetURL, bodyReader)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, targetURL, err)
	}
	if form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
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

func assertOAuthHTTPSRequired(t *testing.T, resp *http.Response, body []byte) {
	t.Helper()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status = %d, want 403; body=%s", resp.StatusCode, body)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json; body=%s", ct, body)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	if pragma := resp.Header.Get("Pragma"); pragma != "no-cache" {
		t.Fatalf("Pragma = %q, want no-cache", pragma)
	}
	if loc := resp.Header.Get("Location"); loc != "" {
		t.Fatalf("expected no Location redirect on OAuth HTTPS refusal, got %q", loc)
	}
	var payload struct {
		Error            string `json:"error"`
		ErrorDescription string `json:"error_description"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatalf("decode oauth error: %v; body=%s", err, body)
	}
	if payload.Error != "invalid_request" || payload.ErrorDescription != "HTTPS is required" {
		t.Fatalf("oauth error = %+v, want error=invalid_request error_description=\"HTTPS is required\"", payload)
	}
}

func assertHTTPSRequiredHead(t *testing.T, resp *http.Response, body []byte) {
	t.Helper()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("HEAD status = %d, want 403", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, httpapi.ProblemContentType) {
		t.Fatalf("HEAD Content-Type = %q, want %s", ct, httpapi.ProblemContentType)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("HEAD Cache-Control = %q, want no-store", cc)
	}
	if len(body) != 0 {
		t.Fatalf("HEAD body len = %d, want 0", len(body))
	}
}

func assertDAVHTTPSRefused(t *testing.T, resp *http.Response, body []byte) {
	t.Helper()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("DAV status = %d, want 403; body=%q", resp.StatusCode, body)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("DAV Cache-Control = %q, want no-store", cc)
	}
	if www := resp.Header.Get("WWW-Authenticate"); www != "" {
		t.Fatalf("DAV refused response leaked WWW-Authenticate=%q", www)
	}
	if !strings.Contains(string(body), "HTTPS is required") {
		t.Fatalf("DAV body = %q, want HTTPS is required", body)
	}
}

func assertShareRefusalShell(t *testing.T, resp *http.Response, body []byte, forbiddenSubstrings ...string) {
	t.Helper()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("share page status = %d, want 403; body=%s", resp.StatusCode, body)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("Content-Type = %q, want text/html", ct)
	}
	assertPublicSharePrivacyHeaders(t, resp)

	htmlBody := string(body)
	if !strings.Contains(htmlBody, `<div id="root"`) {
		t.Fatalf("expected SPA root mount in refusal shell: %s", htmlBody)
	}
	if !strings.Contains(htmlBody, `<title>Outpost</title>`) {
		t.Fatalf("expected generic <title>Outpost</title> in refusal shell: %s", htmlBody)
	}
	for _, needle := range []string{
		"og:",
		"twitter:",
		`name="description"`,
		"Shared via",
		"Protected link",
		"password protected",
		"This link is no longer available",
	} {
		if strings.Contains(htmlBody, needle) {
			t.Fatalf("refusal shell leaked metadata marker %q: %s", needle, htmlBody)
		}
	}
	for _, secret := range forbiddenSubstrings {
		if secret != "" && strings.Contains(htmlBody, secret) {
			t.Fatalf("refusal shell leaked share/instance data %q: %s", secret, htmlBody)
		}
	}
}

func enableDCR(t *testing.T, ti *testutil.TestInstance, adminCookie *http.Cookie) {
	t.Helper()
	stepUpAccount(t, ti, adminCookie, isolationPassword)
	resp, body := doJSONReq(t, ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"dcr_mode": "allowlisted",
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
}

func TestHTTPSSurfacesOAuthAndConsent(t *testing.T) {
	t.Parallel()

	// 1. Enforce mode with https:// public URL and trusted proxy.
	t.Run("enforce_https_trusted_proxy", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":        "https://outpost.example.test",
			"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			"OUTPOST_MCP_ENABLED":       "true",
		}))
		_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
		enableDCR(t, ti, adminCookie)

		// Mint a pending approval and a valid token set over direct TLS so we can
		// prove insecure Enforce-mode calls refuse BEFORE consuming the approval or
		// revoking/exchanging tokens.
		approvalQuery := oauthApproval(t, ti, adminCookie, auth.OAuthAuthorizePath+"?"+oauthAuthorization("workspace:read offline_access").Encode())
		approvalID := approvalQuery.Get("approval")
		if approvalID == "" {
			t.Fatalf("expected non-empty OAuth approval ID, got %v", approvalQuery)
		}
		codeForm := oauthCode(t, ti, adminCookie, "workspace:read offline_access")
		status, tokens := oauthPost(t, ti, "token", codeForm)
		if status != http.StatusOK || tokens.Access == "" || tokens.Refresh == "" {
			t.Fatalf("seed token exchange failed: status=%d tokens=%+v", status, tokens)
		}

		plainSrv := httptest.NewServer(ti.Instance.Handler())
		t.Cleanup(plainSrv.Close)
		noRedirectClient := &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}

		proxyHTTPHeaders := map[string]string{
			"X-Forwarded-Proto": "http",
			"X-Forwarded-For":   "203.0.113.10",
		}
		proxyHTTPSHeaders := map[string]string{
			"X-Forwarded-Proto": "https",
			"X-Forwarded-For":   "203.0.113.10",
			"Origin":            "https://outpost.example.test",
		}

		// All four OAuth protocol endpoints refuse insecure requests with RFC 6749 JSON.
		oauthCases := []struct {
			name    string
			method  string
			path    string
			form    url.Values
			jsonObj any
			cookie  *http.Cookie
		}{
			{
				name:   "GET /api/v1/oauth/authorize (unauthenticated)",
				method: http.MethodGet,
				path:   auth.OAuthAuthorizePath + "?" + oauthAuthorization("workspace:read").Encode(),
			},
			{
				name:   "GET /api/v1/oauth/authorize (with session cookie)",
				method: http.MethodGet,
				path:   auth.OAuthAuthorizePath + "?" + oauthAuthorization("workspace:read").Encode(),
				cookie: adminCookie,
			},
			{
				name:   "POST /api/v1/oauth/token (refresh_token)",
				method: http.MethodPost,
				path:   auth.OAuthTokenPath,
				form: url.Values{
					"grant_type":    {"refresh_token"},
					"client_id":     {"outpost-desktop"},
					"refresh_token": {tokens.Refresh},
				},
			},
			{
				name:   "POST /api/v1/oauth/revoke",
				method: http.MethodPost,
				path:   auth.OAuthRevokePath,
				form: url.Values{
					"client_id": {"outpost-desktop"},
					"token":     {tokens.Refresh},
				},
			},
			{
				name:    "POST /api/v1/oauth/register (MCP+DCR enabled)",
				method:  http.MethodPost,
				path:    auth.OAuthRegisterPath,
				jsonObj: map[string]any{"client_name": "Insecure Client", "redirect_uris": []string{"http://127.0.0.1:41234/cb"}},
			},
		}
		for _, tc := range oauthCases {
			t.Run(tc.name, func(t *testing.T) {
				var resp *http.Response
				var body []byte
				if tc.jsonObj != nil {
					resp, body = doRawHTTP(t, noRedirectClient, tc.method, plainSrv.URL+tc.path, tc.jsonObj, tc.cookie, proxyHTTPHeaders)
				} else {
					resp, body = doRawFormHTTP(t, noRedirectClient, tc.method, plainSrv.URL+tc.path, tc.form, tc.cookie, proxyHTTPHeaders)
				}
				assertOAuthHTTPSRequired(t, resp, body)
			})
		}

		// OAuth consent GET/PATCH/POST all refuse with RFC 9457 https_required
		// (both authenticated with Origin and unauthenticated).
		consentPath := auth.OAuthConsentPath + "/" + approvalID
		cookieHTTPOriginHeaders := map[string]string{
			"X-Forwarded-Proto": "http",
			"X-Forwarded-For":   "203.0.113.10",
			"Origin":            "https://outpost.example.test",
			"Sec-Fetch-Site":    "same-origin",
		}
		consentCases := []struct {
			name    string
			method  string
			body    any
			cookie  *http.Cookie
			headers map[string]string
		}{
			{"GET consent (cookie)", http.MethodGet, nil, adminCookie, proxyHTTPHeaders},
			{"GET consent (unauthenticated)", http.MethodGet, nil, nil, proxyHTTPHeaders},
			{"PATCH consent (cookie)", http.MethodPatch, map[string]any{"display_name": "Draft"}, adminCookie, cookieHTTPOriginHeaders},
			{"PATCH consent (unauthenticated)", http.MethodPatch, map[string]any{"display_name": "Draft"}, nil, proxyHTTPHeaders},
			{"POST consent (cookie)", http.MethodPost, map[string]any{"decision": "allow"}, adminCookie, cookieHTTPOriginHeaders},
			{"POST consent (unauthenticated)", http.MethodPost, map[string]any{"decision": "allow"}, nil, proxyHTTPHeaders},
		}
		for _, tc := range consentCases {
			t.Run(tc.name, func(t *testing.T) {
				resp, body := doRawHTTP(t, noRedirectClient, tc.method, plainSrv.URL+consentPath, tc.body, tc.cookie, tc.headers)
				assertHTTPSRequiredProblem(t, resp, body)
			})
		}

		// Discovery endpoints remain exempt on plain HTTP.
		for _, wellKnown := range []string{
			auth.OAuthAuthorizationServerPath,
			auth.OAuthProtectedResourcePath,
			auth.OAuthProtectedResourceMCPPath,
		} {
			resp, body := doRawHTTP(t, noRedirectClient, http.MethodGet, plainSrv.URL+wellKnown, nil, nil, proxyHTTPHeaders)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("GET %s over plain HTTP = %d, want 200; body=%s", wellKnown, resp.StatusCode, body)
			}
		}

		// Verify the pending approval was NOT consumed by the refused plain-HTTP POST
		// and succeeds over trusted-proxy HTTPS along with authorize, token, revoke, register.
		getConsentResp, getConsentBody := doRawHTTP(t, noRedirectClient, http.MethodGet, plainSrv.URL+consentPath, nil, adminCookie, proxyHTTPSHeaders)
		assertAccountStatus(t, getConsentResp, getConsentBody, http.StatusOK, "")

		postConsentResp, postConsentBody := doRawHTTP(t, noRedirectClient, http.MethodPost, plainSrv.URL+consentPath, map[string]any{"decision": "allow"}, adminCookie, proxyHTTPSHeaders)
		assertAccountStatus(t, postConsentResp, postConsentBody, http.StatusOK, "")

		authzResp, authzBody := doRawFormHTTP(t, noRedirectClient, http.MethodGet, plainSrv.URL+auth.OAuthAuthorizePath+"?"+oauthAuthorization("workspace:read").Encode(), nil, adminCookie, proxyHTTPSHeaders)
		if authzResp.StatusCode != http.StatusFound || !strings.HasPrefix(authzResp.Header.Get("Location"), "/oauth/consent?") {
			t.Fatalf("trusted-proxy HTTPS authorize = %d Location=%q body=%s", authzResp.StatusCode, authzResp.Header.Get("Location"), authzBody)
		}

		refreshResp, refreshBody := doRawFormHTTP(t, noRedirectClient, http.MethodPost, plainSrv.URL+auth.OAuthTokenPath, url.Values{
			"grant_type":    {"refresh_token"},
			"client_id":     {"outpost-desktop"},
			"refresh_token": {tokens.Refresh},
		}, nil, proxyHTTPSHeaders)
		if refreshResp.StatusCode != http.StatusOK {
			t.Fatalf("trusted-proxy HTTPS token refresh = %d; body=%s", refreshResp.StatusCode, refreshBody)
		}
		var refreshed oauthTestTokens
		if err := json.Unmarshal(refreshBody, &refreshed); err != nil || refreshed.Refresh == "" {
			t.Fatalf("decode refreshed tokens: err=%v body=%s", err, refreshBody)
		}

		revokeResp, revokeBody := doRawFormHTTP(t, noRedirectClient, http.MethodPost, plainSrv.URL+auth.OAuthRevokePath, url.Values{
			"client_id": {"outpost-desktop"},
			"token":     {refreshed.Refresh},
		}, nil, proxyHTTPSHeaders)
		if revokeResp.StatusCode != http.StatusOK {
			t.Fatalf("trusted-proxy HTTPS revoke = %d; body=%s", revokeResp.StatusCode, revokeBody)
		}

		dcrResp, dcrBody := doRawHTTP(t, noRedirectClient, http.MethodPost, plainSrv.URL+auth.OAuthRegisterPath, map[string]any{
			"client_name":   "Trusted HTTPS Client",
			"redirect_uris": []string{"http://127.0.0.1:41234/cb"},
		}, nil, proxyHTTPSHeaders)
		if dcrResp.StatusCode != http.StatusCreated {
			t.Fatalf("trusted-proxy HTTPS DCR register = %d; body=%s", dcrResp.StatusCode, dcrBody)
		}
	})

	// 2. Disabled-MCP 404 precedence on /api/v1/oauth/register (ADR-0002).
	t.Run("disabled_mcp_404_precedence_on_register", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name string
			env  map[string]string
		}{
			{
				name: "enforce_https_mcp_disabled",
				env: map[string]string{
					"OUTPOST_PUBLIC_URL":        "https://outpost.example.test",
					"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
					"OUTPOST_MCP_ENABLED":       "false",
				},
			},
			{
				name: "enforce_https_mcp_enabled_dcr_off",
				env: map[string]string{
					"OUTPOST_PUBLIC_URL":        "https://outpost.example.test",
					"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
					"OUTPOST_MCP_ENABLED":       "true",
				},
			},
			{
				name: "enforce_limited_http_mcp_disabled",
				env: map[string]string{
					"OUTPOST_PUBLIC_URL":        "http://outpost.lan:8080",
					"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
					"OUTPOST_MCP_ENABLED":       "false",
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(tc.env))
				resp, body := doRawHTTP(t, ti.Client, http.MethodPost, ti.URL+auth.OAuthRegisterPath, map[string]any{
					"client_name":   "Probe",
					"redirect_uris": []string{"http://127.0.0.1:41234/cb"},
				}, nil, nil)
				assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
			})
		}
	})

	// 3. Limited non-loopback http:// state refuses even over direct TLS.
	t.Run("limited_state_refuses_even_over_tls", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":        "http://outpost.lan:8080",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		}))
		client := ti.Server.Client()
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

		resp, body := doRawFormHTTP(t, client, http.MethodGet, ti.URL+auth.OAuthAuthorizePath+"?"+oauthAuthorization("workspace:read").Encode(), nil, nil, nil)
		assertOAuthHTTPSRequired(t, resp, body)

		resp, body = doRawFormHTTP(t, client, http.MethodPost, ti.URL+auth.OAuthTokenPath, url.Values{
			"grant_type": {"refresh_token"}, "client_id": {"outpost-desktop"}, "refresh_token": {"dummy"},
		}, nil, nil)
		assertOAuthHTTPSRequired(t, resp, body)

		resp, body = doRawFormHTTP(t, client, http.MethodPost, ti.URL+auth.OAuthRevokePath, url.Values{
			"client_id": {"outpost-desktop"}, "token": {"dummy"},
		}, nil, nil)
		assertOAuthHTTPSRequired(t, resp, body)

		for _, method := range []string{http.MethodGet, http.MethodPatch, http.MethodPost} {
			var payload any
			if method == http.MethodPatch {
				payload = map[string]any{"display_name": "Draft"}
			} else if method == http.MethodPost {
				payload = map[string]any{"decision": "allow"}
			}
			resp, body = doRawHTTP(t, client, method, ti.URL+auth.OAuthConsentPath+"/approval_dummy", payload, nil, nil)
			assertHTTPSRequiredProblem(t, resp, body)
		}
	})

	// 4. Same-machine plain-HTTP loopback allowed under Enforce.
	t.Run("same_machine_loopback_allowed_under_enforce", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			"OUTPOST_MCP_ENABLED":       "true",
		}))
		_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
		enableDCR(t, ti, adminCookie)

		approvalQuery := oauthApproval(t, ti, adminCookie, auth.OAuthAuthorizePath+"?"+oauthAuthorization("workspace:read offline_access").Encode())
		consentPath := auth.OAuthConsentPath + "/" + approvalQuery.Get("approval")
		resp, body := doJSONReq(t, ti, http.MethodGet, consentPath, nil, adminCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")

		resp, body = doJSONReq(t, ti, http.MethodPost, consentPath, map[string]any{"decision": "allow"}, adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		var decision auth.OAuthConsentDecisionResult
		if err := json.Unmarshal(body, &decision); err != nil {
			t.Fatalf("decode consent decision: %v", err)
		}
		dest, err := url.Parse(decision.RedirectTo)
		if err != nil {
			t.Fatalf("parse redirect: %v", err)
		}
		status, tokens := oauthPost(t, ti, "token", url.Values{
			"grant_type":    {"authorization_code"},
			"client_id":     {"outpost-desktop"},
			"redirect_uri":  {oauthRedirect},
			"code":          {dest.Query().Get("code")},
			"code_verifier": {oauthVerifier},
		})
		if status != http.StatusOK || tokens.Refresh == "" {
			t.Fatalf("loopback token exchange failed: status=%d tokens=%+v", status, tokens)
		}
		revokeResp, revokeBody := doRawFormHTTP(t, ti.Client, http.MethodPost, ti.URL+auth.OAuthRevokePath, url.Values{
			"client_id": {"outpost-desktop"},
			"token":     {tokens.Refresh},
		}, nil, nil)
		if revokeResp.StatusCode != http.StatusOK {
			t.Fatalf("loopback revoke = %d; body=%s", revokeResp.StatusCode, revokeBody)
		}
		dcrResp, dcrBody := doRawHTTP(t, ti.Client, http.MethodPost, ti.URL+auth.OAuthRegisterPath, map[string]any{
			"client_name":   "Loopback Client",
			"redirect_uris": []string{"http://127.0.0.1:41234/cb"},
		}, nil, nil)
		if dcrResp.StatusCode != http.StatusCreated {
			t.Fatalf("loopback DCR register = %d; body=%s", dcrResp.StatusCode, dcrBody)
		}
	})

	// 5. Warn mode allows plain HTTP OAuth flows on non-loopback http:// public URL.
	t.Run("warn_mode_allows_plain_http", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":  "http://outpost.lan:8080",
			"OUTPOST_MCP_ENABLED": "true",
		}))
		_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
		enableDCR(t, ti, adminCookie)

		form := oauthCode(t, ti, adminCookie, "workspace:read offline_access")
		status, tokens := oauthPost(t, ti, "token", form)
		if status != http.StatusOK || tokens.Refresh == "" {
			t.Fatalf("warn-mode token exchange failed: status=%d tokens=%+v", status, tokens)
		}
		revokeResp, revokeBody := doRawFormHTTP(t, ti.Client, http.MethodPost, ti.URL+auth.OAuthRevokePath, url.Values{
			"client_id": {"outpost-desktop"},
			"token":     {tokens.Refresh},
		}, nil, nil)
		if revokeResp.StatusCode != http.StatusOK {
			t.Fatalf("warn-mode revoke = %d; body=%s", revokeResp.StatusCode, revokeBody)
		}
		dcrResp, dcrBody := doRawHTTP(t, ti.Client, http.MethodPost, ti.URL+auth.OAuthRegisterPath, map[string]any{
			"client_name":   "Warn Client",
			"redirect_uris": []string{"http://127.0.0.1:41234/cb"},
		}, nil, nil)
		if dcrResp.StatusCode != http.StatusCreated {
			t.Fatalf("warn-mode DCR register = %d; body=%s", dcrResp.StatusCode, dcrBody)
		}
	})
}

func TestHTTPSSurfacesShareLinks(t *testing.T) {
	t.Parallel()

	const (
		secretFileName   = "TopSecret-Board-Memo-2027.txt"
		secretFileBody   = "confidential-board-memo-payload-991"
		secretFolderName = "Executive-Vault-Folder"
		secretNoteName   = "Budget-2027.md"
		sharePassword    = "protected-share-secret-pass"
		bogusToken       = "bogus-nonexistent-share-token-000"
	)

	seedShares := func(t *testing.T, ti *testutil.TestInstance, workspaceID string, cookie *http.Cookie) (fileToken, protectedToken, folderToken string, unlockCookie *http.Cookie) {
		t.Helper()
		headers := sameOriginHeaders(ti)
		file, err := ti.Instance.Drive().CreateFile(t.Context(), workspaceID, "", secretFileName, strings.NewReader(secretFileBody))
		if err != nil {
			t.Fatalf("create file: %v", err)
		}
		res, raw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/folders", map[string]string{
			"parent_id": "",
			"name":      secretFolderName,
		}, cookie, headers)
		assertAccountStatus(t, res, raw, http.StatusCreated, "")
		folder := decodeIsolation[drive.Item](t, raw)
		if _, err := ti.Instance.Drive().CreateFile(t.Context(), workspaceID, folder.ID, secretNoteName, strings.NewReader("# Budget\n")); err != nil {
			t.Fatalf("create folder note: %v", err)
		}

		res, raw = doJSONReq(t, ti, http.MethodPost, sharesAPIPath, map[string]any{
			"item_id": file.ID,
			"label":   "Passwordless Board Copy",
		}, cookie, headers)
		assertAccountStatus(t, res, raw, http.StatusCreated, "")
		fileToken = extractShareToken(t, decodeIsolation[shares.ShareLink](t, raw).URL)

		res, raw = doJSONReq(t, ti, http.MethodPost, sharesAPIPath, map[string]any{
			"item_id":  file.ID,
			"label":    "Protected Board Copy",
			"password": sharePassword,
		}, cookie, headers)
		assertAccountStatus(t, res, raw, http.StatusCreated, "")
		protectedToken = extractShareToken(t, decodeIsolation[shares.ShareLink](t, raw).URL)

		res, raw = doJSONReq(t, ti, http.MethodPost, sharesAPIPath, map[string]any{
			"item_id": folder.ID,
			"label":   "Vault Folder Link",
		}, cookie, headers)
		assertAccountStatus(t, res, raw, http.StatusCreated, "")
		folderToken = extractShareToken(t, decodeIsolation[shares.ShareLink](t, raw).URL)

		res, raw = doJSONReq(t, ti, http.MethodPost, "/api/v1/public/shares/"+protectedToken+"/unlock", map[string]string{
			"password": sharePassword,
		}, nil, headers)
		assertAccountStatus(t, res, raw, http.StatusNoContent, "")
		if len(res.Cookies()) == 0 {
			t.Fatalf("expected unlock cookie on HTTPS unlock")
		}
		unlockCookie = res.Cookies()[0]
		return fileToken, protectedToken, folderToken, unlockCookie
	}

	// 1. Enforce mode with https:// public URL and trusted proxy.
	t.Run("enforce_refuses_pages_and_public_api_without_metadata_leak", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":        "https://outpost.example.test",
			"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		}))
		adminProfile, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
		fileToken, protectedToken, folderToken, unlockCookie := seedShares(t, ti, adminProfile.WorkspaceID, adminCookie)

		plainSrv := httptest.NewServer(ti.Instance.Handler())
		t.Cleanup(plainSrv.Close)
		plainClient := &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}

		proxyHTTPHeaders := map[string]string{
			"X-Forwarded-Proto": "http",
			"X-Forwarded-For":   "203.0.113.10",
		}
		proxyHTTPSHeaders := map[string]string{
			"X-Forwarded-Proto": "https",
			"X-Forwarded-For":   "203.0.113.10",
			"Origin":            "https://outpost.example.test",
		}

		// GET /s/{token} for valid passwordless, valid password-protected, valid folder,
		// and bogus token must all return byte-for-byte identical 403 safe refusal shells
		// with zero share/title/filename/unfurl metadata.
		var baselineShell []byte
		for _, tc := range []struct {
			name  string
			token string
		}{
			{"passwordless_file", fileToken},
			{"password_protected_file", protectedToken},
			{"passwordless_folder", folderToken},
			{"bogus_token", bogusToken},
		} {
			t.Run("page/"+tc.name, func(t *testing.T) {
				resp, body := doRawHTTP(t, plainClient, http.MethodGet, plainSrv.URL+"/s/"+tc.token, nil, nil, proxyHTTPHeaders)
				assertShareRefusalShell(t, resp, body,
					secretFileName,
					secretFileBody,
					secretFolderName,
					secretNoteName,
					adminProfile.WorkspaceID,
					"Passwordless Board Copy",
					"Protected Board Copy",
				)
				if baselineShell == nil {
					baselineShell = body
				} else if !bytes.Equal(baselineShell, body) {
					t.Fatalf("refusal shell differed for %s (oracle leak):\nwant: %s\ngot:  %s", tc.name, baselineShell, body)
				}

				headResp, headBody := doRawHTTP(t, plainClient, http.MethodHead, plainSrv.URL+"/s/"+tc.token, nil, nil, proxyHTTPHeaders)
				if headResp.StatusCode != http.StatusForbidden || len(headBody) != 0 {
					t.Fatalf("HEAD /s/%s = (%d, len=%d), want (403, 0)", tc.token, headResp.StatusCode, len(headBody))
				}
				assertPublicSharePrivacyHeaders(t, headResp)
			})
		}

		// All /api/v1/public/shares/{token}/... routes refuse with RFC 9457 https_required
		// for both passwordless and password-protected shares (even with valid unlock cookie).
		apiCases := []struct {
			name    string
			method  string
			path    string
			body    any
			cookie  *http.Cookie
			headers map[string]string
			isHead  bool
		}{
			{"GET passwordless share", http.MethodGet, "/api/v1/public/shares/" + fileToken, nil, nil, proxyHTTPHeaders, false},
			{"GET protected share (no cookie)", http.MethodGet, "/api/v1/public/shares/" + protectedToken, nil, nil, proxyHTTPHeaders, false},
			{"GET protected share (valid unlock cookie)", http.MethodGet, "/api/v1/public/shares/" + protectedToken, nil, unlockCookie, proxyHTTPHeaders, false},
			{"POST unlock (missing Origin)", http.MethodPost, "/api/v1/public/shares/" + protectedToken + "/unlock", map[string]string{"password": sharePassword}, nil, proxyHTTPHeaders, false},
			{"POST unlock (same-origin)", http.MethodPost, "/api/v1/public/shares/" + protectedToken + "/unlock", map[string]string{"password": sharePassword}, nil, map[string]string{
				"X-Forwarded-Proto": "http",
				"X-Forwarded-For":   "203.0.113.10",
				"Origin":            "https://outpost.example.test",
				"Sec-Fetch-Site":    "same-origin",
			}, false},
			{"GET passwordless download", http.MethodGet, "/api/v1/public/shares/" + fileToken + "/download", nil, nil, proxyHTTPHeaders, false},
			{"HEAD passwordless download", http.MethodHead, "/api/v1/public/shares/" + fileToken + "/download", nil, nil, proxyHTTPHeaders, true},
			{"GET protected download (valid unlock cookie)", http.MethodGet, "/api/v1/public/shares/" + protectedToken + "/download", nil, unlockCookie, proxyHTTPHeaders, false},
			{"GET metadata", http.MethodGet, "/api/v1/public/shares/" + fileToken + "/metadata", nil, nil, proxyHTTPHeaders, false},
			{"GET content", http.MethodGet, "/api/v1/public/shares/" + fileToken + "/content", nil, nil, proxyHTTPHeaders, false},
			{"HEAD content", http.MethodHead, "/api/v1/public/shares/" + fileToken + "/content", nil, nil, proxyHTTPHeaders, true},
			{"GET thumbnail", http.MethodGet, "/api/v1/public/shares/" + fileToken + "/thumbnail", nil, nil, proxyHTTPHeaders, false},
			{"GET preview", http.MethodGet, "/api/v1/public/shares/" + fileToken + "/preview", nil, nil, proxyHTTPHeaders, false},
			{"GET folder entries", http.MethodGet, "/api/v1/public/shares/" + folderToken + "/entries", nil, nil, proxyHTTPHeaders, false},
			{"GET folder reference", http.MethodGet, "/api/v1/public/shares/" + folderToken + "/reference?note=" + secretNoteName + "&name=Budget-2027", nil, nil, proxyHTTPHeaders, false},
			{"GET folder archive", http.MethodGet, "/api/v1/public/shares/" + folderToken + "/archive", nil, nil, proxyHTTPHeaders, false},
		}
		for _, tc := range apiCases {
			t.Run("api/"+tc.name, func(t *testing.T) {
				resp, body := doRawHTTP(t, plainClient, tc.method, plainSrv.URL+tc.path, tc.body, tc.cookie, tc.headers)
				if tc.isHead {
					assertHTTPSRequiredHead(t, resp, body)
					return
				}
				assertHTTPSRequiredProblem(t, resp, body)
			})
		}

		// Trusted-proxy HTTPS serves both passwordless and password-protected shares normally.
		pageResp, pageBody := doRawHTTP(t, plainClient, http.MethodGet, plainSrv.URL+"/s/"+fileToken, nil, nil, proxyHTTPSHeaders)
		if pageResp.StatusCode != http.StatusOK || !strings.Contains(string(pageBody), secretFileName) {
			t.Fatalf("trusted-proxy HTTPS /s/%s = %d; body=%s", fileToken, pageResp.StatusCode, pageBody)
		}
		dlResp, dlBody := doRawHTTP(t, plainClient, http.MethodGet, plainSrv.URL+"/api/v1/public/shares/"+protectedToken+"/download", nil, unlockCookie, proxyHTTPSHeaders)
		if dlResp.StatusCode != http.StatusOK || string(dlBody) != secretFileBody {
			t.Fatalf("trusted-proxy HTTPS protected download = (%d, %q), want (200, %q)", dlResp.StatusCode, dlBody, secretFileBody)
		}
	})

	// 2. Limited non-loopback http:// state refuses Share Links even over direct TLS.
	t.Run("limited_state_refuses_even_over_tls", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":        "http://outpost.lan:8080",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		}))
		client := ti.Server.Client()
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

		pageResp, pageBody := doRawHTTP(t, client, http.MethodGet, ti.URL+"/s/"+bogusToken, nil, nil, nil)
		assertShareRefusalShell(t, pageResp, pageBody)

		for _, tc := range []struct {
			method string
			path   string
			body   any
		}{
			{http.MethodGet, "/api/v1/public/shares/" + bogusToken, nil},
			{http.MethodPost, "/api/v1/public/shares/" + bogusToken + "/unlock", map[string]string{"password": "pw"}},
			{http.MethodGet, "/api/v1/public/shares/" + bogusToken + "/download", nil},
			{http.MethodGet, "/api/v1/public/shares/" + bogusToken + "/entries", nil},
			{http.MethodGet, "/api/v1/public/shares/" + bogusToken + "/archive", nil},
		} {
			resp, body := doRawHTTP(t, client, tc.method, ti.URL+tc.path, tc.body, nil, nil)
			assertHTTPSRequiredProblem(t, resp, body)
		}
	})

	// 3. Same-machine plain-HTTP loopback allowed under Enforce.
	t.Run("same_machine_loopback_allowed_under_enforce", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		}))
		adminProfile, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
		fileToken, protectedToken, _, unlockCookie := seedShares(t, ti, adminProfile.WorkspaceID, adminCookie)

		pageResp, pageBody := doRawHTTP(t, ti.Client, http.MethodGet, ti.URL+"/s/"+fileToken, nil, nil, nil)
		if pageResp.StatusCode != http.StatusOK || !strings.Contains(string(pageBody), secretFileName) {
			t.Fatalf("loopback /s/%s = %d; body=%s", fileToken, pageResp.StatusCode, pageBody)
		}
		dlResp, dlBody := doRawHTTP(t, ti.Client, http.MethodGet, ti.URL+"/api/v1/public/shares/"+protectedToken+"/download", nil, unlockCookie, nil)
		if dlResp.StatusCode != http.StatusOK || string(dlBody) != secretFileBody {
			t.Fatalf("loopback protected download = (%d, %q), want (200, %q)", dlResp.StatusCode, dlBody, secretFileBody)
		}
	})

	// 4. Warn mode preserves plain-HTTP Share Links.
	t.Run("warn_mode_allows_plain_http", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL": "http://outpost.lan:8080",
		}))
		adminProfile, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
		fileToken, protectedToken, _, unlockCookie := seedShares(t, ti, adminProfile.WorkspaceID, adminCookie)

		pageResp, pageBody := doRawHTTP(t, ti.Client, http.MethodGet, ti.URL+"/s/"+fileToken, nil, nil, nil)
		if pageResp.StatusCode != http.StatusOK || !strings.Contains(string(pageBody), secretFileName) {
			t.Fatalf("warn /s/%s = %d; body=%s", fileToken, pageResp.StatusCode, pageBody)
		}
		dlResp, dlBody := doRawHTTP(t, ti.Client, http.MethodGet, ti.URL+"/api/v1/public/shares/"+protectedToken+"/download", nil, unlockCookie, nil)
		if dlResp.StatusCode != http.StatusOK || string(dlBody) != secretFileBody {
			t.Fatalf("warn protected download = (%d, %q), want (200, %q)", dlResp.StatusCode, dlBody, secretFileBody)
		}
	})
}

func TestHTTPSSurfacesDAV(t *testing.T) {
	t.Parallel()

	const propfindRoot = `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:current-user-principal/></D:prop></D:propfind>`

	doDAVRaw := func(t *testing.T, client *http.Client, method, targetURL, body, username, password, bearerToken string, headers map[string]string) (*http.Response, []byte) {
		t.Helper()
		var bodyReader io.Reader
		if body != "" {
			bodyReader = strings.NewReader(body)
		}
		req, err := http.NewRequestWithContext(t.Context(), method, targetURL, bodyReader)
		if err != nil {
			t.Fatalf("new dav request %s %s: %v", method, targetURL, err)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/xml")
			req.Header.Set("Depth", "0")
		}
		if username != "" {
			req.SetBasicAuth(username, password)
		}
		if bearerToken != "" {
			req.Header.Set("Authorization", "Bearer "+bearerToken)
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("dav %s %s: %v", method, targetURL, err)
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatalf("read dav %s %s: %v", method, targetURL, err)
		}
		return resp, raw
	}

	seedDAVCredentials := func(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) (username, appPassword, bearerToken, principalPath string) {
		t.Helper()
		setup := readDAVSetup(t, ti, cookie)
		u, err := url.Parse(setup.ServerURL)
		if err != nil {
			t.Fatalf("parse dav server_url %q: %v", setup.ServerURL, err)
		}
		resp, body := doJSONReq(t, ti, http.MethodPost, appPasswordPath, map[string]string{
			"label":  "HTTPS Surface DAV Test",
			"access": "read_write",
		}, cookie, sameOriginHeaders(ti))
		assertAccountStatus(t, resp, body, http.StatusCreated, "")
		cred := decodeIsolation[auth.CreatedAppPassword](t, body)

		codeForm := oauthCode(t, ti, cookie, "dav")
		status, tokens := oauthPost(t, ti, "token", codeForm)
		if status != http.StatusOK || tokens.Access == "" {
			t.Fatalf("mint dav bearer token failed: status=%d tokens=%+v", status, tokens)
		}
		return setup.Username, cred.Password, tokens.Access, u.Path
	}

	// 1. Enforce mode with https:// public URL and trusted proxy.
	t.Run("enforce_refuses_plain_http_allows_https", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":        "https://outpost.example.test",
			"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		}))
		_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
		username, appPassword, bearerToken, principalPath := seedDAVCredentials(t, ti, adminCookie)

		plainSrv := httptest.NewServer(ti.Instance.Handler())
		t.Cleanup(plainSrv.Close)
		noRedirectClient := &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}

		proxyHTTPHeaders := map[string]string{
			"X-Forwarded-Proto": "http",
			"X-Forwarded-For":   "203.0.113.10",
		}
		proxyHTTPSHeaders := map[string]string{
			"X-Forwarded-Proto": "https",
			"X-Forwarded-For":   "203.0.113.10",
		}

		// Plain HTTP refused for unauthenticated, Basic App Password, and Bearer on /dav/ and principal paths.
		for _, tc := range []struct {
			name   string
			method string
			path   string
			body   string
			user   string
			pass   string
			bearer string
		}{
			{"unauthenticated PROPFIND /dav/", "PROPFIND", dav.RootPath, propfindRoot, "", "", ""},
			{"unauthenticated OPTIONS /dav/", http.MethodOptions, dav.RootPath, "", "", "", ""},
			{"Basic App Password PROPFIND /dav/", "PROPFIND", dav.RootPath, propfindRoot, username, appPassword, ""},
			{"Basic App Password PROPFIND principal", "PROPFIND", principalPath, propfindRoot, username, appPassword, ""},
			{"Bearer PROPFIND /dav/", "PROPFIND", dav.RootPath, propfindRoot, "", "", bearerToken},
			{"Bearer PROPFIND principal", "PROPFIND", principalPath, propfindRoot, "", "", bearerToken},
		} {
			t.Run("refused/"+tc.name, func(t *testing.T) {
				resp, body := doDAVRaw(t, noRedirectClient, tc.method, plainSrv.URL+tc.path, tc.body, tc.user, tc.pass, tc.bearer, proxyHTTPHeaders)
				assertDAVHTTPSRefused(t, resp, body)
			})
		}

		// Verified HTTPS via trusted proxy succeeds for both Basic and Bearer.
		resp, body := doDAVRaw(t, noRedirectClient, "PROPFIND", plainSrv.URL+dav.RootPath, propfindRoot, username, appPassword, "", proxyHTTPSHeaders)
		if resp.StatusCode != http.StatusMultiStatus {
			t.Fatalf("trusted-proxy HTTPS Basic PROPFIND = %d; body=%s", resp.StatusCode, body)
		}
		resp, body = doDAVRaw(t, noRedirectClient, "PROPFIND", plainSrv.URL+dav.RootPath, propfindRoot, "", "", bearerToken, proxyHTTPSHeaders)
		if resp.StatusCode != http.StatusMultiStatus {
			t.Fatalf("trusted-proxy HTTPS Bearer PROPFIND = %d; body=%s", resp.StatusCode, body)
		}

		// Direct TLS also succeeds for both Basic and Bearer.
		tlsClient := ti.Server.Client()
		tlsClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
		resp, body = doDAVRaw(t, tlsClient, "PROPFIND", ti.URL+dav.RootPath, propfindRoot, username, appPassword, "", nil)
		if resp.StatusCode != http.StatusMultiStatus {
			t.Fatalf("direct TLS Basic PROPFIND = %d; body=%s", resp.StatusCode, body)
		}
		resp, body = doDAVRaw(t, tlsClient, "PROPFIND", ti.URL+dav.RootPath, propfindRoot, "", "", bearerToken, nil)
		if resp.StatusCode != http.StatusMultiStatus {
			t.Fatalf("direct TLS Bearer PROPFIND = %d; body=%s", resp.StatusCode, body)
		}
	})

	// 2. Untrusted proxy spoofing X-Forwarded-Proto: https is refused.
	t.Run("untrusted_proxy_refused", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":        "https://outpost.example.test",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		}))
		resp, body := doDAVRaw(t, ti.Client, "PROPFIND", ti.URL+dav.RootPath, propfindRoot, "admin", "badpass", "", map[string]string{
			"X-Forwarded-Proto": "https",
			"X-Forwarded-For":   "203.0.113.9",
		})
		assertDAVHTTPSRefused(t, resp, body)
	})

	// 3. Limited non-loopback http:// state refuses DAV even over direct TLS.
	t.Run("limited_state_refuses_even_over_tls", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":        "http://outpost.lan:8080",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		}))
		tlsClient := ti.Server.Client()
		tlsClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

		for _, tc := range []struct {
			name   string
			user   string
			pass   string
			bearer string
		}{
			{"unauthenticated", "", "", ""},
			{"basic", "admin", "some-pass", ""},
			{"bearer", "", "", "some-token"},
		} {
			resp, body := doDAVRaw(t, tlsClient, "PROPFIND", ti.URL+dav.RootPath, propfindRoot, tc.user, tc.pass, tc.bearer, nil)
			assertDAVHTTPSRefused(t, resp, body)
		}
	})

	// 4. Same-machine plain-HTTP loopback allowed under Enforce.
	t.Run("same_machine_loopback_allowed_under_enforce", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		}))
		_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
		username, appPassword, bearerToken, _ := seedDAVCredentials(t, ti, adminCookie)

		resp, body := doDAVRaw(t, ti.Client, "PROPFIND", ti.URL+dav.RootPath, propfindRoot, username, appPassword, "", nil)
		if resp.StatusCode != http.StatusMultiStatus {
			t.Fatalf("loopback Basic PROPFIND = %d; body=%s", resp.StatusCode, body)
		}
		resp, body = doDAVRaw(t, ti.Client, "PROPFIND", ti.URL+dav.RootPath, propfindRoot, "", "", bearerToken, nil)
		if resp.StatusCode != http.StatusMultiStatus {
			t.Fatalf("loopback Bearer PROPFIND = %d; body=%s", resp.StatusCode, body)
		}
	})

	// 5. Warn mode allows plain HTTP DAV for both Basic and Bearer.
	t.Run("warn_mode_allows_plain_http", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL": "http://outpost.lan:8080",
		}))
		_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
		username, appPassword, bearerToken, _ := seedDAVCredentials(t, ti, adminCookie)

		resp, body := doDAVRaw(t, ti.Client, "PROPFIND", ti.URL+dav.RootPath, propfindRoot, username, appPassword, "", nil)
		if resp.StatusCode != http.StatusMultiStatus {
			t.Fatalf("warn Basic PROPFIND = %d; body=%s", resp.StatusCode, body)
		}
		resp, body = doDAVRaw(t, ti.Client, "PROPFIND", ti.URL+dav.RootPath, propfindRoot, "", "", bearerToken, nil)
		if resp.StatusCode != http.StatusMultiStatus {
			t.Fatalf("warn Bearer PROPFIND = %d; body=%s", resp.StatusCode, body)
		}
	})
}

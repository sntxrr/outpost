package app_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func assertHostCookie(t *testing.T, resp *http.Response) *http.Cookie {
	t.Helper()
	if legacy := findCookie(resp, auth.SessionCookieName); legacy != nil {
		t.Fatalf("HTTPS auth response unexpectedly emitted legacy %s cookie: %+v", auth.SessionCookieName, legacy)
	}
	c := findCookie(resp, auth.HostSessionCookieName)
	if c == nil || c.Value == "" {
		t.Fatalf("expected non-empty %s cookie, got %v", auth.HostSessionCookieName, resp.Header.Values("Set-Cookie"))
	}
	if !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode || c.Path != "/" || c.Domain != "" {
		t.Fatalf("unexpected %s cookie attributes: %+v", auth.HostSessionCookieName, c)
	}
	for _, raw := range resp.Header.Values("Set-Cookie") {
		if strings.HasPrefix(raw, auth.HostSessionCookieName+"=") && strings.Contains(strings.ToLower(raw), "domain=") {
			t.Fatalf("%s Set-Cookie header must omit Domain attribute: %q", auth.HostSessionCookieName, raw)
		}
	}
	return c
}

func assertDualClearHTTPS(t *testing.T, resp *http.Response) {
	t.Helper()
	hostClear := findCookie(resp, auth.HostSessionCookieName)
	legacyClear := findCookie(resp, auth.SessionCookieName)
	for _, tc := range []struct {
		name string
		c    *http.Cookie
	}{
		{auth.HostSessionCookieName, hostClear},
		{auth.SessionCookieName, legacyClear},
	} {
		if tc.c == nil || tc.c.Value != "" || tc.c.MaxAge >= 0 || !tc.c.Secure || !tc.c.HttpOnly ||
			tc.c.SameSite != http.SameSiteLaxMode || tc.c.Path != "/" || tc.c.Domain != "" {
			t.Fatalf("expected cleared HTTPS %s cookie, got %+v (headers=%v)", tc.name, tc.c, resp.Header.Values("Set-Cookie"))
		}
	}
}

func TestHTTPSSessionCookieIssuanceFallbackReissueAndLogout(t *testing.T) {
	t.Parallel()

	idp := newOIDCProvider(t)
	ti := testutil.NewTestInstance(t,
		testutil.WithOIDCHTTPClient(idp.server.Client()),
		testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":             "https://outpost.example.test",
			"OUTPOST_AUTH_SESSION_IDLE_DAYS": "7",
			"OUTPOST_AUTH_SESSION_MAX_DAYS":  "10",
		}),
	)

	const password = "correct horse battery staple"

	// 1. Setup issues __Host-outpost_session with strict attributes.
	setupResp, setupBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
		"email":    "admin@example.test",
		"username": "admin",
		"password": password,
	}, nil, nil)
	assertAccountStatus(t, setupResp, setupBody, http.StatusCreated, "")
	adminCookie := assertHostCookie(t, setupResp)
	var setupOut struct {
		User struct {
			ID string `json:"id"`
		} `json:"user"`
	}
	if err := json.Unmarshal(setupBody, &setupOut); err != nil {
		t.Fatalf("decode setup: %v", err)
	}

	// 2. Password login issues __Host-outpost_session with strict attributes.
	alice := apiclient.CreateUser(t, ti, adminCookie, "alice@example.test", "alice", password)
	loginResp, loginBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"identifier": "admin@example.test",
		"password":   password,
	}, nil, nil)
	assertAccountStatus(t, loginResp, loginBody, http.StatusOK, "")
	loginCookie := assertHostCookie(t, loginResp)

	// 3. MFA login issues __Host-outpost_session with strict attributes.
	enrollResp, enrollBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/enroll", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, enrollResp, enrollBody, http.StatusOK, "")
	var enrollOut struct {
		Secret string `json:"secret"`
	}
	if err := json.Unmarshal(enrollBody, &enrollOut); err != nil {
		t.Fatalf("decode enroll: %v", err)
	}
	code0, err := auth.ComputeTOTPCode(enrollOut.Secret, ti.Clock.Now())
	if err != nil {
		t.Fatalf("ComputeTOTPCode: %v", err)
	}
	confirmResp, confirmBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/confirm", map[string]string{"code": code0}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, confirmResp, confirmBody, http.StatusOK, "")

	mfaStep1Resp, mfaStep1Body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"identifier": "admin@example.test",
		"password":   password,
	}, nil, nil)
	assertAccountStatus(t, mfaStep1Resp, mfaStep1Body, http.StatusOK, "")
	var mfaStep1 struct {
		MFAToken string `json:"mfa_token"`
	}
	if err := json.Unmarshal(mfaStep1Body, &mfaStep1); err != nil || mfaStep1.MFAToken == "" {
		t.Fatalf("unexpected mfa step 1: %s", string(mfaStep1Body))
	}
	ti.Clock.Advance(30 * time.Second)
	code1, err := auth.ComputeTOTPCode(enrollOut.Secret, ti.Clock.Now())
	if err != nil {
		t.Fatalf("ComputeTOTPCode(1): %v", err)
	}
	mfaStep2Resp, mfaStep2Body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login/totp", map[string]string{
		"mfa_token": mfaStep1.MFAToken,
		"code":      code1,
	}, nil, nil)
	assertAccountStatus(t, mfaStep2Resp, mfaStep2Body, http.StatusOK, "")
	_ = assertHostCookie(t, mfaStep2Resp)

	// 4. OIDC callback issues __Host-outpost_session while OIDC state cookies keep
	// /api/v1/auth/oidc/callback without __Host-.
	patch := map[string]any{
		"login_mode":    "hybrid",
		"issuer":        idp.server.URL,
		"client_id":     "outpost",
		"client_secret": oidcClientSecret,
		"display_name":  "Test IdP",
	}
	resp, body := doJSONReq(t, ti, http.MethodPatch, oidcSettings, patch, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	markOIDCTested(t, ti)

	claims := map[string]any{"sub": "https-admin-sub", "email": "admin@example.test", "email_verified": true}
	linkFlow := idp.start(t, ti, oidcLink+"/link", adminCookie)
	if len(linkFlow.cookies) == 0 {
		t.Fatal("expected OIDC state cookie on startOIDCLink")
	}
	for _, sc := range linkFlow.cookies {
		if strings.HasPrefix(sc.Name, "__Host-") {
			t.Fatalf("OIDC state cookie must not use __Host- prefix: %+v", sc)
		}
		if !strings.HasPrefix(sc.Name, auth.OIDCStateCookiePrefix) || sc.Path != auth.OIDCCallbackPath || !sc.Secure {
			t.Fatalf("unexpected OIDC state cookie: %+v", sc)
		}
	}
	resp, body = idp.finish(t, ti, linkFlow, adminCookie, claims)
	assertAccountStatus(t, resp, body, http.StatusFound, "")

	ssoFlow := idp.start(t, ti, oidcStart, nil)
	for _, sc := range ssoFlow.cookies {
		if strings.HasPrefix(sc.Name, "__Host-") || sc.Path != auth.OIDCCallbackPath {
			t.Fatalf("unexpected OIDC login state cookie: %+v", sc)
		}
	}
	oidcResp, oidcBody := idp.finish(t, ti, ssoFlow, nil, claims)
	assertAccountStatus(t, oidcResp, oidcBody, http.StatusFound, "")
	_ = assertHostCookie(t, oidcResp)

	// 5. Legacy outpost_session fallback + transparent reissue preserving remaining
	// expiry + legacy clear in the same response.
	// Advance 8 days on a 7-day idle / 10-day max session (touching first at day 4 so it stays alive).
	ti.Clock.Advance(4 * 24 * time.Hour)
	touchResp, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, loginCookie, nil)
	if touchResp.StatusCode != http.StatusOK || len(touchResp.Cookies()) != 0 {
		t.Fatalf("normal __Host- request returned status=%d cookies=%v", touchResp.StatusCode, touchResp.Cookies())
	}
	ti.Clock.Advance(4 * 24 * time.Hour) // Now at day 8 of 10 -> remaining expiry capped at ~2 days (<= absolute max).

	legacyCookie := &http.Cookie{Name: auth.SessionCookieName, Value: loginCookie.Value}
	reissueResp, reissueBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, legacyCookie, nil)
	assertAccountStatus(t, reissueResp, reissueBody, http.StatusOK, "")

	reissuedHost := findCookie(reissueResp, auth.HostSessionCookieName)
	clearedLegacy := findCookie(reissueResp, auth.SessionCookieName)
	if reissuedHost == nil || reissuedHost.Value != loginCookie.Value {
		t.Fatalf("expected reissued %s with exact token, got %+v", auth.HostSessionCookieName, reissuedHost)
	}
	if !reissuedHost.Secure || !reissuedHost.HttpOnly || reissuedHost.SameSite != http.SameSiteLaxMode ||
		reissuedHost.Path != "/" || reissuedHost.Domain != "" {
		t.Fatalf("unexpected reissued __Host- cookie attributes: %+v", reissuedHost)
	}
	// Remaining lifetime matches original loginCookie.Expires (~2 days left of 10-day absolute max).
	if !reissuedHost.Expires.Equal(loginCookie.Expires) {
		t.Fatalf("reissued Expires = %v, want original session Expires %v", reissuedHost.Expires, loginCookie.Expires)
	}
	if reissuedHost.MaxAge < int((36*time.Hour).Seconds()) || reissuedHost.MaxAge > int((50*time.Hour).Seconds()) {
		t.Fatalf("reissued MaxAge = %d seconds, expected ~48h remaining expiry", reissuedHost.MaxAge)
	}
	if clearedLegacy == nil || clearedLegacy.Value != "" || clearedLegacy.MaxAge >= 0 || !clearedLegacy.Secure || clearedLegacy.Path != "/" {
		t.Fatalf("expected cleared legacy %s cookie alongside reissue, got %+v", auth.SessionCookieName, clearedLegacy)
	}

	// Subsequent request using the reissued __Host- cookie succeeds without emitting Set-Cookie.
	afterReissueResp, afterReissueBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, reissuedHost, nil)
	assertAccountStatus(t, afterReissueResp, afterReissueBody, http.StatusOK, "")
	if len(afterReissueResp.Cookies()) != 0 {
		t.Fatalf("unexpected Set-Cookie after upgrade to __Host-: %v", afterReissueResp.Header.Values("Set-Cookie"))
	}

	// Raw chi RequireAuthMiddleware route (/api/v1/events) also reissues legacy cookies.
	sseCtx, sseCancel := context.WithCancel(t.Context())
	defer sseCancel()
	sseReq, err := http.NewRequestWithContext(sseCtx, http.MethodGet, ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatalf("NewRequest /api/v1/events: %v", err)
	}
	sseReq.AddCookie(legacyCookie)
	sseResp, err := ti.Client.Do(sseReq)
	if err != nil {
		t.Fatalf("GET /api/v1/events: %v", err)
	}
	sseCancel()
	_ = sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/events with legacy cookie = %d, want 200", sseResp.StatusCode)
	}
	if got := findCookie(sseResp, auth.HostSessionCookieName); got == nil || got.Value != loginCookie.Value {
		t.Fatalf("expected SSE middleware to reissue %s, got %+v", auth.HostSessionCookieName, got)
	}
	if got := findCookie(sseResp, auth.SessionCookieName); got == nil || got.MaxAge >= 0 {
		t.Fatalf("expected SSE middleware to clear legacy %s, got %+v", auth.SessionCookieName, got)
	}

	// 6. Precedence on HTTPS: __Host-outpost_session wins over legacy outpost_session,
	// and an invalid __Host- cookie fails closed instead of falling back to legacy.
	aliceCookie := apiclient.Login(t, ti, "alice", password)
	if aliceCookie.Name != auth.HostSessionCookieName {
		t.Fatalf("apiclient.Login on HTTPS returned %q, want %q", aliceCookie.Name, auth.HostSessionCookieName)
	}

	bothReq, err := http.NewRequest(http.MethodGet, ti.URL+"/api/v1/me", nil)
	if err != nil {
		t.Fatal(err)
	}
	bothReq.AddCookie(aliceCookie)
	bothReq.AddCookie(legacyCookie) // admin's valid legacy cookie
	bothResp, err := ti.Client.Do(bothReq)
	if err != nil {
		t.Fatal(err)
	}
	var bothProfile struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(bothResp.Body).Decode(&bothProfile); err != nil {
		t.Fatal(err)
	}
	_ = bothResp.Body.Close()
	if bothResp.StatusCode != http.StatusOK || bothProfile.ID != alice.ID {
		t.Fatalf("both cookies returned status=%d id=%q, want 200 alice(%q)", bothResp.StatusCode, bothProfile.ID, alice.ID)
	}
	if len(bothResp.Cookies()) != 0 {
		t.Fatalf("unexpected Set-Cookie when valid __Host- cookie won precedence: %v", bothResp.Header.Values("Set-Cookie"))
	}

	badHostReq, err := http.NewRequest(http.MethodGet, ti.URL+"/api/v1/me", nil)
	if err != nil {
		t.Fatal(err)
	}
	badHostReq.AddCookie(&http.Cookie{Name: auth.HostSessionCookieName, Value: "revoked-or-invalid-token"})
	badHostReq.AddCookie(legacyCookie)
	badHostResp, err := ti.Client.Do(badHostReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = badHostResp.Body.Close()
	if badHostResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("invalid __Host- + valid legacy returned %d, want 401 fail-closed", badHostResp.StatusCode)
	}

	// Duplicate legacy outpost_session cookies on HTTPS (e.g. a sibling-subdomain
	// planted cookie shadowing the victim's cookie) fail closed with 401 and emit
	// no Set-Cookie, preventing promotion into __Host-outpost_session.
	dupLegacyReq, err := http.NewRequest(http.MethodGet, ti.URL+"/api/v1/me", nil)
	if err != nil {
		t.Fatal(err)
	}
	dupLegacyReq.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: aliceCookie.Value})
	dupLegacyReq.AddCookie(legacyCookie)
	dupLegacyResp, err := ti.Client.Do(dupLegacyReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = dupLegacyResp.Body.Close()
	if dupLegacyResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("duplicate legacy cookies on HTTPS returned %d, want 401 fail-closed", dupLegacyResp.StatusCode)
	}
	if len(dupLegacyResp.Cookies()) != 0 {
		t.Fatalf("duplicate legacy cookies unexpectedly emitted Set-Cookie: %v", dupLegacyResp.Header.Values("Set-Cookie"))
	}

	// 7. Logout clears BOTH __Host-outpost_session and outpost_session on HTTPS
	// (both when authenticated via __Host- and when authenticated via legacy cookie).
	outHostResp, outHostBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, aliceCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, outHostResp, outHostBody, http.StatusNoContent, "")
	assertDualClearHTTPS(t, outHostResp)

	outLegacyResp, outLegacyBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, legacyCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, outLegacyResp, outLegacyBody, http.StatusNoContent, "")
	assertDualClearHTTPS(t, outLegacyResp)
	for _, c := range outLegacyResp.Cookies() {
		if c.Value != "" {
			t.Fatalf("logout with legacy cookie must not reissue a non-empty cookie: %+v", c)
		}
	}
}

func TestPlainHTTPSessionCookieFallback(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name      string
		publicURL string
	}{
		{"loopback HTTP", "http://127.0.0.1:8080"},
		{"LAN HTTP", "http://192.168.1.50:8080"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ti := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
				"OUTPOST_PUBLIC_URL": tc.publicURL,
			}))
			const password = "correct horse battery staple"

			setupResp, setupBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
				"email":    "http@example.test",
				"username": "httpadmin",
				"password": password,
			}, nil, nil)
			assertAccountStatus(t, setupResp, setupBody, http.StatusCreated, "")
			if findCookie(setupResp, auth.HostSessionCookieName) != nil {
				t.Fatalf("plain HTTP setup unexpectedly issued %s", auth.HostSessionCookieName)
			}
			sessionCookie := findCookie(setupResp, auth.SessionCookieName)
			if sessionCookie == nil || sessionCookie.Secure || !sessionCookie.HttpOnly ||
				sessionCookie.SameSite != http.SameSiteLaxMode || sessionCookie.Path != "/" || sessionCookie.Domain != "" {
				t.Fatalf("unexpected plain HTTP session cookie: %+v", sessionCookie)
			}

			// Plain HTTP does not accept __Host-outpost_session.
			hostAttempt := &http.Cookie{Name: auth.HostSessionCookieName, Value: sessionCookie.Value}
			rejectResp, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, hostAttempt, nil)
			if rejectResp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("plain HTTP accepted %s cookie with status %d, want 401", auth.HostSessionCookieName, rejectResp.StatusCode)
			}

			// Plain HTTP GET /api/v1/me succeeds and emits no reissue Set-Cookie.
			okResp, okBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, sessionCookie, nil)
			assertAccountStatus(t, okResp, okBody, http.StatusOK, "")
			if len(okResp.Cookies()) != 0 {
				t.Fatalf("plain HTTP emitted unexpected Set-Cookie: %v", okResp.Header.Values("Set-Cookie"))
			}

			// Plain HTTP logout clears only outpost_session with Secure=false.
			outResp, outBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, sessionCookie, sameOriginHeaders(ti))
			assertAccountStatus(t, outResp, outBody, http.StatusNoContent, "")
			if findCookie(outResp, auth.HostSessionCookieName) != nil {
				t.Fatalf("plain HTTP logout unexpectedly cleared %s", auth.HostSessionCookieName)
			}
			cleared := findCookie(outResp, auth.SessionCookieName)
			if cleared == nil || cleared.MaxAge >= 0 || cleared.Secure {
				t.Fatalf("unexpected plain HTTP cleared cookie: %+v", cleared)
			}
		})
	}
}

func TestEnforceModeCookiePolicyLoopbackTrustedProxyAndOffLoopback(t *testing.T) {
	t.Parallel()

	const password = "correct horse battery staple"

	t.Run("enforce same-machine loopback allows non-Secure session, OIDC state, share unlock, and logout", func(t *testing.T) {
		t.Parallel()
		idp := newOIDCProvider(t)
		ti := testutil.NewTestInstance(t,
			testutil.WithPlainHTTP(),
			testutil.WithOIDCHTTPClient(idp.server.Client()),
			testutil.WithEnv(map[string]string{
				"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
				"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1/32",
			}),
		)

		// 1. Same-machine loopback setup + follow-up + logout uses non-Secure outpost_session.
		setupResp, setupBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
			"email":    "loop@example.test",
			"username": "loopadmin",
			"password": password,
		}, nil, nil)
		assertAccountStatus(t, setupResp, setupBody, http.StatusCreated, "")
		if findCookie(setupResp, auth.HostSessionCookieName) != nil {
			t.Fatalf("same-machine loopback setup unexpectedly issued %s", auth.HostSessionCookieName)
		}
		adminCookie := findCookie(setupResp, auth.SessionCookieName)
		if adminCookie == nil || adminCookie.Secure {
			t.Fatalf("expected non-Secure %s on same-machine loopback, got %+v", auth.SessionCookieName, adminCookie)
		}

		meResp, meBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, adminCookie, nil)
		assertAccountStatus(t, meResp, meBody, http.StatusOK, "")

		// 2. OIDC state cookie on same-machine loopback omits Secure; forwarded off-loopback client forces Secure.
		patch := map[string]any{
			"login_mode":    "hybrid",
			"issuer":        idp.server.URL,
			"client_id":     "outpost",
			"client_secret": oidcClientSecret,
			"display_name":  "Loopback IdP",
		}
		resp, body := doJSONReq(t, ti, http.MethodPatch, oidcSettings, patch, adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		markOIDCTested(t, ti)

		oidcReq, err := http.NewRequest(http.MethodGet, ti.URL+oidcStart, nil)
		if err != nil {
			t.Fatal(err)
		}
		noRedirect := ti.NewHTTPClient()
		noRedirect.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
		oidcLoopResp, err := noRedirect.Do(oidcReq)
		if err != nil {
			t.Fatal(err)
		}
		_ = oidcLoopResp.Body.Close()
		if oidcLoopResp.StatusCode != http.StatusFound || len(oidcLoopResp.Cookies()) != 1 || oidcLoopResp.Cookies()[0].Secure {
			t.Fatalf("same-machine loopback OIDC state cookie = status %d cookies %+v, want 302 non-Secure", oidcLoopResp.StatusCode, oidcLoopResp.Cookies())
		}

		// Forwarded off-loopback client over plain HTTP behind loopback proxy MUST be refused with no cookie under Enforce.
		oidcOffReq, err := http.NewRequest(http.MethodGet, ti.URL+oidcStart, nil)
		if err != nil {
			t.Fatal(err)
		}
		oidcOffReq.Header.Set("X-Forwarded-For", "203.0.113.10")
		oidcOffResp, err := noRedirect.Do(oidcOffReq)
		if err != nil {
			t.Fatal(err)
		}
		_ = oidcOffResp.Body.Close()
		if oidcOffResp.StatusCode != http.StatusForbidden || len(oidcOffResp.Cookies()) != 0 {
			t.Fatalf("enforce forwarded off-loopback OIDC start = status %d cookies %+v, want 403 with no cookies", oidcOffResp.StatusCode, oidcOffResp.Cookies())
		}

		// 3. Share Link unlock cookie: non-Secure on same-machine loopback, refused with no cookie when forwarded off-loopback.
		uploadHeaders := sameOriginHeaders(ti)
		uploadHeaders["Idempotency-Key"] = "22222222-2222-4222-8222-222222222222"
		upResp, upBody := apiclient.DoJSON(t, ti, http.MethodPost, "/api/v1/drive/items/upload?name=share.txt",
			apiclient.RawBody{ContentType: "application/octet-stream", Bytes: []byte("hello share")}, adminCookie, uploadHeaders)
		assertAccountStatus(t, upResp, upBody, http.StatusCreated, "")
		var uploaded struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(upBody, &uploaded); err != nil {
			t.Fatalf("decode uploaded file: %v", err)
		}
		shareResp, shareBody := doJSONReq(t, ti, http.MethodPost, sharesAPIPath, map[string]string{
			"item_id":  uploaded.ID,
			"password": "unlock-secret-password",
		}, adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, shareResp, shareBody, http.StatusCreated, "")
		shareLink := decodeIsolation[shares.ShareLink](t, shareBody)
		unlockPath := "/api/v1/public/shares/" + extractShareToken(t, shareLink.URL) + "/unlock"

		unlockLoopResp, unlockLoopBody := doJSONReq(t, ti, http.MethodPost, unlockPath,
			map[string]string{"password": "unlock-secret-password"}, nil, sameOriginHeaders(ti))
		assertAccountStatus(t, unlockLoopResp, unlockLoopBody, http.StatusNoContent, "")
		if len(unlockLoopResp.Cookies()) != 1 || unlockLoopResp.Cookies()[0].Secure {
			t.Fatalf("same-machine loopback unlock cookie = %+v, want non-Secure", unlockLoopResp.Cookies())
		}

		offHeaders := sameOriginHeaders(ti)
		offHeaders["X-Forwarded-For"] = "203.0.113.10"
		unlockOffResp, unlockOffBody := doJSONReq(t, ti, http.MethodPost, unlockPath,
			map[string]string{"password": "unlock-secret-password"}, nil, offHeaders)
		assertAccountStatus(t, unlockOffResp, unlockOffBody, http.StatusForbidden, "https_required")
		if len(unlockOffResp.Cookies()) != 0 {
			t.Fatalf("enforce forwarded off-loopback unlock cookies = %+v, want none", unlockOffResp.Cookies())
		}

		// 4. Verified HTTPS via trusted proxy emits Secure + __Host-outpost_session even on plain-HTTP backend.
		proxyLoginHeaders := map[string]string{
			"X-Forwarded-Proto": "https",
			"X-Forwarded-For":   "203.0.113.10",
		}
		proxyLoginResp, proxyLoginBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]string{
			"identifier": "loopadmin",
			"password":   password,
		}, nil, proxyLoginHeaders)
		assertAccountStatus(t, proxyLoginResp, proxyLoginBody, http.StatusOK, "")
		proxyCookie := assertHostCookie(t, proxyLoginResp)

		proxyMeResp, proxyMeBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, proxyCookie, proxyLoginHeaders)
		assertAccountStatus(t, proxyMeResp, proxyMeBody, http.StatusOK, "")

		// 5. Same-machine loopback logout clears non-Secure outpost_session only.
		outResp, outBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, adminCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, outResp, outBody, http.StatusNoContent, "")
		if findCookie(outResp, auth.HostSessionCookieName) != nil {
			t.Fatalf("same-machine loopback logout unexpectedly cleared %s", auth.HostSessionCookieName)
		}
		if cleared := findCookie(outResp, auth.SessionCookieName); cleared == nil || cleared.MaxAge >= 0 || cleared.Secure {
			t.Fatalf("same-machine loopback logout cleared cookie = %+v, want non-Secure expired", cleared)
		}
	})

	t.Run("enforce non-loopback http never emits unprefixed non-Secure cookies", func(t *testing.T) {
		t.Parallel()
		ti := testutil.NewTestInstance(t,
			testutil.WithPlainHTTP(),
			testutil.WithEnv(map[string]string{
				"OUTPOST_PUBLIC_URL":        "http://192.168.1.50:8080",
				"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			}),
		)

		setupResp, setupBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
			"email":    "lan@example.test",
			"username": "lanadmin",
			"password": password,
		}, nil, nil)
		assertAccountStatus(t, setupResp, setupBody, http.StatusForbidden, "https_required")
		if len(setupResp.Cookies()) != 0 {
			t.Fatalf("enforce non-loopback http setup cookies = %+v, want none", setupResp.Cookies())
		}
	})
}

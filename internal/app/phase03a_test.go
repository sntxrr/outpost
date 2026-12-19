package app_test

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

type rawRequestBody struct {
	contentType string
	bytes       []byte
}

func doJSONReq(
	t *testing.T,
	ti *testutil.TestInstance,
	method, path string,
	payload any,
	cookie *http.Cookie,
	headers map[string]string,
) (*http.Response, []byte) {
	t.Helper()
	switch raw := payload.(type) {
	case rawRequestBody:
		payload = apiclient.RawBody{ContentType: raw.contentType, Bytes: raw.bytes}
	case *rawRequestBody:
		if raw != nil {
			payload = apiclient.RawBody{ContentType: raw.contentType, Bytes: raw.bytes}
		}
	}
	return apiclient.DoJSON(t, ti, method, path, payload, cookie, headers)
}

func findCookie(resp *http.Response, name string) *http.Cookie {
	return apiclient.FindCookie(resp, name)
}

func sessionCookieName(ti *testutil.TestInstance) string {
	return apiclient.SessionCookieName(ti)
}

// sameOriginHeaders marks a request as sent by the Outpost web app. An
// Instance with an HTTPS public URL only trusts that origin.
func sameOriginHeaders(ti *testutil.TestInstance) map[string]string {
	return apiclient.SameOriginHeaders(ti)
}

func setupAdminHTTP(t *testing.T, ti *testutil.TestInstance, email, username, password string) (httpapi.UserProfileResponse, *http.Cookie) {
	t.Helper()
	return apiclient.SetupAdmin(t, ti, email, username, password)
}

func TestConcurrentFirstRunSetupProducesExactlyOneAdminAndDisablesSetup(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)

	// Before setup: /api/v1/meta reports initialized=false.
	metaBefore := fetchMeta(t, ti)
	if metaBefore.Initialized {
		t.Fatal("expected meta.initialized=false before setup")
	}

	const racers = 12
	startCh := make(chan struct{})
	var wg sync.WaitGroup
	statuses := make([]int, racers)
	codes := make([]string, racers)

	for i := 0; i < racers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startCh
			resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
				"email":    "admin" + strconv.Itoa(idx) + "@example.com",
				"username": "admin" + strconv.Itoa(idx),
				"password": "super-secret-password",
			}, nil, nil)
			statuses[idx] = resp.StatusCode
			if resp.StatusCode != http.StatusCreated {
				var prob httpapi.Problem
				_ = json.Unmarshal(body, &prob)
				codes[idx] = prob.Code
			}
		}(i)
	}
	close(startCh)
	wg.Wait()

	createdCount := 0
	conflictCount := 0
	for i := 0; i < racers; i++ {
		switch statuses[i] {
		case http.StatusCreated:
			createdCount++
		case http.StatusConflict:
			if codes[i] != "already_initialized" {
				t.Fatalf("racer %d 409 code = %q, want already_initialized", i, codes[i])
			}
			conflictCount++
		default:
			t.Fatalf("racer %d unexpected status %d (code=%q)", i, statuses[i], codes[i])
		}
	}
	if createdCount != 1 || conflictCount != racers-1 {
		t.Fatalf("concurrent setup results: created=%d conflict=%d, want 1 and %d", createdCount, conflictCount, racers-1)
	}

	// Verify DB has exactly 1 user and /api/v1/meta now reports initialized=true.
	count, err := ti.DB.Queries().CountUsers(context.Background())
	if err != nil || count != 1 {
		t.Fatalf("CountUsers = (%d, %v), want (1, nil)", count, err)
	}
	metaAfter := fetchMeta(t, ti)
	if !metaAfter.Initialized {
		t.Fatal("expected meta.initialized=true after setup")
	}

	// Subsequent setup calls remain permanently disabled.
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
		"email":    "attacker@example.com",
		"password": "attacker-password",
	}, nil, nil)
	if resp.StatusCode != http.StatusConflict || !strings.Contains(string(body), `"already_initialized"`) {
		t.Fatalf("post-setup call = %d %s, want 409 already_initialized", resp.StatusCode, string(body))
	}
}

func TestHeadlessEnvBootstrapAndMetaModes(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	env := map[string]string{
		"OUTPOST_BOOTSTRAP_ADMIN_EMAIL":    "ops@example.com",
		"OUTPOST_BOOTSTRAP_ADMIN_USERNAME": "opsadmin",
		"OUTPOST_BOOTSTRAP_ADMIN_PASSWORD": "bootstrap-password-123",
		"OUTPOST_AUTH_LOGIN_MODE":          "hybrid",
		"OUTPOST_AUTH_REGISTRATION_MODE":   "open",
	}

	ti1 := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithEnv(env))
	meta := fetchMeta(t, ti1)
	if !meta.Initialized {
		t.Fatal("expected initialized=true after headless env bootstrap")
	}
	if meta.RegistrationMode != "open" {
		t.Fatalf("meta.registration_mode = %q, want open", meta.RegistrationMode)
	}
	if len(meta.LoginModes) != 1 || meta.LoginModes[0] != "built_in" {
		t.Fatalf("meta.login_modes = %v, want [built_in] with an unconfigured provider", meta.LoginModes)
	}

	// Bootstrapped Admin can log in immediately by email or username.
	resp, body := doJSONReq(t, ti1, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier": "OPSADMIN",
		"password":   "bootstrap-password-123",
	}, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("login bootstrapped admin = %d %s, want 200", resp.StatusCode, string(body))
	}

	// Setup endpoint is permanently disabled.
	setupResp, _ := doJSONReq(t, ti1, http.MethodPost, "/api/v1/auth/setup", map[string]any{
		"email":    "other@example.com",
		"password": "other-password-123",
	}, nil, nil)
	if setupResp.StatusCode != http.StatusConflict {
		t.Fatalf("setup after env bootstrap = %d, want 409", setupResp.StatusCode)
	}

	// Never log the bootstrap password.
	if strings.Contains(ti1.Logs.String(), "bootstrap-password-123") {
		t.Fatalf("bootstrap password leaked into logs: %s", ti1.Logs.String())
	}

	ti1.Server.Close()
	if err := ti1.Instance.Close(); err != nil {
		t.Fatalf("ti1.Close: %v", err)
	}

	// Restarting with the same env vars succeeds idempotently without overwriting Admin.
	ti2 := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithEnv(env))
	count, err := ti2.DB.Queries().CountUsers(context.Background())
	if err != nil || count != 1 {
		t.Fatalf("CountUsers after restart = (%d, %v), want (1, nil)", count, err)
	}
}

func TestLoginArgon2idRateLimitAndAuditLog(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	_, adminCookie := setupAdminHTTP(t, ti, "alice@example.com", "alice", "correct-password-123")

	// 5 failed attempts alternating email and username return 401 invalid_credentials.
	for i := 0; i < auth.DefaultLoginBurstLimit; i++ {
		ident := "alice@example.com"
		if i%2 == 1 {
			ident = "alice"
		}
		resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
			"identifier": ident,
			"password":   "wrong-password",
		}, nil, nil)
		if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(string(body), `"invalid_credentials"`) {
			t.Fatalf("failed login #%d (%s) = %d %s, want 401 invalid_credentials", i+1, ident, resp.StatusCode, string(body))
		}
	}

	// 6th attempt triggers 429 rate_limited + Retry-After + audit_logs entry.
	rlResp, rlBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier": "alice@example.com",
		"password":   "correct-password-123",
	}, nil, nil)
	if rlResp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("6th login status = %d, want 429 (body=%s)", rlResp.StatusCode, string(rlBody))
	}
	if rlResp.Header.Get("Retry-After") == "" {
		t.Fatal("expected Retry-After header on 429 response")
	}
	var prob map[string]any
	if err := json.Unmarshal(rlBody, &prob); err != nil {
		t.Fatalf("decode 429 problem: %v", err)
	}
	if prob["code"] != "rate_limited" {
		t.Fatalf("429 problem code = %v, want rate_limited", prob["code"])
	}

	// Verify audit_logs entry exists and is visible in Alice's security activity.
	actResp, actBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/security/activity?limit=20", nil, adminCookie, nil)
	if actResp.StatusCode != http.StatusOK || !strings.Contains(string(actBody), `"auth.login_rate_limited"`) {
		t.Fatalf("expected auth.login_rate_limited in security activity: status=%d body=%s", actResp.StatusCode, string(actBody))
	}

	// Advance FakeClock past 15-minute lockout window -> login succeeds!
	ti.Clock.Advance(auth.DefaultLoginBurstWindow + time.Second)
	okResp, okBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier": "alice",
		"password":   "correct-password-123",
	}, nil, nil)
	if okResp.StatusCode != http.StatusOK {
		t.Fatalf("login after rate-limit window = %d %s, want 200", okResp.StatusCode, string(okBody))
	}
}

func TestTOTPEnrollmentSingleUseCodeAndSingleUseRecoveryCodes(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	_, cookie := setupAdminHTTP(t, ti, "totp@example.com", "totpuser", "totp-password-123")

	// 1. Enroll TOTP (step-up is fresh right after setup).
	enrollResp, enrollBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/enroll", nil, cookie, sameOriginHeaders(ti))
	if enrollResp.StatusCode != http.StatusOK {
		t.Fatalf("enroll TOTP = %d %s, want 200", enrollResp.StatusCode, string(enrollBody))
	}
	var enrollOut struct {
		Secret     string `json:"secret"`
		OTPAuthURI string `json:"otpauth_uri"`
	}
	if err := json.Unmarshal(enrollBody, &enrollOut); err != nil {
		t.Fatalf("decode enroll output: %v", err)
	}
	if enrollOut.Secret == "" || !strings.HasPrefix(enrollOut.OTPAuthURI, "otpauth://totp/") {
		t.Fatalf("unexpected enroll output: %+v", enrollOut)
	}

	// 2. Confirm TOTP with valid code for current FakeClock timestamp.
	code0, err := auth.ComputeTOTPCode(enrollOut.Secret, ti.Clock.Now())
	if err != nil {
		t.Fatalf("ComputeTOTPCode(0): %v", err)
	}
	confirmResp, confirmBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/confirm", map[string]any{
		"code": code0,
	}, cookie, sameOriginHeaders(ti))
	if confirmResp.StatusCode != http.StatusOK {
		t.Fatalf("confirm TOTP = %d %s, want 200", confirmResp.StatusCode, string(confirmBody))
	}
	var confirmOut struct {
		Enabled       bool     `json:"enabled"`
		RecoveryCodes []string `json:"recovery_codes"`
	}
	if err := json.Unmarshal(confirmBody, &confirmOut); err != nil {
		t.Fatalf("decode confirm output: %v", err)
	}
	if !confirmOut.Enabled || len(confirmOut.RecoveryCodes) != auth.DefaultRecoveryCodeCount {
		t.Fatalf("unexpected confirm output: %+v", confirmOut)
	}

	// 3. Step 1 login with ?next=/drive/folder/itm_99 returns mfa_required=true and no session cookie.
	step1Resp, step1Body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login?next=/drive/folder/itm_99", map[string]any{
		"identifier": "totp@example.com",
		"password":   "totp-password-123",
	}, nil, nil)
	if step1Resp.StatusCode != http.StatusOK {
		t.Fatalf("login step1 = %d %s, want 200", step1Resp.StatusCode, string(step1Body))
	}
	if findCookie(step1Resp, sessionCookieName(ti)) != nil || findCookie(step1Resp, auth.SessionCookieName) != nil {
		t.Fatal("must not issue session cookie before MFA verification completes")
	}
	var step1Out struct {
		MFARequired bool   `json:"mfa_required"`
		MFAToken    string `json:"mfa_token"`
		RedirectTo  string `json:"redirect_to"`
	}
	if err := json.Unmarshal(step1Body, &step1Out); err != nil || !step1Out.MFARequired || step1Out.MFAToken == "" || step1Out.RedirectTo != "/drive/folder/itm_99" {
		t.Fatalf("unexpected login step1 body: %s", string(step1Body))
	}

	// 4. Replaying enrollment code0 in the same window MUST fail (single-use TOTP enforcement).
	replayEnrollResp, replayEnrollBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login/totp", map[string]any{
		"mfa_token": step1Out.MFAToken,
		"code":      code0,
	}, nil, nil)
	if replayEnrollResp.StatusCode != http.StatusUnauthorized || !strings.Contains(string(replayEnrollBody), `"invalid_mfa_code"`) {
		t.Fatalf("replay of enrollment TOTP code = %d %s, want 401 invalid_mfa_code", replayEnrollResp.StatusCode, string(replayEnrollBody))
	}

	// 5. Advance FakeClock by 30s -> next TOTP code succeeds and preserves step-1 ?next= when step 2 omits next!
	ti.Clock.Advance(30 * time.Second)
	code1, err := auth.ComputeTOTPCode(enrollOut.Secret, ti.Clock.Now())
	if err != nil {
		t.Fatalf("ComputeTOTPCode(1): %v", err)
	}
	okMFAResp, okMFABody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login/totp", map[string]any{
		"mfa_token": step1Out.MFAToken,
		"code":      code1,
	}, nil, nil)
	if okMFAResp.StatusCode != http.StatusOK || findCookie(okMFAResp, sessionCookieName(ti)) == nil {
		t.Fatalf("complete MFA with fresh code = %d %s, want 200 + session cookie", okMFAResp.StatusCode, string(okMFABody))
	}
	if !strings.Contains(string(okMFABody), `"/drive/folder/itm_99"`) {
		t.Fatalf("expected step-2 MFA completion to preserve step-1 redirect_to=/drive/folder/itm_99, got %s", string(okMFABody))
	}

	// 6. Replaying code1 within the same 30s window on a new login attempt MUST fail.
	replayLoginResp, replayLoginBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier": "totp@example.com",
		"password":   "totp-password-123",
		"totp_code":  code1,
	}, nil, nil)
	if replayLoginResp.StatusCode != http.StatusUnauthorized || !strings.Contains(string(replayLoginBody), `"invalid_mfa_code"`) {
		t.Fatalf("replayed TOTP code1 = %d %s, want 401 invalid_mfa_code", replayLoginResp.StatusCode, string(replayLoginBody))
	}

	// 7. Single-use recovery code works once, then fails on replay.
	rc := confirmOut.RecoveryCodes[0]
	rcResp1, rcBody1 := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier":    "totp@example.com",
		"password":      "totp-password-123",
		"recovery_code": rc,
	}, nil, nil)
	if rcResp1.StatusCode != http.StatusOK || findCookie(rcResp1, sessionCookieName(ti)) == nil {
		t.Fatalf("first use of recovery code = %d %s, want 200 + cookie", rcResp1.StatusCode, string(rcBody1))
	}
	rcResp2, rcBody2 := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier":    "totp@example.com",
		"password":      "totp-password-123",
		"recovery_code": rc,
	}, nil, nil)
	if rcResp2.StatusCode != http.StatusUnauthorized || !strings.Contains(string(rcBody2), `"invalid_mfa_code"`) {
		t.Fatalf("replayed recovery code = %d %s, want 401 invalid_mfa_code", rcResp2.StatusCode, string(rcBody2))
	}
}

func TestSessionSlidingAbsoluteExpiryAndRevocation(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AUTH_SESSION_IDLE_DAYS": "7",
		"OUTPOST_AUTH_SESSION_MAX_DAYS":  "20",
	}))
	_, cookie1 := setupAdminHTTP(t, ti, "sess@example.com", "sessuser", "session-password-123")

	// Login a second session (device 2) to test absolute expiry + revocation independently.
	login2Resp, login2Body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier": "sess@example.com",
		"password":   "session-password-123",
	}, nil, map[string]string{"User-Agent": "DeviceTwo/1.0"})
	if login2Resp.StatusCode != http.StatusOK {
		t.Fatalf("login2 = %d %s", login2Resp.StatusCode, string(login2Body))
	}
	cookie2 := findCookie(login2Resp, sessionCookieName(ti))
	var login2Out struct {
		Session httpapi.SessionResponse `json:"session"`
	}
	_ = json.Unmarshal(login2Body, &login2Out)

	// Login a third session (device 3) to test explicit revocation.
	login3Resp, login3Body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier": "sess@example.com",
		"password":   "session-password-123",
	}, nil, map[string]string{"User-Agent": "DeviceThree/1.0"})
	cookie3 := findCookie(login3Resp, sessionCookieName(ti))
	var login3Out struct {
		Session httpapi.SessionResponse `json:"session"`
	}
	_ = json.Unmarshal(login3Body, &login3Out)

	// Revoke session 3 from session 1.
	revResp, revBody := doJSONReq(t, ti, http.MethodDelete, "/api/v1/me/sessions/"+login3Out.Session.ID, nil, cookie1, sameOriginHeaders(ti))
	if revResp.StatusCode != http.StatusNoContent {
		t.Fatalf("revoke session3 = %d %s, want 204", revResp.StatusCode, string(revBody))
	}
	me3Resp, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie3, nil)
	if me3Resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked session3 GET /api/v1/me = %d, want 401", me3Resp.StatusCode)
	}

	// Day 6: touch session 1 (slides idle window by 7d -> day 13), leave session 2 untouched.
	ti.Clock.Advance(6 * 24 * time.Hour)
	if r, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie1, nil); r.StatusCode != http.StatusOK {
		t.Fatalf("session1 at day 6 = %d, want 200", r.StatusCode)
	}

	// Day 8: session 2 expired (idle 7d elapsed), while session 1 is still active (slid to day 13)!
	ti.Clock.Advance(2 * 24 * time.Hour)
	if r, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie2, nil); r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("idle-expired session2 at day 8 = %d, want 401", r.StatusCode)
	}
	if r, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie1, nil); r.StatusCode != http.StatusOK {
		t.Fatalf("slid session1 at day 8 = %d, want 200", r.StatusCode)
	}

	// Keep touching session 1 at day 14 and day 19 -> still valid until absolute max (day 20).
	ti.Clock.Advance(6 * 24 * time.Hour) // day 14
	if r, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie1, nil); r.StatusCode != http.StatusOK {
		t.Fatalf("session1 at day 14 = %d, want 200", r.StatusCode)
	}
	ti.Clock.Advance(5 * 24 * time.Hour) // day 19
	if r, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie1, nil); r.StatusCode != http.StatusOK {
		t.Fatalf("session1 at day 19 = %d, want 200", r.StatusCode)
	}

	// Day 20 + 1s: absolute max (20 days) reached -> session 1 expires despite recent activity!
	ti.Clock.Advance(24*time.Hour + time.Second)
	if r, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie1, nil); r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("absolute-expired session1 at day 20+1s = %d, want 401", r.StatusCode)
	}
}

func TestCSRFCookieAttributesAndNextRedirectValidation(t *testing.T) {
	t.Parallel()

	// 1. HTTPS OUTPOST_PUBLIC_URL -> __Host-outpost_session with Secure=true, HttpOnly=true, SameSite=Lax, Path=/, empty Domain.
	tiHTTPS := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_PUBLIC_URL": "https://outpost.example.com",
	}))
	_, httpsCookie := setupAdminHTTP(t, tiHTTPS, "sec@example.com", "secuser", "secure-password-123")
	if httpsCookie.Name != auth.HostSessionCookieName || !httpsCookie.Secure || !httpsCookie.HttpOnly ||
		httpsCookie.SameSite != http.SameSiteLaxMode || httpsCookie.Path != "/" || httpsCookie.Domain != "" {
		t.Fatalf("HTTPS session cookie = {Name:%q Secure:%v HttpOnly:%v SameSite:%v Path:%q Domain:%q}, want %q with Secure=true HttpOnly=true SameSite=Lax Path=/ empty Domain",
			httpsCookie.Name, httpsCookie.Secure, httpsCookie.HttpOnly, httpsCookie.SameSite, httpsCookie.Path, httpsCookie.Domain, auth.HostSessionCookieName)
	}

	// 2. HTTP OUTPOST_PUBLIC_URL -> Secure=false, HttpOnly=true, SameSite=Lax.
	tiHTTP := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
		"OUTPOST_PUBLIC_URL": "http://127.0.0.1:8080",
	}))
	_, httpCookie := setupAdminHTTP(t, tiHTTP, "http@example.com", "httpuser", "http-password-123")
	if httpCookie.Secure || !httpCookie.HttpOnly || httpCookie.SameSite != http.SameSiteLaxMode {
		t.Fatalf("HTTP session cookie flags = {Secure:%v HttpOnly:%v SameSite:%v}, want Secure=false HttpOnly=true SameSite=Lax",
			httpCookie.Secure, httpCookie.HttpOnly, httpCookie.SameSite)
	}

	// 3. CSRF enforcement on cookie-authenticated unsafe methods.
	// Missing Origin and Sec-Fetch-Site -> 403 csrf_failed.
	rMissing, bMissing := doJSONReq(t, tiHTTP, http.MethodPost, "/api/v1/auth/logout", nil, httpCookie, nil)
	if rMissing.StatusCode != http.StatusForbidden || !strings.Contains(string(bMissing), `"csrf_failed"`) {
		t.Fatalf("missing CSRF headers = %d %s, want 403 csrf_failed", rMissing.StatusCode, string(bMissing))
	}
	// Cross-origin Origin -> 403 csrf_failed.
	rEvil, bEvil := doJSONReq(t, tiHTTP, http.MethodPost, "/api/v1/auth/logout", nil, httpCookie, map[string]string{
		"Origin":         "https://evil.example.com",
		"Sec-Fetch-Site": "cross-site",
	})
	if rEvil.StatusCode != http.StatusForbidden || !strings.Contains(string(bEvil), `"csrf_failed"`) {
		t.Fatalf("cross-site CSRF = %d %s, want 403 csrf_failed", rEvil.StatusCode, string(bEvil))
	}
	// Safe GET succeeds without CSRF headers.
	if rGet, _ := doJSONReq(t, tiHTTP, http.MethodGet, "/api/v1/me", nil, httpCookie, nil); rGet.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/me = %d, want 200", rGet.StatusCode)
	}

	// 4. Server-side ?next= validation rejects //, scheme-prefixed URLs, and backslashes.
	for _, badNext := range []string{"//evil.com", "https://evil.com/pwn", "javascript:alert(1)", `/\evil.com`, `/notes\evil`} {
		resp, body := doJSONReq(t, tiHTTP, http.MethodPost, "/api/v1/auth/login", map[string]any{
			"identifier": "http@example.com",
			"password":   "http-password-123",
			"next":       badNext,
		}, nil, nil)
		if resp.StatusCode != http.StatusUnprocessableEntity || !strings.Contains(string(body), `"invalid_redirect"`) {
			t.Fatalf("login with next=%q -> %d %s, want 422 invalid_redirect", badNext, resp.StatusCode, string(body))
		}
	}

	// Valid same-origin ?next= succeeds and echoes redirect_to.
	goodResp, goodBody := doJSONReq(t, tiHTTP, http.MethodPost, "/api/v1/auth/login?next=/notes/itm_123", map[string]any{
		"identifier": "http@example.com",
		"password":   "http-password-123",
	}, nil, nil)
	if goodResp.StatusCode != http.StatusOK || !strings.Contains(string(goodBody), `"/notes/itm_123"`) {
		t.Fatalf("valid ?next= login = %d %s, want 200 with redirect_to=/notes/itm_123", goodResp.StatusCode, string(goodBody))
	}

	// Same-origin logout succeeds, clears cookie, and revokes session.
	outResp, _ := doJSONReq(t, tiHTTP, http.MethodPost, "/api/v1/auth/logout", nil, httpCookie, sameOriginHeaders(tiHTTP))
	if outResp.StatusCode != http.StatusNoContent {
		t.Fatalf("same-origin logout = %d, want 204", outResp.StatusCode)
	}
	cleared := findCookie(outResp, auth.SessionCookieName)
	if cleared == nil || cleared.MaxAge >= 0 {
		t.Fatalf("expected cleared session cookie on logout, got %+v", cleared)
	}
	if rAfter, _ := doJSONReq(t, tiHTTP, http.MethodGet, "/api/v1/me", nil, httpCookie, nil); rAfter.StatusCode != http.StatusUnauthorized {
		t.Fatalf("GET /api/v1/me after logout = %d, want 401", rAfter.StatusCode)
	}
}

func TestStepUpReauthentication15MinuteWindow(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	_, cookie := setupAdminHTTP(t, ti, "stepup@example.com", "stepupuser", "initial-password-123")

	// Advance FakeClock past 15 minutes -> step-up expired.
	ti.Clock.Advance(auth.StepUpWindow)

	// Password change MUST fail with 403 step_up_required.
	pwResp, pwBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/password", map[string]any{
		"current_password": "initial-password-123",
		"new_password":     "updated-password-456",
	}, cookie, sameOriginHeaders(ti))
	if pwResp.StatusCode != http.StatusForbidden || !strings.Contains(string(pwBody), `"step_up_required"`) {
		t.Fatalf("expired step-up password change = %d %s, want 403 step_up_required", pwResp.StatusCode, string(pwBody))
	}

	// TOTP enroll MUST fail with 403 step_up_required.
	totpResp, totpBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/enroll", nil, cookie, sameOriginHeaders(ti))
	if totpResp.StatusCode != http.StatusForbidden || !strings.Contains(string(totpBody), `"step_up_required"`) {
		t.Fatalf("expired step-up TOTP enroll = %d %s, want 403 step_up_required", totpResp.StatusCode, string(totpBody))
	}

	// Perform step-up re-authentication.
	suResp, suBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]any{
		"password": "initial-password-123",
	}, cookie, sameOriginHeaders(ti))
	if suResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/v1/auth/step-up = %d %s, want 200", suResp.StatusCode, string(suBody))
	}

	// Now password change and TOTP enroll succeed!
	pwResp2, pwBody2 := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/password", map[string]any{
		"current_password": "initial-password-123",
		"new_password":     "updated-password-456",
	}, cookie, sameOriginHeaders(ti))
	if pwResp2.StatusCode != http.StatusNoContent {
		t.Fatalf("password change after step-up = %d %s, want 204", pwResp2.StatusCode, string(pwBody2))
	}

	totpResp2, totpBody2 := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/enroll", nil, cookie, sameOriginHeaders(ti))
	if totpResp2.StatusCode != http.StatusOK {
		t.Fatalf("TOTP enroll after step-up = %d %s, want 200", totpResp2.StatusCode, string(totpBody2))
	}

	// Advance another 15 minutes -> step-up expires deterministically again.
	ti.Clock.Advance(auth.StepUpWindow)
	totpResp3, totpBody3 := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/enroll", nil, cookie, sameOriginHeaders(ti))
	if totpResp3.StatusCode != http.StatusForbidden || !strings.Contains(string(totpBody3), `"step_up_required"`) {
		t.Fatalf("re-expired step-up TOTP enroll = %d %s, want 403 step_up_required", totpResp3.StatusCode, string(totpBody3))
	}
}

func TestRealSessionAuthGatesEventsSyncAndJobs(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	ti := testutil.NewTestInstance(t) // No WithAuthenticator override — uses real auth.Service!
	admin, cookie := setupAdminHTTP(t, ti, "realauth@example.com", "realauth", "realauth-password-123")

	// These fixtures exercise job lookup. Keep them queued so job.updated
	// frames cannot interleave with the change event asserted below.
	runAt := ti.Clock.Now().Add(time.Hour)
	ownJob, err := ti.Jobs.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: admin.WorkspaceID,
		Pool:        jobs.PoolIO,
		Kind:        "test.noop",
		RunAt:       runAt,
	})
	if err != nil {
		t.Fatalf("Enqueue(own): %v", err)
	}
	otherJob, err := ti.Jobs.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: "ws_other_tenant",
		Pool:        jobs.PoolIO,
		Kind:        "test.noop",
		RunAt:       runAt,
	})
	if err != nil {
		t.Fatalf("Enqueue(other): %v", err)
	}

	// GET /api/v1/jobs/{id} returns own job, 404 for cross-workspace job, 401 without cookie.
	if r, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/jobs/"+ownJob.ID, nil, nil, nil); r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET job = %d, want 401", r.StatusCode)
	}
	if r, b := doJSONReq(t, ti, http.MethodGet, "/api/v1/jobs/"+ownJob.ID, nil, cookie, nil); r.StatusCode != http.StatusOK {
		t.Fatalf("session GET own job = %d %s, want 200", r.StatusCode, string(b))
	}
	if r, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/jobs/"+otherJob.ID, nil, cookie, nil); r.StatusCode != http.StatusNotFound {
		t.Fatalf("session GET cross-workspace job = %d, want 404", r.StatusCode)
	}

	// GET /api/v1/sync/changes returns only Admin's Workspace changes.
	if _, err := ti.Sync.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID: "ws_other_tenant", Pillar: "notes", ResourceType: "note", ResourceID: "itm_other", Op: wsync.OpUpsert,
	}); err != nil {
		t.Fatalf("AppendChange(other): %v", err)
	}
	ownCh, err := ti.Sync.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID: admin.WorkspaceID, Pillar: "notes", ResourceType: "note", ResourceID: "itm_mine", Op: wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(own): %v", err)
	}
	syncResp, syncBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/sync/changes?since=0&pillars=notes", nil, cookie, nil)
	if syncResp.StatusCode != http.StatusOK {
		t.Fatalf("session GET sync changes = %d %s, want 200", syncResp.StatusCode, string(syncBody))
	}
	var syncOut httpapi.SyncChangesResponseBody
	if err := json.Unmarshal(syncBody, &syncOut); err != nil {
		t.Fatalf("decode sync changes: %v", err)
	}
	if len(syncOut.Items) != 1 || syncOut.Items[0].Seq != ownCh.Seq || syncOut.Items[0].ResourceID != "itm_mine" {
		t.Fatalf("unexpected sync changes for session workspace: %+v", syncOut)
	}

	// GET /api/v1/events streams Admin's Workspace events and closes immediately on logout.
	streamCtx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	sseReq, err := http.NewRequestWithContext(streamCtx, http.MethodGet, ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	sseReq.AddCookie(cookie)
	sseResp, err := ti.Client.Do(sseReq)
	if err != nil {
		t.Fatalf("GET /api/v1/events with session cookie: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/events status = %d, want 200", sseResp.StatusCode)
	}

	waitUntilApp(t, func() bool { return ti.SSE.WorkspaceConnections(admin.WorkspaceID) == 1 }, "session SSE connected")

	live, err := ti.Sync.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID: admin.WorkspaceID, Pillar: "drive", ResourceType: "file", ResourceID: "itm_live", Op: wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(live): %v", err)
	}
	event := readWorkspaceEvent(t, bufio.NewScanner(sseResp.Body))
	if event.ResourceID != live.ResourceID || event.Seq != live.Seq {
		t.Fatalf("expected live change %s at sequence %d, got %s at sequence %d", live.ResourceID, live.Seq, event.ResourceID, event.Seq)
	}

	// Logout disconnects the live SSE stream immediately!
	outResp, _ := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, cookie, sameOriginHeaders(ti))
	if outResp.StatusCode != http.StatusNoContent {
		t.Fatalf("logout = %d, want 204", outResp.StatusCode)
	}
	waitUntilApp(t, func() bool { return ti.SSE.WorkspaceConnections(admin.WorkspaceID) == 0 }, "SSE disconnected on logout")
}

func TestSecurityActivityCursorPaginationStableUnderConcurrentInserts(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	ti := testutil.NewTestInstance(t)
	admin, cookie := setupAdminHTTP(t, ti, "cursor@example.com", "cursoruser", "cursor-password-123")

	// Seed 10 security activity rows for Admin (including ties on identical timestamps)
	// plus 3 rows for another Workspace that must NEVER appear.
	baseTime := ti.Clock.Now().UTC().Add(-10 * time.Minute)
	expectedOlder := make([]string, 0, 11)
	for i := 0; i < 10; i++ {
		audID := id.MustNew(id.PrefixAuditLog)
		// Deliberately share timestamps in pairs to prove (created_at, id) tie-breaker stability.
		ts := baseTime.Add(time.Duration(i/2) * time.Second)
		if err := ti.DB.WriteQueries().InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
			ID:           audID,
			WorkspaceID:  sql.NullString{String: admin.WorkspaceID, Valid: true},
			ActorType:    "user",
			ActorID:      admin.ID,
			Action:       "auth.login",
			MetadataJson: `{"seq":` + strconv.Itoa(i) + `}`,
			CreatedAt:    db.FormatTime(ts),
		}); err != nil {
			t.Fatalf("InsertAuditLog(%d): %v", i, err)
		}
		expectedOlder = append(expectedOlder, audID)
	}
	for i := 0; i < 3; i++ {
		if err := ti.DB.WriteQueries().InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
			ID:           id.MustNew(id.PrefixAuditLog),
			WorkspaceID:  sql.NullString{String: "ws_other_tenant", Valid: true},
			ActorType:    "user",
			ActorID:      "usr_other",
			Action:       "auth.login",
			MetadataJson: `{}`,
			CreatedAt:    db.FormatTime(ti.Clock.Now()),
		}); err != nil {
			t.Fatalf("InsertAuditLog(other %d): %v", i, err)
		}
	}

	// Paginate with limit=3 while inserting new rows between every page fetch!
	seen := make(map[string]int)
	cursor := ""
	pages := 0
	for {
		pages++
		path := "/api/v1/me/security/activity?limit=3"
		if cursor != "" {
			path += "&cursor=" + cursor
		}
		resp, body := doJSONReq(t, ti, http.MethodGet, path, nil, cookie, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("page %d status = %d, want 200 (body=%s)", pages, resp.StatusCode, string(body))
		}
		var page struct {
			Items      []httpapi.SecurityActivityResponse `json:"items"`
			NextCursor *string                            `json:"next_cursor"`
			HasMore    bool                               `json:"has_more"`
		}
		if err := json.Unmarshal(body, &page); err != nil {
			t.Fatalf("decode page %d: %v", pages, err)
		}
		for _, it := range page.Items {
			if it.ActorID == "usr_other" {
				t.Fatalf("cross-workspace security activity leaked: %+v", it)
			}
			seen[it.ID]++
			if seen[it.ID] > 1 {
				t.Fatalf("duplicate item %s encountered during cursor pagination", it.ID)
			}
		}

		if !page.HasMore {
			if page.NextCursor != nil {
				t.Fatalf("expected next_cursor=null on final page, got %q", *page.NextCursor)
			}
			break
		}
		if page.NextCursor == nil || *page.NextCursor == "" {
			t.Fatalf("expected non-empty next_cursor when has_more=true on page %d", pages)
		}
		cursor = *page.NextCursor

		// Insert a concurrent brand-new event AFTER page fetch (newer timestamp & ID).
		ti.Clock.Advance(time.Second)
		if err := ti.DB.WriteQueries().InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
			ID:           id.MustNew(id.PrefixAuditLog),
			WorkspaceID:  sql.NullString{String: admin.WorkspaceID, Valid: true},
			ActorType:    "user",
			ActorID:      admin.ID,
			Action:       "auth.step_up",
			MetadataJson: `{"concurrent":true}`,
			CreatedAt:    db.FormatTime(ti.Clock.Now()),
		}); err != nil {
			t.Fatalf("concurrent InsertAuditLog: %v", err)
		}
	}

	// Every seeded older event must have been visited exactly once (zero skips, zero duplicates).
	for _, wantID := range expectedOlder {
		if seen[wantID] != 1 {
			t.Fatalf("expected seeded item %s to appear once, saw %d times", wantID, seen[wantID])
		}
	}

	// Malformed cursor returns 422 invalid_cursor; limit > 200 returns 422.
	badCurResp, badCurBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/security/activity?cursor=not-valid", nil, cookie, nil)
	if badCurResp.StatusCode != http.StatusUnprocessableEntity || !strings.Contains(string(badCurBody), `"invalid_cursor"`) {
		t.Fatalf("malformed cursor = %d %s, want 422 invalid_cursor", badCurResp.StatusCode, string(badCurBody))
	}
	badLimResp, _ := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/security/activity?limit=201", nil, cookie, nil)
	if badLimResp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("limit=201 = %d, want 422", badLimResp.StatusCode)
	}
}

func TestConcurrentConfirmTOTPAndStepUpRecoveryRateLimit(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	_, cookie := setupAdminHTTP(t, ti, "race@example.com", "raceuser", "race-password-123")

	enrollResp, enrollBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/enroll", nil, cookie, sameOriginHeaders(ti))
	if enrollResp.StatusCode != http.StatusOK {
		t.Fatalf("enroll TOTP = %d %s", enrollResp.StatusCode, string(enrollBody))
	}
	var enrollOut struct {
		Secret string `json:"secret"`
	}
	_ = json.Unmarshal(enrollBody, &enrollOut)
	code0, err := auth.ComputeTOTPCode(enrollOut.Secret, ti.Clock.Now())
	if err != nil {
		t.Fatalf("ComputeTOTPCode: %v", err)
	}

	// Concurrent ConfirmTOTP race must produce exactly 1 success and 5 conflicts.
	const racers = 6
	start := make(chan struct{})
	var wg sync.WaitGroup
	statuses := make([]int, racers)
	for i := 0; i < racers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			resp, _ := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/confirm", map[string]any{
				"code": code0,
			}, cookie, sameOriginHeaders(ti))
			statuses[idx] = resp.StatusCode
		}(i)
	}
	close(start)
	wg.Wait()

	okCount, conflictCount := 0, 0
	for i, st := range statuses {
		switch st {
		case http.StatusOK:
			okCount++
		case http.StatusConflict:
			conflictCount++
		default:
			t.Fatalf("confirm racer %d unexpected status %d", i, st)
		}
	}
	if okCount != 1 || conflictCount != racers-1 {
		t.Fatalf("concurrent confirm results: ok=%d conflict=%d, want 1 and %d", okCount, conflictCount, racers-1)
	}

	// Failed step-up recovery-code guesses must be rate-limited after burst limit.
	for i := 0; i < auth.DefaultLoginBurstLimit; i++ {
		r, _ := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]any{
			"password":      "race-password-123",
			"recovery_code": "AAAA-BBBB",
		}, cookie, sameOriginHeaders(ti))
		if r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("step-up bad recovery #%d status = %d, want 401", i+1, r.StatusCode)
		}
	}
	rlResp, rlBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]any{
		"password":      "race-password-123",
		"recovery_code": "AAAA-BBBB",
	}, cookie, sameOriginHeaders(ti))
	if rlResp.StatusCode != http.StatusTooManyRequests || !strings.Contains(string(rlBody), `"rate_limited"`) {
		t.Fatalf("step-up 6th bad recovery = %d %s, want 429 rate_limited", rlResp.StatusCode, string(rlBody))
	}
}

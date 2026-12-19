package app_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auditaction"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

const (
	mobilePairingCreatePath   = "/api/v1/me/security/mobile-pairing"
	mobilePairingExchangePath = "/api/v1/auth/mobile-pairing/exchange"
)

func createMobilePairingHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, extraHeaders map[string]string) httpapi.MobilePairingResponse {
	t.Helper()
	headers := sameOriginHeaders(ti)
	for k, v := range extraHeaders {
		headers[k] = v
	}
	resp, body := doJSONReq(t, ti, http.MethodPost, mobilePairingCreatePath, nil, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("create mobile pairing Cache-Control = %q, want no-store", cc)
	}
	var out httpapi.MobilePairingResponse
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode mobile pairing create response: %v (%s)", err, body)
	}
	return out
}

func exchangeMobilePairingHTTP(t *testing.T, ti *testutil.TestInstance, payload map[string]any, cookie *http.Cookie, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	return doJSONReq(t, ti, http.MethodPost, mobilePairingExchangePath, payload, cookie, headers)
}

func decodeOAuthTokens(t *testing.T, body []byte) auth.OAuthTokens {
	t.Helper()
	var tokens auth.OAuthTokens
	if err := json.Unmarshal(body, &tokens); err != nil {
		t.Fatalf("decode OAuthTokens: %v (%s)", err, body)
	}
	return tokens
}

func createUserByAdminHTTP(t *testing.T, ti *testutil.TestInstance, adminCookie *http.Cookie, email, username, password string) string {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/users", map[string]any{
		"email":        email,
		"username":     username,
		"display_name": username,
		"password":     password,
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(body, &created); err != nil || created.ID == "" {
		t.Fatalf("decode created user: err=%v body=%s", err, body)
	}
	return created.ID
}

func TestMobilePairingCreateStepUpExpiryAndAudit(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	const password = "correct horse battery staple"
	admin, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)

	// 1. Discovery advertises mobile_pairing capability on both /api/v1/meta and /api/v1/me/capabilities.
	metaResp, metaBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/meta", nil, nil, nil)
	assertAccountStatus(t, metaResp, metaBody, http.StatusOK, "")
	var metaCaps struct {
		Capabilities []string `json:"capabilities"`
	}
	if err := json.Unmarshal(metaBody, &metaCaps); err != nil {
		t.Fatalf("decode /api/v1/meta: %v", err)
	}
	if !slices.Contains(metaCaps.Capabilities, "mobile_pairing") {
		t.Fatalf("/api/v1/meta capabilities = %v, missing mobile_pairing", metaCaps.Capabilities)
	}
	meCapsResp, meCapsBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/capabilities", nil, session, nil)
	assertAccountStatus(t, meCapsResp, meCapsBody, http.StatusOK, "")
	var meCaps struct {
		Capabilities []string `json:"capabilities"`
	}
	if err := json.Unmarshal(meCapsBody, &meCaps); err != nil {
		t.Fatalf("decode /api/v1/me/capabilities: %v", err)
	}
	if !slices.Contains(meCaps.Capabilities, "mobile_pairing") {
		t.Fatalf("/api/v1/me/capabilities capabilities = %v, missing mobile_pairing", meCaps.Capabilities)
	}

	// 2. Unauthenticated create fails with 401.
	resp, body := doJSONReq(t, ti, http.MethodPost, mobilePairingCreatePath, nil, nil, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// 3. Expired step-up window (>15m) fails with 403 step_up_required.
	ti.Clock.Advance(16 * time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPost, mobilePairingCreatePath, nil, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	// 4. Fresh step-up creates a concrete versioned QR payload with 2-minute TTL.
	stepUpAccount(t, ti, session, password)
	t0 := ti.Clock.Now().UTC()
	created := createMobilePairingHTTP(t, ti, session, nil)
	if created.Version != auth.MobilePairingPayloadVersion {
		t.Fatalf("version = %d, want %d", created.Version, auth.MobilePairingPayloadVersion)
	}
	if created.InstanceURL != ti.URL {
		t.Fatalf("instance_url = %q, want %q", created.InstanceURL, ti.URL)
	}
	if !auth.ValidOpaqueToken(created.Code) {
		t.Fatalf("code %q is not a valid high-entropy opaque token", created.Code)
	}
	wantExp := t0.Add(2 * time.Minute)
	if !created.ExpiresAt.Equal(wantExp) {
		t.Fatalf("expires_at = %v, want %v", created.ExpiresAt, wantExp)
	}

	// 5. Exchange at T0 + 1m59s succeeds and returns standard outpost-mobile tokens.
	ti.Clock.Advance(1*time.Minute + 59*time.Second)
	const secretDeviceName = "Maya's iPhone 16 Pro"
	exResp, exBody := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     created.Code,
		"device_name":              secretDeviceName,
		"device_platform":          "iOS",
		"app_version":              "0.2.0-dev",
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, exResp, exBody, http.StatusOK, "")
	if cc := exResp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("exchange Cache-Control = %q, want no-store", cc)
	}
	tokens := decodeOAuthTokens(t, exBody)
	if tokens.TokenType != "Bearer" || tokens.ExpiresIn != 900 || tokens.AccessToken == "" || tokens.RefreshToken == "" {
		t.Fatalf("unexpected OAuth tokens: %+v", tokens)
	}
	if !strings.HasPrefix(tokens.FamilyID, "oaf_") {
		t.Fatalf("family_id = %q, want oaf_* prefix", tokens.FamilyID)
	}
	if tokens.Scope != auth.MobilePairingScopes {
		t.Fatalf("scope = %q, want %q", tokens.Scope, auth.MobilePairingScopes)
	}

	// Verify DB row for mobile family: session_id IS NULL, no idle/absolute expiry, sanitized metadata.
	var (
		clientID, devName, devPlatform, appVer string
		sessID, idleExp, absExp                *string
	)
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT client_id, session_id, idle_expires_at, absolute_expires_at, device_name, device_platform, app_version
		FROM oauth_families WHERE id = ?`, tokens.FamilyID,
	).Scan(&clientID, &sessID, &idleExp, &absExp, &devName, &devPlatform, &appVer); err != nil {
		t.Fatalf("query mobile oauth_families row: %v", err)
	}
	if clientID != auth.ClientIDMobile || sessID != nil || idleExp != nil || absExp != nil {
		t.Fatalf("family row = client=%q sess=%v idle=%v abs=%v, want outpost-mobile with NULL session/expiry", clientID, sessID, idleExp, absExp)
	}
	if devName != secretDeviceName || devPlatform != "ios" || appVer != "0.2.0-dev" {
		t.Fatalf("family metadata = (%q, %q, %q), want (%q, %q, %q)", devName, devPlatform, appVer, secretDeviceName, "ios", "0.2.0-dev")
	}

	// Returned mobile Bearer token works on /api/v1/me, cannot call Admin routes,
	// and cannot pass step-up to mint another Mobile Pairing code.
	meResp, meBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		"Authorization": "Bearer " + tokens.AccessToken,
	})
	assertAccountStatus(t, meResp, meBody, http.StatusOK, "")
	var meProfile httpapi.UserProfileResponse
	if err := json.Unmarshal(meBody, &meProfile); err != nil || meProfile.ID != admin.ID {
		t.Fatalf("paired /api/v1/me = %+v (err=%v), want admin %q", meProfile, err, admin.ID)
	}
	adminResp, adminBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/admin/users", nil, nil, map[string]string{
		"Authorization": "Bearer " + tokens.AccessToken,
	})
	assertAccountStatus(t, adminResp, adminBody, http.StatusForbidden, "insufficient_scope")

	bearerCreateResp, bearerCreateBody := doJSONReq(t, ti, http.MethodPost, mobilePairingCreatePath, nil, nil, map[string]string{
		"Authorization": "Bearer " + tokens.AccessToken,
	})
	assertAccountStatus(t, bearerCreateResp, bearerCreateBody, http.StatusForbidden, "step_up_required")

	// 6. Exchange at T0 + 2m01s fails cleanly with 401 invalid_pairing_code and Cache-Control: no-store.
	expiredCode := createMobilePairingHTTP(t, ti, session, nil)
	ti.Clock.Advance(2*time.Minute + 1*time.Second)
	expResp, expBody := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     expiredCode.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, expResp, expBody, http.StatusUnauthorized, "invalid_pairing_code")
	if cc := expResp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("expired exchange Cache-Control = %q, want no-store", cc)
	}

	// Exact boundary (T0 + 2m00s) is also expired (expires_at > now).
	boundaryCode := createMobilePairingHTTP(t, ti, session, nil)
	ti.Clock.Advance(2 * time.Minute)
	bResp, bBody := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     boundaryCode.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, bResp, bBody, http.StatusUnauthorized, "invalid_pairing_code")

	// 7. PruneExpiredAuthState preserves unexpired pairing codes and deletes expired ones.
	_ = createMobilePairingHTTP(t, ti, session, nil)
	ti.Clock.Advance(1 * time.Minute)
	if _, err := ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState (unexpired): %v", err)
	}
	var remainingCodes int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM mobile_pairing_codes`).Scan(&remainingCodes); err != nil {
		t.Fatalf("count live mobile_pairing_codes: %v", err)
	}
	if remainingCodes != 1 {
		t.Fatalf("live mobile_pairing_codes after prune = %d, want 1", remainingCodes)
	}
	ti.Clock.Advance(1*time.Minute + 1*time.Second)
	if _, err := ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState (expired): %v", err)
	}
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM mobile_pairing_codes`).Scan(&remainingCodes); err != nil {
		t.Fatalf("count expired mobile_pairing_codes: %v", err)
	}
	if remainingCodes != 0 {
		t.Fatalf("remaining expired mobile_pairing_codes after prune = %d, want 0", remainingCodes)
	}

	// 8. Verify non-secret audit logs exist, have labels, and never leak secrets or device_name.
	rows, err := ti.DB.Reader().QueryContext(t.Context(), `
		SELECT action, metadata_json FROM audit_logs
		WHERE action IN (?, ?)`,
		auth.AuditActionMobilePairingCreated, auth.AuditActionMobilePairingRedeemed,
	)
	if err != nil {
		t.Fatalf("query pairing audit logs: %v", err)
	}
	defer func() { _ = rows.Close() }()
	seenActions := map[string]int{}
	forbidden := []string{created.Code, tokens.AccessToken, tokens.RefreshToken, secretDeviceName}
	for rows.Next() {
		var action, metaJSON string
		if err := rows.Scan(&action, &metaJSON); err != nil {
			t.Fatalf("scan audit row: %v", err)
		}
		if !auditaction.Known(action) {
			t.Fatalf("audit action %q missing label in auditaction", action)
		}
		seenActions[action]++
		for _, secret := range forbidden {
			if strings.Contains(metaJSON, secret) {
				t.Fatalf("audit metadata for %s leaked forbidden string %q: %s", action, secret, metaJSON)
			}
		}
	}
	if seenActions[auth.AuditActionMobilePairingCreated] == 0 || seenActions[auth.AuditActionMobilePairingRedeemed] != 1 {
		t.Fatalf("unexpected pairing audit action counts: %+v", seenActions)
	}
}

func TestMobilePairingConcurrentDoubleRedemptionAllowsOneWinner(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	const password = "correct horse battery staple"
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)

	created := createMobilePairingHTTP(t, ti, session, nil)

	payloadBytes, err := json.Marshal(map[string]any{
		"code":                     created.Code,
		"device_name":              "Racer Phone",
		"device_platform":          "ios",
		"mobile_protocol_revision": version.MobileProtocolRevision,
	})
	if err != nil {
		t.Fatalf("marshal exchange payload: %v", err)
	}

	const racers = 8
	start := make(chan struct{})
	var wg sync.WaitGroup
	errs := make([]error, racers)
	statuses := make([]int, racers)
	familyIDs := make([]string, racers)
	ctx := t.Context()

	for i := range racers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			req, rerr := http.NewRequestWithContext(ctx, http.MethodPost, ti.URL+mobilePairingExchangePath, bytes.NewReader(payloadBytes))
			if rerr != nil {
				errs[idx] = rerr
				return
			}
			req.Header.Set("Content-Type", "application/json")
			resp, rerr := ti.Client.Do(req)
			if rerr != nil {
				errs[idx] = rerr
				return
			}
			body, rerr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if rerr != nil {
				errs[idx] = rerr
				return
			}
			statuses[idx] = resp.StatusCode
			if resp.StatusCode == http.StatusOK {
				var tok auth.OAuthTokens
				if uerr := json.Unmarshal(body, &tok); uerr == nil {
					familyIDs[idx] = tok.FamilyID
				}
			}
		}(i)
	}
	close(start)
	wg.Wait()

	winners := 0
	rejections := 0
	var winningFamily string
	for i := range racers {
		if errs[i] != nil {
			t.Fatalf("racer %d request failed: %v", i, errs[i])
		}
		switch statuses[i] {
		case http.StatusOK:
			winners++
			winningFamily = familyIDs[i]
		case http.StatusUnauthorized:
			rejections++
		default:
			t.Fatalf("racer %d got unexpected status %d", i, statuses[i])
		}
	}
	if winners != 1 || rejections != racers-1 || !strings.HasPrefix(winningFamily, "oaf_") {
		t.Fatalf("concurrent double-redemption = winners:%d rejections:%d family:%q, want winners:1 rejections:%d", winners, rejections, winningFamily, racers-1)
	}

	// Sequential replay after redemption also fails.
	replayResp, replayBody := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     created.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, replayResp, replayBody, http.StatusUnauthorized, "invalid_pairing_code")

	var familyCount int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_families WHERE client_id = ?`, auth.ClientIDMobile).Scan(&familyCount); err != nil {
		t.Fatalf("count oauth_families: %v", err)
	}
	if familyCount != 1 {
		t.Fatalf("oauth_families count = %d, want 1", familyCount)
	}
}

func TestMobilePairingProtocolRevisionCheckedBeforeConsumption(t *testing.T) {
	t.Parallel()

	var minRev atomic.Int64
	minRev.Store(2)
	ti := testutil.NewTestInstance(t, testutil.WithMobileProtocolPolicy(func() version.MobileProtocolPolicy {
		m := int(minRev.Load())
		return version.MobileProtocolPolicy{Current: 2, Min: m, Warn: 2}
	}))
	const password = "correct horse battery staple"
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)

	created := createMobilePairingHTTP(t, ti, session, nil)

	// 1. Missing revision (neither header nor JSON field) -> 426 app_too_old without consuming code.
	resp, body := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code": created.Code,
	}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusUpgradeRequired, httpapi.CodeAppTooOld)
	var prob httpapi.Problem
	if err := json.Unmarshal(body, &prob); err != nil || prob.MinMobileProtocolRevision != 2 {
		t.Fatalf("app_too_old problem = %+v (err=%v, body=%s), want min_mobile_protocol_revision=2", prob, err, body)
	}

	// 2. Stale revision via X-Outpost-Mobile-Protocol header -> 426 app_too_old without consuming code.
	resp, body = exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code": created.Code,
	}, nil, map[string]string{httpapi.HeaderMobileProtocolRevision: "1"})
	assertAccountStatus(t, resp, body, http.StatusUpgradeRequired, httpapi.CodeAppTooOld)

	// 3. Stale revision via JSON body -> 426 app_too_old without consuming code.
	resp, body = exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     created.Code,
		"mobile_protocol_revision": 1,
	}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusUpgradeRequired, httpapi.CodeAppTooOld)

	// 4. Conflicting header (2) and body (1) -> 400 invalid_request without consuming code.
	resp, body = exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     created.Code,
		"mobile_protocol_revision": 1,
	}, nil, map[string]string{httpapi.HeaderMobileProtocolRevision: "2"})
	assertAccountStatus(t, resp, body, http.StatusBadRequest, "invalid_request")

	// 5. Updating to revision 2 succeeds using the EXACT SAME pairing code!
	resp, body = exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code": created.Code,
	}, nil, map[string]string{httpapi.HeaderMobileProtocolRevision: "2"})
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tokens := decodeOAuthTokens(t, body)
	if tokens.AccessToken == "" || tokens.FamilyID == "" {
		t.Fatalf("expected valid tokens after upgrading protocol revision, got %+v", tokens)
	}
}

func TestMobilePairingRegenerationInvalidatesPriorCodeOnlyForSameUser(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	const password = "correct horse battery staple"
	_, adminSession := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)
	createUserByAdminHTTP(t, ti, adminSession, "bob@example.test", "bob", password)
	bobSession := loginAccount(t, ti, "bob", password)

	code1 := createMobilePairingHTTP(t, ti, adminSession, nil)
	bobCode := createMobilePairingHTTP(t, ti, bobSession, nil)
	code2 := createMobilePairingHTTP(t, ti, adminSession, nil)

	// Admin's first code was invalidated by regeneration.
	r1, b1 := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     code1.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, r1, b1, http.StatusUnauthorized, "invalid_pairing_code")

	// Admin's second code and Bob's code both succeed.
	r2, b2 := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     code2.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, r2, b2, http.StatusOK, "")

	rBob, bBob := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     bobCode.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, rBob, bBob, http.StatusOK, "")
}

func TestMobilePairingPasswordChangeUntickedAndTicked(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	const (
		pw1 = "correct horse battery staple"
		pw2 = "second horse battery staple"
		pw3 = "third horse battery staple!"
	)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", pw1)

	// Pair phone1 before password change.
	code1 := createMobilePairingHTTP(t, ti, session, nil)
	r1, b1 := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     code1.Code,
		"device_name":              "Already Paired Phone",
		"device_platform":          "ios",
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, r1, b1, http.StatusOK, "")
	phone1 := decodeOAuthTokens(t, b1)

	// Create unused pairing code2, then change password UNTICKED (revoke_other_sessions: false).
	code2 := createMobilePairingHTTP(t, ti, session, nil)
	cpResp, cpBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/password", map[string]any{
		"current_password":      pw1,
		"new_password":          pw2,
		"revoke_other_sessions": false,
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, cpResp, cpBody, http.StatusNoContent, "")

	// Unused code2 MUST be invalidated even when revoke_other_sessions is false.
	r2, b2 := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     code2.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, r2, b2, http.StatusUnauthorized, "invalid_pairing_code")

	// Already-paired phone1 MUST remain signed in on unticked password change.
	meResp, meBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		"Authorization": "Bearer " + phone1.AccessToken,
	})
	assertAccountStatus(t, meResp, meBody, http.StatusOK, "")

	// Now create unused code3, then change password TICKED (revoke_other_sessions: true).
	stepUpAccount(t, ti, session, pw2)
	code3 := createMobilePairingHTTP(t, ti, session, nil)
	cp2Resp, cp2Body := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/password", map[string]any{
		"current_password":      pw2,
		"new_password":          pw3,
		"revoke_other_sessions": true,
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, cp2Resp, cp2Body, http.StatusNoContent, "")

	// Unused code3 MUST be invalidated.
	r3, b3 := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     code3.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, r3, b3, http.StatusUnauthorized, "invalid_pairing_code")

	// Already-paired phone1 MUST now be revoked on ticked password change.
	me2Resp, me2Body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		"Authorization": "Bearer " + phone1.AccessToken,
	})
	assertAccountStatus(t, me2Resp, me2Body, http.StatusUnauthorized, "unauthenticated")
}

func TestMobilePairingCreatorBrowserLogoutInvalidatesUnusedCodeOnly(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	const password = "correct horse battery staple"
	_, browser1 := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)

	// Pair phone1 from browser1.
	code1 := createMobilePairingHTTP(t, ti, browser1, nil)
	r1, b1 := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     code1.Code,
		"device_name":              "Phone Before Logout",
		"device_platform":          "android",
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, r1, b1, http.StatusOK, "")
	phone1 := decodeOAuthTokens(t, b1)

	// Create unused pairing code2 from browser1, then log out browser1.
	code2 := createMobilePairingHTTP(t, ti, browser1, nil)
	logoutResp, logoutBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, browser1, sameOriginHeaders(ti))
	assertAccountStatus(t, logoutResp, logoutBody, http.StatusNoContent, "")

	// Unused code2 MUST fail after creator browser logout.
	r2, b2 := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     code2.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, r2, b2, http.StatusUnauthorized, "invalid_pairing_code")

	// Already-paired phone1 MUST remain signed in and able to refresh after browser1 logout!
	meResp, meBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		"Authorization": "Bearer " + phone1.AccessToken,
	})
	assertAccountStatus(t, meResp, meBody, http.StatusOK, "")

	status, refreshed := oauthPostWithHeaders(t, ti, "token", url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {auth.ClientIDMobile},
		"refresh_token": {phone1.RefreshToken},
		"attempt_id":    {"att-post-logout-1"},
	}, map[string]string{httpapi.HeaderMobileProtocolRevision: strconv.Itoa(version.MobileProtocolRevision)})
	if status != http.StatusOK || refreshed.Access == "" || refreshed.Refresh == "" || refreshed.FamilyID != phone1.FamilyID {
		t.Fatalf("refresh after creator browser logout = (%d, %+v), want 200 on family %q", status, refreshed, phone1.FamilyID)
	}

	// Remote session revocation (DELETE /api/v1/me/sessions/{id}) also invalidates
	// an unused pairing code created by that revoked browser session.
	browser2 := loginAccount(t, ti, "admin", password)
	browser3 := loginAccount(t, ti, "admin", password)
	// List sessions from browser3 to find browser2's session ID.
	listResp, listBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/sessions", nil, browser3, nil)
	assertAccountStatus(t, listResp, listBody, http.StatusOK, "")
	var sessPage struct {
		Items []httpapi.SessionResponse `json:"items"`
	}
	if err := json.Unmarshal(listBody, &sessPage); err != nil {
		t.Fatalf("decode sessions: %v", err)
	}
	var browser2ID string
	for _, s := range sessPage.Items {
		if !s.Current {
			browser2ID = s.ID
			break
		}
	}
	if browser2ID == "" {
		t.Fatalf("could not find non-current browser2 session in %+v", sessPage.Items)
	}
	codeFromBrowser2 := createMobilePairingHTTP(t, ti, browser2, nil)
	revResp, revBody := doJSONReq(t, ti, http.MethodDelete, "/api/v1/me/sessions/"+browser2ID, nil, browser3, sameOriginHeaders(ti))
	assertAccountStatus(t, revResp, revBody, http.StatusNoContent, "")

	rRev, bRev := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     codeFromBrowser2.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, rRev, bRev, http.StatusUnauthorized, "invalid_pairing_code")
}

func TestMobilePairingCrossUserRedemptionRejectedAndWorkspaceIsolated(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	const password = "correct horse battery staple"
	_, adminSession := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)
	aliceID := createUserByAdminHTTP(t, ti, adminSession, "alice@example.test", "alice", password)
	createUserByAdminHTTP(t, ti, adminSession, "bob@example.test", "bob", password)

	aliceSession := loginAccount(t, ti, "alice", password)
	bobSession := loginAccount(t, ti, "bob", password)

	// Create a private note in Bob's Workspace to verify Alice's paired phone cannot read it.
	noteResp, noteBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/notes", map[string]any{
		"name":    "bob-secret-note.md",
		"content": "top secret bob content",
	}, bobSession, sameOriginHeaders(ti))
	assertAccountStatus(t, noteResp, noteBody, http.StatusCreated, "")
	var bobNote struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(noteBody, &bobNote); err != nil || bobNote.ID == "" {
		t.Fatalf("decode bob note: err=%v body=%s", err, noteBody)
	}

	// Pair Bob's phone so we can also test cross-User Bearer redemption.
	bobCode := createMobilePairingHTTP(t, ti, bobSession, nil)
	bobExResp, bobExBody := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     bobCode.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, bobExResp, bobExBody, http.StatusOK, "")
	bobPhone := decodeOAuthTokens(t, bobExBody)

	// Alice generates a pairing code.
	aliceCode := createMobilePairingHTTP(t, ti, aliceSession, nil)

	// 1. Bob (authenticated via Bob's browser session cookie) tries to redeem Alice's code:
	// MUST be rejected WITHOUT consuming Alice's code!
	rCrossCookie, bCrossCookie := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     aliceCode.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, bobSession, nil)
	assertAccountStatus(t, rCrossCookie, bCrossCookie, http.StatusUnauthorized, "invalid_pairing_code")

	// 2. Bob (authenticated via Bob's mobile Bearer token) tries to redeem Alice's code:
	// MUST be rejected WITHOUT consuming Alice's code!
	rCrossBearer, bCrossBearer := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     aliceCode.Code,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, map[string]string{
		"Authorization": "Bearer " + bobPhone.AccessToken,
	})
	assertAccountStatus(t, rCrossBearer, bCrossBearer, http.StatusUnauthorized, "invalid_pairing_code")

	// 3. Bob logging out does NOT affect Alice's unused pairing code.
	bobLogoutResp, bobLogoutBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, bobSession, sameOriginHeaders(ti))
	assertAccountStatus(t, bobLogoutResp, bobLogoutBody, http.StatusNoContent, "")

	// 4. Alice's unauthenticated phone redeems Alice's code cleanly.
	rAlice, bAlice := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     aliceCode.Code,
		"device_name":              "Alice Phone",
		"device_platform":          "ios",
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, nil)
	assertAccountStatus(t, rAlice, bAlice, http.StatusOK, "")
	alicePhone := decodeOAuthTokens(t, bAlice)

	// Alice's paired phone resolves strictly to Alice and cannot access Bob's note.
	meResp, meBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		"Authorization": "Bearer " + alicePhone.AccessToken,
	})
	assertAccountStatus(t, meResp, meBody, http.StatusOK, "")
	var meProfile httpapi.UserProfileResponse
	if err := json.Unmarshal(meBody, &meProfile); err != nil || meProfile.ID != aliceID {
		t.Fatalf("alice phone /api/v1/me = %+v (err=%v), want alice %q", meProfile, err, aliceID)
	}
	bobNoteResp, bobNoteBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/notes/"+bobNote.ID, nil, nil, map[string]string{
		"Authorization": "Bearer " + alicePhone.AccessToken,
	})
	assertAccountStatus(t, bobNoteResp, bobNoteBody, http.StatusNotFound, "not_found")
}

func TestMobilePairingExchangeRateLimitingAndHTTPSEnforcement(t *testing.T) {
	t.Parallel()

	t.Run("per-IP rate limit with clock window recovery", func(t *testing.T) {
		t.Parallel()

		ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32,::1/128",
		}))
		const password = "correct horse battery staple"
		_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)

		for i := range auth.DefaultMobilePairingExchangeIPLimit {
			resp, body := exchangeMobilePairingHTTP(t, ti, map[string]any{
				"code":                     "not-a-valid-pairing-code",
				"mobile_protocol_revision": version.MobileProtocolRevision,
			}, nil, map[string]string{"X-Forwarded-For": "203.0.113.10"})
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("attempt %d status = %d, want 401; body=%s", i+1, resp.StatusCode, body)
			}
		}

		// Next attempt from the same IP is rate limited with Retry-After and Cache-Control: no-store.
		validCode := createMobilePairingHTTP(t, ti, session, nil)
		rlResp, rlBody := exchangeMobilePairingHTTP(t, ti, map[string]any{
			"code":                     validCode.Code,
			"mobile_protocol_revision": version.MobileProtocolRevision,
		}, nil, map[string]string{"X-Forwarded-For": "203.0.113.10"})
		assertAccountStatus(t, rlResp, rlBody, http.StatusTooManyRequests, "rate_limited")
		if rlResp.Header.Get("Retry-After") == "" {
			t.Fatalf("expected Retry-After header on 429 response")
		}
		if cc := rlResp.Header.Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("429 Cache-Control = %q, want no-store", cc)
		}

		// A different client IP is unaffected and redeems validCode cleanly (proving 429 did not consume it).
		otherResp, otherBody := exchangeMobilePairingHTTP(t, ti, map[string]any{
			"code":                     validCode.Code,
			"mobile_protocol_revision": version.MobileProtocolRevision,
		}, nil, map[string]string{"X-Forwarded-For": "203.0.113.11"})
		assertAccountStatus(t, otherResp, otherBody, http.StatusOK, "")

		// Advance clock past sliding window; original IP recovers.
		ti.Clock.Advance(auth.DefaultMobilePairingExchangeWindow + time.Second)
		stepUpAccount(t, ti, session, password)
		recoveredCode := createMobilePairingHTTP(t, ti, session, nil)
		recResp, recBody := exchangeMobilePairingHTTP(t, ti, map[string]any{
			"code":                     recoveredCode.Code,
			"mobile_protocol_revision": version.MobileProtocolRevision,
		}, nil, map[string]string{"X-Forwarded-For": "203.0.113.10"})
		assertAccountStatus(t, recResp, recBody, http.StatusOK, "")
	})

	t.Run("HTTPS enforcement under enforce mode and canonical public URL", func(t *testing.T) {
		t.Parallel()

		ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":        "https://outpost.example",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1/32,::1/128",
		}))
		const password = "correct horse battery staple"
		_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)

		httpsHeaders := map[string]string{
			"X-Forwarded-Proto": "https",
			"X-Forwarded-For":   "198.51.100.7",
		}
		created := createMobilePairingHTTP(t, ti, session, httpsHeaders)
		if created.InstanceURL != "https://outpost.example" {
			t.Fatalf("instance_url = %q, want https://outpost.example", created.InstanceURL)
		}

		plainSrv := httptest.NewServer(ti.Instance.Handler())
		t.Cleanup(plainSrv.Close)
		plainClient := &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}

		// Plain HTTP request to public exchange endpoint is refused with 403 https_required
		// WITHOUT consuming the pairing code.
		httpResp, httpBody := doRawHTTP(t, plainClient, http.MethodPost, plainSrv.URL+mobilePairingExchangePath, map[string]any{
			"code":                     created.Code,
			"mobile_protocol_revision": version.MobileProtocolRevision,
		}, nil, map[string]string{
			"X-Forwarded-Proto": "http",
			"X-Forwarded-For":   "198.51.100.7",
		})
		assertAccountStatus(t, httpResp, httpBody, http.StatusForbidden, "https_required")

		// Verified HTTPS via trusted proxy succeeds using the exact same code.
		okResp, okBody := doRawHTTP(t, plainClient, http.MethodPost, plainSrv.URL+mobilePairingExchangePath, map[string]any{
			"code":                     created.Code,
			"mobile_protocol_revision": version.MobileProtocolRevision,
		}, nil, httpsHeaders)
		assertAccountStatus(t, okResp, okBody, http.StatusOK, "")
	})
}

package app_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

func loginWithMetaHTTP(t *testing.T, ti *testutil.TestInstance, identifier, password, userAgent, xff string) (*http.Cookie, string) {
	t.Helper()
	headers := map[string]string{}
	if userAgent != "" {
		headers["User-Agent"] = userAgent
	}
	if xff != "" {
		headers["X-Forwarded-For"] = xff
	}
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"identifier": identifier,
		"password":   password,
	}, nil, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var out struct {
		Session httpapi.SessionResponse `json:"session"`
	}
	if err := json.Unmarshal(body, &out); err != nil || out.Session.ID == "" {
		t.Fatalf("decode login session: err=%v body=%s", err, body)
	}
	cookie := findCookie(resp, apiclient.SessionCookieName(ti))
	if cookie == nil {
		t.Fatalf("login did not set session cookie")
	}
	return cookie, out.Session.ID
}

func listDevicesHTTP(t *testing.T, ti *testutil.TestInstance, query string, cookie *http.Cookie, headers map[string]string) pagination.Page[httpapi.DeviceResponse] {
	t.Helper()
	path := devicePath
	if query != "" {
		path += "?" + query
	}
	resp, body := doJSONReq(t, ti, http.MethodGet, path, nil, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("GET %s Cache-Control = %q, want no-store", path, cc)
	}
	var page pagination.Page[httpapi.DeviceResponse]
	if err := json.Unmarshal(body, &page); err != nil {
		t.Fatalf("decode GET %s: %v (%s)", path, err, body)
	}
	return page
}

func pairMobileDeviceHTTP(t *testing.T, ti *testutil.TestInstance, session *http.Cookie, name, platform, appVersion, xff string) auth.OAuthTokens {
	t.Helper()
	pairing := createMobilePairingHTTP(t, ti, session, nil)
	headers := map[string]string{}
	if xff != "" {
		headers["X-Forwarded-For"] = xff
	}
	resp, body := exchangeMobilePairingHTTP(t, ti, map[string]any{
		"code":                     pairing.Code,
		"device_name":              name,
		"device_platform":          platform,
		"app_version":              appVersion,
		"mobile_protocol_revision": version.MobileProtocolRevision,
	}, nil, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeOAuthTokens(t, body)
}

func openSessionEvents(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) *http.Response {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatalf("new session SSE request: %v", err)
	}
	req.AddCookie(cookie)
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("open session SSE stream: %v", err)
	}
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "text/event-stream" {
		resp.Body.Close()
		t.Fatalf("session SSE status=%d content-type=%q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func assertSingleOAuthActionAudit(t *testing.T, ti *testutil.TestInstance, familyID, wantAction, wantReason, wantClientID, wantPlatform, wantActorType, wantActorID, wantClientIP string, forbiddenSecrets ...string) {
	t.Helper()
	rows, err := ti.DB.Reader().QueryContext(t.Context(), `
		SELECT actor_type, actor_id, action, target_type, target_id, COALESCE(client_ip, ''), metadata_json
		FROM audit_logs
		WHERE target_type = 'oauth_family' AND target_id = ? AND action = ?`,
		familyID, wantAction,
	)
	if err != nil {
		t.Fatalf("query audit_logs for %s (%s): %v", familyID, wantAction, err)
	}
	defer rows.Close()
	type rowData struct {
		actorType, actorID, action, targetType, targetID, clientIP, metaRaw string
		meta                                                                map[string]any
	}
	var got []rowData
	for rows.Next() {
		var r rowData
		if err := rows.Scan(&r.actorType, &r.actorID, &r.action, &r.targetType, &r.targetID, &r.clientIP, &r.metaRaw); err != nil {
			t.Fatalf("scan audit_logs: %v", err)
		}
		if err := json.Unmarshal([]byte(r.metaRaw), &r.meta); err != nil {
			t.Fatalf("unmarshal audit metadata %q: %v", r.metaRaw, err)
		}
		got = append(got, r)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate audit_logs: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("audit entries for %s (%s) = %d, want 1 (%+v)", familyID, wantAction, len(got), got)
	}
	e := got[0]
	if e.actorType != wantActorType || e.actorID != wantActorID || e.clientIP != wantClientIP {
		t.Fatalf("audit entry actor/ip = (%q, %q, %q), want (%q, %q, %q)", e.actorType, e.actorID, e.clientIP, wantActorType, wantActorID, wantClientIP)
	}
	if e.meta["family_id"] != familyID || e.meta["client_id"] != wantClientID || e.meta["reason"] != wantReason {
		t.Fatalf("audit metadata = %+v, want family_id=%q client_id=%q reason=%q", e.meta, familyID, wantClientID, wantReason)
	}
	if wantPlatform != "" && e.meta["device_platform"] != wantPlatform {
		t.Fatalf("audit device_platform = %v, want %q", e.meta["device_platform"], wantPlatform)
	}
	for _, secret := range forbiddenSecrets {
		if secret != "" && strings.Contains(e.metaRaw, secret) {
			t.Fatalf("audit metadata for %s leaked forbidden string %q: %s", familyID, secret, e.metaRaw)
		}
	}
}

func TestMobileDevicesListPaginationAndCurrentMarker(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
	}))
	const password = "correct horse battery staple"
	_, adminSess1Cookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)

	// 1. Both /api/v1/meta and /api/v1/me/capabilities advertise unified_devices.
	for _, path := range []string{"/api/v1/meta", "/api/v1/me/capabilities"} {
		var cookie *http.Cookie
		if path == "/api/v1/me/capabilities" {
			cookie = adminSess1Cookie
		}
		resp, body := doJSONReq(t, ti, http.MethodGet, path, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		var caps struct {
			Capabilities []string `json:"capabilities"`
		}
		if err := json.Unmarshal(body, &caps); err != nil {
			t.Fatalf("decode %s: %v", path, err)
		}
		if !slices.Contains(caps.Capabilities, "unified_devices") {
			t.Fatalf("%s capabilities = %v, missing unified_devices", path, caps.Capabilities)
		}
	}

	// Capture initial session ID from untouched /api/v1/me/sessions.
	sessResp, sessBody := doJSONReq(t, ti, http.MethodGet, sessionPath, nil, adminSess1Cookie, nil)
	assertAccountStatus(t, sessResp, sessBody, http.StatusOK, "")
	var initSessions pagination.Page[httpapi.SessionResponse]
	if err := json.Unmarshal(sessBody, &initSessions); err != nil || len(initSessions.Items) != 1 {
		t.Fatalf("initial /me/sessions = %+v (err=%v)", initSessions, err)
	}
	sess1ID := initSessions.Items[0].ID

	// 2. Create mixed browser sessions and mobile sign-ins (both system-browser OAuth
	// and Mobile Pairing), including a same-timestamp browser + mobile pair at T0 + 2m.
	ti.Clock.Advance(1 * time.Minute)
	_, sess2ID := loginWithMetaHTTP(t, ti, "admin", password, "Firefox/134.0", "198.51.100.2")

	ti.Clock.Advance(1 * time.Minute)
	mobOAuth, _ := exchangeMobileOAuthWithMeta(t, ti, adminSess1Cookie, "Maya's iPhone 16", "ios")
	_, sess3ID := loginWithMetaHTTP(t, ti, "admin", password, "Safari/18.2", "198.51.100.3")

	ti.Clock.Advance(1 * time.Minute)
	mobPaired := pairMobileDeviceHTTP(t, ti, adminSess1Cookie, "Work Pixel 9", "android", "0.2.0", "198.51.100.40")

	// Also mint a desktop OAuth family (outpost-desktop) — must NOT appear in /me/devices.
	deskStatus, deskTokens := oauthPost(t, ti, "token", oauthCode(t, ti, adminSess1Cookie, "workspace:read offline_access"))
	if deskStatus != http.StatusOK || deskTokens.FamilyID == "" {
		t.Fatalf("desktop OAuth exchange = (%d, %+v)", deskStatus, deskTokens)
	}

	// Expected order: (created_at DESC, id DESC). At T0+2m, ses_* > oaf_*.
	wantOrder := []string{mobPaired.FamilyID, sess3ID, mobOAuth.FamilyID, sess2ID, sess1ID}

	// 3. Browser caller sees all 5 active devices with exact fields, nullable expiries,
	// and ONLY its own browser session marked is_current=true.
	browserPage := listDevicesHTTP(t, ti, "", adminSess1Cookie, nil)
	if browserPage.HasMore || browserPage.NextCursor != nil {
		t.Fatalf("browser full page HasMore=%v NextCursor=%v", browserPage.HasMore, browserPage.NextCursor)
	}
	gotIDs := make([]string, 0, len(browserPage.Items))
	byID := make(map[string]httpapi.DeviceResponse, len(browserPage.Items))
	for _, item := range browserPage.Items {
		gotIDs = append(gotIDs, item.ID)
		byID[item.ID] = item
	}
	if !slices.Equal(gotIDs, wantOrder) {
		t.Fatalf("GET /api/v1/me/devices order = %v, want %v", gotIDs, wantOrder)
	}
	if _, leaked := byID[deskTokens.FamilyID]; leaked {
		t.Fatalf("desktop OAuth family %s leaked into /api/v1/me/devices", deskTokens.FamilyID)
	}
	if d := byID[sess1ID]; d.Kind != auth.DeviceKindBrowser || !d.IsCurrent || d.IdleExpiresAt == nil || d.AbsoluteExpiresAt == nil || d.Platform != "" {
		t.Fatalf("browser sess1 device = %+v", d)
	}
	if d := byID[mobPaired.FamilyID]; d.Kind != auth.DeviceKindMobile || d.IsCurrent || d.Name != "Work Pixel 9" || d.Platform != "android" || d.AppVersion != "0.2.0" || d.ClientIP != "198.51.100.40" || d.IdleExpiresAt != nil || d.AbsoluteExpiresAt != nil {
		t.Fatalf("mobile paired device = %+v", d)
	}

	// Verify /api/v1/me/sessions stays untouched and returns ONLY browser sessions (no oaf_*).
	sessResp, sessBody = doJSONReq(t, ti, http.MethodGet, sessionPath, nil, adminSess1Cookie, nil)
	assertAccountStatus(t, sessResp, sessBody, http.StatusOK, "")
	var onlySessions pagination.Page[httpapi.SessionResponse]
	if err := json.Unmarshal(sessBody, &onlySessions); err != nil {
		t.Fatalf("decode /me/sessions: %v", err)
	}
	if len(onlySessions.Items) != 3 {
		t.Fatalf("/me/sessions count = %d, want 3 browser sessions only", len(onlySessions.Items))
	}
	for _, s := range onlySessions.Items {
		if !strings.HasPrefix(s.ID, "ses_") {
			t.Fatalf("/me/sessions returned non-session ID %q", s.ID)
		}
	}

	// 4. Mobile Bearer caller sees the exact same list with ONLY its own oaf_* marked is_current=true.
	mobPage := listDevicesHTTP(t, ti, "", nil, bearer(mobPaired.AccessToken))
	for _, item := range mobPage.Items {
		wantCurrent := item.ID == mobPaired.FamilyID
		if item.IsCurrent != wantCurrent {
			t.Fatalf("mobile caller device %s is_current=%v, want %v", item.ID, item.IsCurrent, wantCurrent)
		}
	}

	// 5. Keyset pagination (limit=2) splits the same-timestamp (sess3ID, mobOAuth) pair
	// cleanly across page boundaries with zero duplicates and zero skips.
	var walked []string
	cursor := ""
	pageCount := 0
	for {
		q := url.Values{"limit": {"2"}}
		if cursor != "" {
			q.Set("cursor", cursor)
		}
		p := listDevicesHTTP(t, ti, q.Encode(), nil, bearer(mobOAuth.Access))
		pageCount++
		for _, item := range p.Items {
			walked = append(walked, item.ID)
		}
		if !p.HasMore {
			if p.NextCursor != nil {
				t.Fatalf("final page returned non-nil next_cursor %q", *p.NextCursor)
			}
			break
		}
		if p.NextCursor == nil || *p.NextCursor == "" {
			t.Fatalf("page %d has_more=true with empty next_cursor", pageCount)
		}
		cursor = *p.NextCursor
	}
	if pageCount != 3 || !slices.Equal(walked, wantOrder) {
		t.Fatalf("paginated walk (pages=%d) = %v, want (3, %v)", pageCount, walked, wantOrder)
	}

	// Invalid cursor returns 422 invalid_cursor.
	badCurResp, badCurBody := doJSONReq(t, ti, http.MethodGet, devicePath+"?cursor=!!!not-valid!!!", nil, adminSess1Cookie, nil)
	assertAccountStatus(t, badCurResp, badCurBody, http.StatusUnprocessableEntity, "invalid_cursor")

	// 6. Refreshing a mobile device updates last_seen_at and client_ip shown in /me/devices.
	ti.Clock.Advance(10 * time.Minute)
	refreshTime := ti.Clock.Now().UTC()
	refStatus, refreshed := oauthPostWithHeaders(t, ti, "token", mobileRefreshForm(mobPaired.RefreshToken, "att-dev-refresh-1"), map[string]string{
		"X-Forwarded-For": "203.0.113.77",
	})
	if refStatus != http.StatusOK || refreshed.Access == "" {
		t.Fatalf("mobile refresh = (%d, %+v)", refStatus, refreshed)
	}
	afterRefresh := listDevicesHTTP(t, ti, "", nil, bearer(refreshed.Access))
	var foundRefreshed *httpapi.DeviceResponse
	for i := range afterRefresh.Items {
		if afterRefresh.Items[i].ID == mobPaired.FamilyID {
			foundRefreshed = &afterRefresh.Items[i]
			break
		}
	}
	if foundRefreshed == nil || foundRefreshed.ClientIP != "203.0.113.77" || !foundRefreshed.LastSeenAt.Equal(refreshTime) {
		t.Fatalf("refreshed mobile device = %+v, want ip=203.0.113.77 last_seen_at=%v", foundRefreshed, refreshTime)
	}

	// 7. Read-only OAuth Bearer (workspace:read only) can GET /me/devices (200)
	// but is rejected with 403 insufficient_scope on DELETE /me/devices/{id}.
	roStatus, roTokens := oauthPost(t, ti, "token", oauthCode(t, ti, adminSess1Cookie, "workspace:read"))
	if roStatus != http.StatusOK {
		t.Fatalf("read-only OAuth exchange = %d", roStatus)
	}
	_ = listDevicesHTTP(t, ti, "", nil, bearer(roTokens.Access))
	roDelResp, roDelBody := doJSONReq(t, ti, http.MethodDelete, devicePath+"/"+sess2ID, nil, nil, bearer(roTokens.Access))
	assertAccountStatus(t, roDelResp, roDelBody, http.StatusForbidden, "insufficient_scope")

	// 8. After 91 days + PruneExpiredAuthState, expired browser sessions drop out of
	// /me/devices while non-expiring mobile devices survive and stay listed.
	ti.Clock.Advance(91 * 24 * time.Hour)
	if _, err := ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState: %v", err)
	}
	ref91Status, ref91 := oauthPost(t, ti, "token", mobileRefreshForm(refreshed.Refresh, "att-dev-91d"))
	if ref91Status != http.StatusOK || ref91.Access == "" {
		t.Fatalf("mobile refresh after 91d = (%d, %+v)", ref91Status, ref91)
	}
	after91 := listDevicesHTTP(t, ti, "", nil, bearer(ref91.Access))
	if len(after91.Items) != 2 {
		t.Fatalf("devices after 91d = %+v, want only the 2 mobile devices", after91.Items)
	}
	for _, item := range after91.Items {
		if item.Kind != auth.DeviceKindMobile {
			t.Fatalf("expired browser device %+v survived past 90d", item)
		}
	}
}

func TestMobileDevicesRemoteSignOutUnifiedTeardownAndSSE(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
	}))
	pushHook := &appPushRelayRecorder{}
	ti.Instance.Auth().SetOAuthPushRelayHook(pushHook)

	const password = "correct horse battery staple"
	admin, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)

	// Seed a Workspace content marker so we prove teardown audit logs never leak it.
	const workspaceSecret = "WORKSPACE_SECRET_1038"
	noteResp, noteBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/notes", map[string]any{
		"name":    workspaceSecret + ".md",
		"content": "Private body " + workspaceSecret,
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, noteResp, noteBody, http.StatusCreated, "")

	// Enable MCP and create an MCP connection so we prove DELETE /me/devices/{mcp_oaf}
	// returns 404 and never touches Connected apps.
	mcpEnableResp, mcpEnableBody := doJSONReq(t, ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": settings.ReadOnlyMCPPermissions(),
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, mcpEnableResp, mcpEnableBody, http.StatusOK, "")
	userMCPResp, userMCPBody := doJSONReq(t, ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, userMCPResp, userMCPBody, http.StatusOK, "")
	const mcpClientID = "mcp-devices-test"
	const mcpRedirect = "http://127.0.0.1:49161/callback"
	seedRegisteredMCPOAuthClient(t, ti, mcpClientID, "Devices MCP Assistant", []string{"http://127.0.0.1/callback"}, []string{"authorization_code", "refresh_token"})
	mcpResource := auth.CanonicalMCPResourceURL(ti.URL)
	mcpCode, _ := authorizeMCPOAuthCode(t, ti, adminCookie, ti.URL, mcpClientID, mcpRedirect, auth.ScopeMCP, mcpResource, "st-mcp")
	mcpSt, mcpTokens := oauthPost(t, ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {mcpClientID},
		"redirect_uri":  {mcpRedirect},
		"code":          {mcpCode},
		"code_verifier": {oauthVerifier},
		"resource":      {mcpResource},
	})
	if mcpSt != http.StatusOK || mcpTokens.Access == "" {
		t.Fatalf("MCP token exchange = (%d, %+v)", mcpSt, mcpTokens)
	}
	var mcpFamilyID string
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT oauth_family_id FROM mcp_connections WHERE user_id = ? LIMIT 1`, admin.ID).Scan(&mcpFamilyID); err != nil || mcpFamilyID == "" {
		t.Fatalf("lookup MCP family ID: %q (%v)", mcpFamilyID, err)
	}

	// MCP Bearer token is rejected on /api/v1/me/devices with 401.
	mcpGetResp, mcpGetBody := doJSONReq(t, ti, http.MethodGet, devicePath, nil, nil, bearer(mcpTokens.Access))
	assertAccountStatus(t, mcpGetResp, mcpGetBody, http.StatusUnauthorized, "unauthenticated")

	// Create mobile devices + second browser session (with a session-bound desktop OAuth family).
	mobTarget := pairMobileDeviceHTTP(t, ti, adminCookie, "Secret Remote Phone", "ios", "0.2.0", "198.51.100.11")
	mobCaller := pairMobileDeviceHTTP(t, ti, adminCookie, "Caller Pixel", "android", "0.2.0", "198.51.100.12")
	sess2Cookie, sess2ID := loginWithMetaHTTP(t, ti, "admin", password, "Chrome/132.0", "198.51.100.13")
	deskSt, deskOnSess2 := oauthPost(t, ti, "token", oauthCode(t, ti, sess2Cookie, "workspace:read offline_access"))
	if deskSt != http.StatusOK || deskOnSess2.FamilyID == "" {
		t.Fatalf("desktop OAuth on sess2 = (%d, %+v)", deskSt, deskOnSess2)
	}

	// Advance clock 16 minutes (past the 15-minute step-up window) and refresh OAuth tokens
	// so we prove DELETE /api/v1/me/devices/{id} works WITHOUT step-up (matching /me/sessions/{id}).
	ti.Clock.Advance(16 * time.Minute)
	refTSt, refTarget := oauthPost(t, ti, "token", mobileRefreshForm(mobTarget.RefreshToken, "att-rem-t1"))
	if refTSt != http.StatusOK {
		t.Fatalf("refresh mobTarget = %d", refTSt)
	}
	refCSt, refCaller := oauthPost(t, ti, "token", mobileRefreshForm(mobCaller.RefreshToken, "att-rem-c1"))
	if refCSt != http.StatusOK {
		t.Fatalf("refresh mobCaller = %d", refCSt)
	}
	refDSt, refDeskOnSess2 := oauthPost(t, ti, "token", refreshForm(deskOnSess2.Refresh))
	if refDSt != http.StatusOK {
		t.Fatalf("refresh deskOnSess2 = %d", refDSt)
	}

	// 1. Browser caller remotely signs out mobTarget (oaf_*) via DELETE /api/v1/me/devices/{id}:
	// proves unified teardown (SSE auth.revoked + EOF, family deleted, audit entry without secrets, Push Relay hook).
	mobTargetStream := openOAuthEvents(t, ti, refTarget.Access)
	delHeaders := sameOriginHeaders(ti)
	delHeaders["X-Forwarded-For"] = "203.0.113.55"
	delResp, delBody := doJSONReq(t, ti, http.MethodDelete, devicePath+"/"+mobTarget.FamilyID, nil, adminCookie, delHeaders)
	assertAccountStatus(t, delResp, delBody, http.StatusNoContent, "")

	assertSSERevokedAndClosed(t, mobTargetStream, auth.OAuthTeardownReasonDeviceRevoked)
	assertOAuthFamilyRemoved(t, ti, mobTarget.FamilyID)
	assertSingleOAuthActionAudit(t, ti, mobTarget.FamilyID, auth.AuditActionOAuthFamilyRevoked, string(auth.OAuthTeardownReasonDeviceRevoked), auth.ClientIDMobile, "ios", "user", admin.ID, "203.0.113.55", mobTarget.AccessToken, mobTarget.RefreshToken, refTarget.Access, refTarget.Refresh, "Secret Remote Phone", workspaceSecret)
	assertPushRelaySawFamily(t, pushHook, mobTarget.FamilyID, auth.OAuthTeardownReasonDeviceRevoked)

	// Revoked mobile access & refresh tokens are immediately rejected.
	revMeResp, revMeBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(refTarget.Access))
	assertAccountStatus(t, revMeResp, revMeBody, http.StatusUnauthorized, "unauthenticated")
	if st, rej := oauthPost(t, ti, "token", mobileRefreshForm(refTarget.Refresh, "att-after-revoke")); st != http.StatusBadRequest || rej.Error != "invalid_grant" {
		t.Fatalf("refresh after remote device sign-out = (%d, %q), want (400, invalid_grant)", st, rej.Error)
	}

	// Repeat DELETE returns 404 not_found and writes no duplicate audit entry.
	repResp, repBody := doJSONReq(t, ti, http.MethodDelete, devicePath+"/"+mobTarget.FamilyID, nil, adminCookie, delHeaders)
	assertAccountStatus(t, repResp, repBody, http.StatusNotFound, "not_found")
	assertSingleOAuthActionAudit(t, ti, mobTarget.FamilyID, auth.AuditActionOAuthFamilyRevoked, string(auth.OAuthTeardownReasonDeviceRevoked), auth.ClientIDMobile, "ios", "user", admin.ID, "203.0.113.55")

	// 2. Mobile Bearer caller remotely signs out sess2 (ses_*) via DELETE /api/v1/me/devices/{id}:
	// proves session revocation, SSE auth.revoked + EOF on browser AND session-bound desktop OAuth, and audit log.
	sess2Stream := openSessionEvents(t, ti, sess2Cookie)
	deskS2Stream := openOAuthEvents(t, ti, refDeskOnSess2.Access)
	mobDelHeaders := bearer(refCaller.Access)
	mobDelHeaders["X-Forwarded-For"] = "203.0.113.66"
	delSessResp, delSessBody := doJSONReq(t, ti, http.MethodDelete, devicePath+"/"+sess2ID, nil, nil, mobDelHeaders)
	assertAccountStatus(t, delSessResp, delSessBody, http.StatusNoContent, "")

	assertSSERevokedAndClosed(t, sess2Stream, auth.OAuthTeardownReasonSessionRevoked)
	assertSSERevokedAndClosed(t, deskS2Stream, auth.OAuthTeardownReasonSessionRevoked)
	assertOAuthFamilyRemoved(t, ti, deskOnSess2.FamilyID)
	assertSingleOAuthTeardownAudit(t, ti, deskOnSess2.FamilyID, auth.AuditActionOAuthFamilyRevoked, string(auth.OAuthTeardownReasonSessionRevoked), "outpost-desktop", "", "user", admin.ID)

	// Revoked browser session cookie is immediately rejected, and auth.session_revoked audit exists.
	revSessResp, revSessBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, sess2Cookie, nil)
	assertAccountStatus(t, revSessResp, revSessBody, http.StatusUnauthorized, "unauthenticated")
	var sessAuditCount int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM audit_logs WHERE action = 'auth.session_revoked' AND target_id = ?`, sess2ID).Scan(&sessAuditCount); err != nil || sessAuditCount != 1 {
		t.Fatalf("auth.session_revoked audit count for %s = (%d, %v), want 1", sess2ID, sessAuditCount, err)
	}

	// 3. Desktop OAuth (outpost-desktop), MCP oaf_* families, and malformed IDs return 404 not_found
	// without revoking the desktop or MCP families.
	deskOnAdminSt, deskOnAdmin := oauthPost(t, ti, "token", oauthCode(t, ti, adminCookie, "workspace:read offline_access"))
	if deskOnAdminSt != http.StatusOK || deskOnAdmin.FamilyID == "" {
		t.Fatalf("desktop OAuth on adminCookie = (%d, %+v)", deskOnAdminSt, deskOnAdmin)
	}
	deskDelResp, deskDelBody := doJSONReq(t, ti, http.MethodDelete, devicePath+"/"+deskOnAdmin.FamilyID, nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, deskDelResp, deskDelBody, http.StatusNotFound, "not_found")
	deskCheckResp, deskCheckBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(deskOnAdmin.Access))
	assertAccountStatus(t, deskCheckResp, deskCheckBody, http.StatusOK, "")

	mcpDelResp, mcpDelBody := doJSONReq(t, ti, http.MethodDelete, devicePath+"/"+mcpFamilyID, nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, mcpDelResp, mcpDelBody, http.StatusNotFound, "not_found")
	var mcpCount int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_families WHERE id = ?`, mcpFamilyID).Scan(&mcpCount); err != nil || mcpCount != 1 {
		t.Fatalf("MCP family count after rejected DELETE /me/devices = (%d, %v), want 1", mcpCount, err)
	}
	badDelResp, badDelBody := doJSONReq(t, ti, http.MethodDelete, devicePath+"/not-a-valid-id", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, badDelResp, badDelBody, http.StatusNotFound, "not_found")
}

func TestMobileDevicesAppTooOldRejectedBeforeRevocation(t *testing.T) {
	t.Parallel()

	var minRev atomic.Int64
	minRev.Store(1)
	ti := testutil.NewTestInstance(t, testutil.WithMobileProtocolPolicy(func() version.MobileProtocolPolicy {
		return version.MobileProtocolPolicy{Current: 2, Min: int(minRev.Load()), Warn: 2}
	}))
	const password = "correct horse battery staple"
	_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)

	// Pair two mobile devices and create a second browser session while minRev == 1.
	mobCaller := pairMobileDeviceHTTP(t, ti, adminCookie, "Caller Phone", "ios", "0.1.0", "")
	mobTarget := pairMobileDeviceHTTP(t, ti, adminCookie, "Target Phone", "android", "0.1.0", "")
	sessTargetCookie, sessTargetID := loginWithMetaHTTP(t, ti, "admin", password, "Chrome/132.0", "")

	// Raise server minimum protocol revision to 2.
	minRev.Store(2)

	// 1. GET /api/v1/me/devices with stale X-Outpost-Mobile-Protocol returns 426 app_too_old.
	staleHeaders := map[string]string{
		"Authorization":                      "Bearer " + mobCaller.AccessToken,
		httpapi.HeaderMobileProtocolRevision: "1",
	}
	getResp, getBody := doJSONReq(t, ti, http.MethodGet, devicePath, nil, nil, staleHeaders)
	assertAccountStatus(t, getResp, getBody, http.StatusUpgradeRequired, httpapi.CodeAppTooOld)
	if cc := getResp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("426 GET /me/devices Cache-Control = %q, want no-store", cc)
	}

	// 2. DELETE /api/v1/me/devices/{oaf_id} and {ses_id} with stale revision MUST return
	// 426 app_too_old BEFORE revoking either target device or the caller's own family!
	for _, targetID := range []string{mobTarget.FamilyID, sessTargetID, mobCaller.FamilyID} {
		delResp, delBody := doJSONReq(t, ti, http.MethodDelete, devicePath+"/"+targetID, nil, nil, staleHeaders)
		assertAccountStatus(t, delResp, delBody, http.StatusUpgradeRequired, httpapi.CodeAppTooOld)
	}

	// Prove all three credentials remain completely alive and zero teardown audits were written.
	for _, tok := range []string{mobCaller.AccessToken, mobTarget.AccessToken} {
		resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
			"Authorization":                      "Bearer " + tok,
			httpapi.HeaderMobileProtocolRevision: "2",
		})
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}
	sessCheckResp, sessCheckBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, sessTargetCookie, nil)
	assertAccountStatus(t, sessCheckResp, sessCheckBody, http.StatusOK, "")

	var auditCount int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT COUNT(*) FROM audit_logs
		WHERE action IN ('auth.oauth_family_revoked', 'auth.session_revoked')`).Scan(&auditCount); err != nil || auditCount != 0 {
		t.Fatalf("revocation audit count after app_too_old = (%d, %v), want 0", auditCount, err)
	}

	// 3. Updating X-Outpost-Mobile-Protocol to 2 succeeds on the exact same family!
	okHeaders := map[string]string{
		"Authorization":                      "Bearer " + mobCaller.AccessToken,
		httpapi.HeaderMobileProtocolRevision: "2",
	}
	_ = listDevicesHTTP(t, ti, "", nil, okHeaders)
	delResp, delBody := doJSONReq(t, ti, http.MethodDelete, devicePath+"/"+mobTarget.FamilyID, nil, nil, okHeaders)
	assertAccountStatus(t, delResp, delBody, http.StatusNoContent, "")
	assertOAuthFamilyRemoved(t, ti, mobTarget.FamilyID)
}

func TestMobileDevicesAndOAuthRevokeCrossUserIsolation(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)

	// Alice has a second browser session + mobile device; Bob has a browser session + two mobile devices.
	aliceSessCookie, aliceSessID := f.loginAlice(t)
	aliceMob := pairMobileDeviceHTTP(t, f.ti, f.aliceCookie, "Alice Phone", "ios", "0.2.0", "")
	bobMob1 := pairMobileDeviceHTTP(t, f.ti, f.bobCookie, "Bob Phone 1", "android", "0.2.0", "")
	bobMob2 := pairMobileDeviceHTTP(t, f.ti, f.bobCookie, "Bob Phone 2", "ios", "0.2.0", "")

	// 1. GET /api/v1/me/devices never leaks another User's ses_* or oaf_* IDs.
	for _, tc := range []struct {
		name    string
		cookie  *http.Cookie
		headers map[string]string
		wantIn  []string
		wantOut []string
	}{
		{
			name:    "alice browser",
			cookie:  f.aliceCookie,
			wantIn:  []string{aliceSessID, aliceMob.FamilyID},
			wantOut: []string{bobMob1.FamilyID, bobMob2.FamilyID},
		},
		{
			name:    "alice mobile",
			headers: bearer(aliceMob.AccessToken),
			wantIn:  []string{aliceSessID, aliceMob.FamilyID},
			wantOut: []string{bobMob1.FamilyID, bobMob2.FamilyID},
		},
		{
			name:    "bob browser",
			cookie:  f.bobCookie,
			wantIn:  []string{bobMob1.FamilyID, bobMob2.FamilyID},
			wantOut: []string{aliceSessID, aliceMob.FamilyID},
		},
		{
			name:    "bob mobile",
			headers: bearer(bobMob1.AccessToken),
			wantIn:  []string{bobMob1.FamilyID, bobMob2.FamilyID},
			wantOut: []string{aliceSessID, aliceMob.FamilyID},
		},
		{
			name:    "admin browser",
			cookie:  f.adminCookie,
			wantOut: []string{aliceSessID, aliceMob.FamilyID, bobMob1.FamilyID, bobMob2.FamilyID},
		},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, devicePath, nil, tc.cookie, tc.headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		for _, id := range tc.wantIn {
			if !bytes.Contains(body, []byte(id)) {
				t.Fatalf("%s: GET /me/devices missing own ID %q", tc.name, id)
			}
		}
		for _, id := range tc.wantOut {
			if bytes.Contains(body, []byte(id)) {
				t.Fatalf("%s: GET /me/devices leaked other User ID %q", tc.name, id)
			}
		}
	}

	// 2. Cross-User DELETE /api/v1/me/devices/{id} for BOTH ses_* and oaf_* returns 404
	// from Bob browser, Bob mobile Bearer, and Admin browser, leaving Alice's credentials intact.
	for _, targetID := range []string{aliceSessID, aliceMob.FamilyID} {
		for _, actor := range []struct {
			name    string
			cookie  *http.Cookie
			headers map[string]string
		}{
			{"bob browser", f.bobCookie, sameOriginHeaders(f.ti)},
			{"bob mobile", nil, bearer(bobMob1.AccessToken)},
			{"admin browser", f.adminCookie, sameOriginHeaders(f.ti)},
		} {
			resp, body := doJSONReq(t, f.ti, http.MethodDelete, devicePath+"/"+targetID, nil, actor.cookie, actor.headers)
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		}
	}
	// Verify Alice's session and mobile device still work.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, aliceSessCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(aliceMob.AccessToken))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Alice can revoke her own ses_* via DELETE /api/v1/me/devices/{ses_id} (204).
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, devicePath+"/"+aliceSessID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, aliceSessCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// 3. Cross-User and cross-client HTTP tests for POST /api/v1/oauth/revoke.
	// 3a. Wrong client_id (outpost-desktop) with Alice's mobile refresh or access token returns 200
	// (RFC 7009 no-oracle) and leaves Alice's mobile family completely untouched.
	for _, tok := range []string{aliceMob.RefreshToken, aliceMob.AccessToken} {
		st, _ := oauthPost(t, f.ti, "revoke", url.Values{
			"client_id": {"outpost-desktop"},
			"token":     {tok},
		})
		if st != http.StatusOK {
			t.Fatalf("wrong-client revoke status = %d, want 200", st)
		}
	}
	// 3b. Submitting Alice's family_id (oaf_*) as token cannot revoke Alice's family.
	if st, _ := oauthPost(t, f.ti, "revoke", url.Values{
		"client_id": {auth.ClientIDMobile},
		"token":     {aliceMob.FamilyID},
	}); st != http.StatusOK {
		t.Fatalf("family_id-as-token revoke status = %d, want 200", st)
	}
	// 3c. Sending Bob's Authorization: Bearer header on POST /api/v1/oauth/revoke is rejected
	// with 400 invalid_client and leaves Alice's family untouched.
	if st, rej := oauthPostWithHeaders(t, f.ti, "revoke", url.Values{
		"client_id": {auth.ClientIDMobile},
		"token":     {aliceMob.FamilyID},
	}, bearer(bobMob1.AccessToken)); st != http.StatusBadRequest || rej.Error != "invalid_client" {
		t.Fatalf("Bearer-header revoke = (%d, %q), want (400, invalid_client)", st, rej.Error)
	}
	// 3d. Bob revoking his own mobile refresh token revokes ONLY bobMob1; Alice's mobile family
	// and Bob's second mobile family (bobMob2) stay 100% active.
	if st, _ := oauthPost(t, f.ti, "revoke", url.Values{
		"client_id": {auth.ClientIDMobile},
		"token":     {bobMob1.RefreshToken},
	}); st != http.StatusOK {
		t.Fatalf("bob self-revoke status = %d, want 200", st)
	}
	assertOAuthFamilyRemoved(t, f.ti, bobMob1.FamilyID)

	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(bobMob1.AccessToken))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(bobMob2.AccessToken))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(aliceMob.AccessToken))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Zero revocation audits were written for Alice's still-active mobile family.
	var aliceRevokeAudits int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT COUNT(*) FROM audit_logs
		WHERE action = ? AND target_id = ?`,
		auth.AuditActionOAuthFamilyRevoked, aliceMob.FamilyID,
	).Scan(&aliceRevokeAudits); err != nil || aliceRevokeAudits != 0 {
		t.Fatalf("unexpected revocation audits for Alice's active mobile family = (%d, %v)", aliceRevokeAudits, err)
	}

	// 3e. Alice revoking her own mobile refresh token revokes ONLY Alice's family and leaves bobMob2 intact.
	if st, _ := oauthPost(t, f.ti, "revoke", url.Values{
		"client_id": {auth.ClientIDMobile},
		"token":     {aliceMob.RefreshToken},
	}); st != http.StatusOK {
		t.Fatalf("alice self-revoke status = %d, want 200", st)
	}
	assertOAuthFamilyRemoved(t, f.ti, aliceMob.FamilyID)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(bobMob2.AccessToken))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
}

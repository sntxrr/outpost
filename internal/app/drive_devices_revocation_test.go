package app_test

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

func issueDriveOAuthTokensWithMeta(t *testing.T, ti *testutil.TestInstance, session *http.Cookie, redirectURI, scopes, deviceName, devicePlatform, appVersion string) (oauthTestTokens, string) {
	t.Helper()
	q := driveOAuthAuthorization(redirectURI, scopes)
	if deviceName != "" {
		q.Set("device_name", deviceName)
	}
	if devicePlatform != "" {
		q.Set("device_platform", devicePlatform)
	}
	if appVersion != "" {
		q.Set("app_version", appVersion)
	}
	code, _ := approveMobileOAuthCode(t, ti, session, q)
	status, tokens := oauthPostWithHeaders(t, ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {auth.ClientIDDrive},
		"redirect_uri":  {redirectURI},
		"code":          {code},
		"code_verifier": {oauthVerifier},
	}, map[string]string{
		httpapi.HeaderDriveProtocolRevision: strconv.Itoa(version.DriveProtocolRevision),
	})
	if status != http.StatusOK || tokens.Access == "" || tokens.FamilyID == "" {
		t.Fatalf("outpost-drive token exchange = (%d, %+v)", status, tokens)
	}
	return tokens, code
}

func driveRefreshForm(refreshToken, attemptID string) url.Values {
	f := url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {auth.ClientIDDrive},
		"refresh_token": {refreshToken},
	}
	if attemptID != "" {
		f.Set("attempt_id", attemptID)
	}
	return f
}

func openDriveOAuthEvents(t *testing.T, ti *testutil.TestInstance, accessToken string) *http.Response {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, ti.URL+"/api/v1/events?pillars=drive", nil)
	if err != nil {
		t.Fatalf("new drive SSE request: %v", err)
	}
	for k, v := range driveBearerHeaders(accessToken) {
		req.Header.Set(k, v)
	}
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("GET /api/v1/events (drive): %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/events (drive) status = %d, want 200", resp.StatusCode)
	}
	return resp
}

func listAllDevicesHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, headers map[string]string) []httpapi.DeviceResponse {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, devicePath, nil, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var page struct {
		Items []httpapi.DeviceResponse `json:"items"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		t.Fatalf("decode GET /api/v1/me/devices: %v (%s)", err, body)
	}
	return page.Items
}

func TestDriveDevicesUnifiedListingRetryGraceAndSingleDeviceWipe(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	driveHdrs := map[string]string{
		httpapi.HeaderDriveProtocolRevision: strconv.Itoa(version.DriveProtocolRevision),
	}

	drv, _ := issueDriveOAuthTokensWithMeta(t, ti, adminCookie, driveIPv4Redirect, "drive:read drive:write offline_access", "Arch ThinkPad", "linux", "0.1.0")

	// 1. Active Drive device appears in GET /api/v1/me/devices with kind="drive", status="active", null expiries.
	items := listAllDevicesHTTP(t, ti, adminCookie, nil)
	var found *httpapi.DeviceResponse
	for i := range items {
		if items[i].ID == drv.FamilyID {
			found = &items[i]
			break
		}
	}
	if found == nil {
		t.Fatalf("Drive family %s missing from GET /api/v1/me/devices: %+v", drv.FamilyID, items)
	}
	if found.Kind != auth.DeviceKindDrive || found.Status != auth.DeviceStatusActive ||
		found.Name != "Arch ThinkPad" || found.Platform != "linux" || found.AppVersion != "0.1.0" ||
		found.IdleExpiresAt != nil || found.AbsoluteExpiresAt != nil || found.IsCurrent {
		t.Fatalf("unexpected Drive device entry: %+v", *found)
	}

	// 2. Refresh requires attempt_id and honors 72h retry grace.
	if st, rej := oauthPostWithHeaders(t, ti, "token", driveRefreshForm(drv.Refresh, ""), driveHdrs); st != http.StatusBadRequest || rej.Error != "invalid_request" {
		t.Fatalf("Drive refresh without attempt_id = (%d, %+v), want (400, invalid_request)", st, rej)
	}
	st, rot1 := oauthPostWithHeaders(t, ti, "token", driveRefreshForm(drv.Refresh, "drive-att-1"), driveHdrs)
	if st != http.StatusOK || rot1.Refresh == "" || rot1.FamilyID != drv.FamilyID {
		t.Fatalf("Drive refresh #1 = (%d, %+v)", st, rot1)
	}
	ti.Clock.Advance(24 * time.Hour)
	st, retry1 := oauthPostWithHeaders(t, ti, "token", driveRefreshForm(drv.Refresh, "drive-att-1"), driveHdrs)
	if st != http.StatusOK || retry1.Refresh != rot1.Refresh {
		t.Fatalf("Drive 24h retry = (%d, %+v), want same refresh token", st, retry1)
	}

	// 3. Single-device DELETE /api/v1/me/devices/{id} emits SSE auth.revoked with reason="device_revoked",
	// removes device from GET /api/v1/me/devices, and returns revocation_action="wipe" on /oauth/token.
	stream := openDriveOAuthEvents(t, ti, retry1.Access)
	delResp, delBody := doJSONReq(t, ti, http.MethodDelete, devicePath+"/"+drv.FamilyID, nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, delResp, delBody, http.StatusNoContent, "")
	assertSSERevokedAndClosed(t, stream, auth.OAuthTeardownReasonDeviceRevoked)

	for _, d := range listAllDevicesHTTP(t, ti, adminCookie, nil) {
		if d.ID == drv.FamilyID {
			t.Fatalf("remotely wiped Drive device %s still listed in GET /api/v1/me/devices", drv.FamilyID)
		}
	}

	// Active refresh token (retry1.Refresh) returns 400 invalid_grant + revocation_action="wipe".
	st, rej := oauthPostWithHeaders(t, ti, "token", driveRefreshForm(retry1.Refresh, "after-wipe"), driveHdrs)
	if st != http.StatusBadRequest || rej.Error != "invalid_grant" || rej.RevocationAction != string(auth.DriveRevocationActionWipe) {
		t.Fatalf("revoked Drive refresh = (%d, %+v), want (400, invalid_grant, wipe)", st, rej)
	}
	// If a Drive client rotated R1 -> R2 and lost network before using R2 (retry envelope
	// still active), revoking the device delivers revocation_action="wipe" for BOTH R2 and R1.
	drvInFlight, _ := issueDriveOAuthTokensWithMeta(t, ti, adminCookie, driveIPv4Redirect, "drive:read offline_access", "In-Flight Laptop", "linux", "0.1.0")
	stIF, rotIF := oauthPostWithHeaders(t, ti, "token", driveRefreshForm(drvInFlight.Refresh, "if-att-1"), driveHdrs)
	if stIF != http.StatusOK || rotIF.Refresh == "" {
		t.Fatalf("in-flight Drive refresh = (%d, %+v)", stIF, rotIF)
	}
	delIFResp, delIFBody := doJSONReq(t, ti, http.MethodDelete, devicePath+"/"+drvInFlight.FamilyID, nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, delIFResp, delIFBody, http.StatusNoContent, "")
	for _, tok := range []string{rotIF.Refresh, drvInFlight.Refresh} {
		st, rej := oauthPostWithHeaders(t, ti, "token", driveRefreshForm(tok, "after-if-wipe"), driveHdrs)
		if st != http.StatusBadRequest || rej.Error != "invalid_grant" || rej.RevocationAction != string(auth.DriveRevocationActionWipe) {
			t.Fatalf("revoked in-flight Drive refresh = (%d, %+v), want (400, invalid_grant, wipe)", st, rej)
		}
	}
	// Presenting that same dead Drive refresh token under client_id=outpost-mobile MUST NOT leak revocation_action.
	mobSt, mobRej := oauthPostWithHeaders(t, ti, "token", url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {auth.ClientIDMobile},
		"refresh_token": {retry1.Refresh},
		"attempt_id":    {"cross-client"},
	}, map[string]string{
		httpapi.HeaderMobileProtocolRevision: strconv.Itoa(version.MobileProtocolRevision),
	})
	if mobSt != http.StatusBadRequest || mobRej.Error != "invalid_grant" || mobRej.RevocationAction != "" {
		t.Fatalf("non-Drive client refresh = (%d, %+v), want (400, invalid_grant, empty revocation_action)", mobSt, mobRej)
	}
}

func TestDriveDevicesBulkSignOutLockReSignInAndRemoteWipe(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	const password = "correct horse battery staple"
	_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)
	driveHdrs := map[string]string{
		httpapi.HeaderDriveProtocolRevision: strconv.Itoa(version.DriveProtocolRevision),
	}

	// Create a second browser session, a mobile device, and two Drive devices.
	sess2Cookie, sess2ID := loginWithMetaHTTP(t, ti, "admin", password, "OtherChrome/132.0", "198.51.100.20")
	mob := pairMobileDeviceHTTP(t, ti, adminCookie, "Admin Phone", "ios", "1.0.0", "198.51.100.21")
	drvKeep, _ := issueDriveOAuthTokensWithMeta(t, ti, adminCookie, driveIPv4Redirect, "drive:read drive:write offline_access", "Home ThinkPad", "linux", "0.1.0")
	drvStolen, _ := issueDriveOAuthTokensWithMeta(t, ti, adminCookie, driveIPv6Redirect, "drive:read drive:write offline_access", "Travel Laptop", "linux", "0.1.0")

	// Read-only OAuth Bearer (workspace:read) MUST be rejected with 403 insufficient_scope on both new POST endpoints.
	roCode := oauthCode(t, ti, adminCookie, auth.ScopeRead)
	roSt, roTokens := oauthPost(t, ti, "token", roCode)
	if roSt != http.StatusOK {
		t.Fatalf("mint workspace:read token = %d", roSt)
	}
	roBulkResp, roBulkBody := doJSONReq(t, ti, http.MethodPost, devicePath+"/sign-out-others", nil, nil, bearer(roTokens.Access))
	assertAccountStatus(t, roBulkResp, roBulkBody, http.StatusForbidden, "insufficient_scope")
	roWipeResp, roWipeBody := doJSONReq(t, ti, http.MethodPost, devicePath+"/"+drvStolen.FamilyID+"/wipe", nil, nil, bearer(roTokens.Access))
	assertAccountStatus(t, roWipeResp, roWipeBody, http.StatusForbidden, "insufficient_scope")

	// Open live SSE streams on sess2, mobile, and both Drive devices.
	sess2Stream := openSessionEvents(t, ti, sess2Cookie)
	mobStream := openOAuthEvents(t, ti, mob.AccessToken)
	drvKeepStream := openDriveOAuthEvents(t, ti, drvKeep.Access)
	drvStolenStream := openDriveOAuthEvents(t, ti, drvStolen.Access)

	// POST /api/v1/me/devices/sign-out-others revokes all other devices with bulk_devices_revoked.
	bulkResp, bulkBody := doJSONReq(t, ti, http.MethodPost, devicePath+"/sign-out-others", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, bulkResp, bulkBody, http.StatusNoContent, "")

	assertSSERevokedAndClosed(t, sess2Stream, auth.OAuthTeardownReasonBulkDevicesRevoked)
	assertSSERevokedAndClosed(t, mobStream, auth.OAuthTeardownReasonBulkDevicesRevoked)
	assertSSERevokedAndClosed(t, drvKeepStream, auth.OAuthTeardownReasonBulkDevicesRevoked)
	assertSSERevokedAndClosed(t, drvStolenStream, auth.OAuthTeardownReasonBulkDevicesRevoked)

	// Both Drive devices now appear as status="locked" in GET /api/v1/me/devices, while sess2 and mob are gone.
	listed := listAllDevicesHTTP(t, ti, adminCookie, nil)
	byID := make(map[string]httpapi.DeviceResponse, len(listed))
	for _, d := range listed {
		byID[d.ID] = d
	}
	if _, ok := byID[sess2ID]; ok {
		t.Fatalf("sess2 still listed after sign-out-others")
	}
	if _, ok := byID[mob.FamilyID]; ok {
		t.Fatalf("mobile device still listed after sign-out-others")
	}
	for _, id := range []string{drvKeep.FamilyID, drvStolen.FamilyID} {
		d, ok := byID[id]
		if !ok || d.Kind != auth.DeviceKindDrive || d.Status != auth.DeviceStatusLocked || d.IsCurrent {
			t.Fatalf("Drive device %s after sign-out-others = (%v, %+v), want locked kind=drive", id, ok, d)
		}
	}

	// Offline refresh for both locked Drive devices returns 400 invalid_grant + revocation_action="lock".
	for _, tok := range []string{drvKeep.Refresh, drvStolen.Refresh} {
		st, rej := oauthPostWithHeaders(t, ti, "token", driveRefreshForm(tok, "check-lock"), driveHdrs)
		if st != http.StatusBadRequest || rej.Error != "invalid_grant" || rej.RevocationAction != string(auth.DriveRevocationActionLock) {
			t.Fatalf("locked Drive refresh = (%d, %+v), want (400, invalid_grant, lock)", st, rej)
		}
	}

	// Re-signing in on "Home ThinkPad" clears its locked row while keeping "Travel Laptop" locked.
	drvReSigned, _ := issueDriveOAuthTokensWithMeta(t, ti, adminCookie, driveIPv4Redirect, "drive:read drive:write offline_access", "Home ThinkPad", "linux", "0.1.1")
	afterReSignIn := listAllDevicesHTTP(t, ti, adminCookie, nil)
	byID2 := make(map[string]httpapi.DeviceResponse, len(afterReSignIn))
	for _, d := range afterReSignIn {
		byID2[d.ID] = d
	}
	if _, ok := byID2[drvKeep.FamilyID]; ok {
		t.Fatalf("locked Home ThinkPad row %s was not cleared on re-sign-in", drvKeep.FamilyID)
	}
	if byID2[drvReSigned.FamilyID].Status != auth.DeviceStatusActive {
		t.Fatalf("re-signed Home ThinkPad status = %q, want active", byID2[drvReSigned.FamilyID].Status)
	}
	if byID2[drvStolen.FamilyID].Status != auth.DeviceStatusLocked {
		t.Fatalf("Travel Laptop should remain locked: %+v", byID2[drvStolen.FamilyID])
	}

	// POST /api/v1/me/devices/{id}/wipe upgrades Travel Laptop from lock -> wipe and clears it from /me/devices.
	wipeResp, wipeBody := doJSONReq(t, ti, http.MethodPost, devicePath+"/"+drvStolen.FamilyID+"/wipe", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, wipeResp, wipeBody, http.StatusNoContent, "")

	for _, d := range listAllDevicesHTTP(t, ti, adminCookie, nil) {
		if d.ID == drvStolen.FamilyID {
			t.Fatalf("wiped Travel Laptop %s still visible in GET /api/v1/me/devices", drvStolen.FamilyID)
		}
	}
	st, rej := oauthPostWithHeaders(t, ti, "token", driveRefreshForm(drvStolen.Refresh, "stolen-reconnect"), driveHdrs)
	if st != http.StatusBadRequest || rej.Error != "invalid_grant" || rej.RevocationAction != string(auth.DriveRevocationActionWipe) {
		t.Fatalf("wiped Travel Laptop refresh = (%d, %+v), want (400, invalid_grant, wipe)", st, rej)
	}

	// Repeat wipe returns 404 not_found.
	repResp, repBody := doJSONReq(t, ti, http.MethodPost, devicePath+"/"+drvStolen.FamilyID+"/wipe", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, repResp, repBody, http.StatusNotFound, "not_found")
}

func TestDriveRevocationsHTTPAllReasonsDeleteAccountAndBreakGlass(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	const adminPass = "admin drive rev pass 1"
	const alicePass1 = "alice drive rev pass 1"
	const alicePass2 = "alice drive rev pass 2"
	_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", adminPass)
	headers := sameOriginHeaders(ti)
	driveHdrs := map[string]string{
		httpapi.HeaderDriveProtocolRevision: strconv.Itoa(version.DriveProtocolRevision),
	}

	checkRefreshAction := func(t *testing.T, refreshTok string, wantAction auth.DriveRevocationAction) {
		t.Helper()
		st, rej := oauthPostWithHeaders(t, ti, "token", driveRefreshForm(refreshTok, "att-check"), driveHdrs)
		if st != http.StatusBadRequest || rej.Error != "invalid_grant" || rej.RevocationAction != string(wantAction) {
			t.Fatalf("Drive /oauth/token refresh = (%d, %+v), want (400, invalid_grant, %q)", st, rej, wantAction)
		}
	}

	// Create Alice to exercise password_changed, password_reset, totp_reset, user_suspended, user_deleted.
	stepUpAccount(t, ti, adminCookie, adminPass)
	crResp, crBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/users", map[string]string{
		"email": "alice@example.test", "username": "alice", "password": alicePass1,
	}, adminCookie, headers)
	assertAccountStatus(t, crResp, crBody, http.StatusCreated, "")
	var alice auth.User
	if err := json.Unmarshal(crBody, &alice); err != nil {
		t.Fatalf("decode alice: %v", err)
	}
	aliceCookie := loginAccount(t, ti, "alice", alicePass1)

	// 1. Self oauth_revoke -> unlisted (no ghost locked row in /me/devices).
	drvSelf, _ := issueDriveOAuthTokensWithMeta(t, ti, aliceCookie, driveIPv4Redirect, "drive:read offline_access", "Self Signout PC", "linux", "0.1.0")
	revSt, _ := oauthPostWithHeaders(t, ti, "revoke", url.Values{
		"client_id": {auth.ClientIDDrive},
		"token":     {drvSelf.Refresh},
	}, driveHdrs)
	if revSt != http.StatusOK {
		t.Fatalf("POST /api/v1/oauth/revoke = %d, want 200", revSt)
	}
	for _, d := range listAllDevicesHTTP(t, ti, aliceCookie, nil) {
		if d.ID == drvSelf.FamilyID {
			t.Fatalf("self-revoked Drive device %s left a ghost row in /me/devices", drvSelf.FamilyID)
		}
	}

	// 2. auth_code_replayed -> lock + SSE auth_code_replayed.
	drvCodeReplay, usedCode := issueDriveOAuthTokensWithMeta(t, ti, aliceCookie, driveIPv4Redirect, "drive:read offline_access", "Code Replay PC", "linux", "0.1.0")
	codeReplayStream := openDriveOAuthEvents(t, ti, drvCodeReplay.Access)
	repSt, repRes := oauthPostWithHeaders(t, ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {auth.ClientIDDrive},
		"redirect_uri":  {driveIPv4Redirect},
		"code":          {usedCode},
		"code_verifier": {oauthVerifier},
	}, driveHdrs)
	if repSt != http.StatusBadRequest || repRes.Error != "invalid_grant" || repRes.RevocationAction != "" {
		t.Fatalf("code replay = (%d, %+v), want (400, invalid_grant, empty)", repSt, repRes)
	}
	assertSSERevokedAndClosed(t, codeReplayStream, auth.OAuthTeardownReasonCodeReplayed)
	checkRefreshAction(t, drvCodeReplay.Refresh, auth.DriveRevocationActionLock)

	// 3. refresh_token_reused -> lock returned immediately on the reuse response AND SSE refresh_token_reused.
	drvReuse, _ := issueDriveOAuthTokensWithMeta(t, ti, aliceCookie, driveIPv4Redirect, "drive:read offline_access", "Reuse PC", "linux", "0.1.0")
	stRot, rot := oauthPostWithHeaders(t, ti, "token", driveRefreshForm(drvReuse.Refresh, "reuse-1"), driveHdrs)
	if stRot != http.StatusOK {
		t.Fatalf("rotate drvReuse = %d", stRot)
	}
	reuseStream := openDriveOAuthEvents(t, ti, rot.Access)
	// Wrong attempt_id triggers refresh_token_reused immediately.
	stReused, resReused := oauthPostWithHeaders(t, ti, "token", driveRefreshForm(drvReuse.Refresh, "wrong-attempt"), driveHdrs)
	if stReused != http.StatusBadRequest || resReused.Error != "invalid_grant" || resReused.RevocationAction != string(auth.DriveRevocationActionLock) {
		t.Fatalf("refresh_token_reused = (%d, %+v), want (400, invalid_grant, lock)", stReused, resReused)
	}
	assertSSERevokedAndClosed(t, reuseStream, auth.OAuthTeardownReasonRefreshReused)
	checkRefreshAction(t, rot.Refresh, auth.DriveRevocationActionLock)

	// 4. password_changed (revoke_other_sessions=true) -> lock + SSE password_changed.
	drvPW, _ := issueDriveOAuthTokensWithMeta(t, ti, aliceCookie, driveIPv4Redirect, "drive:read offline_access", "PW Change PC", "linux", "0.1.0")
	pwStream := openDriveOAuthEvents(t, ti, drvPW.Access)
	stepUpAccount(t, ti, aliceCookie, alicePass1)
	pwResp, pwBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/password", map[string]any{
		"current_password":       alicePass1,
		"new_password":           alicePass2,
		"revoke_other_sessions":  true,
		"revoke_mcp_connections": false,
	}, aliceCookie, headers)
	assertAccountStatus(t, pwResp, pwBody, http.StatusNoContent, "")
	assertSSERevokedAndClosed(t, pwStream, auth.OAuthTeardownReasonPasswordChanged)
	checkRefreshAction(t, drvPW.Refresh, auth.DriveRevocationActionLock)

	// 5. user_suspended -> wipe + SSE user_suspended.
	drvSusp, _ := issueDriveOAuthTokensWithMeta(t, ti, aliceCookie, driveIPv4Redirect, "drive:read offline_access", "Suspend PC", "linux", "0.1.0")
	suspStream := openDriveOAuthEvents(t, ti, drvSusp.Access)
	stepUpAccount(t, ti, adminCookie, adminPass)
	suspResp, suspBody := doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/users/"+alice.ID, map[string]string{"status": "suspended"}, adminCookie, headers)
	assertAccountStatus(t, suspResp, suspBody, http.StatusOK, "")
	assertSSERevokedAndClosed(t, suspStream, auth.OAuthTeardownReasonUserSuspended)
	checkRefreshAction(t, drvSusp.Refresh, auth.DriveRevocationActionWipe)

	// 6. Unsuspend Alice, sign in a Drive device, then DeleteAccount -> wipe survives zero-FK deletion + SSE user_deleted.
	stepUpAccount(t, ti, adminCookie, adminPass)
	unsuspResp, unsuspBody := doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/users/"+alice.ID, map[string]string{"status": "active"}, adminCookie, headers)
	assertAccountStatus(t, unsuspResp, unsuspBody, http.StatusOK, "")
	aliceCookie = loginAccount(t, ti, "alice", alicePass2)
	drvDel, _ := issueDriveOAuthTokensWithMeta(t, ti, aliceCookie, driveIPv4Redirect, "drive:read offline_access", "Delete Account PC", "linux", "0.1.0")
	delStream := openDriveOAuthEvents(t, ti, drvDel.Access)
	stepUpAccount(t, ti, adminCookie, adminPass)
	delResp, delBody := doJSONReq(t, ti, http.MethodDelete, "/api/v1/admin/users/"+alice.ID, nil, adminCookie, headers)
	assertAccountStatus(t, delResp, delBody, http.StatusNoContent, "")
	assertSSERevokedAndClosed(t, delStream, auth.OAuthTeardownReasonUserDeleted)
	checkRefreshAction(t, drvDel.Refresh, auth.DriveRevocationActionWipe)

	// 7. Offline break-glass password reset & TOTP disable -> lock survives and returns revocation_action="lock".
	drvBG1, _ := issueDriveOAuthTokensWithMeta(t, ti, adminCookie, driveIPv4Redirect, "drive:read offline_access", "BreakGlass PC 1", "linux", "0.1.0")
	if err := auth.ResetAdminPasswordOffline(t.Context(), ti.DB, ti.Clock, "admin@example.test", "admin offline reset 2"); err != nil {
		t.Fatalf("ResetAdminPasswordOffline: %v", err)
	}
	checkRefreshAction(t, drvBG1.Refresh, auth.DriveRevocationActionLock)

	adminCookie = loginAccount(t, ti, "admin", "admin offline reset 2")
	drvBG2, _ := issueDriveOAuthTokensWithMeta(t, ti, adminCookie, driveIPv4Redirect, "drive:read offline_access", "BreakGlass PC 2", "linux", "0.1.0")
	if err := auth.DisableAdminTOTPOffline(t.Context(), ti.DB, ti.Clock, "admin@example.test"); err != nil {
		t.Fatalf("DisableAdminTOTPOffline: %v", err)
	}
	checkRefreshAction(t, drvBG2.Refresh, auth.DriveRevocationActionLock)

	// 8. After 90 days, offline refresh falls back to plain 400 invalid_grant with no revocation_action.
	ti.Clock.Advance(90*24*time.Hour + time.Second)
	stExp, resExp := oauthPostWithHeaders(t, ti, "token", driveRefreshForm(drvDel.Refresh, "after-90d"), driveHdrs)
	if stExp != http.StatusBadRequest || resExp.Error != "invalid_grant" || resExp.RevocationAction != "" {
		t.Fatalf("after 90d Drive refresh = (%d, %+v), want (400, invalid_grant, empty revocation_action)", stExp, resExp)
	}
	if strings.Contains(resExp.RevocationAction, "wipe") {
		t.Fatalf("expired revocation leaked action")
	}
}

package app_test

import (
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

func TestMobileProtocolMetaAndCapabilitiesDiscovery(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")

	// Unauthenticated GET /api/v1/meta reports protocol revisions, named
	// capabilities, and retains min_client_api_version for additive compatibility.
	resp, rawMeta := doJSONReq(t, ti, http.MethodGet, "/api/v1/meta", nil, nil, nil)
	assertAccountStatus(t, resp, rawMeta, http.StatusOK, "")

	var meta map[string]any
	if err := json.Unmarshal(rawMeta, &meta); err != nil {
		t.Fatalf("decode /api/v1/meta: %v (%s)", err, rawMeta)
	}
	if meta["min_client_api_version"] != version.MinClientAPIVersion {
		t.Fatalf("min_client_api_version = %v, want %q", meta["min_client_api_version"], version.MinClientAPIVersion)
	}
	if meta["mobile_protocol_revision"] != float64(1) {
		t.Fatalf("mobile_protocol_revision = %v, want 1", meta["mobile_protocol_revision"])
	}
	if meta["mobile_protocol_revision"] != float64(version.MobileProtocolRevision) {
		t.Fatalf("mobile_protocol_revision = %v, want %d", meta["mobile_protocol_revision"], version.MobileProtocolRevision)
	}
	if meta["min_mobile_protocol_revision"] != float64(version.MinMobileProtocolRevision) {
		t.Fatalf("min_mobile_protocol_revision = %v, want %d", meta["min_mobile_protocol_revision"], version.MinMobileProtocolRevision)
	}
	if meta["warn_mobile_protocol_revision"] != float64(version.WarnMobileProtocolRevision) {
		t.Fatalf("warn_mobile_protocol_revision = %v, want %d", meta["warn_mobile_protocol_revision"], version.WarnMobileProtocolRevision)
	}
	var typedMeta struct {
		Capabilities []string `json:"capabilities"`
	}
	if err := json.Unmarshal(rawMeta, &typedMeta); err != nil {
		t.Fatalf("decode /api/v1/meta capabilities: %v", err)
	}
	if typedMeta.Capabilities == nil {
		t.Fatalf("/api/v1/meta capabilities was null, want non-null array: %s", rawMeta)
	}
	for _, want := range []string{
		"address_book_colors",
		"address_book_trash",
		"calendar_guest_status",
		"calendar_response_idempotency",
		"calendar_trash",
		"drive_content_sha256",
		"drive_device_attribution",
		"drive_folder_summary",
		"drive_mutation_preconditions",
		"drive_oauth",
		"drive_recursive_list",
		"drive_write_etag",
		"external_lookups_preference",
		"mail_draft_idempotency",
		"mail_invitation_idempotency",
		"mail_swipe_preferences",
		"mobile_oauth",
		"mobile_pairing",
		"mobile_push",
		"mobile_refresh_retry_72h",
		"notes_batch_content",
		"notes_recent_view",
		"pop3_trash_usage",
		"scratchpad_append",
		"task_waiting_on_email",
		"unified_contacts",
		"unified_devices",
	} {
		if !slices.Contains(typedMeta.Capabilities, want) {
			t.Fatalf("/api/v1/meta capabilities = %v, missing %q", typedMeta.Capabilities, want)
		}
	}
	if !slices.IsSorted(typedMeta.Capabilities) {
		t.Fatalf("/api/v1/meta capabilities = %v, want sorted order", typedMeta.Capabilities)
	}

	// Authenticated GET /api/v1/me/capabilities reports the same server-support
	// named capabilities list without mixing in per-Instance Admin toggles
	// (those stay under `features` booleans so disabling a toggle never makes a
	// mobile client claim "Needs Outpost server X or later").
	resp, rawCaps := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/capabilities", nil, session, nil)
	assertAccountStatus(t, resp, rawCaps, http.StatusOK, "")

	var typedCaps struct {
		Features struct {
			ShareLinks      bool `json:"share_links"`
			ExternalLookups bool `json:"external_lookups"`
		} `json:"features"`
		Capabilities []string `json:"capabilities"`
	}
	if err := json.Unmarshal(rawCaps, &typedCaps); err != nil {
		t.Fatalf("decode /api/v1/me/capabilities: %v (%s)", err, rawCaps)
	}
	if typedCaps.Capabilities == nil {
		t.Fatalf("/api/v1/me/capabilities capabilities was null, want non-null array: %s", rawCaps)
	}
	if !typedCaps.Features.ExternalLookups {
		t.Fatalf("expected default features.external_lookups=true: %s", rawCaps)
	}
	if !slices.Equal(typedCaps.Capabilities, typedMeta.Capabilities) {
		t.Fatalf("/api/v1/me/capabilities = %v, want exact server-support match with /api/v1/meta %v", typedCaps.Capabilities, typedMeta.Capabilities)
	}
	if slices.Contains(typedCaps.Capabilities, "share_links") || slices.Contains(typedCaps.Capabilities, "mail") || slices.Contains(typedCaps.Capabilities, "external_lookups") {
		t.Fatalf("/api/v1/me/capabilities capabilities must not include Admin feature toggles: %v", typedCaps.Capabilities)
	}

	// Disabling Admin toggles (shares_enabled=false, external_lookups_enabled=false)
	// flips features.* booleans to false while keeping server-support capabilities unchanged.
	noSharesTI := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_SHARES_ENABLED":           "false",
		"OUTPOST_EXTERNAL_LOOKUPS_ENABLED": "false",
	}))
	_, noSharesSession := setupAdminHTTP(t, noSharesTI, "admin@example.test", "admin", "correct horse battery staple")
	resp, rawNoShares := doJSONReq(t, noSharesTI, http.MethodGet, "/api/v1/me/capabilities", nil, noSharesSession, nil)
	assertAccountStatus(t, resp, rawNoShares, http.StatusOK, "")
	var noSharesCaps struct {
		Features struct {
			ShareLinks      bool `json:"share_links"`
			ExternalLookups bool `json:"external_lookups"`
		} `json:"features"`
		Capabilities []string `json:"capabilities"`
	}
	if err := json.Unmarshal(rawNoShares, &noSharesCaps); err != nil {
		t.Fatalf("decode no-shares /api/v1/me/capabilities: %v", err)
	}
	if noSharesCaps.Features.ShareLinks {
		t.Fatal("expected features.share_links=false when OUTPOST_SHARES_ENABLED=false")
	}
	if noSharesCaps.Features.ExternalLookups {
		t.Fatal("expected features.external_lookups=false when OUTPOST_EXTERNAL_LOOKUPS_ENABLED=false")
	}
	if !slices.Equal(noSharesCaps.Capabilities, typedMeta.Capabilities) {
		t.Fatalf("capabilities changed when Admin toggle disabled: got %v, want %v", noSharesCaps.Capabilities, typedMeta.Capabilities)
	}

	// Custom protocol policy injected into an Instance is reflected by /api/v1/meta
	// without mutating process globals, and /api/v1/meta itself is never refused
	// even if the caller sends an older X-Outpost-Mobile-Protocol header.
	customTI := testutil.NewTestInstance(t, testutil.WithMobileProtocolPolicy(func() version.MobileProtocolPolicy {
		return version.MobileProtocolPolicy{Current: 4, Min: 2, Warn: 3}
	}))
	resp, customRaw := doJSONReq(t, customTI, http.MethodGet, "/api/v1/meta", nil, nil, map[string]string{
		"X-Outpost-Mobile-Protocol": "1",
	})
	assertAccountStatus(t, resp, customRaw, http.StatusOK, "")
	var customMeta struct {
		MobileProtocolRevision     int `json:"mobile_protocol_revision"`
		MinMobileProtocolRevision  int `json:"min_mobile_protocol_revision"`
		WarnMobileProtocolRevision int `json:"warn_mobile_protocol_revision"`
	}
	if err := json.Unmarshal(customRaw, &customMeta); err != nil {
		t.Fatalf("decode custom /api/v1/meta: %v (%s)", err, customRaw)
	}
	if customMeta.MobileProtocolRevision != 4 || customMeta.MinMobileProtocolRevision != 2 || customMeta.WarnMobileProtocolRevision != 3 {
		t.Fatalf("custom /api/v1/meta revisions = %+v, want {4 2 3}", customMeta)
	}
}

func TestMobileProtocolAppTooOldRejectsBeforeValidationAndPreservesFamily(t *testing.T) {
	t.Parallel()

	var minRev atomic.Int64
	minRev.Store(1)
	ti := testutil.NewTestInstance(t, testutil.WithMobileProtocolPolicy(func() version.MobileProtocolPolicy {
		m := int(minRev.Load())
		return version.MobileProtocolPolicy{Current: 2, Min: m, Warn: 2}
	}))
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")

	// 1. Missing revision on GET /api/v1/oauth/authorize for outpost-mobile with a
	// verified registered callback URI redirects back to the app with
	// error=app_too_old (returning control out of ASWebAuthenticationSession /
	// Custom Tabs) BEFORE creating an approval or redirecting to /login.
	missingQuery := mobileOAuthAuthorization(mobileStoreRedirect, "workspace:read workspace:write offline_access")
	missingQuery.Del(httpapi.ParamMobileProtocolRevision)
	for _, cookies := range [][]*http.Cookie{nil, {session}} {
		resp, body := oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+missingQuery.Encode(), cookies...)
		if resp.StatusCode != http.StatusFound {
			t.Fatalf("authorize without revision on registered URI (authed=%t) status = %d, want 302; body=%s", len(cookies) > 0, resp.StatusCode, body)
		}
		dest, err := resp.Location()
		if err != nil {
			t.Fatalf("parse redirect location: %v", err)
		}
		if dest.Scheme != "com.tumbleweedlabs.outpost" || dest.Path != "/oauth/callback" {
			t.Fatalf("unexpected callback destination %q", dest.String())
		}
		q := dest.Query()
		if q.Get("error") != httpapi.CodeAppTooOld || q.Get("min_mobile_protocol_revision") != "1" || q.Get("state") != "mobile-state" || q.Get("iss") != ti.URL {
			t.Fatalf("authorize app_too_old callback query = %v, want error=app_too_old min=1 state=mobile-state iss=%s", q, ti.URL)
		}
	}

	// Unregistered redirect_uri NEVER gets an open redirect: falls back to direct 426 JSON.
	evilQuery := mobileOAuthAuthorization("https://evil.example/cb", "workspace:read offline_access")
	evilQuery.Del(httpapi.ParamMobileProtocolRevision)
	evilResp, evilBody := oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+evilQuery.Encode(), session)
	if evilResp.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("authorize without revision on unregistered URI status = %d, want 426; body=%s", evilResp.StatusCode, evilBody)
	}
	var evilPayload struct {
		Error  string `json:"error"`
		MinRev int    `json:"min_mobile_protocol_revision"`
	}
	if err := json.Unmarshal(evilBody, &evilPayload); err != nil || evilPayload.Error != httpapi.CodeAppTooOld || evilPayload.MinRev != 1 {
		t.Fatalf("authorize unregistered URI payload = %+v (err=%v, body=%s)", evilPayload, err, evilBody)
	}

	var approvalCount int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_approvals`).Scan(&approvalCount); err != nil || approvalCount != 0 {
		t.Fatalf("approvals created on app_too_old authorize = (%d, %v), want 0", approvalCount, err)
	}

	// Malformed or explicitly empty mobile_protocol_revision on a registered URI
	// redirects invalid_request; on an unregistered URI returns 400 invalid_request.
	for _, badVal := range []string{"v1", ""} {
		badRevQuery := mobileOAuthAuthorization(mobileStoreRedirect, "workspace:read offline_access")
		badRevQuery.Set(httpapi.ParamMobileProtocolRevision, badVal)
		resp, _ := oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+badRevQuery.Encode(), session)
		if resp.StatusCode != http.StatusFound || redirectValues(t, resp).Get("error") != "invalid_request" {
			t.Fatalf("authorize with malformed/empty revision %q status = %d Location = %q, want 302 invalid_request", badVal, resp.StatusCode, resp.Header.Get("Location"))
		}
	}
	badEvilQuery := mobileOAuthAuthorization("https://evil.example/cb", "workspace:read offline_access")
	badEvilQuery.Set(httpapi.ParamMobileProtocolRevision, "")
	badEvilResp, badEvilBody := oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+badEvilQuery.Encode(), session)
	if badEvilResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("authorize empty revision on unregistered URI status = %d, want 400; body=%s", badEvilResp.StatusCode, badEvilBody)
	}

	// 2. Sign in at revision 1 while server min is 1.
	authQuery := mobileOAuthAuthorization(mobileStoreRedirect, "workspace:read workspace:write offline_access")
	authQuery.Set(httpapi.ParamMobileProtocolRevision, "1")
	code, _ := approveMobileOAuthCode(t, ti, session, authQuery)

	// Bump server min revision to 2 BEFORE code exchange: exchange at rev 1 MUST fail
	// with 426 app_too_old WITHOUT consuming the single-use authorization code!
	minRev.Store(2)
	exchangeForm := url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {auth.ClientIDMobile},
		"redirect_uri":  {mobileStoreRedirect},
		"code":          {code},
		"code_verifier": {oauthVerifier},
	}
	status, tooOldResp := oauthPostWithHeaders(t, ti, "token", exchangeForm, map[string]string{
		httpapi.HeaderMobileProtocolRevision: "1",
	})
	if status != http.StatusUpgradeRequired || tooOldResp.Error != httpapi.CodeAppTooOld {
		t.Fatalf("exchange with rev 1 when min=2 = (%d, %+v), want (426, app_too_old)", status, tooOldResp)
	}

	// Missing revision on token exchange also returns 426 app_too_old without consuming the code.
	status, tooOldResp = oauthPost(t, ti, "token", exchangeForm)
	if status != http.StatusUpgradeRequired || tooOldResp.Error != httpapi.CodeAppTooOld {
		t.Fatalf("exchange without revision = (%d, %+v), want (426, app_too_old)", status, tooOldResp)
	}

	// Updating revision to 2 succeeds using the EXACT SAME authorization code!
	status, tokens := oauthPostWithHeaders(t, ti, "token", exchangeForm, map[string]string{
		httpapi.HeaderMobileProtocolRevision: "2",
	})
	if status != http.StatusOK || tokens.Access == "" || tokens.Refresh == "" || tokens.FamilyID == "" {
		t.Fatalf("exchange after updating revision to 2 = (%d, %+v)", status, tokens)
	}

	// 3. Authenticated API call with stale X-Outpost-Mobile-Protocol header rejects
	// with RFC 9457 426 app_too_old BEFORE token validation — even after access token expires!
	ti.Clock.Advance(20 * time.Minute) // access token is now expired
	apiResp, apiBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		"Authorization":                      "Bearer " + tokens.Access,
		httpapi.HeaderMobileProtocolRevision: "1",
	})
	assertAccountStatus(t, apiResp, apiBody, http.StatusUpgradeRequired, httpapi.CodeAppTooOld)
	var apiProb struct {
		Code   string `json:"code"`
		MinRev int    `json:"min_mobile_protocol_revision"`
	}
	if err := json.Unmarshal(apiBody, &apiProb); err != nil || apiProb.Code != httpapi.CodeAppTooOld || apiProb.MinRev != 2 {
		t.Fatalf("426 problem payload = %+v (err=%v, body=%s)", apiProb, err, apiBody)
	}

	// 4. Refresh with stale revision (1) or missing revision rejects with 426 app_too_old
	// BEFORE token validation and NEVER revokes the token family!
	refreshReq := url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {auth.ClientIDMobile},
		"refresh_token": {tokens.Refresh},
		"attempt_id":    {"att-proto-upgrade-1"},
	}
	status, tooOldResp = oauthPostWithHeaders(t, ti, "token", refreshReq, map[string]string{
		httpapi.HeaderMobileProtocolRevision: "1",
	})
	if status != http.StatusUpgradeRequired || tooOldResp.Error != httpapi.CodeAppTooOld {
		t.Fatalf("refresh with rev 1 when min=2 = (%d, %+v), want (426, app_too_old)", status, tooOldResp)
	}
	status, tooOldResp = oauthPost(t, ti, "token", refreshReq)
	if status != http.StatusUpgradeRequired || tooOldResp.Error != httpapi.CodeAppTooOld {
		t.Fatalf("refresh without revision = (%d, %+v), want (426, app_too_old)", status, tooOldResp)
	}

	// Verify the family is STILL intact in DB.
	var famCount int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_families WHERE id = ?`, tokens.FamilyID).Scan(&famCount); err != nil || famCount != 1 {
		t.Fatalf("family count after app_too_old refresh = (%d, %v), want 1", famCount, err)
	}

	// Updating revision to 2 (via form param or header) succeeds on the EXACT SAME family!
	refreshReq.Set(httpapi.ParamMobileProtocolRevision, "2")
	status, refreshed := oauthPost(t, ti, "token", refreshReq)
	if status != http.StatusOK || refreshed.FamilyID != tokens.FamilyID || refreshed.Access == "" || refreshed.Refresh == "" {
		t.Fatalf("refresh after updating revision to 2 = (%d, %+v), want family_id=%q", status, refreshed, tokens.FamilyID)
	}

	// Even replaying the now-rotated old refresh token with a stale revision MUST
	// be rejected with 426 app_too_old BEFORE reuse detection so it does NOT revoke
	// the live family!
	ti.Clock.Advance(5 * time.Minute)
	staleReplay := url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {auth.ClientIDMobile},
		"refresh_token": {tokens.Refresh},
		"attempt_id":    {"wrong-attempt-would-revoke-if-validated"},
	}
	status, tooOldResp = oauthPostWithHeaders(t, ti, "token", staleReplay, map[string]string{
		httpapi.HeaderMobileProtocolRevision: "1",
	})
	if status != http.StatusUpgradeRequired || tooOldResp.Error != httpapi.CodeAppTooOld {
		t.Fatalf("stale-revision replay = (%d, %+v), want (426, app_too_old)", status, tooOldResp)
	}
	// The refreshed access token MUST still work (family was not revoked).
	okResp, okBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		"Authorization":                      "Bearer " + refreshed.Access,
		httpapi.HeaderMobileProtocolRevision: "2",
	})
	assertAccountStatus(t, okResp, okBody, http.StatusOK, "")

	// 5. Local sign-out via POST /api/v1/oauth/revoke is NEVER blocked by app_too_old,
	// even if an outdated app omits or sends an old protocol revision.
	revokeStatus, _ := oauthPostWithHeaders(t, ti, "revoke", url.Values{
		"client_id": {auth.ClientIDMobile},
		"token":     {refreshed.Refresh},
	}, map[string]string{
		httpapi.HeaderMobileProtocolRevision: "1",
	})
	if revokeStatus != http.StatusOK {
		t.Fatalf("POST /api/v1/oauth/revoke with old revision = %d, want 200", revokeStatus)
	}
	revokedResp, revokedBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(refreshed.Access))
	assertAccountStatus(t, revokedResp, revokedBody, http.StatusUnauthorized, "unauthenticated")

	// 6. Desktop (outpost-desktop) OAuth authorize, exchange, and refresh stay
	// completely unchanged with no mobile protocol revision header or param.
	deskForm := oauthCode(t, ti, session, "workspace:read offline_access")
	deskStatus, deskTokens := oauthPost(t, ti, "token", deskForm)
	if deskStatus != http.StatusOK || deskTokens.Access == "" || deskTokens.Refresh == "" {
		t.Fatalf("desktop exchange without mobile protocol revision = (%d, %+v)", deskStatus, deskTokens)
	}
	deskRefStatus, deskRefreshed := oauthPost(t, ti, "token", refreshForm(deskTokens.Refresh))
	if deskRefStatus != http.StatusOK || deskRefreshed.Access == "" {
		t.Fatalf("desktop refresh without mobile protocol revision = (%d, %+v)", deskRefStatus, deskRefreshed)
	}
	deskMeResp, deskMeBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(deskRefreshed.Access))
	assertAccountStatus(t, deskMeResp, deskMeBody, http.StatusOK, "")

	// 7. MCP OAuth authorize, consent, exchange, and refresh stay completely
	// unchanged with no mobile protocol revision header or param even when Min=2.
	stepUpAccount(t, ti, session, "correct horse battery staple")
	mcpEnableResp, mcpEnableBody := doJSONReq(t, ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": settings.ReadOnlyMCPPermissions(),
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, mcpEnableResp, mcpEnableBody, http.StatusOK, "")
	userMCPResp, userMCPBody := doJSONReq(t, ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, userMCPResp, userMCPBody, http.StatusOK, "")

	const mcpClientID = "mcp-proto-nonregression"
	const mcpRedirect = "http://127.0.0.1:49160/callback"
	seedRegisteredMCPOAuthClient(t, ti, mcpClientID, "Protocol Test Assistant", []string{"http://127.0.0.1/callback"}, []string{"authorization_code", "refresh_token"})
	mcpResource := auth.CanonicalMCPResourceURL(ti.URL)
	mcpCode, _ := authorizeMCPOAuthCode(t, ti, session, ti.URL, mcpClientID, mcpRedirect, auth.ScopeMCP, mcpResource, "mcp-state")
	mcpStatus, mcpTokens := oauthPost(t, ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {mcpClientID},
		"redirect_uri":  {mcpRedirect},
		"code":          {mcpCode},
		"code_verifier": {oauthVerifier},
		"resource":      {mcpResource},
	})
	if mcpStatus != http.StatusOK || mcpTokens.Access == "" || mcpTokens.Refresh == "" {
		t.Fatalf("MCP exchange without mobile protocol revision = (%d, %+v)", mcpStatus, mcpTokens)
	}
	mcpRefStatus, mcpRefreshed := oauthPost(t, ti, "token", url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {mcpClientID},
		"refresh_token": {mcpTokens.Refresh},
		"resource":      {mcpResource},
	})
	if mcpRefStatus != http.StatusOK || mcpRefreshed.Access == "" {
		t.Fatalf("MCP refresh without mobile protocol revision = (%d, %+v)", mcpRefStatus, mcpRefreshed)
	}
}

func TestMobileOAuthConsentAlwaysShownAndSanitizesDeviceName(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")

	// 1. First mobile authorization with unsanitized device_name ALWAYS redirects
	// to /oauth/consent and exposes sanitized device_name on GET /api/v1/oauth/consent/{id}.
	q1 := mobileOAuthAuthorization(mobileStoreRedirect, "workspace:read workspace:write offline_access")
	q1.Set("device_name", "\t  Andrew's\x00 \u202EiPhone\r\n  16 Pro  ")
	q1.Set("device_platform", "iOS")
	approval1 := oauthApproval(t, ti, session, auth.OAuthAuthorizePath+"?"+q1.Encode())
	approvalID1 := approval1.Get("approval")

	resp, body := doJSONReq(t, ti, http.MethodGet, auth.OAuthConsentPath+"/"+approvalID1, nil, session, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var consent1 auth.OAuthConsentResource
	if err := json.Unmarshal(body, &consent1); err != nil {
		t.Fatalf("decode consent1: %v (%s)", err, body)
	}
	if consent1.Purpose != "api" || consent1.ClientID != auth.ClientIDMobile || consent1.ClientName != "Outpost Mobile" ||
		consent1.ClientNameSource != "builtin" || consent1.RegistrationType != "builtin" || consent1.RequiresStepUp {
		t.Fatalf("unexpected mobile consent metadata: %+v", consent1)
	}
	if consent1.DeviceName != "Andrew's iPhone 16 Pro" {
		t.Fatalf("consent1.DeviceName = %q, want %q", consent1.DeviceName, "Andrew's iPhone 16 Pro")
	}

	// Approving consumes the approval once and issues a code carrying the sanitized device_name.
	resp, body = doJSONReq(t, ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalID1, map[string]any{
		"decision": "allow",
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var dec1 auth.OAuthConsentDecisionResult
	if err := json.Unmarshal(body, &dec1); err != nil {
		t.Fatalf("decode dec1: %v (%s)", err, body)
	}
	dest1, err := url.Parse(dec1.RedirectTo)
	if err != nil || dest1.Query().Get("code") == "" || dest1.Query().Get("iss") != ti.URL {
		t.Fatalf("dec1 redirect = %q (err=%v)", dec1.RedirectTo, err)
	}

	// Re-submitting the consumed approval returns 404 not_found.
	resp, body = doJSONReq(t, ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalID1, map[string]any{
		"decision": "allow",
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Exchange completes an active mobile family for this User.
	st, tok1 := oauthPost(t, ti, "token", url.Values{
		"grant_type":                        {"authorization_code"},
		"client_id":                         {auth.ClientIDMobile},
		"redirect_uri":                      {mobileStoreRedirect},
		"code":                              {dest1.Query().Get("code")},
		"code_verifier":                     {oauthVerifier},
		httpapi.ParamMobileProtocolRevision: {"1"},
	})
	if st != http.StatusOK || tok1.FamilyID == "" {
		t.Fatalf("exchange1 = (%d, %+v)", st, tok1)
	}

	// 2. Second authorization for the SAME User who already has an active mobile
	// sign-in (and even with prompt=none) MUST STILL redirect to /oauth/consent
	// and never auto-skip consent or directly issue a code.
	longUTF8Name := strings.Repeat("📱", 40) // 160 bytes (> 128 byte cap)
	q2 := mobileOAuthAuthorization(mobileDevRedirect, "workspace:read workspace:write offline_access")
	q2.Set("prompt", "none")
	q2.Set("device_name", longUTF8Name)
	resp, _ = oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+q2.Encode(), session)
	dest2, err := resp.Location()
	if resp.StatusCode != http.StatusFound || err != nil || dest2.Path != "/oauth/consent" || dest2.Query().Get("approval") == "" || dest2.Query().Get("code") != "" {
		t.Fatalf("second mobile authorize MUST redirect to /oauth/consent without auto-skipping, got status=%d Location=%q", resp.StatusCode, resp.Header.Get("Location"))
	}
	approvalID2 := dest2.Query().Get("approval")
	if approvalID2 == approvalID1 {
		t.Fatal("second mobile authorize reused prior approval token")
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, auth.OAuthConsentPath+"/"+approvalID2, nil, session, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var consent2 auth.OAuthConsentResource
	if err := json.Unmarshal(body, &consent2); err != nil {
		t.Fatalf("decode consent2: %v (%s)", err, body)
	}
	if len(consent2.DeviceName) == 0 || len(consent2.DeviceName) > 128 || !utf8.ValidString(consent2.DeviceName) {
		t.Fatalf("consent2.DeviceName not bounded valid UTF-8: len=%d val=%q", len(consent2.DeviceName), consent2.DeviceName)
	}

	// Denying consent consumes the approval and returns access_denied with no code created.
	resp, body = doJSONReq(t, ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalID2, map[string]any{
		"decision": "deny",
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var denyDec auth.OAuthConsentDecisionResult
	if err := json.Unmarshal(body, &denyDec); err != nil {
		t.Fatalf("decode deny decision: %v (%s)", err, body)
	}
	denyDest, err := url.Parse(denyDec.RedirectTo)
	if err != nil || denyDest.Query().Get("error") != "access_denied" || denyDest.Query().Get("code") != "" || denyDest.Query().Get("iss") != ti.URL {
		t.Fatalf("deny redirect = %q (err=%v), want error=access_denied without code", denyDec.RedirectTo, err)
	}

	// 3. Defense-in-depth: tampered oauth_approvals rows are sanitized on consent
	// inspection and rejected on approval if scopes were tampered outside mobile limits.
	q3 := mobileOAuthAuthorization(mobileStoreRedirect, "workspace:read offline_access")
	q3.Set("device_name", "Clean Phone")
	approval3 := oauthApproval(t, ti, session, auth.OAuthAuthorizePath+"?"+q3.Encode())
	approvalID3 := approval3.Get("approval")
	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE oauth_approvals SET device_name = ? WHERE client_id = ?`, "Raw\x00 \u202EDB\nName", auth.ClientIDMobile,
	); err != nil {
		t.Fatalf("tamper approval device_name: %v", err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, auth.OAuthConsentPath+"/"+approvalID3, nil, session, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var consent3 auth.OAuthConsentResource
	if err := json.Unmarshal(body, &consent3); err != nil {
		t.Fatalf("decode consent3: %v (%s)", err, body)
	}
	if consent3.DeviceName != "Raw DB Name" {
		t.Fatalf("consent3.DeviceName from tampered DB = %q, want %q", consent3.DeviceName, "Raw DB Name")
	}

	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE oauth_approvals SET scopes = 'workspace:read admin' WHERE client_id = ?`, auth.ClientIDMobile,
	); err != nil {
		t.Fatalf("tamper approval scopes: %v", err)
	}
	resp, body = doJSONReq(t, ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalID3, map[string]any{
		"decision": "allow",
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusBadRequest, "invalid_scope")
}

package app_test

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

const (
	driveIPv4Redirect = "http://127.0.0.1:49321/oauth/callback"
	driveIPv6Redirect = "http://[::1]:49322/oauth/callback"
)

func driveOAuthAuthorization(redirectURI, scopes string) url.Values {
	digest := sha256.Sum256([]byte(oauthVerifier))
	q := url.Values{
		"client_id":                        {auth.ClientIDDrive},
		"response_type":                    {"code"},
		"redirect_uri":                     {redirectURI},
		"state":                            {"drive-state"},
		"code_challenge_method":            {"S256"},
		"code_challenge":                   {base64.RawURLEncoding.EncodeToString(digest[:])},
		httpapi.ParamDriveProtocolRevision: {"1"},
	}
	if scopes != "" {
		q.Set("scope", scopes)
	}
	return q
}

func driveBearerHeaders(accessToken string, rev ...string) map[string]string {
	r := strconv.Itoa(version.DriveProtocolRevision)
	if len(rev) > 0 {
		r = rev[0]
	}
	h := map[string]string{
		"Authorization": "Bearer " + accessToken,
	}
	if r != "" {
		h[httpapi.HeaderDriveProtocolRevision] = r
	}
	return h
}

func issueDriveOAuthTokens(t *testing.T, ti *testutil.TestInstance, session *http.Cookie, redirectURI, scopes string) (oauthTestTokens, auth.OAuthConsentResource) {
	t.Helper()
	q := driveOAuthAuthorization(redirectURI, scopes)
	code, consent := approveMobileOAuthCode(t, ti, session, q)
	status, tokens := oauthPostWithHeaders(t, ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {auth.ClientIDDrive},
		"redirect_uri":  {redirectURI},
		"code":          {code},
		"code_verifier": {oauthVerifier},
	}, map[string]string{
		httpapi.HeaderDriveProtocolRevision: strconv.Itoa(version.DriveProtocolRevision),
	})
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("outpost-drive token exchange = (%d, %+v)", status, tokens)
	}
	return tokens, consent
}

func TestDriveOAuthClientSeedingScopesAndDiscovery(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")

	// 1. OAuth discovery advertises drive:read and drive:write.
	discResp, discBody := doJSONReq(t, ti, http.MethodGet, auth.OAuthAuthorizationServerPath, nil, nil, nil)
	assertAccountStatus(t, discResp, discBody, http.StatusOK, "")
	var asMeta struct {
		ScopesSupported []string `json:"scopes_supported"`
	}
	if err := json.Unmarshal(discBody, &asMeta); err != nil {
		t.Fatalf("decode authorization server metadata: %v (%s)", err, discBody)
	}
	for _, want := range []string{auth.ScopeDriveRead, auth.ScopeDriveWrite, auth.ScopeRead, auth.ScopeWrite, "offline_access"} {
		if !slices.Contains(asMeta.ScopesSupported, want) {
			t.Fatalf("scopes_supported = %v, missing %q", asMeta.ScopesSupported, want)
		}
	}

	// 2. outpost-drive supports both IPv4 and IPv6 loopback redirects; omitted scope defaults to drive:read.
	roTokens, roConsent := issueDriveOAuthTokens(t, ti, session, driveIPv4Redirect, "")
	if roTokens.Scope != auth.ScopeDriveRead {
		t.Fatalf("omitted scope on outpost-drive = %q, want %q", roTokens.Scope, auth.ScopeDriveRead)
	}
	if roConsent.ClientName != "Outpost Drive" || roConsent.ClientID != auth.ClientIDDrive || !roConsent.RedirectLoopback {
		t.Fatalf("unexpected outpost-drive consent resource: %+v", roConsent)
	}
	if len(roConsent.Scopes) != 1 || roConsent.Scopes[0].Scope != auth.ScopeDriveRead || roConsent.Scopes[0].Label == auth.ScopeDriveRead {
		t.Fatalf("expected plain-English drive:read consent label, got %+v", roConsent.Scopes)
	}

	rwTokens, rwConsent := issueDriveOAuthTokens(t, ti, session, driveIPv6Redirect, "drive:read drive:write offline_access")
	if rwTokens.Scope != "drive:read drive:write offline_access" || rwTokens.Refresh == "" {
		t.Fatalf("IPv6 outpost-drive tokens = %+v, want drive:read drive:write offline_access + refresh", rwTokens)
	}
	if !rwConsent.RedirectLoopback || rwConsent.RedirectHost != "::1" {
		t.Fatalf("IPv6 consent redirect metadata = (loopback=%v host=%q), want (true, ::1)", rwConsent.RedirectLoopback, rwConsent.RedirectHost)
	}
	if len(rwConsent.Scopes) != 3 || rwConsent.Scopes[1].Scope != auth.ScopeDriveWrite || rwConsent.Scopes[1].Label == auth.ScopeDriveWrite {
		t.Fatalf("expected plain-English drive:write consent label, got %+v", rwConsent.Scopes)
	}

	// 3. outpost-desktop remains untouched (still rejects IPv6 [::1] and rejects drive:* scopes).
	deskIPv6 := oauthAuthorization("workspace:read")
	deskIPv6.Set("redirect_uri", driveIPv6Redirect)
	resp, _ := oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+deskIPv6.Encode(), session)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("outpost-desktop IPv6 loopback status = %d, want 400 (must remain unchanged)", resp.StatusCode)
	}
	for _, badScope := range []string{auth.ScopeDriveRead, auth.ScopeDriveWrite} {
		deskBad := oauthAuthorization(badScope)
		resp, _ := oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+deskBad.Encode(), session)
		if resp.StatusCode != http.StatusFound || redirectValues(t, resp).Get("error") != "invalid_scope" {
			t.Fatalf("outpost-desktop with %q status=%d Location=%q, want 302 invalid_scope", badScope, resp.StatusCode, resp.Header.Get("Location"))
		}
		mobBad := mobileOAuthAuthorization(mobileStoreRedirect, badScope)
		resp, _ = oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+mobBad.Encode(), session)
		if resp.StatusCode != http.StatusFound || redirectValues(t, resp).Get("error") != "invalid_scope" {
			t.Fatalf("outpost-mobile with %q status=%d Location=%q, want 302 invalid_scope", badScope, resp.StatusCode, resp.Header.Get("Location"))
		}
	}

	// 4. outpost-drive rejects workspace:*, admin, dav, and mcp scopes.
	for _, badScope := range []string{auth.ScopeRead, auth.ScopeWrite, auth.ScopeAdmin, auth.ScopeDAV, auth.ScopeMCP, "drive:read workspace:read"} {
		driveBad := driveOAuthAuthorization(driveIPv4Redirect, badScope)
		resp, _ := oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+driveBad.Encode(), session)
		if resp.StatusCode != http.StatusFound || redirectValues(t, resp).Get("error") != "invalid_scope" {
			t.Fatalf("outpost-drive with %q status=%d Location=%q, want 302 invalid_scope", badScope, resp.StatusCode, resp.Header.Get("Location"))
		}
	}

	// 5. workspace:read / workspace:write (outpost-desktop) continue working on Drive routes,
	// including permanent Trash purge which drive:* tokens cannot call.
	deskForm := oauthCode(t, ti, session, "workspace:read workspace:write")
	st, deskTok := oauthPost(t, ti, "token", deskForm)
	if st != http.StatusOK || deskTok.Access == "" {
		t.Fatalf("desktop token exchange = (%d, %+v)", st, deskTok)
	}
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/drive/items", nil, nil, bearer(deskTok.Access))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/drive/items/folders", map[string]any{"name": "DesktopFolder"}, nil, bearer(deskTok.Access))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	resp, body = doJSONReq(t, ti, http.MethodDelete, "/api/v1/drive/trash", nil, nil, bearer(deskTok.Access))
	if resp.StatusCode == http.StatusForbidden {
		t.Fatalf("workspace:write should still be allowed on DELETE /api/v1/drive/trash, got 403: %s", body)
	}
}

func TestDriveOAuthDenyByDefaultRouteWalker(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")

	// Enable Instance and User MCP so /mcp tests real auth rejection rather than 404.
	stepUpAccount(t, ti, session, "correct horse battery staple")
	resp, body := doJSONReq(t, ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": settings.ReadOnlyMCPPermissions(),
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	driveRW, _ := issueDriveOAuthTokens(t, ti, session, driveIPv4Redirect, "drive:read drive:write offline_access")
	driveRO, _ := issueDriveOAuthTokens(t, ti, session, driveIPv4Redirect, "drive:read")
	driveWO, _ := issueDriveOAuthTokens(t, ti, session, driveIPv4Redirect, "drive:write")

	type routeKey struct {
		method  string
		pattern string
	}

	// Explicit allowlist under test — mirrors ADR-0039 and ticket #1278.
	expectedAllowed := map[routeKey]string{
		{http.MethodGet, "/api/v1/drive/items"}:                auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/drive/items/{id}"}:           auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/drive/items/{id}/summary"}:   auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/drive/items/{id}/metadata"}:  auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/drive/items/{id}/content"}:   auth.ScopeDriveRead,
		{http.MethodHead, "/api/v1/drive/items/{id}/content"}:  auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/drive/items/{id}/download"}:  auth.ScopeDriveRead,
		{http.MethodHead, "/api/v1/drive/items/{id}/download"}: auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/drive/downloads"}:            auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/drive/items/{id}/thumbnail"}: auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/drive/items/{id}/preview"}:   auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/drive/jobs"}:                 auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/shares"}:                     auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/shares/{id}"}:                auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/jobs/{id}"}:                  auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/sync/changes"}:               auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/events"}:                     auth.ScopeDriveRead,
		{http.MethodGet, "/api/v1/me/capabilities"}:            auth.ScopeDriveRead,

		{http.MethodPost, "/api/v1/drive/items/folders"}:      auth.ScopeDriveWrite,
		{http.MethodPatch, "/api/v1/drive/items/{id}"}:        auth.ScopeDriveWrite,
		{http.MethodPost, "/api/v1/drive/items/transfer"}:     auth.ScopeDriveWrite,
		{http.MethodPost, "/api/v1/drive/items/upload"}:       auth.ScopeDriveWrite,
		{http.MethodPost, "/api/v1/drive/trash"}:              auth.ScopeDriveWrite,
		{http.MethodPost, "/api/v1/drive/trash/impact"}:       auth.ScopeDriveWrite,
		{http.MethodPost, "/api/v1/drive/trash/{id}/restore"}: auth.ScopeDriveWrite,
		{http.MethodPost, "/api/v1/drive/rescan"}:             auth.ScopeDriveWrite,
		{http.MethodOptions, "/api/v1/uploads"}:               auth.ScopeDriveWrite,
		{http.MethodPost, "/api/v1/uploads"}:                  auth.ScopeDriveWrite,
		{http.MethodHead, "/api/v1/uploads/{id}"}:             auth.ScopeDriveWrite,
		{http.MethodPatch, "/api/v1/uploads/{id}"}:            auth.ScopeDriveWrite,
		{http.MethodDelete, "/api/v1/uploads/{id}"}:           auth.ScopeDriveWrite,
		{http.MethodPost, "/api/v1/shares"}:                   auth.ScopeDriveWrite,
		{http.MethodPatch, "/api/v1/shares/{id}"}:             auth.ScopeDriveWrite,
		{http.MethodDelete, "/api/v1/shares/{id}"}:            auth.ScopeDriveWrite,
	}

	isPublicOrNonBearerRoute := func(pattern string) bool {
		if pattern == "/" || pattern == "/healthz" || pattern == "/readyz" ||
			pattern == "/metrics" || strings.HasPrefix(pattern, "/metrics/") ||
			pattern == "/mcp" ||
			pattern == "/s" || strings.HasPrefix(pattern, "/s/") ||
			strings.HasPrefix(pattern, "/.well-known/") ||
			strings.HasPrefix(pattern, "/api/v1/public/shares/") {
			return true
		}
		switch pattern {
		case "/api/v1/meta",
			"/api/v1/oauth/authorize",
			"/api/v1/oauth/token",
			"/api/v1/oauth/revoke",
			"/api/v1/oauth/register",
			"/api/v1/auth/setup",
			"/api/v1/auth/login",
			"/api/v1/auth/login/totp",
			"/api/v1/auth/register",
			"/api/v1/auth/invites/preview",
			"/api/v1/auth/password-reset/request",
			"/api/v1/auth/reset/{kind}",
			"/api/v1/auth/oidc/start",
			"/api/v1/auth/oidc/callback",
			"/api/v1/auth/mobile-pairing/exchange",
			"/api/v1/sync/google/notifications",
			"/api/v1/sync/oauth/callback",
			"/api/v1/mail/oauth/callback",
			"/api/v1/mail/remote-image":
			return true
		}
		return false
	}

	paramRe := regexp.MustCompile(`\{[^}]+\}`)
	materialize := func(pattern string) string {
		return paramRe.ReplaceAllString(pattern, "itm_01950000-0000-7000-8000-000000000001")
	}

	callRoute := func(method, path string, token string) (*http.Response, []byte) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, method, ti.URL+path, nil)
		if err != nil {
			t.Fatalf("new request %s %s: %v", method, path, err)
		}
		for k, v := range driveBearerHeaders(token) {
			req.Header.Set(k, v)
		}
		resp, err := ti.Client.Do(req)
		if err != nil {
			t.Fatalf("do request %s %s: %v", method, path, err)
		}
		// Close SSE response immediately after reading status/headers.
		if path == "/api/v1/events" && resp.StatusCode == http.StatusOK {
			cancel()
			_ = resp.Body.Close()
			return resp, nil
		}
		defer resp.Body.Close()
		var buf strings.Builder
		_, _ = bufio.NewReader(resp.Body).WriteTo(&buf)
		return resp, []byte(buf.String())
	}

	visitedAllowed := make(map[routeKey]bool)
	deniedCount := 0
	explicitlyCheckedDenied := map[routeKey]bool{
		{http.MethodGet, "/api/v1/drive/search"}:                 false,
		{http.MethodGet, "/api/v1/drive/tags"}:                   false,
		{http.MethodGet, "/api/v1/drive/trash"}:                  false,
		{http.MethodGet, "/api/v1/drive/watch"}:                  false,
		{http.MethodPut, "/api/v1/drive/items/stars"}:            false,
		{http.MethodPut, "/api/v1/drive/items/{id}/layout"}:      false,
		{http.MethodPut, "/api/v1/drive/items/{id}/tags"}:        false,
		{http.MethodPost, "/api/v1/drive/items/tags"}:            false,
		{http.MethodPost, "/api/v1/drive/jobs/{id}/retry"}:       false,
		{http.MethodDelete, "/api/v1/drive/trash"}:               false,
		{http.MethodDelete, "/api/v1/drive/trash/{id}"}:          false,
		{http.MethodPost, "/api/v1/shares/{id}/password/reveal"}: false,
		{http.MethodGet, "/api/v1/me/devices"}:                   false,
		{http.MethodDelete, "/api/v1/me/devices/{id}"}:           false,
		{http.MethodPost, "/api/v1/me/devices/sign-out-others"}:  false,
		{http.MethodPost, "/api/v1/me/devices/{id}/wipe"}:        false,
		{http.MethodPost, "/api/v1/auth/logout"}:                 false,
		{http.MethodGet, "/api/v1/mail/accounts"}:                false,
		{http.MethodGet, "/api/v1/calendars"}:                    false,
		{http.MethodGet, "/api/v1/contacts"}:                     false,
		{http.MethodGet, "/api/v1/tasks"}:                        false,
		{http.MethodGet, "/api/v1/notes"}:                        false,
		{http.MethodGet, "/api/v1/admin/users"}:                  false,
		{http.MethodGet, "/api/v1/admin/events"}:                 false,
		{http.MethodGet, "/api/v1/me/app-passwords"}:             false,
		{http.MethodGet, "/api/v1/me/mcp"}:                       false,
	}

	routes := ti.Instance.Handler().(chi.Routes)
	err := chi.Walk(routes, func(method, pattern string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if isPublicOrNonBearerRoute(pattern) {
			return nil
		}
		key := routeKey{method: method, pattern: pattern}
		path := materialize(pattern)

		if reqScope, ok := expectedAllowed[key]; ok {
			visitedAllowed[key] = true

			// Combined drive:read + drive:write token MUST NOT be blocked with 403 insufficient_scope.
			respRW, bodyRW := callRoute(method, path, driveRW.Access)
			if respRW.StatusCode == http.StatusForbidden && strings.Contains(string(bodyRW), `"insufficient_scope"`) {
				t.Errorf("allowed route %s %s rejected drive:read+drive:write with 403 insufficient_scope: %s", method, pattern, bodyRW)
			}

			// Opposite single-scope token MUST be rejected with 403 insufficient_scope.
			wrongToken := driveWO.Access
			if reqScope == auth.ScopeDriveWrite {
				wrongToken = driveRO.Access
			}
			respWrong, bodyWrong := callRoute(method, path, wrongToken)
			if respWrong.StatusCode != http.StatusForbidden {
				t.Errorf("route %s %s with wrong drive scope got %d, want 403; body=%s", method, pattern, respWrong.StatusCode, bodyWrong)
			}
			if !strings.Contains(respWrong.Header.Get("WWW-Authenticate"), `scope="`+reqScope+`"`) {
				t.Errorf("route %s %s WWW-Authenticate = %q, want scope=%q", method, pattern, respWrong.Header.Get("WWW-Authenticate"), reqScope)
			}
			return nil
		}

		// Every other authenticated route MUST be denied with 403 insufficient_scope!
		deniedCount++
		if _, tracked := explicitlyCheckedDenied[key]; tracked {
			explicitlyCheckedDenied[key] = true
		}
		respDenied, bodyDenied := callRoute(method, path, driveRW.Access)
		if respDenied.StatusCode != http.StatusForbidden {
			t.Errorf("non-Drive route %s %s returned %d with drive:read+drive:write token, want 403; body=%s", method, pattern, respDenied.StatusCode, bodyDenied)
		}
		if method != http.MethodHead && !strings.Contains(string(bodyDenied), `"insufficient_scope"`) {
			t.Errorf("non-Drive route %s %s 403 body = %s, want insufficient_scope", method, pattern, bodyDenied)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("chi.Walk: %v", err)
	}

	if deniedCount < 100 {
		t.Fatalf("expected route walker to verify >100 denied routes, got %d", deniedCount)
	}
	for key := range expectedAllowed {
		if !visitedAllowed[key] {
			t.Errorf("expected allowed route %s %s was never seen by chi.Walk", key.method, key.pattern)
		}
	}
	for key, seen := range explicitlyCheckedDenied {
		if !seen {
			t.Errorf("expected denied route %s %s was never seen by chi.Walk", key.method, key.pattern)
		}
	}

	// Explicitly verify embedded DAV (/dav/) returns 403 insufficient_scope (scope="dav")
	// and /mcp rejects drive:* Bearer tokens (never 200).
	davReq, err := http.NewRequestWithContext(t.Context(), "PROPFIND", ti.URL+"/dav/", nil)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range driveBearerHeaders(driveRW.Access) {
		davReq.Header.Set(k, v)
	}
	davResp, err := ti.Client.Do(davReq)
	if err != nil {
		t.Fatalf("PROPFIND /dav/: %v", err)
	}
	_ = davResp.Body.Close()
	if davResp.StatusCode != http.StatusForbidden {
		t.Fatalf("PROPFIND /dav/ with drive:* token status = %d, want 403", davResp.StatusCode)
	}

	mcpReq, err := http.NewRequestWithContext(t.Context(), http.MethodPost, ti.URL+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	if err != nil {
		t.Fatal(err)
	}
	mcpReq.Header.Set("Content-Type", "application/json")
	mcpReq.Header.Set("Accept", "application/json, text/event-stream")
	for k, v := range driveBearerHeaders(driveRW.Access) {
		mcpReq.Header.Set(k, v)
	}
	mcpResp, err := ti.Client.Do(mcpReq)
	if err != nil {
		t.Fatalf("POST /mcp: %v", err)
	}
	_ = mcpResp.Body.Close()
	// /mcp enforces strict surface isolation inside auth.Service.Authenticate (ADR-0002),
	// rejecting non-MCP Bearer tokens with 401 Unauthorized.
	if mcpResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("POST /mcp with drive:* token status = %d, want 401", mcpResp.StatusCode)
	}
}

func TestDriveScopedJobsSyncChangesAndSSE(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	alice, aliceSession := setupAdminHTTP(t, ti, "alice@example.test", "alice", "correct horse battery staple")
	stepUpAccount(t, ti, aliceSession, "correct horse battery staple")
	bobUserID := createUserByAdminHTTP(t, ti, aliceSession, "bob@example.test", "bob", "another horse battery staple")
	var bobWorkspaceID string
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT id FROM workspaces WHERE user_id = ?`, bobUserID).Scan(&bobWorkspaceID); err != nil {
		t.Fatalf("lookup bob workspace: %v", err)
	}

	driveRO, _ := issueDriveOAuthTokens(t, ti, aliceSession, driveIPv4Redirect, "drive:read")
	driveRW, _ := issueDriveOAuthTokens(t, ti, aliceSession, driveIPv4Redirect, "drive:read drive:write")

	// 1. Drive-scoped GET /api/v1/jobs/{id} and purge-retry blocking on POST /api/v1/drive/jobs/{id}/retry.
	driveJob, err := ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		WorkspaceID: alice.WorkspaceID,
		Kind:        "drive.s3_mutation",
		Pool:        jobs.PoolIO,
	})
	if err != nil {
		t.Fatalf("enqueue drive job: %v", err)
	}
	// Seed failed S3 purge and empty-trash jobs directly so background workers never race them:
	// drive:write tokens MUST NOT be able to retry them (403 insufficient_scope).
	nowStr := db.FormatTime(ti.Clock.Now().UTC())
	for i, action := range []string{"purge", "empty"} {
		purgeJobID := "job_01950000-0000-7000-8000-00000000010" + strconv.Itoa(i)
		if _, err := ti.DB.Writer().ExecContext(t.Context(), `
			INSERT INTO jobs (id, workspace_id, pool, kind, dedupe_key, payload_json, status, attempts, max_attempts, run_at, created_at, updated_at)
			VALUES (?, ?, 'io', 'drive.s3_mutation', NULL, ?, 'failed', 1, 3, ?, ?, ?)`,
			purgeJobID, alice.WorkspaceID, `{"action":"`+action+`","binding":"s3:test"}`, nowStr, nowStr, nowStr,
		); err != nil {
			t.Fatalf("insert failed S3 %s job: %v", action, err)
		}
		resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/drive/jobs/"+purgeJobID+"/retry", nil, nil, driveBearerHeaders(driveRW.Access))
		assertAccountStatus(t, resp, body, http.StatusForbidden, "insufficient_scope")
		var statusAfter string
		if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT status FROM jobs WHERE id = ?`, purgeJobID).Scan(&statusAfter); err != nil || statusAfter != "failed" {
			t.Fatalf("S3 %s job status after rejected drive retry = (%q, %v), want failed", action, statusAfter, err)
		}
	}
	mailJob, err := ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		WorkspaceID: alice.WorkspaceID,
		Kind:        "mail.send_message",
		Pool:        jobs.PoolIO,
	})
	if err != nil {
		t.Fatalf("enqueue mail job: %v", err)
	}
	bobDriveJob, err := ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		WorkspaceID: bobWorkspaceID,
		Kind:        "drive.s3_mutation",
		Pool:        jobs.PoolIO,
	})
	if err != nil {
		t.Fatalf("enqueue bob drive job: %v", err)
	}

	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/jobs/"+driveJob.ID, nil, nil, driveBearerHeaders(driveRO.Access))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/jobs/"+mailJob.ID, nil, nil, driveBearerHeaders(driveRO.Access))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "insufficient_scope")

	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/jobs/"+bobDriveJob.ID, nil, nil, driveBearerHeaders(driveRO.Access))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 2. Server-enforced pillars=drive on GET /api/v1/sync/changes.
	if _, err := ti.Sync.AppendChange(t.Context(), wsync.AppendInput{
		WorkspaceID: alice.WorkspaceID, Pillar: "mail", ResourceType: "message", ResourceID: "msg_1", Op: wsync.OpUpsert,
	}); err != nil {
		t.Fatalf("AppendChange(mail): %v", err)
	}
	driveCh, err := ti.Sync.AppendChange(t.Context(), wsync.AppendInput{
		WorkspaceID: alice.WorkspaceID, Pillar: "drive", ResourceType: "item", ResourceID: "itm_1", Op: wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(drive): %v", err)
	}
	if _, err := ti.Sync.AppendChange(t.Context(), wsync.AppendInput{
		WorkspaceID: alice.WorkspaceID, Pillar: "calendar", ResourceType: "event", ResourceID: "evt_1", Op: wsync.OpUpsert,
	}); err != nil {
		t.Fatalf("AppendChange(calendar): %v", err)
	}

	for _, queryPath := range []string{
		"/api/v1/sync/changes?since=0",
		"/api/v1/sync/changes?since=0&pillars=mail",
		"/api/v1/sync/changes?since=0&pillars=mail,calendar,drive",
	} {
		resp, body := doJSONReq(t, ti, http.MethodGet, queryPath, nil, nil, driveBearerHeaders(driveRO.Access))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		var changes struct {
			Items []struct {
				Seq    int64  `json:"seq"`
				Pillar string `json:"pillar"`
			} `json:"items"`
		}
		if err := json.Unmarshal(body, &changes); err != nil {
			t.Fatalf("decode %s: %v (%s)", queryPath, err, body)
		}
		if len(changes.Items) == 0 {
			t.Fatalf("%s returned 0 items, expected drive seq=%d", queryPath, driveCh.Seq)
		}
		for _, item := range changes.Items {
			if item.Pillar != "drive" {
				t.Fatalf("%s leaked non-drive change: %+v", queryPath, item)
			}
		}
	}

	// 3. Server-enforced pillars=drive on GET /api/v1/events (live stream).
	sseCtx, sseCancel := context.WithCancel(t.Context())
	defer sseCancel()
	sseReq, err := http.NewRequestWithContext(sseCtx, http.MethodGet, ti.URL+"/api/v1/events?pillars=mail,calendar", nil)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range driveBearerHeaders(driveRO.Access) {
		sseReq.Header.Set(k, v)
	}
	sseResp, err := ti.Client.Do(sseReq)
	if err != nil {
		t.Fatalf("GET /api/v1/events: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/events status = %d, want 200", sseResp.StatusCode)
	}

	// Publish non-Drive events first, followed by Drive events.
	ti.SSE.PublishChange(wsync.Change{Seq: 500, WorkspaceID: alice.WorkspaceID, Pillar: "mail", ResourceType: "message", ResourceID: "msg_live", Op: wsync.OpUpsert})
	ti.SSE.PublishJobUpdated(jobs.Job{ID: mailJob.ID, WorkspaceID: alice.WorkspaceID, Kind: "mail.send_message", Status: jobs.StatusRunning})
	ti.SSE.PublishSyncStatus(alice.WorkspaceID, sse.SyncStatusEvent{Pillar: "mail", State: "syncing"})
	ti.SSE.PublishMailCountsUpdated(alice.WorkspaceID, sse.MailCountsUpdatedEvent{
		AccountID: "mac_1",
		Folders:   []sse.MailFolderCounts{{FolderID: "mfl_1", UnreadCount: 1, TotalCount: 1}},
	})
	ti.SSE.PublishChange(wsync.Change{Seq: 501, WorkspaceID: alice.WorkspaceID, Pillar: "drive", ResourceType: "item", ResourceID: "itm_live", Op: wsync.OpUpsert})
	ti.SSE.PublishJobUpdated(jobs.Job{ID: driveJob.ID, WorkspaceID: alice.WorkspaceID, Kind: "drive.s3_mutation", Status: jobs.StatusRunning})
	ti.SSE.PublishSyncStatus(alice.WorkspaceID, sse.SyncStatusEvent{Pillar: "drive", State: "idle"})

	readEvent := func(r *bufio.Reader) (string, string) {
		t.Helper()
		var evName, data string
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				t.Fatalf("read SSE line: %v", err)
			}
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				if evName != "" || data != "" {
					return evName, data
				}
				continue
			}
			if strings.HasPrefix(line, ":") {
				continue
			}
			if strings.HasPrefix(line, "event:") {
				evName = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			} else if strings.HasPrefix(line, "data:") {
				data = strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			}
		}
	}

	reader := bufio.NewReader(sseResp.Body)
	if ev, data := readEvent(reader); ev != sse.EventItemChanged || !strings.Contains(data, `"itm_live"`) {
		t.Fatalf("SSE event 1 = (%q, %s), want drive item.changed itm_live", ev, data)
	}
	if ev, data := readEvent(reader); ev != sse.EventJobUpdated || !strings.Contains(data, driveJob.ID) {
		t.Fatalf("SSE event 2 = (%q, %s), want drive job.updated %s", ev, data, driveJob.ID)
	}
	if ev, data := readEvent(reader); ev != sse.EventSyncStatus || !strings.Contains(data, `"pillar":"drive"`) {
		t.Fatalf("SSE event 3 = (%q, %s), want drive sync.status", ev, data)
	}
}

func TestDriveProtocolRevisionEnforcementAndDualHeaders(t *testing.T) {
	t.Parallel()

	var minRev atomic.Int64
	minRev.Store(1)
	ti := testutil.NewTestInstance(t, testutil.WithDriveProtocolPolicy(func() version.DriveProtocolPolicy {
		return version.DriveProtocolPolicy{Current: 3, Min: int(minRev.Load()), Warn: 2}
	}))
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")

	// 1. GET /api/v1/meta advertises drive_protocol_revision fields and drive_oauth capability,
	// and is never blocked even with a stale X-Outpost-Drive-Protocol header.
	resp, rawMeta := doJSONReq(t, ti, http.MethodGet, "/api/v1/meta", nil, nil, map[string]string{
		httpapi.HeaderDriveProtocolRevision: "0",
	})
	assertAccountStatus(t, resp, rawMeta, http.StatusOK, "")
	var meta struct {
		DriveProtocolRevision     int      `json:"drive_protocol_revision"`
		MinDriveProtocolRevision  int      `json:"min_drive_protocol_revision"`
		WarnDriveProtocolRevision int      `json:"warn_drive_protocol_revision"`
		Capabilities              []string `json:"capabilities"`
	}
	if err := json.Unmarshal(rawMeta, &meta); err != nil {
		t.Fatalf("decode /api/v1/meta: %v (%s)", err, rawMeta)
	}
	if meta.DriveProtocolRevision != 3 || meta.MinDriveProtocolRevision != 1 || meta.WarnDriveProtocolRevision != 2 {
		t.Fatalf("meta drive revisions = %+v, want {3 1 2}", meta)
	}
	for _, want := range []string{"drive_content_sha256", "drive_device_attribution", "drive_mutation_preconditions", "drive_oauth", "drive_recursive_list"} {
		if !slices.Contains(meta.Capabilities, want) {
			t.Fatalf("meta capabilities = %v, missing %q", meta.Capabilities, want)
		}
	}
	if !slices.IsSorted(meta.Capabilities) {
		t.Fatalf("meta capabilities = %v, want sorted", meta.Capabilities)
	}

	// 2. Missing revision on GET /api/v1/oauth/authorize for outpost-drive redirects app_too_old
	// on verified loopback URI and returns direct 426 JSON on unregistered URI, creating zero approvals.
	missingQ := driveOAuthAuthorization(driveIPv4Redirect, "drive:read offline_access")
	missingQ.Del(httpapi.ParamDriveProtocolRevision)
	authResp, authBody := oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+missingQ.Encode(), session)
	if authResp.StatusCode != http.StatusFound {
		t.Fatalf("missing drive_protocol_revision status = %d, want 302; body=%s", authResp.StatusCode, authBody)
	}
	vals := redirectValues(t, authResp)
	if vals.Get("error") != httpapi.CodeAppTooOld || vals.Get("min_drive_protocol_revision") != "1" || vals.Get("state") != "drive-state" {
		t.Fatalf("missing drive_protocol_revision redirect = %v", vals)
	}

	evilQ := driveOAuthAuthorization("https://evil.example/cb", "drive:read")
	evilQ.Del(httpapi.ParamDriveProtocolRevision)
	evilResp, evilBody := oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+evilQ.Encode(), session)
	if evilResp.StatusCode != http.StatusUpgradeRequired || !strings.Contains(string(evilBody), `"min_drive_protocol_revision":1`) {
		t.Fatalf("unregistered redirect app_too_old = (%d, %s)", evilResp.StatusCode, evilBody)
	}

	// Dual mobile+Drive protocol params on /oauth/authorize -> 400 invalid_request.
	dualAuthQ := driveOAuthAuthorization(driveIPv4Redirect, "drive:read")
	dualAuthQ.Set(httpapi.ParamMobileProtocolRevision, "1")
	dualAuthResp, dualAuthBody := oauthNavigate(t, ti, auth.OAuthAuthorizePath+"?"+dualAuthQ.Encode(), session)
	if dualAuthResp.StatusCode != http.StatusBadRequest || !strings.Contains(string(dualAuthBody), `"invalid_request"`) {
		t.Fatalf("dual protocol authorize = (%d, %s), want 400 invalid_request", dualAuthResp.StatusCode, dualAuthBody)
	}

	// 3. Authorize at rev 1, then raise server min to 2 BEFORE code exchange:
	// exchange at rev 1 or omitted fails with 426 app_too_old WITHOUT consuming the code!
	okQ := driveOAuthAuthorization(driveIPv4Redirect, "drive:read offline_access")
	code, _ := approveMobileOAuthCode(t, ti, session, okQ)

	minRev.Store(2)
	exForm := url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {auth.ClientIDDrive},
		"redirect_uri":  {driveIPv4Redirect},
		"code":          {code},
		"code_verifier": {oauthVerifier},
	}
	st, errTok := oauthPostWithHeaders(t, ti, "token", exForm, map[string]string{httpapi.HeaderDriveProtocolRevision: "1"})
	if st != http.StatusUpgradeRequired || errTok.Error != httpapi.CodeAppTooOld {
		t.Fatalf("exchange rev=1 when min=2 = (%d, %+v), want 426 app_too_old", st, errTok)
	}
	st, errTok = oauthPost(t, ti, "token", exForm)
	if st != http.StatusUpgradeRequired || errTok.Error != httpapi.CodeAppTooOld {
		t.Fatalf("exchange missing rev = (%d, %+v), want 426 app_too_old", st, errTok)
	}
	// Dual headers on /oauth/token -> 400 invalid_request without consuming code.
	st, errTok = oauthPostWithHeaders(t, ti, "token", exForm, map[string]string{
		httpapi.HeaderMobileProtocolRevision: "1",
		httpapi.HeaderDriveProtocolRevision:  "2",
	})
	if st != http.StatusBadRequest || errTok.Error != "invalid_request" {
		t.Fatalf("dual headers on /oauth/token = (%d, %+v), want 400 invalid_request", st, errTok)
	}

	// Upgrading to rev 2 succeeds using the EXACT SAME authorization code.
	st, tokens := oauthPostWithHeaders(t, ti, "token", exForm, map[string]string{httpapi.HeaderDriveProtocolRevision: "2"})
	if st != http.StatusOK || tokens.Access == "" || tokens.Refresh == "" || tokens.FamilyID == "" {
		t.Fatalf("exchange rev=2 = (%d, %+v)", st, tokens)
	}

	// 4. Post-auth check: omitting X-Outpost-Drive-Protocol with an outpost-drive Bearer token
	// returns 426 app_too_old WITHOUT revoking the token!
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/drive/items", nil, nil, map[string]string{
		"Authorization": "Bearer " + tokens.Access,
	})
	assertAccountStatus(t, resp, body, http.StatusUpgradeRequired, httpapi.CodeAppTooOld)
	if !strings.Contains(string(body), `"min_drive_protocol_revision":2`) {
		t.Fatalf("post-auth 426 body missing min_drive_protocol_revision:2: %s", body)
	}

	// Token still works immediately when X-Outpost-Drive-Protocol: 2 is sent.
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/drive/items", nil, nil, driveBearerHeaders(tokens.Access, "2"))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Dual mobile+Drive headers on API call -> 400 invalid_request (pre-auth).
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/drive/items", nil, nil, map[string]string{
		"Authorization":                      "Bearer " + tokens.Access,
		httpapi.HeaderMobileProtocolRevision: "1",
		httpapi.HeaderDriveProtocolRevision:  "2",
	})
	assertAccountStatus(t, resp, body, http.StatusBadRequest, "invalid_request")

	// Pre-auth check: sending stale X-Outpost-Drive-Protocol: 1 even with an expired token
	// returns 426 app_too_old (NOT 401 unauthenticated).
	ti.Clock.Advance(20 * time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/drive/items", nil, nil, driveBearerHeaders(tokens.Access, "1"))
	assertAccountStatus(t, resp, body, http.StatusUpgradeRequired, httpapi.CodeAppTooOld)

	// 5. Refresh with stale or missing revision returns 426 app_too_old WITHOUT revoking family.
	// Long-lived outpost-drive refresh grants require attempt_id (#1280).
	refForm := url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {auth.ClientIDDrive},
		"refresh_token": {tokens.Refresh},
		"attempt_id":    {"att-drive-proto-1"},
	}
	st, errTok = oauthPostWithHeaders(t, ti, "token", refForm, map[string]string{httpapi.HeaderDriveProtocolRevision: "1"})
	if st != http.StatusUpgradeRequired || errTok.Error != httpapi.CodeAppTooOld {
		t.Fatalf("refresh rev=1 = (%d, %+v), want 426 app_too_old", st, errTok)
	}
	refForm.Set(httpapi.ParamDriveProtocolRevision, "2")
	st, refreshed := oauthPost(t, ti, "token", refForm)
	if st != http.StatusOK || refreshed.Access == "" || refreshed.FamilyID != tokens.FamilyID {
		t.Fatalf("refresh rev=2 after 426 = (%d, %+v)", st, refreshed)
	}

	// 6. POST /api/v1/oauth/revoke is NEVER blocked by 426 app_too_old even with stale header.
	revStatus, _ := oauthPostWithHeaders(t, ti, "revoke", url.Values{
		"client_id": {auth.ClientIDDrive},
		"token":     {refreshed.Refresh},
	}, map[string]string{httpapi.HeaderDriveProtocolRevision: "1"})
	if revStatus != http.StatusOK {
		t.Fatalf("POST /api/v1/oauth/revoke with stale Drive header = %d, want 200", revStatus)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/drive/items", nil, nil, driveBearerHeaders(refreshed.Access, "2"))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
}

func TestCapabilitiesReturnsStableUserID(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t)
	alice, aliceSession := setupAdminHTTP(t, ti, "alice@example.test", "alice", "correct horse battery staple")
	stepUpAccount(t, ti, aliceSession, "correct horse battery staple")
	bobUserID := createUserByAdminHTTP(t, ti, aliceSession, "bob@example.test", "bob", "another horse battery staple")
	bobSession := loginAccount(t, ti, "bob", "another horse battery staple")

	decodeUserID := func(resp *http.Response, body []byte) string {
		t.Helper()
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		var payload struct {
			UserID string `json:"user_id"`
		}
		if err := json.Unmarshal(body, &payload); err != nil {
			t.Fatalf("decode /api/v1/me/capabilities: %v (%s)", err, body)
		}
		return payload.UserID
	}

	// Browser session returns exact stable User ID.
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/capabilities", nil, aliceSession, nil)
	if got := decodeUserID(resp, body); got != alice.ID {
		t.Fatalf("session /api/v1/me/capabilities user_id = %q, want %q", got, alice.ID)
	}

	// Two distinct Drive OAuth logins (different family_id) return the identical stable user_id, never family_id.
	driveLogin1, _ := issueDriveOAuthTokens(t, ti, aliceSession, driveIPv4Redirect, "drive:read offline_access")
	driveLogin2, _ := issueDriveOAuthTokens(t, ti, aliceSession, driveIPv6Redirect, "drive:read drive:write offline_access")
	if driveLogin1.FamilyID == "" || driveLogin2.FamilyID == "" || driveLogin1.FamilyID == driveLogin2.FamilyID {
		t.Fatalf("expected two distinct Drive family_ids, got %q and %q", driveLogin1.FamilyID, driveLogin2.FamilyID)
	}

	resp1, body1 := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/capabilities", nil, nil, driveBearerHeaders(driveLogin1.Access))
	uid1 := decodeUserID(resp1, body1)
	resp2, body2 := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/capabilities", nil, nil, driveBearerHeaders(driveLogin2.Access))
	uid2 := decodeUserID(resp2, body2)

	if uid1 != alice.ID || uid2 != alice.ID {
		t.Fatalf("Drive OAuth /api/v1/me/capabilities user_id = (%q, %q), want both %q", uid1, uid2, alice.ID)
	}
	if uid1 == driveLogin1.FamilyID || uid2 == driveLogin2.FamilyID {
		t.Fatalf("user_id must never equal family_id: user_id=%q family_ids=(%q,%q)", uid1, driveLogin1.FamilyID, driveLogin2.FamilyID)
	}

	// Different user returns their own distinct stable User ID.
	bobResp, bobBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/capabilities", nil, bobSession, nil)
	if got := decodeUserID(bobResp, bobBody); got != bobUserID || got == alice.ID {
		t.Fatalf("bob /api/v1/me/capabilities user_id = %q, want %q (not %q)", got, bobUserID, alice.ID)
	}
}

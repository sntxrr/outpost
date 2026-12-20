package app_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/prometheus/client_golang/prometheus/testutil/promlint"
	dto "github.com/prometheus/client_model/go"
	"github.com/prometheus/common/expfmt"
	"github.com/prometheus/common/model"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mcp"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestMCPServerDisabledHiddenAndBootConfigLock(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	f := newSingleUserFixture(t, testutil.WithDataDir(dataDir))

	// 1. Fresh Instance (MCP off by default): /mcp and /mcp/ return true 404 (not SPA HTML, no WWW-Authenticate, no CORS).
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/mcp"},
		{http.MethodGet, "/mcp"},
		{http.MethodGet, "/mcp/"},
		{http.MethodPost, "/mcp/extra"},
	} {
		req, err := http.NewRequestWithContext(t.Context(), tc.method, f.ti.URL+tc.path, strings.NewReader(`{}`))
		if err != nil {
			t.Fatalf("new req: %v", err)
		}
		resp, err := f.ti.Client.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", tc.method, tc.path, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("%s %s while MCP off = %d, want 404: %s", tc.method, tc.path, resp.StatusCode, raw)
		}
		if strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/html") {
			t.Fatalf("%s %s served SPA HTML instead of true 404", tc.method, tc.path)
		}
		if got := resp.Header.Get("WWW-Authenticate"); got != "" {
			t.Fatalf("%s %s while MCP off leaked WWW-Authenticate=%q", tc.method, tc.path, got)
		}
		if got := resp.Header.Get("Access-Control-Allow-Origin"); got != "" {
			t.Fatalf("%s %s leaked CORS header %q", tc.method, tc.path, got)
		}
	}

	// 2. Enable Instance MCP + User MCP and create both a token and an OAuth connection.
	headers := apiclient.SameOriginHeaders(f.ti)
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": settings.ReadOnlyMCPPermissions(),
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{
		"enabled": true,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	tok := createMCPTokenHTTP(t, f, "Persistent Token", settings.ReadOnlyMCPPermissions(), nil)
	conn := seedActiveMCPOAuthConnection(t, f.ti, f.alice.ID, f.alice.WorkspaceID, "Persistent Conn", settings.ReadOnlyMCPPermissions())

	client := newMCPClient(f.ti, tok.Token)
	listed := client.ListTools(t)
	if !slices.Contains(listed.ToolNames(), "search") || !slices.Contains(listed.ToolNames(), "get_agenda") {
		t.Fatalf("tools/list before restart = %v, want search and get_agenda included", listed.ToolNames())
	}

	// Trailing-slash /mcp/ still returns true 404 (no redirect, no SPA HTML) even while MCP is on.
	slashReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, f.ti.URL+"/mcp/", strings.NewReader(`{}`))
	slashReq.Header.Set("Authorization", "Bearer "+tok.Token)
	slashResp, err := f.ti.Client.Do(slashReq)
	if err != nil {
		t.Fatalf("POST /mcp/: %v", err)
	}
	_ = slashResp.Body.Close()
	if slashResp.StatusCode != http.StatusNotFound {
		t.Fatalf("POST /mcp/ status = %d, want 404", slashResp.StatusCode)
	}

	// Close first Instance cleanly before rebooting on the same DataDir.
	f.ti.Server.Close()
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatalf("close first instance: %v", err)
	}

	// 3. Boot-time OUTPOST_MCP_ENABLED=false hides /mcp (true 404) and rejects tokens
	//    WITHOUT deleting stored MCP Connections or MCP Access Tokens.
	tiLocked := testutil.NewTestInstance(t,
		testutil.WithDataDir(dataDir),
		testutil.WithEnv(map[string]string{"OUTPOST_MCP_ENABLED": "false"}),
	)
	lockedClient := newMCPClient(tiLocked, tok.Token)
	lockedResp, _ := lockedClient.CallJSONRPC(t, "tools/list", map[string]any{})
	if lockedResp.StatusCode != http.StatusNotFound {
		t.Fatalf("POST /mcp under OUTPOST_MCP_ENABLED=false status = %d, want 404", lockedResp.StatusCode)
	}

	// Verify stored credentials survived in SQLite untouched.
	var tokCount, connCount int64
	if err := tiLocked.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM mcp_access_tokens WHERE id = ?`, tok.ID).Scan(&tokCount); err != nil {
		t.Fatalf("count mcp_access_tokens: %v", err)
	}
	if err := tiLocked.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM mcp_connections WHERE id = ?`, conn.connectionID).Scan(&connCount); err != nil {
		t.Fatalf("count mcp_connections: %v", err)
	}
	if tokCount != 1 || connCount != 1 {
		t.Fatalf("boot-time OUTPOST_MCP_ENABLED=false must not delete credentials: tokens=%d connections=%d", tokCount, connCount)
	}

	// Close locked instance and reboot without OUTPOST_MCP_ENABLED=false; preserved token works again!
	tiLocked.Server.Close()
	if err := tiLocked.Instance.Close(); err != nil {
		t.Fatalf("close locked instance: %v", err)
	}
	tiRestored := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	restoredClient := newMCPClient(tiRestored, tok.Token)
	restoredTools := restoredClient.ListTools(t)
	if !slices.Contains(restoredTools.ToolNames(), "search") || !slices.Contains(restoredTools.ToolNames(), "get_agenda") {
		t.Fatalf("tools/list after removing config lock = %v, want search and get_agenda included", restoredTools.ToolNames())
	}
}

func TestMCPServerAuthStatusCodesSurfaceIsolationAndRateLimits(t *testing.T) {
	t.Parallel()

	m := setupMCPTestFixture(t, settings.ReadOnlyMCPPermissions(), settings.ReadOnlyMCPPermissions())

	wantResourceMeta := strings.TrimRight(m.ti.Instance.Config().PublicURL, "/") + auth.OAuthProtectedResourceMCPPath

	// 1. Missing Authorization -> 401 + WWW-Authenticate with resource_metadata and scope="mcp".
	noAuthResp, _ := m.client.WithBearer("").CallJSONRPC(t, "tools/list", map[string]any{})
	if noAuthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no auth status = %d, want 401", noAuthResp.StatusCode)
	}
	wwwAuth := noAuthResp.Header.Get("WWW-Authenticate")
	if !strings.Contains(wwwAuth, fmt.Sprintf(`resource_metadata="%s"`, wantResourceMeta)) ||
		!strings.Contains(wwwAuth, `scope="mcp"`) {
		t.Fatalf("missing-auth WWW-Authenticate = %q, want resource_metadata=%q and scope=\"mcp\"", wwwAuth, wantResourceMeta)
	}

	// 2. Invalid Bearer token -> 401 + WWW-Authenticate with resource_metadata, scope="mcp", error="invalid_token".
	badResp, _ := m.client.WithBearer("op_mcp_000000000000000000000000_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").CallJSONRPC(t, "tools/list", map[string]any{})
	if badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("invalid token status = %d, want 401", badResp.StatusCode)
	}
	badWWW := badResp.Header.Get("WWW-Authenticate")
	if !strings.Contains(badWWW, `error="invalid_token"`) || !strings.Contains(badWWW, `scope="mcp"`) || !strings.Contains(badWWW, wantResourceMeta) {
		t.Fatalf("invalid-token WWW-Authenticate = %q", badWWW)
	}

	// 3. Browser session cookie on /mcp is rejected (surface isolation).
	sessReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, m.ti.URL+mcpEndpointPath, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`))
	sessReq.Host = m.ti.Instance.Config().ParsedPublicURL().Host
	sessReq.Header.Set("Content-Type", "application/json")
	sessReq.Header.Set("Accept", "application/json, text/event-stream")
	sessReq.AddCookie(m.aliceCookie)
	sessResp, err := m.ti.Client.Do(sessReq)
	if err != nil {
		t.Fatalf("cookie /mcp: %v", err)
	}
	_ = sessResp.Body.Close()
	if sessResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("browser cookie on /mcp status = %d, want 401", sessResp.StatusCode)
	}

	// 4. Valid MCP token when User MCP is off -> 403 WITHOUT error="insufficient_scope".
	if _, err := m.ti.DB.Writer().ExecContext(t.Context(), `UPDATE users SET mcp_enabled = 0 WHERE id = ?`, m.alice.ID); err != nil {
		t.Fatalf("disable user mcp_enabled: %v", err)
	}
	userOffResp, _ := m.client.CallJSONRPC(t, "tools/list", map[string]any{})
	if userOffResp.StatusCode != http.StatusForbidden {
		t.Fatalf("User MCP off status = %d, want 403", userOffResp.StatusCode)
	}
	if got := userOffResp.Header.Get("WWW-Authenticate"); strings.Contains(got, "insufficient_scope") {
		t.Fatalf("User MCP off must not include error=\"insufficient_scope\", got WWW-Authenticate=%q", got)
	}
	if _, err := m.ti.DB.Writer().ExecContext(t.Context(), `UPDATE users SET mcp_enabled = 1 WHERE id = ?`, m.alice.ID); err != nil {
		t.Fatalf("re-enable user mcp_enabled: %v", err)
	}

	// 5. Revoked token returns 401 + WWW-Authenticate.
	ephemeralTok := createMCPTokenHTTP(t, m.isolationFixture, "Revoke Me", settings.ReadOnlyMCPPermissions(), nil)
	revResp, revBody := doJSONReq(t, m.ti, http.MethodDelete, userMCPPath+"/tokens/"+ephemeralTok.ID, nil, m.aliceCookie, m.headers())
	assertAccountStatus(t, revResp, revBody, http.StatusNoContent, "")
	revokedCallResp, _ := m.client.WithBearer(ephemeralTok.Token).CallJSONRPC(t, "tools/list", map[string]any{})
	if revokedCallResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked token status = %d, want 401", revokedCallResp.StatusCode)
	}

	// 6. GET /mcp returns 405 Method Not Allowed with Allow: POST; body > 1 MiB returns 413.
	getReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, m.ti.URL+mcpEndpointPath, nil)
	getReq.Host = m.ti.Instance.Config().ParsedPublicURL().Host
	getReq.Header.Set("Authorization", "Bearer "+m.tokenRaw)
	getResp, err := m.ti.Client.Do(getReq)
	if err != nil {
		t.Fatalf("GET /mcp: %v", err)
	}
	_ = getResp.Body.Close()
	if getResp.StatusCode != http.StatusMethodNotAllowed || getResp.Header.Get("Allow") != "POST" {
		t.Fatalf("GET /mcp = (%d, Allow=%q), want (405, POST)", getResp.StatusCode, getResp.Header.Get("Allow"))
	}

	oversized := []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"query":"` +
		strings.Repeat("x", int(mcp.MaxRequestBodyBytes)+128) + `"}}}`)
	bigResp, _ := m.client.PostRaw(t, oversized, nil)
	if bigResp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized /mcp body status = %d, want 413", bigResp.StatusCode)
	}

	// 7. Per-credential rate limit: 120 req/min allowed (2 requests already counted above), 121st -> 429 + Retry-After.
	// Use a dedicated fresh token so the exact 120 count is crystal clear.
	rateTok := createMCPTokenHTTP(t, m.isolationFixture, "Rate Token", settings.ReadOnlyMCPPermissions(), nil)
	rateClient := newMCPClient(m.ti, rateTok.Token)
	for i := range mcp.MaxRequestsPerMinutePerCredential {
		resp, rpc := rateClient.CallJSONRPC(t, "ping", map[string]any{})
		if resp.StatusCode != http.StatusOK || rpc.Error != nil {
			t.Fatalf("rate req #%d = (%d, err=%+v), want 200 ok", i+1, resp.StatusCode, rpc.Error)
		}
	}
	rlResp, _ := rateClient.CallJSONRPC(t, "ping", map[string]any{})
	if rlResp.StatusCode != http.StatusTooManyRequests || rlResp.Header.Get("Retry-After") == "" {
		t.Fatalf("121st cred req = (%d, Retry-After=%q), want 429 with Retry-After", rlResp.StatusCode, rlResp.Header.Get("Retry-After"))
	}
	// Advance FakeClock past 1 minute -> rate limit resets deterministically.
	m.ti.Clock.Advance(time.Minute + time.Second)
	afterResetResp, _ := rateClient.CallJSONRPC(t, "ping", map[string]any{})
	if afterResetResp.StatusCode != http.StatusOK {
		t.Fatalf("after 1m FakeClock advance status = %d, want 200", afterResetResp.StatusCode)
	}

	// 8. Shared per-IP auth failure rate limit (30 failures / 5m across /mcp and /api/v1/oauth/token).
	// Advance clock 6m first to start from a clean 5m failure window.
	m.ti.Clock.Advance(6 * time.Minute)
	for i := range 20 {
		r, _ := m.client.WithBearer("op_mcp_111111111111111111111111_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB").CallJSONRPC(t, "ping", map[string]any{})
		if r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("/mcp failure #%d status = %d, want 401", i+1, r.StatusCode)
		}
	}
	for i := range 10 {
		form := url.Values{
			"grant_type": {"authorization_code"},
			"client_id":  {"unknown-client-id"},
			"code":       {"bogus"},
		}
		tokReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, m.ti.URL+auth.OAuthTokenPath, strings.NewReader(form.Encode()))
		tokReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		tokResp, err := m.ti.Client.Do(tokReq)
		if err != nil {
			t.Fatalf("POST /api/v1/oauth/token #%d: %v", i+1, err)
		}
		_ = tokResp.Body.Close()
	}
	lockedOutResp, _ := m.client.CallJSONRPC(t, "ping", map[string]any{})
	if lockedOutResp.StatusCode != http.StatusTooManyRequests || lockedOutResp.Header.Get("Retry-After") == "" {
		t.Fatalf("31st attempt after 30 shared auth failures = (%d, Retry-After=%q), want 429 with Retry-After",
			lockedOutResp.StatusCode, lockedOutResp.Header.Get("Retry-After"))
	}
	var lockoutAudits int64
	if err := m.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM audit_logs WHERE action = ?`, auth.AuditActionMCPAuthRateLimited).Scan(&lockoutAudits); err != nil {
		t.Fatalf("count lockout audits: %v", err)
	}
	if lockoutAudits != 1 {
		t.Fatalf("mcp.auth_rate_limited audit count = %d, want 1", lockoutAudits)
	}
}

func TestMCPServerTransportHardeningHostOriginAndHTTPS(t *testing.T) {
	t.Parallel()

	m := setupMCPTestFixture(t, settings.ReadOnlyMCPPermissions(), settings.ReadOnlyMCPPermissions(),
		testutil.WithEnv(map[string]string{
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.0/8",
		}),
	)

	// 1. Cross-origin Origin rejected with 403 and zero CORS headers.
	crossResp, _ := m.client.PostRaw(t, []byte(`{"jsonrpc":"2.0","id":1,"method":"ping","params":{}}`), map[string]string{
		"Origin": "https://evil.example.test",
	})
	if crossResp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin /mcp status = %d, want 403", crossResp.StatusCode)
	}
	if got := crossResp.Header.Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("cross-origin /mcp leaked CORS header %q", got)
	}

	// 2. Absent Origin allowed; same-origin Origin allowed with zero CORS headers.
	noOriginResp, _ := m.client.PostRaw(t, []byte(`{"jsonrpc":"2.0","id":2,"method":"ping","params":{}}`), map[string]string{
		"Origin": "",
	})
	if noOriginResp.StatusCode != http.StatusOK {
		t.Fatalf("absent Origin /mcp status = %d, want 200", noOriginResp.StatusCode)
	}
	sameOriginResp, _ := m.client.PostRaw(t, []byte(`{"jsonrpc":"2.0","id":3,"method":"ping","params":{}}`), map[string]string{
		"Origin": m.ti.Instance.Config().PublicURL,
	})
	if sameOriginResp.StatusCode != http.StatusOK {
		t.Fatalf("same-origin /mcp status = %d, want 200", sameOriginResp.StatusCode)
	}
	if got := sameOriginResp.Header.Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("same-origin /mcp must not emit CORS header, got %q", got)
	}

	// 3. Canonical Host mismatch rejected with 403.
	badHostReq := httptest.NewRequest(http.MethodPost, m.ti.URL+mcpEndpointPath, strings.NewReader(`{"jsonrpc":"2.0","id":4,"method":"ping","params":{}}`))
	badHostReq.RemoteAddr = "127.0.0.1:44444"
	badHostReq.Host = "evil.example.test"
	badHostReq.Header.Set("Authorization", "Bearer "+m.tokenRaw)
	badHostReq.Header.Set("Content-Type", "application/json")
	badHostReq.Header.Set("Accept", "application/json, text/event-stream")
	badHostRec := httptest.NewRecorder()
	m.ti.Instance.Handler().ServeHTTP(badHostRec, badHostReq)
	if badHostRec.Code != http.StatusForbidden {
		t.Fatalf("mismatched Host /mcp status = %d, want 403", badHostRec.Code)
	}

	// 4. Non-loopback HTTPS deployment enforces verified HTTPS (direct TLS or trusted X-Forwarded-Proto: https).
	httpsFixture := setupMCPTestFixture(t, settings.ReadOnlyMCPPermissions(), settings.ReadOnlyMCPPermissions(),
		testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":      "https://outpost.example.com",
			"OUTPOST_TRUSTED_PROXIES": "10.0.0.0/8",
		}),
	)

	// Untrusted proxy spoofing X-Forwarded-Proto: https -> 403.
	untrustedReq := httptest.NewRequest(http.MethodPost, "http://outpost.example.com/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":5,"method":"ping","params":{}}`))
	untrustedReq.RemoteAddr = "198.51.100.42:55555"
	untrustedReq.Host = "outpost.example.com"
	untrustedReq.Header.Set("X-Forwarded-Proto", "https")
	untrustedReq.Header.Set("Authorization", "Bearer "+httpsFixture.tokenRaw)
	untrustedReq.Header.Set("Content-Type", "application/json")
	untrustedReq.Header.Set("Accept", "application/json, text/event-stream")
	untrustedRec := httptest.NewRecorder()
	httpsFixture.ti.Instance.Handler().ServeHTTP(untrustedRec, untrustedReq)
	if untrustedRec.Code != http.StatusForbidden {
		t.Fatalf("untrusted proxy HTTPS spoof status = %d, want 403", untrustedRec.Code)
	}

	// Trusted proxy asserting X-Forwarded-Proto: https + canonical Host -> 200 OK.
	trustedReq := httptest.NewRequest(http.MethodPost, "http://10.0.0.2/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":6,"method":"ping","params":{}}`))
	trustedReq.RemoteAddr = "10.0.0.5:55555"
	trustedReq.Host = "10.0.0.2"
	trustedReq.Header.Set("X-Forwarded-Proto", "https")
	trustedReq.Header.Set("X-Forwarded-Host", "outpost.example.com")
	trustedReq.Header.Set("X-Forwarded-For", "198.51.100.42")
	trustedReq.Header.Set("Authorization", "Bearer "+httpsFixture.tokenRaw)
	trustedReq.Header.Set("Content-Type", "application/json")
	trustedReq.Header.Set("Accept", "application/json, text/event-stream")
	trustedRec := httptest.NewRecorder()
	httpsFixture.ti.Instance.Handler().ServeHTTP(trustedRec, trustedReq)
	if trustedRec.Code != http.StatusOK {
		t.Fatalf("trusted proxy verified HTTPS status = %d, want 200: %s", trustedRec.Code, trustedRec.Body.String())
	}
}

func TestMCPServerProtocolVersionsLiveFilteringAndOAuthToken(t *testing.T) {
	t.Parallel()

	// Start with all-zero token permissions under a Read-only Admin ceiling.
	m := setupMCPTestFixture(t, settings.ReadOnlyMCPPermissions(), settings.MCPPermissions{})

	// 1. Legacy 2025-03-26, 2025-06-18, 2025-11-25 initialize + JSONResponse + listChanged: false.
	for _, pv := range []string{"2025-03-26", "2025-06-18", "2025-11-25"} {
		initRes := m.client.Initialize(t, pv)
		if initRes["protocolVersion"] != pv {
			t.Fatalf("initialize(%s) protocolVersion = %v, want %s", pv, initRes["protocolVersion"], pv)
		}
		caps := initRes["capabilities"].(map[string]any)
		toolsCap := caps["tools"].(map[string]any)
		if lc, ok := toolsCap["listChanged"].(bool); ok && lc {
			t.Fatalf("initialize(%s) advertised listChanged=true, want false", pv)
		}
	}

	// 2. MCP 2026-07-28 server/discover works statelessly and advertises listChanged: true
	//    (deliverable via 2026-07-28 subscriptions/listen).
	c2026 := m.client.WithProtocolVersion("2026-07-28")
	discResp, discRPC := c2026.CallJSONRPC(t, "server/discover", map[string]any{
		"_meta": mcp2026Meta("2026-07-28"),
	})
	if discResp.StatusCode != http.StatusOK || discRPC.Error != nil {
		t.Fatalf("2026-07-28 server/discover = (%d, err=%+v)", discResp.StatusCode, discRPC.Error)
	}
	if ct := discResp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("JSONResponse Content-Type = %q, want application/json", ct)
	}
	var discResult map[string]any
	if err := json.Unmarshal(discRPC.Result, &discResult); err != nil {
		t.Fatalf("unmarshal server/discover result: %v", err)
	}
	discCaps, _ := discResult["capabilities"].(map[string]any)
	discToolsCap, _ := discCaps["tools"].(map[string]any)
	if lc, _ := discToolsCap["listChanged"].(bool); !lc {
		t.Fatalf("2026-07-28 server/discover tools.listChanged = %#v, want true", discToolsCap)
	}

	// 3. All-zero token permissions -> empty tools/list and CallToolResult{IsError: true} (never -32602).
	if names := m.client.ListTools(t).ToolNames(); len(names) != 0 {
		t.Fatalf("tools/list with all-zero grants = %v, want []", names)
	}
	m.client.AssertToolDenied(t, "search", map[string]any{"query": "test"})
	m.client.AssertToolDenied(t, "get_agenda", map[string]any{})

	// 4. Grant Notes:Read live -> tools/list immediately exposes search + Notes:Read tools (with accurate ToolAnnotations + OutputSchema) and keeps get_agenda, write/delete, and Drive tools hidden.
	m.SetTokenPermissions(t, settings.MCPPermissions{Notes: settings.MCPAppPermissions{Read: true}})
	listed := m.client.ListTools(t)
	names4 := listed.ToolNames()
	if !slices.Contains(names4, "search") || !slices.Contains(names4, "list_notes") ||
		slices.Contains(names4, "get_agenda") || slices.Contains(names4, "create_note") ||
		slices.Contains(names4, "trash_note") || slices.Contains(names4, "list_drive_items") {
		t.Fatalf("tools/list(notes:read) = %v, want search+notes:read present and get_agenda/write/delete/drive hidden", names4)
	}
	searchTool, ok := listed.FindTool("search")
	if !ok || searchTool.Annotations == nil || !searchTool.Annotations.ReadOnlyHint ||
		searchTool.Annotations.DestructiveHint == nil || *searchTool.Annotations.DestructiveHint ||
		!searchTool.Annotations.IdempotentHint || searchTool.OutputSchema == nil {
		t.Fatalf("unexpected search tool metadata: %+v", searchTool)
	}
	m.client.AssertToolDenied(t, "get_agenda", map[string]any{})

	// 5. Grant Tasks:Read live -> tools/list exposes both search and get_agenda.
	m.SetTokenPermissions(t, settings.MCPPermissions{
		Notes: settings.MCPAppPermissions{Read: true},
		Tasks: settings.MCPAppPermissions{Read: true},
	})
	if names := c2026.ListTools(t).ToolNames(); !slices.Contains(names, "search") || !slices.Contains(names, "get_agenda") {
		t.Fatalf("2026-07-28 tools/list(notes+tasks:read) = %v, want search and get_agenda present", names)
	}

	// 6. Tighten Admin ceiling live (disable Tasks:Read) -> get_agenda immediately disappears & is denied.
	m.SetAdminCeiling(t, settings.MCPPermissions{Notes: settings.MCPAppPermissions{Read: true}})
	if names := m.client.ListTools(t).ToolNames(); !slices.Contains(names, "search") || slices.Contains(names, "get_agenda") {
		t.Fatalf("tools/list after tightening Admin ceiling = %v, want search present and get_agenda hidden", names)
	}
	m.client.AssertToolDenied(t, "get_agenda", map[string]any{})

	// 7. OAuth 2.1 MCP Connection access token works identically against live Admin ceiling ∩ connection grants.
	m.SetAdminCeiling(t, settings.ReadOnlyMCPPermissions())
	conn := seedActiveMCPOAuthConnection(t, m.ti, m.alice.ID, m.alice.WorkspaceID, "Claude Desktop", settings.MCPPermissions{
		Calendar: settings.MCPAppPermissions{Read: true},
	})
	oauthClient := newMCPClient(m.ti, conn.accessToken)
	if names := oauthClient.ListTools(t).ToolNames(); !slices.Contains(names, "search") || !slices.Contains(names, "get_agenda") {
		t.Fatalf("OAuth MCP tools/list = %v, want search and get_agenda present", names)
	}
}

func TestMCPCrossAppSearchTool(t *testing.T) {
	t.Parallel()

	// Wire a deterministic fake OpenAI /v1/embeddings HTTP server to verify hybrid
	// Semantic Search through the MCP search tool alongside FTS5 + #tag + ExcludeNoteFolders.
	embedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Model string   `json:"model"`
			Input []string `json:"input"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		type item struct {
			Object    string    `json:"object"`
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		}
		resp := struct {
			Object string `json:"object"`
			Model  string `json:"model"`
			Data   []item `json:"data"`
		}{Object: "list", Model: req.Model, Data: make([]item, len(req.Input))}
		for i, text := range req.Input {
			lower := strings.ToLower(text)
			vec := []float32{0, 0, 0, 1}
			if strings.Contains(lower, "semantic concept nebula") || strings.Contains(lower, "architecture overview") {
				vec = []float32{1, 0, 0, 0}
			}
			resp.Data[i] = item{Object: "embedding", Index: i, Embedding: vec}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(embedSrv.Close)

	backfillDone := make(chan struct{}, 1)
	m := setupMCPTestFixture(t, settings.ReadOnlyMCPPermissions(), settings.MCPPermissions{
		Drive: settings.MCPAppPermissions{Read: true},
	},
		testutil.WithJobRegistrar(func(jm *jobs.Manager) error {
			jm.SetOnAdminJobUpdated(func(j jobs.Job) {
				if j.Kind == embeddings.JobKindBackfill && j.Status == jobs.StatusSucceeded {
					select {
					case backfillDone <- struct{}{}:
					default:
					}
				}
			})
			return nil
		}),
		testutil.WithEmbeddingsInteractiveTimeout(30*time.Second),
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "fake-embed-v1",
		}),
	)
	select {
	case <-backfillDone:
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for embeddings backfill: %v", t.Context().Err())
	}

	// Seed 12 Notes (10+ to test multi-App 10 cap vs single-App 25 cap & cursor pagination),
	// 2 Drive files (with explicit tags), 2 Tasks (with #tag), 1 Calendar event, 1 Contact.
	for i := range 12 {
		tagLine := "#cobalt-tag"
		if i == 11 {
			tagLine = "#other-tag"
		}
		createNoteHTTP(t, m.isolationFixture, map[string]any{
			"name":    fmt.Sprintf("CobaltNote%02d.md", i),
			"content": fmt.Sprintf("# Cobalt Note %02d\n\n%s cobalt quarterly memo %d\n", i, tagLine, i),
		}, nil)
	}

	drive1 := successfulUpload(t, m.isolationFixture, "", "cobalt-spec.txt", []byte("cobalt architecture overview"), nil)
	// Wait for the async Drive content extractor to populate drive_fts.body_text
	// so search() can return a body excerpt alongside the filename match.
	waitUntilApp(t, func() bool {
		var body string
		err := m.ti.DB.Reader().QueryRowContext(
			t.Context(),
			`SELECT COALESCE(f.body_text, '')
			 FROM drive_fts_entries AS e
			 JOIN drive_fts AS f ON f.rowid = e.fts_rowid
			 WHERE e.workspace_id = ? AND e.item_id = ?`,
			m.alice.WorkspaceID,
			drive1.Item.ID,
		).Scan(&body)
		return err == nil && strings.Contains(strings.ToLower(body), "cobalt")
	}, "drive1 body indexed in drive_fts")
	tResp, tRaw := doJSONReq(t, m.ti, http.MethodPut, "/api/v1/drive/items/"+drive1.Item.ID+"/tags", map[string]any{
		"tags": []string{"cobalt-tag", "design"},
	}, m.aliceCookie, m.headers())
	assertAccountStatus(t, tResp, tRaw, http.StatusOK, "")

	createTaskHTTP(t, m.isolationFixture, m.aliceCookie, map[string]any{
		"title": "Cobalt launch checklist",
		"tags":  []string{"cobalt-tag"},
	})

	calResp, calRaw := doJSONReq(t, m.ti, http.MethodPost, "/api/v1/calendars", map[string]any{"name": "Work"}, m.aliceCookie, m.headers())
	assertAccountStatus(t, calResp, calRaw, http.StatusCreated, "")
	calID := decodeIsolation[httpapi.CalendarResource](t, calRaw).ID
	evResp, evRaw := doJSONReq(t, m.ti, http.MethodPost, "/api/v1/calendar/events", map[string]any{
		"calendar_id": calID,
		"start":       "2026-12-15",
		"summary":     "Cobalt review meeting",
	}, m.aliceCookie, m.headers())
	assertAccountStatus(t, evResp, evRaw, http.StatusCreated, "")

	// 1. With Drive:Read ONLY (Notes:Read OFF): search MUST NOT leak Notes/ into Drive hits (ExcludeNoteFolders)!
	var driveOnly mcp.SearchOutput
	res := m.client.CallToolInto(t, "search", map[string]any{"query": "cobalt"}, &driveOnly)
	if !slices.Equal(driveOnly.SearchedApps, []string{"drive"}) || driveOnly.SingleApp != "drive" {
		t.Fatalf("Drive-only search scope = (%v, %q), want ([drive], drive)", driveOnly.SearchedApps, driveOnly.SingleApp)
	}
	if len(driveOnly.Notes) != 0 || len(driveOnly.Tasks) != 0 || len(driveOnly.Calendar) != 0 {
		t.Fatalf("Drive-only search leaked unreadable Apps: notes=%d tasks=%d cal=%d", len(driveOnly.Notes), len(driveOnly.Tasks), len(driveOnly.Calendar))
	}
	if len(driveOnly.Drive) != 1 || driveOnly.Drive[0].ID != drive1.Item.ID {
		t.Fatalf("Drive-only search hits = %+v, want only %s (Notes/ excluded)", driveOnly.Drive, drive1.Item.ID)
	}
	if !slices.Contains(driveOnly.Drive[0].Tags, "cobalt-tag") {
		t.Fatalf("Drive hit missing structured tags[]: %+v", driveOnly.Drive[0].Tags)
	}
	if driveOnly.Drive[0].Excerpt == nil || !driveOnly.Drive[0].Excerpt.UntrustedContent || driveOnly.Drive[0].Excerpt.Warning != mcp.UntrustedContentWarning {
		t.Fatalf("Drive hit excerpt missing advisory untrusted wrapper: %+v", driveOnly.Drive[0].Excerpt)
	}
	// Compact JSON text fallback must be valid JSON matching StructuredContent.
	if !json.Valid([]byte(res.Text())) {
		t.Fatalf("search text fallback is not valid JSON: %q", res.Text())
	}

	// 2. Grant Read across Notes + Drive + Tasks + Calendar:
	//    - Multi-App default caps at 10 hits per App (12 Notes -> 10 returned).
	//    - Notes/Drive deduplicated (Drive returns only cobalt-spec.txt, never Notes).
	m.SetTokenPermissions(t, settings.MCPPermissions{
		Drive:    settings.MCPAppPermissions{Read: true},
		Notes:    settings.MCPAppPermissions{Read: true},
		Tasks:    settings.MCPAppPermissions{Read: true},
		Calendar: settings.MCPAppPermissions{Read: true},
	})
	var multi mcp.SearchOutput
	m.client.CallToolInto(t, "search", map[string]any{"query": "cobalt"}, &multi)
	if len(multi.Notes) != 10 {
		t.Fatalf("multi-App search notes count = %d, want 10 (default multi-App cap)", len(multi.Notes))
	}
	if len(multi.Drive) != 1 || multi.Drive[0].ID != drive1.Item.ID {
		t.Fatalf("multi-App search drive hits = %+v, want deduplicated [%s]", multi.Drive, drive1.Item.ID)
	}
	if len(multi.Tasks) != 1 || len(multi.Calendar) != 1 {
		t.Fatalf("multi-App search tasks=%d calendar=%d, want 1 each", len(multi.Tasks), len(multi.Calendar))
	}
	if multi.HasMore || multi.NextCursor != "" {
		t.Fatalf("multi-App search should not emit single-App cursor: hasMore=%v cursor=%q", multi.HasMore, multi.NextCursor)
	}

	// Passing cursor on multi-App search returns a clean tool error (IsError: true).
	multiCursorErr := m.client.CallTool(t, "search", map[string]any{"query": "cobalt", "cursor": "opaque"})
	if !multiCursorErr.IsError {
		t.Fatal("expected IsError=true when supplying cursor to multi-App search")
	}

	// 3. Universal #tag search scopes to Notes/Tasks/Drive and carries structured tags[].
	var tagSearch mcp.SearchOutput
	m.client.CallToolInto(t, "search", map[string]any{"query": "#cobalt-tag"}, &tagSearch)
	if len(tagSearch.Calendar) != 0 {
		t.Fatalf("#tag search should not include Calendar hits, got %d", len(tagSearch.Calendar))
	}
	if len(tagSearch.Notes) == 0 || len(tagSearch.Drive) != 1 || len(tagSearch.Tasks) != 1 {
		t.Fatalf("#cobalt-tag hits: notes=%d drive=%d tasks=%d", len(tagSearch.Notes), len(tagSearch.Drive), len(tagSearch.Tasks))
	}
	if !slices.Contains(tagSearch.Notes[0].Tags, "cobalt-tag") || !slices.Contains(tagSearch.Tasks[0].Tags, "cobalt-tag") {
		t.Fatalf("#cobalt-tag missing structured tags[]: note=%v task=%v", tagSearch.Notes[0].Tags, tagSearch.Tasks[0].Tags)
	}

	// 4. Single-App search (apps: ["notes"]) returns all 12 Notes (up to 25 default) AND supports cursor pagination.
	var singleAll mcp.SearchOutput
	m.client.CallToolInto(t, "search", map[string]any{"query": "cobalt", "apps": []string{"notes"}}, &singleAll)
	if singleAll.SingleApp != "notes" || len(singleAll.Notes) != 12 || singleAll.HasMore {
		t.Fatalf("single-App notes search = (single=%q, len=%d, hasMore=%v), want (notes, 12, false)", singleAll.SingleApp, len(singleAll.Notes), singleAll.HasMore)
	}
	var page1, page2 mcp.SearchOutput
	m.client.CallToolInto(t, "search", map[string]any{"query": "cobalt", "apps": []string{"notes"}, "limit": 5}, &page1)
	if len(page1.Notes) != 5 || !page1.HasMore || page1.NextCursor == "" {
		t.Fatalf("single-App page1 = (len=%d, hasMore=%v, cursor=%q), want (5, true, non-empty)", len(page1.Notes), page1.HasMore, page1.NextCursor)
	}
	m.client.CallToolInto(t, "search", map[string]any{"query": "cobalt", "apps": []string{"notes"}, "limit": 5, "cursor": page1.NextCursor}, &page2)
	if len(page2.Notes) != 5 || page2.Notes[0].ID == page1.Notes[0].ID {
		t.Fatalf("single-App page2 did not advance: page1[0]=%s page2=%+v", page1.Notes[0].ID, page2.Notes)
	}

	// 5. Hybrid Semantic Search: wait for drive1's vector to be indexed, then
	//    query "semantic concept nebula" (zero lexical overlap with drive1's text)
	//    and confirm MCP search surfaces drive1 via RRF!
	activeIdx, ok, err := m.ti.Embeddings.ActiveIndex(t.Context())
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v), want active index", activeIdx, ok, err)
	}
	waitMCPEmbeddingIndexed(t, m.ti, activeIdx.ID, m.alice.WorkspaceID, embeddings.ItemKindDrive, drive1.Item.ID)
	var semOut mcp.SearchOutput
	m.client.CallToolInto(t, "search", map[string]any{"query": "semantic concept nebula", "apps": []string{"drive"}}, &semOut)
	if len(semOut.Drive) != 1 || semOut.Drive[0].ID != drive1.Item.ID {
		t.Fatalf("hybrid semantic MCP search hits = %+v, want [%s]", semOut.Drive, drive1.Item.ID)
	}
}

func TestMCPCrossAppGetAgendaTool(t *testing.T) {
	t.Parallel()

	// Fixed deterministic UTC time: 2026-12-14T03:00:00Z -> in America/New_York (EST, UTC-5)
	// the local civil date is 2026-12-13! This proves Workspace timezone resolution.
	startTime := time.Date(2026, 12, 14, 3, 0, 0, 0, time.UTC)
	m := setupMCPTestFixture(t, settings.ReadOnlyMCPPermissions(), settings.ReadOnlyMCPPermissions(),
		testutil.WithStartTime(startTime),
	)

	// Set Workspace calendar_timezone to America/New_York.
	prefGetResp, prefGetBody := doJSONReq(t, m.ti, http.MethodGet, "/api/v1/me/preferences", nil, m.aliceCookie, m.headers())
	assertAccountStatus(t, prefGetResp, prefGetBody, http.StatusOK, "")
	etag := decodeIsolation[settings.Preferences](t, prefGetBody).ETag
	prefHeaders := m.headers()
	prefHeaders["If-Match"] = etag
	prefPatchResp, prefPatchBody := doJSONReq(t, m.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"calendar_timezone": "America/New_York",
	}, m.aliceCookie, prefHeaders)
	assertAccountStatus(t, prefPatchResp, prefPatchBody, http.StatusOK, "")

	// Seed a Calendar with an event inside the default 7d window (2026-12-15) and one outside (2026-12-28).
	calResp, calRaw := doJSONReq(t, m.ti, http.MethodPost, "/api/v1/calendars", map[string]any{"name": "Personal"}, m.aliceCookie, m.headers())
	assertAccountStatus(t, calResp, calRaw, http.StatusCreated, "")
	calID := decodeIsolation[httpapi.CalendarResource](t, calRaw).ID

	for _, ev := range []map[string]any{
		{"calendar_id": calID, "start": "2026-12-15", "summary": "Dentist Appointment"},
		{"calendar_id": calID, "start": "2026-12-28", "summary": "Year-End Planning"},
	} {
		r, b := doJSONReq(t, m.ti, http.MethodPost, "/api/v1/calendar/events", ev, m.aliceCookie, m.headers())
		assertAccountStatus(t, r, b, http.StatusCreated, "")
	}

	// Seed Tasks: overdue (2026-12-10), due in window (2026-12-16), completed due today (2026-12-13), far future (2027-01-02).
	overdueTask := createTaskHTTP(t, m.isolationFixture, m.aliceCookie, map[string]any{
		"title":    "Pay utility bill",
		"due_date": "2026-12-10",
		"tags":     []string{"finance"},
	})
	windowTask := createTaskHTTP(t, m.isolationFixture, m.aliceCookie, map[string]any{
		"title":    "Prepare slides",
		"due_date": "2026-12-16",
	})
	doneTask := createTaskHTTP(t, m.isolationFixture, m.aliceCookie, map[string]any{
		"title":    "Already finished task",
		"due_date": "2026-12-13",
	})
	doneHeaders := m.headers()
	doneHeaders["If-Match"] = doneTask.ETag
	compResp, compBody := doJSONReq(t, m.ti, http.MethodPost, "/api/v1/tasks/"+doneTask.ID+"/complete", map[string]any{}, m.aliceCookie, doneHeaders)
	assertAccountStatus(t, compResp, compBody, http.StatusOK, "")

	futureTask := createTaskHTTP(t, m.isolationFixture, m.aliceCookie, map[string]any{
		"title":    "Future Q1 review",
		"due_date": "2027-01-02",
	})

	// 1. Default get_agenda: today=2026-12-13 (America/New_York), end=2026-12-19 (7 calendar days).
	var agenda mcp.GetAgendaOutput
	m.client.CallToolInto(t, "get_agenda", map[string]any{}, &agenda)
	if agenda.Timezone != "America/New_York" || agenda.Today != "2026-12-13" ||
		agenda.StartDate != "2026-12-13" || agenda.EndDate != "2026-12-19" {
		t.Fatalf("default agenda window = (%s, today=%s, %s..%s), want (America/New_York, 2026-12-13, 2026-12-13..2026-12-19)",
			agenda.Timezone, agenda.Today, agenda.StartDate, agenda.EndDate)
	}
	if !slices.Equal(agenda.IncludedApps, []string{"calendar", "tasks"}) {
		t.Fatalf("included_apps = %v, want [calendar tasks]", agenda.IncludedApps)
	}
	if len(agenda.Events) != 1 || agenda.Events[0].Summary.Text != "Dentist Appointment" || !agenda.Events[0].Summary.UntrustedContent {
		t.Fatalf("default agenda events = %+v, want wrapped Dentist Appointment", agenda.Events)
	}
	if len(agenda.Tasks) != 2 {
		t.Fatalf("default agenda tasks = %+v, want 2 (overdue + window, excluding completed and future)", agenda.Tasks)
	}
	if agenda.Tasks[0].ID != overdueTask.ID || !agenda.Tasks[0].Overdue {
		t.Fatalf("tasks[0] = %+v, want overdue %s", agenda.Tasks[0], overdueTask.ID)
	}
	if agenda.Tasks[1].ID != windowTask.ID || agenda.Tasks[1].Overdue {
		t.Fatalf("tasks[1] = %+v, want non-overdue %s", agenda.Tasks[1], windowTask.ID)
	}

	// 2. include_overdue=false drops overdue tasks.
	var noOverdue mcp.GetAgendaOutput
	m.client.CallToolInto(t, "get_agenda", map[string]any{"include_overdue": false}, &noOverdue)
	if len(noOverdue.Tasks) != 1 || noOverdue.Tasks[0].ID != windowTask.ID {
		t.Fatalf("include_overdue=false tasks = %+v, want only %s", noOverdue.Tasks, windowTask.ID)
	}

	// 3. Explicit 30-day window picks up Year-End Planning + Future Q1 review; > 90 days rejected.
	var wide mcp.GetAgendaOutput
	m.client.CallToolInto(t, "get_agenda", map[string]any{"days": 30}, &wide)
	if len(wide.Events) != 2 || len(wide.Tasks) != 3 || wide.Tasks[2].ID != futureTask.ID {
		t.Fatalf("30d agenda = (events=%d, tasks=%+v), want 2 events and 3 tasks", len(wide.Events), wide.Tasks)
	}
	tooWide := m.client.CallTool(t, "get_agenda", map[string]any{"days": 91})
	if !tooWide.IsError {
		t.Fatal("expected IsError=true for > 90 day agenda window")
	}
	tooWideDates := m.client.CallTool(t, "get_agenda", map[string]any{"start_date": "2026-12-13", "end_date": "2027-03-15"})
	if !tooWideDates.IsError {
		t.Fatal("expected IsError=true when end_date exceeds start_date + 90 days")
	}

	// 4. Gating to Calendar-only or Tasks-only.
	m.SetTokenPermissions(t, settings.MCPPermissions{Calendar: settings.MCPAppPermissions{Read: true}})
	var calOnly mcp.GetAgendaOutput
	m.client.CallToolInto(t, "get_agenda", map[string]any{}, &calOnly)
	if !slices.Equal(calOnly.IncludedApps, []string{"calendar"}) || len(calOnly.Events) != 1 || len(calOnly.Tasks) != 0 {
		t.Fatalf("Calendar-only agenda = (apps=%v, events=%d, tasks=%d)", calOnly.IncludedApps, len(calOnly.Events), len(calOnly.Tasks))
	}

	m.SetTokenPermissions(t, settings.MCPPermissions{Tasks: settings.MCPAppPermissions{Read: true}})
	var tasksOnly mcp.GetAgendaOutput
	m.client.CallToolInto(t, "get_agenda", map[string]any{}, &tasksOnly)
	if !slices.Equal(tasksOnly.IncludedApps, []string{"tasks"}) || len(tasksOnly.Events) != 0 || len(tasksOnly.Tasks) != 2 {
		t.Fatalf("Tasks-only agenda = (apps=%v, events=%d, tasks=%d)", tasksOnly.IncludedApps, len(tasksOnly.Events), len(tasksOnly.Tasks))
	}
}

func TestMCPServerObservabilityLogsAndPrometheusMetrics(t *testing.T) {
	t.Parallel()

	m := setupMCPTestFixture(t, settings.ReadOnlyMCPPermissions(), settings.MCPPermissions{
		Notes: settings.MCPAppPermissions{Read: true},
	})
	m.ti.Logs.Reset()

	// Exercise initialize, tools/list, allowed search (with sentinel arg that must NEVER appear in logs),
	// disallowed get_agenda, and an unauthorized request.
	const sentinelQuery = "super-secret-search-argument-99911"
	m.client.Initialize(t, "2025-11-25")
	m.client.ListTools(t)
	var out mcp.SearchOutput
	m.client.CallToolInto(t, "search", map[string]any{"query": sentinelQuery}, &out)
	m.client.AssertToolDenied(t, "get_agenda", map[string]any{})
	_, _ = m.client.WithBearer("op_mcp_222222222222222222222222_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC").CallJSONRPC(t, "ping", map[string]any{})

	// Stage 1 pending_approval Mail Outbox entry to verify outpost_mcp_pending_approvals == 1.
	seedPendingApprovalOutboxForMetrics(t, m.isolationFixture, m.tokenID)

	// 1. Inspect structured slog records for subsystem="mcp".
	rawLogs := m.ti.Logs.String()
	if strings.Contains(rawLogs, sentinelQuery) {
		t.Fatalf("structured logs leaked raw MCP tool argument %q", sentinelQuery)
	}
	if strings.Contains(rawLogs, m.tokenRaw) {
		t.Fatalf("structured logs leaked raw MCP Access Token secret")
	}

	var foundSearchOK, foundAgendaDenied bool
	for _, line := range strings.Split(strings.TrimSpace(rawLogs), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var rec map[string]any
		if json.Unmarshal([]byte(line), &rec) != nil {
			continue
		}
		if rec["subsystem"] != "mcp" {
			continue
		}
		if rec["mcp_method"] == "tools/call" && rec["tool"] == "search" && rec["outcome"] == "ok" {
			if rec["app"] != "cross_app" || rec["credential_type"] != "token" || rec["credential_id"] != m.tokenID || rec["request_id"] == "" {
				t.Fatalf("incomplete mcp slog record for search: %#v", rec)
			}
			if _, hasDur := rec["duration_ms"]; !hasDur {
				t.Fatalf("missing duration_ms in mcp slog record: %#v", rec)
			}
			foundSearchOK = true
		}
		if rec["mcp_method"] == "tools/call" && rec["tool"] == "get_agenda" && rec["outcome"] == "denied" {
			foundAgendaDenied = true
		}
	}
	if !foundSearchOK || !foundAgendaDenied {
		t.Fatalf("missing expected subsystem=mcp slog entries (foundSearchOK=%v, foundAgendaDenied=%v)\nlogs:\n%s",
			foundSearchOK, foundAgendaDenied, rawLogs)
	}

	// 2. Scrape Prometheus /metrics handler and verify all 3 closed-enum MCP metrics + promlint.
	metricsRec := httptest.NewRecorder()
	m.ti.Instance.MetricsHandler().ServeHTTP(metricsRec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if metricsRec.Code != http.StatusOK {
		t.Fatalf("GET /metrics status = %d, want 200", metricsRec.Code)
	}
	metricsBody := metricsRec.Body.Bytes()

	problems, err := promlint.New(bytes.NewReader(metricsBody)).Lint()
	if err != nil {
		t.Fatalf("promlint: %v", err)
	}
	if len(problems) > 0 {
		t.Fatalf("promlint reported issues on /metrics: %+v", problems)
	}

	families := parseAppMetrics(t, metricsBody)
	if got := appMetricValue(t, families, "outpost_mcp_requests_total", map[string]string{"method": "initialize", "outcome": "ok"}); got != 1 {
		t.Errorf("outpost_mcp_requests_total{initialize,ok} = %v, want 1", got)
	}
	if got := appMetricValue(t, families, "outpost_mcp_requests_total", map[string]string{"method": "tools/list", "outcome": "ok"}); got != 1 {
		t.Errorf("outpost_mcp_requests_total{tools/list,ok} = %v, want 1", got)
	}
	if got := appMetricValue(t, families, "outpost_mcp_requests_total", map[string]string{"method": "tools/call", "outcome": "ok"}); got != 1 {
		t.Errorf("outpost_mcp_requests_total{tools/call,ok} = %v, want 1", got)
	}
	if got := appMetricValue(t, families, "outpost_mcp_requests_total", map[string]string{"method": "tools/call", "outcome": "denied"}); got != 1 {
		t.Errorf("outpost_mcp_requests_total{tools/call,denied} = %v, want 1", got)
	}
	if got := appMetricValue(t, families, "outpost_mcp_requests_total", map[string]string{"method": "other", "outcome": "unauthorized"}); got != 1 {
		t.Errorf("outpost_mcp_requests_total{other,unauthorized} = %v, want 1", got)
	}
	if got := appMetricValue(t, families, "outpost_mcp_tool_calls_total", map[string]string{"app": "cross_app", "tier": "read", "outcome": "ok"}); got != 1 {
		t.Errorf("outpost_mcp_tool_calls_total{cross_app,read,ok} = %v, want 1", got)
	}
	if got := appMetricValue(t, families, "outpost_mcp_tool_calls_total", map[string]string{"app": "cross_app", "tier": "read", "outcome": "denied"}); got != 1 {
		t.Errorf("outpost_mcp_tool_calls_total{cross_app,read,denied} = %v, want 1", got)
	}
	if got := appMetricValue(t, families, "outpost_mcp_pending_approvals", nil); got != 1 {
		t.Errorf("outpost_mcp_pending_approvals = %v, want 1", got)
	}
}

func seedPendingApprovalOutboxForMetrics(t *testing.T, f isolationFixture, tokenID string) {
	t.Helper()
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice MCP Metrics Mail",
		"email":         "alice-metrics@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-metrics@example.test",
		"imap_password": "alice-secret-password",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     465,
		"smtp_security": "tls",
	})
	_, _, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID: f.alice.WorkspaceID,
		UserID:      f.alice.ID,
		AccountID:   acct.ID,
		To:          []mail.MailAddress{{Address: "bob@example.test"}},
		Subject:     "Queued for approval",
		BodyText:    "Hello from MCP",
		SourceKind:  mail.MCPSourceKindToken,
		SourceID:    tokenID,
		SourceLabel: "Test Assistant",
	})
	if err != nil {
		t.Fatalf("StageMCPOutbox: %v", err)
	}
}

func parseAppMetrics(t *testing.T, body []byte) map[string]*dto.MetricFamily {
	t.Helper()
	parser := expfmt.NewTextParser(model.UTF8Validation)
	families, err := parser.TextToMetricFamilies(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("parse Prometheus metrics: %v\n%s", err, body)
	}
	return families
}

func appMetricValue(t *testing.T, families map[string]*dto.MetricFamily, name string, wantLabels map[string]string) float64 {
	t.Helper()
	mf, ok := families[name]
	if !ok {
		t.Fatalf("missing metric family %q", name)
	}
	for _, m := range mf.GetMetric() {
		if len(m.GetLabel()) != len(wantLabels) {
			continue
		}
		matched := true
		for _, lp := range m.GetLabel() {
			if wantLabels[lp.GetName()] != lp.GetValue() {
				matched = false
				break
			}
		}
		if !matched {
			continue
		}
		switch mf.GetType() {
		case dto.MetricType_COUNTER:
			return m.GetCounter().GetValue()
		case dto.MetricType_GAUGE:
			return m.GetGauge().GetValue()
		}
	}
	t.Fatalf("metric %q with labels %v not found", name, wantLabels)
	return 0
}

func waitMCPEmbeddingIndexed(t *testing.T, ti *testutil.TestInstance, indexID int64, wsID string, kind embeddings.ItemKind, itemID string) {
	t.Helper()
	ctx := t.Context()
	check := func() bool {
		if _, ok, err := ti.Embeddings.Store().GetItemRef(ctx, indexID, wsID, kind, itemID); err != nil || !ok {
			return false
		}
		var dirty int
		err := ti.DB.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = ? AND item_id = ?`,
			wsID, string(kind), itemID).Scan(&dirty)
		return err == nil && dirty == 0
	}
	if check() {
		return
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			t.Fatalf("context cancelled waiting for %s item %s to embed: %v", kind, itemID, ctx.Err())
		case <-ticker.C:
			if check() {
				return
			}
		}
	}
}

type bearerRoundTripper struct {
	base  http.RoundTripper
	token string
	host  string
}

func (b bearerRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) {
	clone := r.Clone(r.Context())
	if b.host != "" {
		clone.Host = b.host
	}
	clone.Header.Set("Authorization", "Bearer "+b.token)
	base := b.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(clone)
}

func TestMCPServerToolListChangedNotifications(t *testing.T) {
	t.Parallel()

	fullCeiling := settings.MCPPermissions{
		Mail:     settings.MCPMailPermissions{Read: true, Write: true, Delete: true, Send: true},
		Drive:    settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Notes:    settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Calendar: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Contacts: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Tasks:    settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
	}
	notesReadOnly := settings.MCPPermissions{
		Notes: settings.MCPAppPermissions{Read: true},
	}

	tomlPath := filepath.Join(t.TempDir(), "outpost.toml")
	if err := os.WriteFile(tomlPath, []byte(""), 0o600); err != nil {
		t.Fatalf("write empty outpost.toml: %v", err)
	}
	m := setupMCPTestFixture(t, fullCeiling, notesReadOnly, testutil.WithTOMLPath(tomlPath))
	headers := apiclient.SameOriginHeaders(m.ti)
	stepUpAccount(t, m.ti, m.aliceCookie, isolationPassword)

	// Create a second independent access token and an OAuth MCP connection to verify
	// credential isolation and OAuth connection notification delivery.
	tokB := createMCPTokenHTTP(t, m.isolationFixture, "Bystander Token", notesReadOnly, nil)
	oauthConn := seedActiveMCPOAuthConnection(t, m.ti, m.alice.ID, m.alice.WorkspaceID, "Claude OAuth", notesReadOnly)

	connect2026 := func(t *testing.T, name, bearer string) (*sdkmcp.ClientSession, chan struct{}) {
		t.Helper()
		acked := make(chan struct{}, 1)
		changed := make(chan struct{}, 16)
		c := sdkmcp.NewClient(&sdkmcp.Implementation{Name: name, Version: "1.0.0"}, &sdkmcp.ClientOptions{
			ToolListChangedHandler: func(context.Context, *sdkmcp.ToolListChangedRequest) {
				select {
				case changed <- struct{}{}:
				default:
				}
			},
		})
		c.AddReceivingMiddleware(func(next sdkmcp.MethodHandler) sdkmcp.MethodHandler {
			return func(ctx context.Context, method string, req sdkmcp.Request) (sdkmcp.Result, error) {
				if method == "notifications/subscriptions/acknowledged" {
					select {
					case acked <- struct{}{}:
					default:
					}
				}
				return next(ctx, method, req)
			}
		})
		publicHost := ""
		if cfg := m.ti.Instance.Config(); cfg != nil {
			if pub := cfg.ParsedPublicURL(); pub != nil {
				publicHost = pub.Host
			}
		}
		transport := &sdkmcp.StreamableClientTransport{
			Endpoint: m.ti.URL + "/mcp",
			HTTPClient: &http.Client{
				Transport: bearerRoundTripper{base: m.ti.Client.Transport, token: bearer, host: publicHost},
			},
		}
		cs, err := c.Connect(t.Context(), transport, &sdkmcp.ClientSessionOptions{
			ProtocolVersion: "2026-07-28",
		})
		if err != nil {
			t.Fatalf("connect %s: %v", name, err)
		}
		t.Cleanup(func() { _ = cs.Close() })
		select {
		case <-acked:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for subscriptions/acknowledged on %s", name)
		}
		return cs, changed
	}

	listToolNames := func(t *testing.T, cs *sdkmcp.ClientSession) []string {
		t.Helper()
		res, err := cs.ListTools(t.Context(), nil)
		if err != nil {
			t.Fatalf("ListTools: %v", err)
		}
		names := make([]string, 0, len(res.Tools))
		for _, tool := range res.Tools {
			names = append(names, tool.Name)
		}
		return names
	}

	waitNotify := func(t *testing.T, name string, ch chan struct{}) {
		t.Helper()
		select {
		case <-ch:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for notifications/tools/list_changed on %s", name)
		}
	}

	assertNoNotify := func(t *testing.T, name string, ch chan struct{}) {
		t.Helper()
		select {
		case <-ch:
			t.Fatalf("%s received unexpected notifications/tools/list_changed", name)
		case <-time.After(150 * time.Millisecond):
		}
	}

	csA, chA := connect2026(t, "token-a", m.tokenRaw)
	csB, chB := connect2026(t, "token-b", tokB.Token)
	csOAuth, chOAuth := connect2026(t, "oauth-c", oauthConn.accessToken)

	// Sanity check initial tool lists: Notes:Read only (no trash_mail / mark_mail_spam).
	if names := listToolNames(t, csA); slices.Contains(names, "trash_mail") || !slices.Contains(names, "list_notes") {
		t.Fatalf("initial token-a tools = %v, want list_notes without trash_mail", names)
	}

	// 1. Editing access token A's permissions notifies ONLY token A; refetched tools/list includes trash_mail & mark_mail_spam.
	tokenAPerms := settings.MCPPermissions{
		Notes: settings.MCPAppPermissions{Read: true},
		Mail:  settings.MCPMailPermissions{Delete: true, Send: true},
	}
	m.SetTokenPermissions(t, tokenAPerms)
	waitNotify(t, "token-a", chA)
	assertNoNotify(t, "token-b", chB)
	assertNoNotify(t, "oauth-c", chOAuth)
	if names := listToolNames(t, csA); !slices.Contains(names, "trash_mail") || !slices.Contains(names, "mark_mail_spam") || !slices.Contains(names, "send_email") {
		t.Fatalf("token-a tools after grant = %v, want trash_mail, mark_mail_spam, send_email", names)
	}

	// Renaming token A without changing permissions does NOT emit a notification.
	resp, body := doJSONReq(t, m.ti, http.MethodPatch, userMCPTokensPath+"/"+m.tokenID, map[string]any{
		"label": "Renamed Token A",
	}, m.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	assertNoNotify(t, "token-a", chA)

	// 2. Editing OAuth MCP Connection permissions notifies ONLY the OAuth connection.
	resp, body = doJSONReq(t, m.ti, http.MethodPatch, userMCPConnectionsPath+"/"+oauthConn.connectionID, map[string]any{
		"permissions": settings.MCPPermissions{
			Notes: settings.MCPAppPermissions{Read: true},
			Mail:  settings.MCPMailPermissions{Delete: true},
		},
	}, m.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitNotify(t, "oauth-c", chOAuth)
	assertNoNotify(t, "token-a", chA)
	assertNoNotify(t, "token-b", chB)
	if names := listToolNames(t, csOAuth); !slices.Contains(names, "trash_mail") || !slices.Contains(names, "mark_mail_spam") {
		t.Fatalf("oauth-c tools after grant = %v, want trash_mail & mark_mail_spam", names)
	}

	// 3. Admin ceiling tightening (disabling Mail:Send) notifies ONLY token A (which had Mail:Send);
	//    token B and oauth-c are unaffected and receive no spurious notification.
	ceilingNoSend := fullCeiling
	ceilingNoSend.Mail.Send = false
	resp, body = doJSONReq(t, m.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"ceiling": ceilingNoSend,
	}, m.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitNotify(t, "token-a", chA)
	assertNoNotify(t, "token-b", chB)
	assertNoNotify(t, "oauth-c", chOAuth)
	if names := listToolNames(t, csA); slices.Contains(names, "send_email") || !slices.Contains(names, "trash_mail") {
		t.Fatalf("token-a tools after disabling Mail:Send ceiling = %v, want send_email removed and trash_mail kept", names)
	}

	// Re-enabling Mail:Send in Admin ceiling unmutes token A's saved Mail:Send and notifies token A.
	resp, body = doJSONReq(t, m.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"ceiling": fullCeiling,
	}, m.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitNotify(t, "token-a", chA)
	assertNoNotify(t, "token-b", chB)
	if names := listToolNames(t, csA); !slices.Contains(names, "send_email") {
		t.Fatalf("token-a tools after re-enabling Mail:Send ceiling = %v, want send_email restored", names)
	}

	// 4. [mcp] max_tier change to "read" notifies token A & oauth-c (both had Delete/Send),
	//    while read-only token B is unaffected.
	resp, body = doJSONReq(t, m.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"max_tier": "read",
	}, m.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitNotify(t, "token-a", chA)
	waitNotify(t, "oauth-c", chOAuth)
	assertNoNotify(t, "token-b", chB)
	if names := listToolNames(t, csA); slices.Contains(names, "trash_mail") || slices.Contains(names, "send_email") {
		t.Fatalf("token-a tools under max_tier=read = %v, want delete/send tools removed", names)
	}

	// Clearing max_tier restores Delete/Send and notifies token A & oauth-c.
	resp, body = doJSONReq(t, m.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"max_tier": "",
	}, m.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitNotify(t, "token-a", chA)
	waitNotify(t, "oauth-c", chOAuth)
	if names := listToolNames(t, csA); !slices.Contains(names, "trash_mail") || !slices.Contains(names, "send_email") {
		t.Fatalf("token-a tools after clearing max_tier = %v, want trash_mail & send_email restored", names)
	}

	// 5. [mcp] allow_mail_send config lock change via outpost.toml + ReloadConfig
	//    notifies token A (which has Mail:Send) while leaving token B untouched.
	if err := os.WriteFile(tomlPath, []byte("[mcp]\nallow_mail_send = false\n"), 0o600); err != nil {
		t.Fatalf("write outpost.toml allow_mail_send=false: %v", err)
	}
	if err := m.ti.Instance.ReloadConfig(t.Context()); err != nil {
		t.Fatalf("ReloadConfig: %v", err)
	}
	waitNotify(t, "token-a", chA)
	assertNoNotify(t, "token-b", chB)
	if names := listToolNames(t, csA); slices.Contains(names, "send_email") {
		t.Fatalf("token-a tools after allow_mail_send=false reload = %v, want send_email removed", names)
	}

	// 6. Revoking token B closes its open listen stream cleanly and rejects subsequent calls.
	resp, body = doJSONReq(t, m.ti, http.MethodDelete, userMCPTokensPath+"/"+tokB.ID, nil, m.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	if _, err := csB.ListTools(t.Context(), nil); err == nil {
		t.Fatal("revoked token-b ListTools succeeded, want unauthorized error")
	}
}

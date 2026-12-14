package app_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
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
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

type cimdTestCertBundle struct {
	cert tls.Certificate
	pool *x509.CertPool
}

var sharedCIMDTestCert = sync.OnceValues(func() (cimdTestCertBundle, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return cimdTestCertBundle{}, err
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "cimd-test"},
		NotBefore:    time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC),
		NotAfter:     time.Date(2040, 1, 1, 0, 0, 0, 0, time.UTC),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment | x509.KeyUsageCertSign,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IsCA:         true,
		BasicConstraintsValid: true,
		DNSNames: []string{
			"claude.ai",
			"chatgpt.com",
			"pi.dev",
			"nousresearch.github.io",
			"antigravity.google",
			"antigravity.google.com",
			"unlisted.example.com",
		},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return cimdTestCertBundle{}, err
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return cimdTestCertBundle{}, err
	}
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	return cimdTestCertBundle{
		cert: tls.Certificate{
			Certificate: [][]byte{der},
			PrivateKey:  key,
			Leaf:        leaf,
		},
		pool: pool,
	}, nil
})

type fakeCIMDServer struct {
	server *httptest.Server
	pool   *x509.CertPool

	mu      sync.Mutex
	docs    map[string]map[string]any
	headers map[string]map[string]string
	hits    map[string]int
	total   atomic.Int32
}

func newFakeCIMDServer(t *testing.T) *fakeCIMDServer {
	t.Helper()
	bundle, err := sharedCIMDTestCert()
	if err != nil {
		t.Fatalf("generate CIMD test cert: %v", err)
	}
	f := &fakeCIMDServer{
		pool:    bundle.pool,
		docs:    make(map[string]map[string]any),
		headers: make(map[string]map[string]string),
		hits:    make(map[string]int),
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := "https://" + r.Host + r.URL.RequestURI()
		f.total.Add(1)
		f.mu.Lock()
		f.hits[key]++
		doc, ok := f.docs[key]
		hdrs := f.headers[key]
		f.mu.Unlock()
		if !ok {
			http.NotFound(w, r)
			return
		}
		for k, v := range hdrs {
			w.Header().Set(k, v)
		}
		if w.Header().Get("Content-Type") == "" {
			w.Header().Set("Content-Type", "application/json")
		}
		_ = json.NewEncoder(w).Encode(doc)
	}))
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{bundle.cert}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	f.server = srv
	return f
}

func (f *fakeCIMDServer) setDoc(clientID string, doc map[string]any, headers map[string]string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.docs[clientID] = doc
	f.headers[clientID] = headers
}

func (f *fakeCIMDServer) hitCount(clientID string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.hits[clientID]
}

func (f *fakeCIMDServer) network() outbound.Network {
	return outbound.Network{
		RootCAs: f.pool,
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			switch strings.TrimSuffix(strings.ToLower(host), ".") {
			case "claude.ai", "chatgpt.com", "pi.dev", "nousresearch.github.io",
				"antigravity.google", "antigravity.google.com", "unlisted.example.com":
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			default:
				return nil, errors.New("unknown test host: " + host)
			}
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, f.server.Listener.Addr().String())
		},
	}
}

func startApprovalFromAuthorize(t *testing.T, ti *testutil.TestInstance, session *http.Cookie, q url.Values, extraHeaders map[string]string) (string, *http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, ti.URL+auth.OAuthAuthorizePath+"?"+q.Encode(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if session != nil {
		req.AddCookie(session)
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	resp, body := oauthBrowserRequest(t, ti, req)
	if resp.StatusCode == http.StatusFound {
		if loc, err := resp.Location(); err == nil && loc.Path == "/oauth/consent" {
			if approval := loc.Query().Get("approval"); approval != "" {
				return approval, resp, body
			}
		}
	}
	return "", resp, body
}

func TestMCPCIMDOnboardingAllowlistsLoopbackAndConsentPersistence(t *testing.T) {
	t.Parallel()

	cimd := newFakeCIMDServer(t)
	f := newSingleUserFixture(t,
		testutil.WithProviderNetwork(cimd.network()),
		testutil.WithEnv(map[string]string{
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32,::1/128",
		}),
	)
	headers := sameOriginHeaders(f.ti)

	// Enable Instance MCP with Read+Write+Send ceiling and enable Alice MCP.
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": settings.MCPPermissions{
			Mail:  settings.MCPMailPermissions{Read: true, Send: true},
			Notes: settings.MCPAppPermissions{Read: true, Write: true},
			Tasks: settings.MCPAppPermissions{Read: true},
		},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	aliceIdentityID := createMailIdentityForMCPIsolation(t, f, f.aliceCookie)

	const claudeID = "https://claude.ai/oauth/client-metadata.json"
	const claudeHTTPSRedirect = "https://claude.ai/api/mcp/auth_callback"
	const claudeLoopbackReg = "http://127.0.0.1/claude/cb"
	const chatgptID = "https://chatgpt.com/oauth/sep3149.json"
	const chatgptRedirect = "https://chatgpt.com/connector_platform_oauth_redirect"
	const chatgptBadSecretID = "https://chatgpt.com/oauth/bad-secret.json"
	const hermesID = outbound.HermesAgentCIMDMetadataURL
	const hermesOtherID = "https://nousresearch.github.io/other/client-metadata.json"
	const piID = "https://pi.dev/oauth/client.json"
	const antigravityID = "https://antigravity.google/oauth/client.json"
	const unlistedID = "https://unlisted.example.com/oauth/client.json"

	cimd.setDoc(claudeID, map[string]any{
		"client_id":                  claudeID,
		"client_name":                "Claude v1",
		"client_uri":                 "https://claude.ai",
		"redirect_uris":              []string{claudeHTTPSRedirect, claudeLoopbackReg},
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
		"token_endpoint_auth_method": "none",
	}, map[string]string{"Cache-Control": "max-age=300"})

	// SEP-3149 plural token_endpoint_auth_methods_supported without singular field.
	cimd.setDoc(chatgptID, map[string]any{
		"client_id":                             chatgptID,
		"client_name":                           "ChatGPT",
		"redirect_uris":                         []string{chatgptRedirect},
		"token_endpoint_auth_methods_supported": []string{"none"},
	}, nil)

	cimd.setDoc(chatgptBadSecretID, map[string]any{
		"client_id":                  chatgptBadSecretID,
		"client_name":                "Confidential Bad",
		"redirect_uris":              []string{chatgptRedirect},
		"token_endpoint_auth_method": "client_secret_post",
	}, nil)

	cimd.setDoc(hermesID, map[string]any{
		"client_id":                  hermesID,
		"client_name":                "Hermes Agent",
		"redirect_uris":              []string{"http://localhost/hermes/cb"},
		"token_endpoint_auth_method": "none",
	}, nil)
	cimd.setDoc(hermesOtherID, map[string]any{
		"client_id":                  hermesOtherID,
		"client_name":                "Other GitHub Pages App",
		"redirect_uris":              []string{"http://localhost/other/cb"},
		"token_endpoint_auth_method": "none",
	}, nil)

	cimd.setDoc(piID, map[string]any{
		"client_id":                  piID,
		"client_name":                "Pi CLI",
		"redirect_uris":              []string{"http://[::1]/pi/cb", "https://pi.dev/cb"},
		"token_endpoint_auth_method": "none",
	}, nil)

	cimd.setDoc(antigravityID, map[string]any{
		"client_id":                  antigravityID,
		"client_name":                "Antigravity",
		"redirect_uris":              []string{"https://antigravity.google.com/oauth/cb"},
		"token_endpoint_auth_method": "none",
	}, nil)

	cimd.setDoc(unlistedID, map[string]any{
		"client_id":                  unlistedID,
		"client_name":                "Unlisted",
		"redirect_uris":              []string{"http://127.0.0.1/unlisted/cb"},
		"token_endpoint_auth_method": "none",
	}, nil)

	canonicalIssuer := strings.TrimRight(f.ti.Instance.Config().PublicURL, "/")
	canonicalResource := auth.CanonicalMCPResourceURL(canonicalIssuer)

	// 1. Unauthenticated GET /api/v1/oauth/authorize redirects to /login with ZERO CIMD fetches.
	unauthQ := mcpOAuthAuthorizeQuery(claudeID, claudeHTTPSRedirect, auth.ScopeMCP, canonicalResource, "st-unauth")
	_, unauthResp, _ := startApprovalFromAuthorize(t, f.ti, nil, unauthQ, nil)
	if unauthResp.StatusCode != http.StatusFound || !strings.HasPrefix(unauthResp.Header.Get("Location"), "/login?next=") {
		t.Fatalf("unauthenticated CIMD authorize = (%d, %q), want 302 /login", unauthResp.StatusCode, unauthResp.Header.Get("Location"))
	}
	if cimd.total.Load() != 0 {
		t.Fatalf("unauthenticated authorize triggered %d outbound CIMD fetches, want 0", cimd.total.Load())
	}

	// 2. Non-allowlisted CIMD origin and non-exact GitHub Pages URL are rejected with ZERO outbound fetches.
	for _, tc := range []struct {
		id  string
		uri string
	}{
		{unlistedID, "http://127.0.0.1:41111/unlisted/cb"},
		{hermesOtherID, "http://localhost:41111/other/cb"},
	} {
		q := mcpOAuthAuthorizeQuery(tc.id, tc.uri, auth.ScopeMCP, canonicalResource, "st-block")
		_, r, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie, q, nil)
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("non-allowlisted CIMD %s status = %d, want 400", tc.id, r.StatusCode)
		}
		if cimd.hitCount(tc.id) != 0 {
			t.Fatalf("non-allowlisted CIMD %s triggered %d fetches, want 0", tc.id, cimd.hitCount(tc.id))
		}
	}

	// 3. Confidential CIMD document is rejected.
	_, badSecretResp, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(chatgptBadSecretID, chatgptRedirect, auth.ScopeMCP, canonicalResource, "st-sec"), nil)
	if badSecretResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("confidential CIMD status = %d, want 400", badSecretResp.StatusCode)
	}

	// 4. Separate CIMD metadata allowlist vs redirect-host allowlist + automatic loopback:
	// - pi.dev is in CIMD allowlist but NOT in default redirect_host_allowlist:
	//   loopback [::1] succeeds automatically, while https://pi.dev/cb is rejected.
	piLoopApproval, piLoopResp, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(piID, "http://[::1]:54321/pi/cb", auth.ScopeMCP, canonicalResource, "st-pi-loop"), nil)
	if piLoopResp.StatusCode != http.StatusFound || piLoopApproval == "" {
		t.Fatalf("pi.dev loopback authorize status = %d approval=%q, want 302", piLoopResp.StatusCode, piLoopApproval)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, auth.OAuthConsentPath+"/"+piLoopApproval, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	piConsent := decodeIsolation[auth.OAuthConsentResource](t, body)
	if !piConsent.VerifiedOrigin || piConsent.MetadataOrigin != "https://pi.dev" || !piConsent.RedirectLoopback || piConsent.RedirectHost != "::1" {
		t.Fatalf("pi.dev loopback consent = %+v", piConsent)
	}
	_, piHTTPSResp, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(piID, "https://pi.dev/cb", auth.ScopeMCP, canonicalResource, "st-pi-https"), nil)
	if piHTTPSResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("pi.dev non-allowlisted HTTPS redirect status = %d, want 400", piHTTPSResp.StatusCode)
	}

	// - Hermes exact metadata URL + localhost loopback succeeds.
	hermesApproval, hermesResp, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(hermesID, "http://localhost:54322/hermes/cb", auth.ScopeMCP, canonicalResource, "st-hermes"), nil)
	if hermesResp.StatusCode != http.StatusFound || hermesApproval == "" {
		t.Fatalf("Hermes exact URL authorize = %d, want 302", hermesResp.StatusCode)
	}

	// - Antigravity CIMD (antigravity.google) redirecting to allowlisted antigravity.google.com succeeds.
	agApproval, agResp, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(antigravityID, "https://antigravity.google.com/oauth/cb", auth.ScopeMCP, canonicalResource, "st-ag"), nil)
	if agResp.StatusCode != http.StatusFound || agApproval == "" {
		t.Fatalf("Antigravity cross-host allowlisted redirect = %d, want 302", agResp.StatusCode)
	}

	// - ChatGPT SEP-3149 plural token_endpoint_auth_methods_supported succeeds.
	chatgptApproval, chatgptResp, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(chatgptID, chatgptRedirect, auth.ScopeMCP, canonicalResource, "st-gpt"), nil)
	if chatgptResp.StatusCode != http.StatusFound || chatgptApproval == "" {
		t.Fatalf("ChatGPT SEP-3149 authorize = %d, want 302", chatgptResp.StatusCode)
	}

	// 5. CIMD metadata is snapshotted onto oauth_approvals and NEVER written to oauth_clients before Allow.
	claudeApproval1, claudeResp1, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(claudeID, claudeHTTPSRedirect, auth.ScopeMCP, canonicalResource, "st-c1"), nil)
	if claudeResp1.StatusCode != http.StatusFound || claudeApproval1 == "" {
		t.Fatalf("Claude v1 authorize = %d, want 302", claudeResp1.StatusCode)
	}
	if _, err := f.ti.DB.Queries().GetOAuthClient(t.Context(), claudeID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected Claude CIMD client NOT persisted before Allow, got err=%v", err)
	}

	// Inspect JSON consent payload for Claude v1.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, auth.OAuthConsentPath+"/"+claudeApproval1, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("consent Cache-Control = %q, want no-store", resp.Header.Get("Cache-Control"))
	}
	consent1 := decodeIsolation[auth.OAuthConsentResource](t, body)
	if consent1.Purpose != "mcp" || consent1.RegistrationType != "cimd" || !consent1.VerifiedOrigin ||
		consent1.MetadataOrigin != "https://claude.ai" || consent1.ClientName != "Claude v1" ||
		consent1.ClientNameSource != "publisher_supplied" || consent1.RedirectHost != "claude.ai" ||
		consent1.RedirectLoopback || !consent1.UserMCPEnabled || consent1.AdminCeilingEmpty ||
		consent1.RefusalReason != "" || len(consent1.SendingIdentities) != 1 || consent1.SendingIdentities[0].ID != aliceIdentityID {
		t.Fatalf("unexpected Claude v1 consent payload: %+v", consent1)
	}

	// Cancel / Deny does NOT persist oauth_clients and returns access_denied + iss.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+claudeApproval1, map[string]any{
		"decision": "deny",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	denyRes := decodeIsolation[auth.OAuthConsentDecisionResult](t, body)
	denyURL, err := url.Parse(denyRes.RedirectTo)
	if err != nil || denyURL.Query().Get("error") != "access_denied" || denyURL.Query().Get("iss") != canonicalIssuer || denyURL.Query().Get("state") != "st-c1" {
		t.Fatalf("unexpected deny redirect_to = %q", denyRes.RedirectTo)
	}
	if _, err := f.ti.DB.Queries().GetOAuthClient(t.Context(), claudeID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected Claude CIMD client NOT persisted after Cancel, got err=%v", err)
	}
	// Single-use: replaying consumed approval returns 404.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, auth.OAuthConsentPath+"/"+claudeApproval1, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 6. Allow persists multi-URI oauth_clients (purpose='mcp') and creates MCP Connection with selected permissions & Sending Identity allowlist.
	claudeApproval2, _, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(claudeID, "http://127.0.0.1:59876/claude/cb", auth.ScopeMCP, canonicalResource, "st-c2"), nil)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+claudeApproval2, map[string]any{
		"decision": "allow",
		"permissions": settings.MCPPermissions{
			Mail:  settings.MCPMailPermissions{Read: true, Send: true},
			Notes: settings.MCPAppPermissions{Read: true, Write: true, Delete: true}, // delete exceeds Admin ceiling -> intersected out
		},
		"allowed_identity_ids": []string{aliceIdentityID},
		"display_name":         "Claude Desktop",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	allowRes := decodeIsolation[auth.OAuthConsentDecisionResult](t, body)
	allowURL, err := url.Parse(allowRes.RedirectTo)
	if err != nil || allowURL.Query().Get("code") == "" || allowURL.Query().Get("iss") != canonicalIssuer || allowURL.Query().Get("state") != "st-c2" {
		t.Fatalf("unexpected allow redirect_to = %q", allowRes.RedirectTo)
	}

	persistedClient, err := f.ti.DB.Queries().GetOAuthClient(t.Context(), claudeID)
	if err != nil {
		t.Fatalf("expected Claude CIMD client persisted after Allow: %v", err)
	}
	if persistedClient.Purpose != "mcp" || persistedClient.RegistrationType != "cimd" ||
		persistedClient.ClientName != "Claude v1" || persistedClient.MetadataOrigin != "https://claude.ai" ||
		!persistedClient.ApprovedAt.Valid {
		t.Fatalf("unexpected persisted CIMD client row: %+v", persistedClient)
	}
	var storedURIs []string
	if err := json.Unmarshal([]byte(persistedClient.RedirectUrisJson), &storedURIs); err != nil || !slices.Equal(storedURIs, []string{claudeHTTPSRedirect, claudeLoopbackReg}) {
		t.Fatalf("persisted multi-URI redirect_uris_json = %q, want %v", persistedClient.RedirectUrisJson, []string{claudeHTTPSRedirect, claudeLoopbackReg})
	}

	// Exchange code -> verify MCP Connection carries intersected permissions, identity allowlist, and display name.
	status, tokens := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {claudeID},
		"redirect_uri":  {"http://127.0.0.1:59876/claude/cb"},
		"code":          {allowURL.Query().Get("code")},
		"code_verifier": {oauthVerifier},
	})
	if status != http.StatusOK || tokens.Access == "" || tokens.Refresh == "" {
		t.Fatalf("CIMD code exchange = (%d, %+v)", status, tokens)
	}
	// Approved CIMD client rotates refresh tokens and touches last_used_at.
	f.ti.Clock.Advance(time.Minute)
	status, rotated := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {claudeID},
		"refresh_token": {tokens.Refresh},
	})
	if status != http.StatusOK || rotated.Access == "" || rotated.Refresh == "" || rotated.Refresh == tokens.Refresh {
		t.Fatalf("CIMD refresh rotation = (%d, %+v)", status, rotated)
	}
	refreshedClient, err := f.ti.DB.Queries().GetOAuthClient(t.Context(), claudeID)
	if err != nil || !refreshedClient.LastUsedAt.Valid || refreshedClient.LastUsedAt.String <= persistedClient.LastUsedAt.String {
		t.Fatalf("expected approved CIMD client last_used_at advanced on refresh: before=%v after=%v err=%v", persistedClient.LastUsedAt, refreshedClient.LastUsedAt, err)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, userMCPConnectionsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	connList := decodeIsolation[struct {
		Items []auth.MCPConnectionResource `json:"items"`
	}](t, body)
	if len(connList.Items) != 1 {
		t.Fatalf("expected 1 MCP Connection, got %d", len(connList.Items))
	}
	conn := connList.Items[0]
	if conn.DisplayName != "Claude Desktop" || !conn.Permissions.Mail.Read || !conn.Permissions.Mail.Send ||
		!conn.Permissions.Notes.Read || !conn.Permissions.Notes.Write || conn.Permissions.Notes.Delete ||
		!slices.Equal(conn.AllowedIdentityIDs, []string{aliceIdentityID}) {
		t.Fatalf("unexpected MCP Connection after CIMD consent: %+v", conn)
	}

	// 7. Already-approved CIMD client is NEVER overwritten without fresh consent.
	const claudeV2Redirect = "https://claude.ai/api/mcp/v2_callback"
	cimd.setDoc(claudeID, map[string]any{
		"client_id":                  claudeID,
		"client_name":                "Claude v2",
		"client_uri":                 "https://claude.ai",
		"redirect_uris":              []string{claudeHTTPSRedirect, claudeV2Redirect, claudeLoopbackReg},
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
		"token_endpoint_auth_method": "none",
	}, map[string]string{"Cache-Control": "no-store"})
	f.ti.Clock.Advance(6 * time.Minute) // expire v1 HTTP cache

	claudeV2Approval, _, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(claudeID, claudeV2Redirect, auth.ScopeMCP, canonicalResource, "st-v2-deny"), nil)
	if claudeV2Approval == "" {
		t.Fatal("expected Claude v2 authorize approval")
	}
	// Consent shows v2, while DB oauth_clients still holds v1.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, auth.OAuthConsentPath+"/"+claudeV2Approval, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if view := decodeIsolation[auth.OAuthConsentResource](t, body); view.ClientName != "Claude v2" {
		t.Fatalf("consent view client_name = %q, want Claude v2", view.ClientName)
	}
	beforeDeny, err := f.ti.DB.Queries().GetOAuthClient(t.Context(), claudeID)
	if err != nil || beforeDeny.ClientName != "Claude v1" {
		t.Fatalf("oauth_clients overwritten before Allow: %+v, err=%v", beforeDeny, err)
	}
	// Cancel keeps v1 intact.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+claudeV2Approval, map[string]any{"decision": "deny"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterDeny, err := f.ti.DB.Queries().GetOAuthClient(t.Context(), claudeID)
	if err != nil || afterDeny.ClientName != "Claude v1" {
		t.Fatalf("oauth_clients overwritten after Cancel: %+v, err=%v", afterDeny, err)
	}

	// Fresh consent (Allow) updates oauth_clients to v2 and preserves original approved_at.
	claudeV2AllowApproval, _, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(claudeID, claudeV2Redirect, auth.ScopeMCP, canonicalResource, "st-v2-allow"), nil)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+claudeV2AllowApproval, map[string]any{
		"decision":    "allow",
		"permissions": settings.MCPPermissions{Tasks: settings.MCPAppPermissions{Read: true}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterAllow, err := f.ti.DB.Queries().GetOAuthClient(t.Context(), claudeID)
	if err != nil || afterAllow.ClientName != "Claude v2" || afterAllow.ApprovedAt != persistedClient.ApprovedAt {
		t.Fatalf("oauth_clients after fresh Allow = %+v (want Claude v2, original approved_at=%v)", afterAllow, persistedClient.ApprovedAt)
	}

	// 8. Per-IP CIMD rate limiting blocks BEFORE fetching remote metadata and recovers after window.
	rlIPHeaders := map[string]string{"X-Forwarded-For": "203.0.113.77"}
	hitsBeforeRL := cimd.hitCount(claudeID)
	for i := range auth.MCPCIMDFetchIPLimit {
		_, r, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
			mcpOAuthAuthorizeQuery(claudeID, claudeHTTPSRedirect, auth.ScopeMCP, canonicalResource, "st-rl-"+strconv.Itoa(i)), rlIPHeaders)
		if r.StatusCode != http.StatusFound {
			t.Fatalf("CIMD request %d/%d status = %d, want 302", i+1, auth.MCPCIMDFetchIPLimit, r.StatusCode)
		}
	}
	hitsAtCap := cimd.hitCount(claudeID)
	if hitsAtCap <= hitsBeforeRL {
		t.Fatalf("expected outbound CIMD fetches before hitting cap: before=%d after=%d", hitsBeforeRL, hitsAtCap)
	}
	_, limitedResp, limitedBody := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(claudeID, claudeHTTPSRedirect, auth.ScopeMCP, canonicalResource, "st-rl-over"), rlIPHeaders)
	if limitedResp.StatusCode != http.StatusTooManyRequests || limitedResp.Header.Get("Retry-After") == "" {
		t.Fatalf("CIMD rate-limited response = (%d, Retry-After=%q, body=%s), want 429", limitedResp.StatusCode, limitedResp.Header.Get("Retry-After"), limitedBody)
	}
	if cimd.hitCount(claudeID) != hitsAtCap {
		t.Fatalf("rate-limited request still fetched remote CIMD URL: hits=%d, want %d", cimd.hitCount(claudeID), hitsAtCap)
	}
	f.ti.Clock.Advance(auth.MCPCIMDFetchIPWindow + time.Second)
	_, recoveredResp, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(claudeID, claudeHTTPSRedirect, auth.ScopeMCP, canonicalResource, "st-rl-ok"), rlIPHeaders)
	if recoveredResp.StatusCode != http.StatusFound {
		t.Fatalf("CIMD request after rate-limit window status = %d, want 302", recoveredResp.StatusCode)
	}

	// Zero-permission JSON consent Allow on a CIMD client refuses with 422 and never persists oauth_clients.
	hermesZeroApproval, _, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(hermesID, "http://localhost:54329/hermes/cb", auth.ScopeMCP, canonicalResource, "st-hermes-zero"), nil)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+hermesZeroApproval, map[string]any{
		"decision":    "allow",
		"permissions": settings.MCPPermissions{},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "mcp_no_permissions_selected")
	if _, err := f.ti.DB.Queries().GetOAuthClient(t.Context(), hermesID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected Hermes CIMD client NOT persisted after refused zero-permission Allow, got err=%v", err)
	}

	// If Admin turns CIMD off mid-consent, GET consent reports refusal_reason=client_not_allowed.
	midConsentApproval, _, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(claudeID, claudeHTTPSRedirect, auth.ScopeMCP, canonicalResource, "st-mid-off"), nil)
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{"cimd_mode": "off"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, auth.OAuthConsentPath+"/"+midConsentApproval, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if view := decodeIsolation[auth.OAuthConsentResource](t, body); view.RefusalReason != "client_not_allowed" {
		t.Fatalf("mid-consent CIMD-off refusal_reason = %q, want client_not_allowed", view.RefusalReason)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+midConsentApproval, map[string]any{
		"decision":    "allow",
		"permissions": settings.MCPPermissions{Tasks: settings.MCPAppPermissions{Read: true}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusBadRequest, "invalid_client")
}

func TestMCPCIMDConsentOIDCStepUpRetentionAndRefusals(t *testing.T) {
	t.Parallel()

	cimd := newFakeCIMDServer(t)
	idp := newOIDCProvider(t)
	f := newIsolationFixture(t,
		testutil.WithProviderNetwork(cimd.network()),
		testutil.WithOIDCHTTPClient(idp.server.Client()),
	)
	headers := sameOriginHeaders(f.ti)

	// Configure hybrid OIDC and link Alice to the fake IdP.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, oidcSettings, map[string]any{
		"login_mode":    "hybrid",
		"issuer":        idp.server.URL,
		"client_id":     "outpost",
		"client_secret": oidcClientSecret,
		"display_name":  "Acme SSO",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	markOIDCTested(t, f.ti)

	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	aliceClaims := map[string]any{"sub": "alice-oidc-sub", "email": f.alice.Email, "email_verified": true}
	linkFlow := idp.start(t, f.ti, oidcLink+"/link", f.aliceCookie)
	resp, body = idp.finish(t, f.ti, linkFlow, f.aliceCookie, aliceClaims)
	assertAccountStatus(t, resp, body, http.StatusFound, "")

	// Enable Instance MCP with all-zero ceiling initially (Alice MCP still OFF).
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	aliceSID := createMailIdentityForMCPIsolation(t, f, f.aliceCookie)
	bobSID := createMailIdentityForMCPIsolation(t, f, f.bobCookie)

	const claudeID = "https://claude.ai/oauth/client-metadata.json"
	const claudeRedirect = "https://claude.ai/api/mcp/auth_callback"
	cimd.setDoc(claudeID, map[string]any{
		"client_id":                  claudeID,
		"client_name":                "Claude",
		"redirect_uris":              []string{claudeRedirect},
		"token_endpoint_auth_method": "none",
	}, nil)

	canonicalIssuer := strings.TrimRight(f.ti.Instance.Config().PublicURL, "/")
	canonicalResource := auth.CanonicalMCPResourceURL(canonicalIssuer)

	// 1. User MCP OFF refusal: GET reports refusal_reason=user_mcp_disabled; Allow returns 403 without consuming; Cancel succeeds.
	approvalOff, _, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(claudeID, claudeRedirect, auth.ScopeMCP, canonicalResource, "st-user-off"), nil)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, auth.OAuthConsentPath+"/"+approvalOff, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	offView := decodeIsolation[auth.OAuthConsentResource](t, body)
	if offView.UserMCPEnabled || offView.RefusalReason != "user_mcp_disabled" {
		t.Fatalf("User-off consent view = %+v, want refusal_reason=user_mcp_disabled", offView)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalOff, map[string]any{
		"decision":    "allow",
		"permissions": settings.MCPPermissions{Mail: settings.MCPMailPermissions{Read: true}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "mcp_user_disabled")
	// Approval still intact -> Cancel returns access_denied without Step-up.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalOff, map[string]any{"decision": "deny"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if u, err := url.Parse(decodeIsolation[auth.OAuthConsentDecisionResult](t, body).RedirectTo); err != nil || u.Query().Get("error") != "access_denied" {
		t.Fatalf("User-off Cancel redirect = %s", body)
	}

	// 2. All-zero Admin ceiling refusal: enable Alice MCP while Admin ceiling is still all-zero.
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	approvalZero, _, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(claudeID, claudeRedirect, auth.ScopeMCP, canonicalResource, "st-zero"), nil)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, auth.OAuthConsentPath+"/"+approvalZero, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	zeroView := decodeIsolation[auth.OAuthConsentResource](t, body)
	if !zeroView.AdminCeilingEmpty || zeroView.RefusalReason != "admin_ceiling_empty" {
		t.Fatalf("all-zero ceiling consent view = %+v, want refusal_reason=admin_ceiling_empty", zeroView)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalZero, map[string]any{
		"decision":    "allow",
		"permissions": settings.MCPPermissions{Mail: settings.MCPMailPermissions{Read: true}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "mcp_admin_ceiling_empty")
	// Cancel still works.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalZero, map[string]any{"decision": "deny"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// 3. Enable Admin ceiling for Mail (Read+Send) and Notes (Read).
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"ceiling": settings.MCPPermissions{
			Mail:  settings.MCPMailPermissions{Read: true, Send: true},
			Notes: settings.MCPAppPermissions{Read: true},
		},
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// 4. OIDC Step-up round-trip preserves draft selections across the 10-minute approval window!
	f.ti.Clock.Advance(16 * time.Minute) // expire Alice's Step-up window
	approvalStepUp, _, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(claudeID, claudeRedirect, auth.ScopeMCP, canonicalResource, "st-oidc-stepup"), nil)

	// Reject cross-Workspace Sending Identity ID on PATCH and POST.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, auth.OAuthConsentPath+"/"+approvalStepUp, map[string]any{
		"allowed_identity_ids": []string{bobSID},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalStepUp, map[string]any{
		"decision":             "allow",
		"permissions":          settings.MCPPermissions{Mail: settings.MCPMailPermissions{Read: true, Send: true}},
		"allowed_identity_ids": []string{bobSID},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Reject zero effective permissions selected without consuming approval.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalStepUp, map[string]any{
		"decision":    "allow",
		"permissions": settings.MCPPermissions{Drive: settings.MCPAppPermissions{Write: true}}, // disabled in Admin ceiling
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "mcp_no_permissions_selected")

	// Clicking Allow without fresh Step-up returns 403 step_up_required, does NOT consume approval,
	// AND saves submitted draft selections onto oauth_approvals so OIDC Step-up keeps them!
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalStepUp, map[string]any{
		"decision": "allow",
		"permissions": settings.MCPPermissions{
			Mail:  settings.MCPMailPermissions{Read: true, Send: true},
			Notes: settings.MCPAppPermissions{Read: true},
		},
		"allowed_identity_ids": []string{aliceSID},
		"display_name":         "Claude via OIDC",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	// Advance 8 minutes (beyond native 5m approval TTL, inside MCP 10m TTL).
	f.ti.Clock.Advance(8 * time.Minute)

	// Complete OIDC Step-up round-trip returning to /oauth/consent?approval=...
	consentNext := "/oauth/consent?approval=" + approvalStepUp
	stepUpFlow := idp.start(t, f.ti, "/api/v1/auth/oidc/step-up?next="+url.QueryEscape(consentNext), f.aliceCookie)
	aliceClaims["auth_time"] = f.ti.Clock.Now().Unix()
	resp, body = idp.finish(t, f.ti, stepUpFlow, f.aliceCookie, aliceClaims)
	assertAccountStatus(t, resp, body, http.StatusFound, "")
	if resp.Header.Get("Location") != consentNext {
		t.Fatalf("OIDC step-up redirect = %q, want %q", resp.Header.Get("Location"), consentNext)
	}

	// Re-fetch consent JSON after OIDC round-trip: Step-up satisfied AND draft selections preserved!
	resp, body = doJSONReq(t, f.ti, http.MethodGet, auth.OAuthConsentPath+"/"+approvalStepUp, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterOIDC := decodeIsolation[auth.OAuthConsentResource](t, body)
	if !afterOIDC.StepUpSatisfied || !afterOIDC.SelectedPermissions.Mail.Read || !afterOIDC.SelectedPermissions.Mail.Send ||
		!afterOIDC.SelectedPermissions.Notes.Read || !slices.Equal(afterOIDC.AllowedIdentityIDs, []string{aliceSID}) ||
		afterOIDC.DisplayName != "Claude via OIDC" {
		t.Fatalf("consent state after OIDC step-up = %+v", afterOIDC)
	}

	// Submit Allow reusing saved draft (omitting permissions/identities/display_name).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+approvalStepUp, map[string]any{
		"decision": "allow",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	allowURL, err := url.Parse(decodeIsolation[auth.OAuthConsentDecisionResult](t, body).RedirectTo)
	if err != nil || allowURL.Query().Get("code") == "" || allowURL.Query().Get("iss") != canonicalIssuer {
		t.Fatalf("unexpected OIDC step-up allow redirect: %q", allowURL)
	}
	status, tokens := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {claudeID},
		"redirect_uri":  {claudeRedirect},
		"code":          {allowURL.Query().Get("code")},
		"code_verifier": {oauthVerifier},
	})
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("code exchange after OIDC step-up = (%d, %+v)", status, tokens)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, userMCPConnectionsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	conns := decodeIsolation[struct {
		Items []auth.MCPConnectionResource `json:"items"`
	}](t, body)
	if len(conns.Items) != 1 || conns.Items[0].DisplayName != "Claude via OIDC" ||
		!conns.Items[0].Permissions.Mail.Send || !slices.Equal(conns.Items[0].AllowedIdentityIDs, []string{aliceSID}) {
		t.Fatalf("MCP Connection after OIDC step-up = %+v", conns.Items)
	}

	// 5. MCP approval expires after 10 minutes.
	approvalExp, _, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(claudeID, claudeRedirect, auth.ScopeMCP, canonicalResource, "st-exp"), nil)
	f.ti.Clock.Advance(10*time.Minute + time.Second)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, auth.OAuthConsentPath+"/"+approvalExp, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 6. Native built-in Outpost app (outpost-desktop) parity on JSON consent API.
	nativeApproval, _, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie, oauthAuthorization("workspace:read offline_access"), nil)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, auth.OAuthConsentPath+"/"+nativeApproval, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	nativeView := decodeIsolation[auth.OAuthConsentResource](t, body)
	if nativeView.Purpose != "api" || nativeView.RegistrationType != "builtin" || nativeView.ClientName != "Outpost Desktop" ||
		nativeView.ClientNameSource != "builtin" || !nativeView.RedirectLoopback || nativeView.RequiresStepUp || len(nativeView.Scopes) != 2 {
		t.Fatalf("unexpected native app consent view: %+v", nativeView)
	}
	// Draft PATCH is rejected for non-MCP approvals.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, auth.OAuthConsentPath+"/"+nativeApproval, map[string]any{
		"display_name": "Nope",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	// Allow succeeds without Step-up and produces exchangeable code.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+nativeApproval, map[string]any{
		"decision": "allow",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	nativeAllowURL, err := url.Parse(decodeIsolation[auth.OAuthConsentDecisionResult](t, body).RedirectTo)
	if err != nil || nativeAllowURL.Query().Get("code") == "" || nativeAllowURL.Query().Get("iss") != canonicalIssuer {
		t.Fatalf("unexpected native allow redirect: %s", body)
	}
	status, nativeTokens := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {"outpost-desktop"},
		"redirect_uri":  {oauthRedirect},
		"code":          {nativeAllowURL.Query().Get("code")},
		"code_verifier": {oauthVerifier},
	})
	if status != http.StatusOK || nativeTokens.Access == "" || nativeTokens.Refresh == "" {
		t.Fatalf("native app code exchange = (%d, %+v)", status, nativeTokens)
	}
}

func TestMCPDCRAllowlistRateLimitCapAuditAndPruning(t *testing.T) {
	t.Parallel()

	f := newSingleUserFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32,::1/128",
	}))
	headers := sameOriginHeaders(f.ti)

	postDCR := func(payload any, extraHeaders map[string]string) (*http.Response, []byte) {
		t.Helper()
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.ti.URL+auth.OAuthRegisterPath, bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		for k, v := range extraHeaders {
			req.Header.Set(k, v)
		}
		resp, err := f.ti.Client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		out, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp, out
	}

	// 1. Returns true 404 (non-HTML) while Instance MCP is OFF.
	resp, body := postDCR(map[string]any{"redirect_uris": []string{"http://127.0.0.1/cb"}}, nil)
	if resp.StatusCode != http.StatusNotFound || strings.Contains(strings.ToLower(string(body)), "<html") {
		t.Fatalf("DCR while MCP off = (%d, %q), want 404 non-HTML", resp.StatusCode, body)
	}

	// 2. Still returns true 404 when Instance MCP is ON and DCR is OFF (default).
	enableInstanceAndUserMCP(t, f, headers)
	resp, body = postDCR(map[string]any{"redirect_uris": []string{"http://127.0.0.1/cb"}}, nil)
	if resp.StatusCode != http.StatusNotFound || strings.Contains(strings.ToLower(string(body)), "<html") {
		t.Fatalf("DCR while DCR mode off = (%d, %q), want 404 non-HTML", resp.StatusCode, body)
	}

	// 3. Turn DCR ON in allowlisted mode.
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"dcr_mode": "allowlisted",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Cross-origin browser request rejected with 403 and zero CORS.
	resp, _ = postDCR(map[string]any{"redirect_uris": []string{"http://127.0.0.1/cb"}}, map[string]string{
		"Origin":          "https://evil.example.com",
		"X-Forwarded-For": "198.51.100.1",
	})
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("cross-origin DCR = (%d, CORS=%q), want 403 no CORS", resp.StatusCode, resp.Header.Get("Access-Control-Allow-Origin"))
	}

	// Disallowed HTTPS redirect host rejected with 400 invalid_redirect_uri.
	resp, body = postDCR(map[string]any{
		"client_name":   "Evil Web App",
		"redirect_uris": []string{"https://evil.example.com/cb"},
	}, map[string]string{"X-Forwarded-For": "198.51.100.2"})
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(body), `"invalid_redirect_uri"`) {
		t.Fatalf("disallowed redirect DCR = (%d, %s), want 400 invalid_redirect_uri", resp.StatusCode, body)
	}

	// Non-public auth method or non-mcp scope rejected with 400 invalid_client_metadata.
	resp, body = postDCR(map[string]any{
		"redirect_uris":              []string{"http://127.0.0.1/cb"},
		"token_endpoint_auth_method": "client_secret_basic",
	}, map[string]string{"X-Forwarded-For": "198.51.100.3"})
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(body), `"invalid_client_metadata"`) {
		t.Fatalf("confidential DCR = (%d, %s), want 400 invalid_client_metadata", resp.StatusCode, body)
	}

	// 4. Successful allowlisted HTTPS + automatic loopback DCR registration + audit log + consent badge + token exchange.
	resp, body = postDCR(map[string]any{
		"client_name":   "My Self-Reported Agent",
		"redirect_uris": []string{"https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1/dcr/cb", "http://[::1]/dcr/cb", "http://localhost/dcr/cb"},
	}, map[string]string{"X-Forwarded-For": "198.51.100.4"})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("valid DCR status = %d, want 201: %s", resp.StatusCode, body)
	}
	dcrClient := decodeIsolation[auth.DCRRegistrationResponse](t, body)
	if !strings.HasPrefix(dcrClient.ClientID, "dcr_") || dcrClient.TokenEndpointAuthMethod != "none" ||
		dcrClient.Scope != auth.ScopeMCP || len(dcrClient.RedirectURIs) != 4 {
		t.Fatalf("unexpected DCR response: %+v", dcrClient)
	}

	// Verify mcp.client_registered audit entry (known label, opaque target_id, NO user-typed client_name).
	if !auditaction.Known(auth.AuditActionMCPClientRegistered) {
		t.Fatal("mcp.client_registered missing from auditaction labels")
	}
	var auditMeta string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT metadata_json FROM audit_logs WHERE action = ? AND target_id = ?`,
		auth.AuditActionMCPClientRegistered, dcrClient.ClientID).Scan(&auditMeta); err != nil {
		t.Fatalf("expected mcp.client_registered audit row for %s: %v", dcrClient.ClientID, err)
	}
	if strings.Contains(auditMeta, "My Self-Reported Agent") {
		t.Fatalf("audit metadata must not contain client-typed client_name: %s", auditMeta)
	}

	// DCR consent JSON shows unverified self-reported badge and loopback flag.
	canonicalResource := auth.CanonicalMCPResourceURL(f.ti.Instance.Config().PublicURL)
	dcrApproval, _, _ := startApprovalFromAuthorize(t, f.ti, f.aliceCookie,
		mcpOAuthAuthorizeQuery(dcrClient.ClientID, "http://127.0.0.1:51222/dcr/cb", auth.ScopeMCP, canonicalResource, "st-dcr"), nil)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, auth.OAuthConsentPath+"/"+dcrApproval, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	dcrView := decodeIsolation[auth.OAuthConsentResource](t, body)
	if dcrView.RegistrationType != "dcr" || dcrView.ClientNameSource != "self_reported" ||
		dcrView.VerifiedOrigin || dcrView.MetadataOrigin != "" || !dcrView.RedirectLoopback || dcrView.RedirectHost != "127.0.0.1" {
		t.Fatalf("unexpected DCR consent payload: %+v", dcrView)
	}

	// Approve DCR client -> marks approved_at, exchanges code -> creates MCP Connection.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+dcrApproval, map[string]any{
		"decision":    "allow",
		"permissions": settings.MCPPermissions{Notes: settings.MCPAppPermissions{Read: true}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	dcrAllowURL, err := url.Parse(decodeIsolation[auth.OAuthConsentDecisionResult](t, body).RedirectTo)
	if err != nil || dcrAllowURL.Query().Get("code") == "" {
		t.Fatalf("unexpected DCR allow redirect: %s", body)
	}
	status, dcrTokens := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {dcrClient.ClientID},
		"redirect_uri":  {"http://127.0.0.1:51222/dcr/cb"},
		"code":          {dcrAllowURL.Query().Get("code")},
		"code_verifier": {oauthVerifier},
	})
	if status != http.StatusOK || dcrTokens.Access == "" {
		t.Fatalf("DCR token exchange = (%d, %+v)", status, dcrTokens)
	}

	// 5. Rate limiting: 10 registrations/hour/IP (burst 3).
	rlHeaders := map[string]string{"X-Forwarded-For": "198.51.100.50"}
	var unapprovedIDs []string
	for i := range 3 {
		r, b := postDCR(map[string]any{"redirect_uris": []string{"http://127.0.0.1/burst"}}, rlHeaders)
		if r.StatusCode != http.StatusCreated {
			t.Fatalf("DCR burst %d/3 = (%d, %s), want 201", i+1, r.StatusCode, b)
		}
		unapprovedIDs = append(unapprovedIDs, decodeIsolation[auth.DCRRegistrationResponse](t, b).ClientID)
	}
	r4, b4 := postDCR(map[string]any{"redirect_uris": []string{"http://127.0.0.1/burst"}}, rlHeaders)
	if r4.StatusCode != http.StatusTooManyRequests || r4.Header.Get("Retry-After") == "" {
		t.Fatalf("4th burst DCR = (%d, Retry-After=%q, %s), want 429", r4.StatusCode, r4.Header.Get("Retry-After"), b4)
	}
	for i := range 7 {
		f.ti.Clock.Advance(6 * time.Minute)
		r, b := postDCR(map[string]any{"redirect_uris": []string{"http://127.0.0.1/sustained"}}, rlHeaders)
		if r.StatusCode != http.StatusCreated {
			t.Fatalf("DCR sustained %d/10 = (%d, %s), want 201", i+4, r.StatusCode, b)
		}
		unapprovedIDs = append(unapprovedIDs, decodeIsolation[auth.DCRRegistrationResponse](t, b).ClientID)
	}
	f.ti.Clock.Advance(6 * time.Minute) // 11th within 1 hour blocked by hourly cap
	r11, _ := postDCR(map[string]any{"redirect_uris": []string{"http://127.0.0.1/over10"}}, rlHeaders)
	if r11.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("11th DCR within 1 hour = %d, want 429", r11.StatusCode)
	}

	// 6. 100-active-DCR-client Instance cap: seed up to 100 active DCR clients and prove 101st is rejected.
	activeNow, err := f.ti.DB.Queries().CountActiveDCRClients(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	nowStr := db.FormatTime(f.ti.Clock.Now().UTC())
	err = f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		for i := activeNow; i < auth.MCPMaxActiveDCRClients; i++ {
			if _, err := q.InsertDCROAuthClient(ctx, sqlcgen.InsertDCROAuthClientParams{
				ID:               "dcr_cap_seed_" + strconv.FormatInt(i, 10),
				RedirectUri:      "http://127.0.0.1/cap",
				Loopback:         1,
				RedirectUrisJson: `["http://127.0.0.1/cap"]`,
				ClientName:       "Seeded",
				GrantTypesJson:   `["authorization_code","refresh_token"]`,
				CreatedAt:        nowStr,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	capResp, capBody := postDCR(map[string]any{"redirect_uris": []string{"http://127.0.0.1/cap-over"}},
		map[string]string{"X-Forwarded-For": "198.51.100.99"})
	if capResp.StatusCode != http.StatusTooManyRequests || !strings.Contains(string(capBody), `"too_many_clients"`) {
		t.Fatalf("101st DCR client = (%d, %s), want 429 too_many_clients", capResp.StatusCode, capBody)
	}

	// 7. Automatic pruning in PruneExpiredAuthState:
	// - Unapproved >24h pruned; approved client with active grant kept.
	f.ti.Clock.Advance(24*time.Hour + time.Minute)
	pruned, err := f.ti.Auth.PruneExpiredAuthState(t.Context())
	if err != nil {
		t.Fatalf("PruneExpiredAuthState(24h): %v", err)
	}
	if pruned < 99 {
		t.Fatalf("expected >=99 unapproved DCR clients pruned after 24h, got %d", pruned)
	}
	if _, err := f.ti.DB.Queries().GetOAuthClient(t.Context(), unapprovedIDs[0]); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("unapproved DCR client %s survived >24h prune: err=%v", unapprovedIDs[0], err)
	}
	if _, err := f.ti.DB.Queries().GetOAuthClient(t.Context(), dcrClient.ClientID); err != nil {
		t.Fatalf("approved DCR client %s with active grant was pruned prematurely: %v", dcrClient.ClientID, err)
	}

	// Now revoke the approved DCR client's grant so it has zero grants, verify kept at 89d and pruned after 90d.
	if status, _ := oauthPost(t, f.ti, "revoke", url.Values{
		"client_id": {dcrClient.ClientID},
		"token":     {dcrTokens.Refresh},
	}); status != http.StatusOK {
		t.Fatalf("revoke DCR token status = %d, want 200", status)
	}
	f.ti.Clock.Advance(88 * 24 * time.Hour) // total ~89d since last_used_at
	if _, err := f.ti.Auth.PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState(89d): %v", err)
	}
	if _, err := f.ti.DB.Queries().GetOAuthClient(t.Context(), dcrClient.ClientID); err != nil {
		t.Fatalf("idle zero-grant DCR client %s pruned before 90d: %v", dcrClient.ClientID, err)
	}

	f.ti.Clock.Advance(2 * 24 * time.Hour) // total ~91d (>90d)
	if _, err := f.ti.Auth.PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState(91d): %v", err)
	}
	if _, err := f.ti.DB.Queries().GetOAuthClient(t.Context(), dcrClient.ClientID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("idle zero-grant DCR client %s survived >90d prune: err=%v", dcrClient.ClientID, err)
	}

	// After pruning freed capacity, new DCR registration succeeds again.
	afterPruneResp, afterPruneBody := postDCR(map[string]any{"redirect_uris": []string{"http://127.0.0.1/after-prune"}},
		map[string]string{"X-Forwarded-For": "198.51.100.100"})
	if afterPruneResp.StatusCode != http.StatusCreated {
		t.Fatalf("DCR after pruning = (%d, %s), want 201", afterPruneResp.StatusCode, afterPruneBody)
	}
}

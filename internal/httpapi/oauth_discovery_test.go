package httpapi

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

func TestSPAHandlerExcludesMCPAndOAuthDiscovery(t *testing.T) {
	t.Parallel()

	dist := fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><title>Outpost SPA</title>")},
	}
	handler := SPAHandler(dist, nil)

	excluded := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/mcp"},
		{http.MethodPost, "/mcp"},
		{http.MethodGet, "/mcp/"},
		{http.MethodGet, "/mcp/tools"},
		{http.MethodGet, "/.well-known/oauth-protected-resource"},
		{http.MethodGet, "/.well-known/oauth-protected-resource/"},
		{http.MethodGet, "/.well-known/oauth-protected-resource/mcp"},
		{http.MethodGet, "/.well-known/oauth-protected-resource/other"},
		{http.MethodGet, "/.well-known/oauth-authorization-server"},
		{http.MethodGet, "/.well-known/oauth-authorization-server/extra"},
	}

	for _, tc := range excluded {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(tc.method, tc.path, nil)
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s %s status = %d, want 404 (body=%q)", tc.method, tc.path, rec.Code, rec.Body.String())
		}
		if rec.Header().Get("Location") != "" {
			t.Fatalf("%s %s unexpectedly redirected to %q", tc.method, tc.path, rec.Header().Get("Location"))
		}
		if strings.Contains(rec.Body.String(), "Outpost SPA") {
			t.Fatalf("%s %s leaked SPA HTML: %q", tc.method, tc.path, rec.Body.String())
		}
	}

	// Regular SPA deep link still renders index.html.
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/settings/connected-apps", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Outpost SPA") {
		t.Fatalf("GET /settings/connected-apps = %d %q, want 200 SPA HTML", rec.Code, rec.Body.String())
	}
}

func TestAppendOAuthRedirectParams(t *testing.T) {
	t.Parallel()

	params := url.Values{
		"code":  {"abc"},
		"iss":   {"https://outpost.example.com"},
		"state": {"st1"},
	}

	noQuery := appendOAuthRedirectParams("https://client.example/callback", params)
	if noQuery != "https://client.example/callback?code=abc&iss=https%3A%2F%2Foutpost.example.com&state=st1" {
		t.Fatalf("noQuery = %q", noQuery)
	}

	withQuery := appendOAuthRedirectParams("https://client.example/callback?flow=mcp&env=prod", params)
	if withQuery != "https://client.example/callback?flow=mcp&env=prod&code=abc&iss=https%3A%2F%2Foutpost.example.com&state=st1" {
		t.Fatalf("withQuery = %q", withQuery)
	}

	withFragment := appendOAuthRedirectParams("https://client.example/callback?flow=mcp#ignored", params)
	if strings.Contains(withFragment, "#") || !strings.HasPrefix(withFragment, "https://client.example/callback?flow=mcp&") {
		t.Fatalf("withFragment = %q", withFragment)
	}
}

func TestMCPTokenTransportAllowed(t *testing.T) {
	t.Parallel()

	httpsCfg := &config.Config{PublicURL: "https://outpost.example.com"}
	nonLoopbackHTTPCfg := &config.Config{PublicURL: "http://outpost.example.com"}
	loopbackHTTPCfg := &config.Config{PublicURL: "http://127.0.0.1:8080"}

	// 1. Direct TLS always allowed.
	directTLS := httptest.NewRequest(http.MethodPost, "https://outpost.example.com/api/v1/oauth/token", nil)
	directTLS.TLS = &tls.ConnectionState{}
	directTLS.RemoteAddr = "203.0.113.10:44321"
	if !mcpTokenTransportAllowed(directTLS, httpsCfg) {
		t.Fatal("expected direct TLS request to be allowed")
	}

	// 2. Trusted proxy with X-Forwarded-Proto: https allowed.
	trustedHTTPS := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/v1/oauth/token", nil)
	trustedHTTPS.RemoteAddr = "127.0.0.1:54321"
	trustedHTTPS = trustedHTTPS.WithContext(httpx.WithClientInfo(trustedHTTPS.Context(), ClientInfo{
		IP: "203.0.113.10", Scheme: "https", FromTrustedProxy: true,
	}))
	if !mcpTokenTransportAllowed(trustedHTTPS, httpsCfg) {
		t.Fatal("expected trusted-proxy HTTPS request to be allowed")
	}

	// 3. Untrusted proxy spoofing scheme rejected.
	untrusted := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/v1/oauth/token", nil)
	untrusted.RemoteAddr = "127.0.0.1:54321"
	untrusted = untrusted.WithContext(httpx.WithClientInfo(untrusted.Context(), ClientInfo{
		IP: "127.0.0.1", Scheme: "http", FromTrustedProxy: false,
	}))
	if mcpTokenTransportAllowed(untrusted, httpsCfg) {
		t.Fatal("expected plain HTTP request against https:// PublicURL to be rejected")
	}

	// 4. Trusted proxy with X-Forwarded-Proto: http rejected off-loopback.
	trustedHTTP := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/v1/oauth/token", nil)
	trustedHTTP.RemoteAddr = "127.0.0.1:54321"
	trustedHTTP = trustedHTTP.WithContext(httpx.WithClientInfo(trustedHTTP.Context(), ClientInfo{
		IP: "203.0.113.10", Scheme: "http", FromTrustedProxy: true,
	}))
	if mcpTokenTransportAllowed(trustedHTTP, httpsCfg) {
		t.Fatal("expected trusted-proxy plain HTTP request against https:// PublicURL to be rejected")
	}

	// 5. Off-loopback http:// PublicURL rejected without TLS.
	if mcpTokenTransportAllowed(untrusted, nonLoopbackHTTPCfg) {
		t.Fatal("expected plain HTTP request against non-loopback http:// PublicURL to be rejected")
	}

	// 6. Loopback http:// PublicURL with loopback peer and client IP allowed.
	if !mcpTokenTransportAllowed(untrusted, loopbackHTTPCfg) {
		t.Fatal("expected loopback plain HTTP request against loopback PublicURL to be allowed")
	}

	// 7. Loopback http:// PublicURL with non-loopback peer rejected.
	nonLoopbackPeer := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/v1/oauth/token", nil)
	nonLoopbackPeer.RemoteAddr = "192.0.2.50:44444"
	if mcpTokenTransportAllowed(nonLoopbackPeer, loopbackHTTPCfg) {
		t.Fatal("expected non-loopback peer over plain HTTP to be rejected")
	}

	// 8. Loopback http:// PublicURL behind trusted proxy forwarding off-loopback client over HTTP rejected.
	if mcpTokenTransportAllowed(trustedHTTP, loopbackHTTPCfg) {
		t.Fatal("expected off-loopback forwarded client IP over plain HTTP to be rejected")
	}
}

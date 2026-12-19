package mcp

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

func TestTransportCanonicalHostOriginAndHTTPSChecks(t *testing.T) {
	t.Parallel()

	httpsCfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_PUBLIC_URL":      "https://outpost.example.com",
			"OUTPOST_TRUSTED_PROXIES": "10.0.0.0/8",
		},
	})
	if err != nil {
		t.Fatalf("resolve https cfg: %v", err)
	}
	loopbackCfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_PUBLIC_URL": "http://127.0.0.1:8080",
		},
	})
	if err != nil {
		t.Fatalf("resolve loopback cfg: %v", err)
	}
	nonLoopbackHTTPCfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_PUBLIC_URL": "http://outpost.lan:8080",
		},
	})
	if err != nil {
		t.Fatalf("resolve non-loopback http cfg: %v", err)
	}

	// Canonical Host matching (including default-port normalization).
	reqMatch := httptest.NewRequest(http.MethodPost, "https://outpost.example.com/mcp", nil)
	reqMatch.TLS = &tls.ConnectionState{}
	reqMatch.Host = "outpost.example.com:443"
	if !canonicalHostMatches(reqMatch, httpsCfg) {
		t.Fatal("expected outpost.example.com:443 over TLS to match https://outpost.example.com")
	}

	reqMismatch := httptest.NewRequest(http.MethodPost, "https://evil.example.com/mcp", nil)
	reqMismatch.TLS = &tls.ConnectionState{}
	reqMismatch.Host = "evil.example.com"
	if canonicalHostMatches(reqMismatch, httpsCfg) {
		t.Fatal("expected mismatched Host evil.example.com to be rejected")
	}

	// Origin check: absent Origin allowed; same-origin allowed; cross-origin & null rejected.
	if !mcpOriginAllowed(reqMatch, httpsCfg) {
		t.Fatal("absent Origin must be allowed on /mcp")
	}
	reqSameOrigin := reqMatch.Clone(reqMatch.Context())
	reqSameOrigin.Header.Set("Origin", "https://outpost.example.com")
	if !mcpOriginAllowed(reqSameOrigin, httpsCfg) {
		t.Fatal("same-origin Origin must be allowed")
	}
	reqCrossOrigin := reqMatch.Clone(reqMatch.Context())
	reqCrossOrigin.Header.Set("Origin", "https://evil.example.com")
	if mcpOriginAllowed(reqCrossOrigin, httpsCfg) {
		t.Fatal("cross-origin Origin must be rejected")
	}
	reqNullOrigin := reqMatch.Clone(reqMatch.Context())
	reqNullOrigin.Header.Set("Origin", "null")
	if mcpOriginAllowed(reqNullOrigin, httpsCfg) {
		t.Fatal("null Origin must be rejected")
	}

	// Mandatory verified HTTPS off-loopback.
	if !mcpTransportHTTPSAllowed(reqMatch, httpsCfg) {
		t.Fatal("direct TLS request must be allowed")
	}
	reqPlainOffLoopback := httptest.NewRequest(http.MethodPost, "http://outpost.lan:8080/mcp", nil)
	reqPlainOffLoopback.RemoteAddr = "127.0.0.1:54321"
	if mcpTransportHTTPSAllowed(reqPlainOffLoopback, nonLoopbackHTTPCfg) {
		t.Fatal("plain HTTP on non-loopback public URL must be rejected")
	}

	// Trusted proxy asserting X-Forwarded-Proto: https is allowed.
	var proxyAllowed bool
	mw := httpx.TrustedProxyMiddleware(httpsCfg.TrustedProxyPrefixes)
	mw(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		proxyAllowed = mcpTransportHTTPSAllowed(r, httpsCfg) && canonicalHostMatches(r, httpsCfg)
	})).ServeHTTP(httptest.NewRecorder(), func() *http.Request {
		r := httptest.NewRequest(http.MethodPost, "http://10.0.0.2/mcp", nil)
		r.RemoteAddr = "10.0.0.5:43210"
		r.Host = "10.0.0.2"
		r.Header.Set("X-Forwarded-Proto", "https")
		r.Header.Set("X-Forwarded-Host", "outpost.example.com")
		r.Header.Set("X-Forwarded-For", "198.51.100.12")
		return r
	}())
	if !proxyAllowed {
		t.Fatal("trusted proxy HTTPS request with canonical X-Forwarded-Host should be allowed")
	}

	// Untrusted proxy spoofing X-Forwarded-Proto: https is rejected (fail-closed).
	var untrustedAllowed bool
	mw(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		untrustedAllowed = mcpTransportHTTPSAllowed(r, httpsCfg)
	})).ServeHTTP(httptest.NewRecorder(), func() *http.Request {
		r := httptest.NewRequest(http.MethodPost, "http://outpost.example.com/mcp", nil)
		r.RemoteAddr = "198.51.100.9:43210"
		r.Header.Set("X-Forwarded-Proto", "https")
		return r
	}())
	if untrustedAllowed {
		t.Fatal("untrusted proxy spoofing X-Forwarded-Proto: https must be rejected")
	}

	// Loopback plain HTTP is allowed for loopback peer only.
	reqLoopback := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/mcp", nil)
	reqLoopback.RemoteAddr = "127.0.0.1:51234"
	if !mcpTransportHTTPSAllowed(reqLoopback, loopbackCfg) {
		t.Fatal("loopback plain HTTP from loopback peer should be allowed")
	}
	reqNonLoopbackPeer := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/mcp", nil)
	reqNonLoopbackPeer.RemoteAddr = "198.51.100.7:51234"
	if mcpTransportHTTPSAllowed(reqNonLoopbackPeer, loopbackCfg) {
		t.Fatal("loopback plain HTTP from non-loopback peer must be rejected")
	}

	// Limited non-loopback HTTP state under Enforce must refuse MCP even over
	// direct TLS or trusted-proxy TLS.
	limitedCfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_PUBLIC_URL":        "http://outpost.lan:8080",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			"OUTPOST_TRUSTED_PROXIES":   "10.0.0.0/8",
		},
	})
	if err != nil {
		t.Fatalf("resolve limitedCfg: %v", err)
	}
	reqLimitedDirectTLS := httptest.NewRequest(http.MethodPost, "https://outpost.lan:8080/mcp", nil)
	reqLimitedDirectTLS.TLS = &tls.ConnectionState{}
	reqLimitedDirectTLS.RemoteAddr = "198.51.100.12:54321"
	if mcpTransportHTTPSAllowed(reqLimitedDirectTLS, limitedCfg) {
		t.Fatal("MCP must refuse direct TLS when in limited non-loopback HTTP state under enforce")
	}
	var limitedProxyAllowed bool
	limitedMW := httpx.TrustedProxyMiddleware(limitedCfg.TrustedProxyPrefixes)
	limitedMW(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		limitedProxyAllowed = mcpTransportHTTPSAllowed(r, limitedCfg)
	})).ServeHTTP(httptest.NewRecorder(), func() *http.Request {
		r := httptest.NewRequest(http.MethodPost, "http://10.0.0.2/mcp", nil)
		r.RemoteAddr = "10.0.0.5:43210"
		r.Header.Set("X-Forwarded-Proto", "https")
		r.Header.Set("X-Forwarded-For", "198.51.100.12")
		return r
	}())
	if limitedProxyAllowed {
		t.Fatal("MCP must refuse trusted-proxy TLS when in limited non-loopback HTTP state under enforce")
	}
}

func TestMetricsClosedEnumClamping(t *testing.T) {
	t.Parallel()

	m := NewMetrics()
	m.RecordRequest("tools/call", OutcomeOK)
	m.RecordRequest("tools/call", OutcomeOK)
	m.RecordRequest("attacker/freeform", "weird_outcome")
	m.RecordToolCall("notes", "read", OutcomeOK)
	m.RecordToolCall("evil_user_input", "superadmin", "custom_err")

	snap := m.Snapshot()
	if len(snap.Requests) != 2 {
		t.Fatalf("Requests len = %d, want 2: %+v", len(snap.Requests), snap.Requests)
	}
	if snap.Requests[0] != (RequestMetricSample{Method: "other", Outcome: OutcomeError, Count: 1}) {
		t.Fatalf("Requests[0] = %+v, want {other error 1}", snap.Requests[0])
	}
	if snap.Requests[1] != (RequestMetricSample{Method: "tools/call", Outcome: OutcomeOK, Count: 2}) {
		t.Fatalf("Requests[1] = %+v, want {tools/call ok 2}", snap.Requests[1])
	}
	if len(snap.ToolCalls) != 2 {
		t.Fatalf("ToolCalls len = %d, want 2: %+v", len(snap.ToolCalls), snap.ToolCalls)
	}
	if snap.ToolCalls[0] != (ToolCallMetricSample{App: "notes", Tier: "read", Outcome: OutcomeOK, Count: 1}) {
		t.Fatalf("ToolCalls[0] = %+v, want {notes read ok 1}", snap.ToolCalls[0])
	}
	if snap.ToolCalls[1] != (ToolCallMetricSample{App: "unknown", Tier: "unknown", Outcome: OutcomeError, Count: 1}) {
		t.Fatalf("ToolCalls[1] = %+v, want {unknown unknown error 1}", snap.ToolCalls[1])
	}
}

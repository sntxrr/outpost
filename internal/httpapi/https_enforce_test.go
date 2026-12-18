package httpapi

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

func mustResolveTestConfig(t *testing.T, env map[string]string) *config.Config {
	t.Helper()
	cfg, err := config.Resolve(config.Input{Env: env})
	if err != nil {
		t.Fatalf("config.Resolve(%v): %v", env, err)
	}
	return cfg
}

func attachProxyContexts(r *http.Request, cfg *config.Config) *http.Request {
	trusted := cfg.TrustedProxyPrefixes()
	ctx := httpx.WithClientInfo(r.Context(), httpx.ResolveClientInfo(r, trusted))
	ctx = withHTTPSRequestInfo(ctx, httpsRequestInfo{
		UntrustedProxyHint: hasUntrustedProxyHeaders(r.WithContext(ctx), trusted),
	})
	return r.WithContext(ctx)
}

func TestEvaluateHTTPSPolicy(t *testing.T) {
	t.Parallel()

	warnHTTPSCfg := mustResolveTestConfig(t, map[string]string{
		"OUTPOST_PUBLIC_URL":        "https://outpost.example.com",
		"OUTPOST_HTTPS_ENFORCEMENT": "warn",
	})
	warnNonLoopbackHTTPCfg := mustResolveTestConfig(t, map[string]string{
		"OUTPOST_PUBLIC_URL":        "http://outpost.lan:8080",
		"OUTPOST_HTTPS_ENFORCEMENT": "warn",
	})
	enforceHTTPSNoProxyCfg := mustResolveTestConfig(t, map[string]string{
		"OUTPOST_PUBLIC_URL":        "https://outpost.example.com",
		"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
	})
	enforceHTTPSTrustedProxyCfg := mustResolveTestConfig(t, map[string]string{
		"OUTPOST_PUBLIC_URL":        "https://outpost.example.com",
		"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1,10.0.0.0/8",
		"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
	})
	enforceLoopbackHTTPCfg := mustResolveTestConfig(t, map[string]string{
		"OUTPOST_PUBLIC_URL":        "http://localhost:8080",
		"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1",
		"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
	})
	enforceLimitedHTTPCfg := mustResolveTestConfig(t, map[string]string{
		"OUTPOST_PUBLIC_URL":        "http://outpost.lan:8080",
		"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1",
		"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
	})

	cases := []struct {
		name               string
		cfg                *config.Config
		remoteAddr         string
		directTLS          bool
		headers            map[string]string
		wantAllowed        bool
		wantReason         string
		wantUntrustedProxy bool
	}{
		{
			name:        "warn mode allows plain HTTP on https public URL",
			cfg:         warnHTTPSCfg,
			remoteAddr:  "192.0.2.10:1234",
			wantAllowed: true,
		},
		{
			name:        "warn mode allows non-loopback http public URL",
			cfg:         warnNonLoopbackHTTPCfg,
			remoteAddr:  "192.0.2.10:1234",
			wantAllowed: true,
		},
		{
			name:        "enforce mode allows direct TLS on https public URL",
			cfg:         enforceHTTPSNoProxyCfg,
			remoteAddr:  "192.0.2.10:1234",
			directTLS:   true,
			wantAllowed: true,
		},
		{
			name:        "enforce mode allows trusted proxy reporting https",
			cfg:         enforceHTTPSTrustedProxyCfg,
			remoteAddr:  "127.0.0.1:44321",
			headers:     map[string]string{"X-Forwarded-Proto": "https", "X-Forwarded-For": "203.0.113.9"},
			wantAllowed: true,
		},
		{
			name:        "enforce mode refuses trusted proxy reporting http with https_required",
			cfg:         enforceHTTPSTrustedProxyCfg,
			remoteAddr:  "127.0.0.1:44321",
			headers:     map[string]string{"X-Forwarded-Proto": "http", "X-Forwarded-For": "203.0.113.9"},
			wantAllowed: false,
			wantReason:  HTTPSRefusedReasonRequired,
		},
		{
			name:               "enforce mode refuses untrusted proxy with X-Forwarded-Proto https as untrusted_proxy",
			cfg:                enforceHTTPSNoProxyCfg,
			remoteAddr:         "127.0.0.1:44321",
			headers:            map[string]string{"X-Forwarded-Proto": "https"},
			wantAllowed:        false,
			wantReason:         HTTPSRefusedReasonUntrustedProxy,
			wantUntrustedProxy: true,
		},
		{
			name:               "enforce mode refuses untrusted proxy with Forwarded header as untrusted_proxy",
			cfg:                enforceHTTPSNoProxyCfg,
			remoteAddr:         "172.18.0.2:44321",
			headers:            map[string]string{"Forwarded": "for=203.0.113.9;proto=https"},
			wantAllowed:        false,
			wantReason:         HTTPSRefusedReasonUntrustedProxy,
			wantUntrustedProxy: true,
		},
		{
			name:               "enforce mode refuses untrusted proxy with X-Forwarded-For only as untrusted_proxy",
			cfg:                enforceHTTPSTrustedProxyCfg,
			remoteAddr:         "172.18.0.2:44321",
			headers:            map[string]string{"X-Forwarded-For": "203.0.113.9"},
			wantAllowed:        false,
			wantReason:         HTTPSRefusedReasonUntrustedProxy,
			wantUntrustedProxy: true,
		},
		{
			name:               "enforce mode refuses untrusted proxy with X-Forwarded-Host only as untrusted_proxy",
			cfg:                enforceHTTPSNoProxyCfg,
			remoteAddr:         "172.18.0.2:44321",
			headers:            map[string]string{"X-Forwarded-Host": "outpost.example.com"},
			wantAllowed:        false,
			wantReason:         HTTPSRefusedReasonUntrustedProxy,
			wantUntrustedProxy: true,
		},
		{
			name:        "enforce mode refuses direct plain HTTP without proxy headers as https_required",
			cfg:         enforceHTTPSNoProxyCfg,
			remoteAddr:  "127.0.0.1:44321",
			wantAllowed: false,
			wantReason:  HTTPSRefusedReasonRequired,
		},
		{
			name:        "enforce mode allows same-machine loopback on http localhost public URL",
			cfg:         enforceLoopbackHTTPCfg,
			remoteAddr:  "127.0.0.1:44321",
			wantAllowed: true,
		},
		{
			name:        "enforce mode allows IPv6 same-machine loopback on http localhost public URL",
			cfg:         enforceLoopbackHTTPCfg,
			remoteAddr:  "[::1]:44321",
			wantAllowed: true,
		},
		{
			name:        "enforce mode refuses remote peer on http localhost public URL",
			cfg:         enforceLoopbackHTTPCfg,
			remoteAddr:  "192.0.2.55:44321",
			wantAllowed: false,
			wantReason:  HTTPSRefusedReasonRequired,
		},
		{
			name:        "enforce mode refuses loopback proxy forwarding non-loopback client on http localhost public URL",
			cfg:         enforceLoopbackHTTPCfg,
			remoteAddr:  "127.0.0.1:44321",
			headers:     map[string]string{"X-Forwarded-For": "203.0.113.5", "X-Forwarded-Proto": "http"},
			wantAllowed: false,
			wantReason:  HTTPSRefusedReasonRequired,
		},
		{
			name:        "enforce limited state refuses plain HTTP with public_url_not_https",
			cfg:         enforceLimitedHTTPCfg,
			remoteAddr:  "127.0.0.1:44321",
			wantAllowed: false,
			wantReason:  HTTPSRefusedReasonPublicURLNotHTTPS,
		},
		{
			name:        "enforce limited state refuses direct TLS with public_url_not_https",
			cfg:         enforceLimitedHTTPCfg,
			remoteAddr:  "127.0.0.1:44321",
			directTLS:   true,
			wantAllowed: false,
			wantReason:  HTTPSRefusedReasonPublicURLNotHTTPS,
		},
		{
			name:        "enforce limited state refuses trusted proxy https with public_url_not_https",
			cfg:         enforceLimitedHTTPCfg,
			remoteAddr:  "127.0.0.1:44321",
			headers:     map[string]string{"X-Forwarded-Proto": "https"},
			wantAllowed: false,
			wantReason:  HTTPSRefusedReasonPublicURLNotHTTPS,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			req := httptest.NewRequest(http.MethodPost, "http://outpost.example.com/api/v1/auth/login", nil)
			req.RemoteAddr = tc.remoteAddr
			if tc.directTLS {
				req.TLS = &tls.ConnectionState{}
			}
			for k, v := range tc.headers {
				req.Header.Set(k, v)
			}
			req = attachProxyContexts(req, tc.cfg)

			gotReq := EvaluateHTTPSPolicy(req, tc.cfg)
			gotCtx := EvaluateHTTPSPolicyContext(req.Context(), tc.cfg)
			if gotReq != gotCtx {
				t.Fatalf("EvaluateHTTPSPolicy=%+v != EvaluateHTTPSPolicyContext=%+v", gotReq, gotCtx)
			}
			if gotReq.Allowed != tc.wantAllowed {
				t.Fatalf("Allowed = %v, want %v (decision=%+v)", gotReq.Allowed, tc.wantAllowed, gotReq)
			}
			if gotReq.RefusedReason != tc.wantReason {
				t.Fatalf("RefusedReason = %q, want %q (decision=%+v)", gotReq.RefusedReason, tc.wantReason, gotReq)
			}
			if gotReq.UntrustedProxyHint != tc.wantUntrustedProxy {
				t.Fatalf("UntrustedProxyHint = %v, want %v", gotReq.UntrustedProxyHint, tc.wantUntrustedProxy)
			}
		})
	}
}

func TestBuildHTTPSProxyDiagnostic(t *testing.T) {
	t.Parallel()

	t.Run("https public URL without TLS or trusted proxies warns even when MCP is disabled", func(t *testing.T) {
		t.Parallel()
		cfg := mustResolveTestConfig(t, map[string]string{
			"OUTPOST_PUBLIC_URL":  "https://outpost.example.com",
			"OUTPOST_MCP_ENABLED": "false",
		})
		req := httptest.NewRequest(http.MethodGet, "http://outpost.example.com/api/v1/admin/settings", nil)
		req.RemoteAddr = "127.0.0.1:40000"
		req = attachProxyContexts(req, cfg)

		diag := BuildHTTPSProxyDiagnostic(req, cfg)
		if diag.Status != "untrusted_proxy" || !diag.Warning || !diag.UntrustedProxyDetected {
			t.Fatalf("unexpected diagnostic: %+v", diag)
		}
		if !strings.Contains(diag.Fix, "OUTPOST_TRUSTED_PROXIES") {
			t.Fatalf("expected fix to name OUTPOST_TRUSTED_PROXIES, got %q", diag.Fix)
		}
	})

	t.Run("https public URL with trusted proxies and non-matching proxy peer warns on untrusted headers", func(t *testing.T) {
		t.Parallel()
		cfg := mustResolveTestConfig(t, map[string]string{
			"OUTPOST_PUBLIC_URL":      "https://outpost.example.com",
			"OUTPOST_TRUSTED_PROXIES": "10.0.0.1",
			"OUTPOST_MCP_ENABLED":     "false",
		})
		req := httptest.NewRequest(http.MethodGet, "http://outpost.example.com/api/v1/admin/settings", nil)
		req.RemoteAddr = "172.18.0.2:40000"
		req.Header.Set("X-Forwarded-Proto", "https")
		req = attachProxyContexts(req, cfg)

		diag := BuildHTTPSProxyDiagnostic(req, cfg)
		if diag.Status != "untrusted_proxy" || !diag.Warning || !diag.UntrustedProxyDetected || diag.RequestSecure {
			t.Fatalf("unexpected diagnostic: %+v", diag)
		}
		if diag.TrustedProxiesCount != 1 {
			t.Fatalf("TrustedProxiesCount = %d, want 1", diag.TrustedProxiesCount)
		}
	})

	t.Run("https public URL with trusted proxy forwarding https reports ok", func(t *testing.T) {
		t.Parallel()
		cfg := mustResolveTestConfig(t, map[string]string{
			"OUTPOST_PUBLIC_URL":      "https://outpost.example.com",
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
		})
		req := httptest.NewRequest(http.MethodGet, "http://outpost.example.com/api/v1/admin/settings", nil)
		req.RemoteAddr = "127.0.0.1:40000"
		req.Header.Set("X-Forwarded-Proto", "https")
		req = attachProxyContexts(req, cfg)

		diag := BuildHTTPSProxyDiagnostic(req, cfg)
		if diag.Status != "ok" || diag.Warning || diag.UntrustedProxyDetected || !diag.RequestSecure {
			t.Fatalf("unexpected diagnostic: %+v", diag)
		}
	})

	t.Run("https public URL with trusted proxy omitting X-Forwarded-Proto warns", func(t *testing.T) {
		t.Parallel()
		cfg := mustResolveTestConfig(t, map[string]string{
			"OUTPOST_PUBLIC_URL":      "https://outpost.example.com",
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
		})
		req := httptest.NewRequest(http.MethodGet, "http://outpost.example.com/api/v1/admin/settings", nil)
		req.RemoteAddr = "127.0.0.1:40000"
		req = attachProxyContexts(req, cfg)

		diag := BuildHTTPSProxyDiagnostic(req, cfg)
		if diag.Status != "untrusted_proxy" || !diag.Warning || diag.UntrustedProxyDetected || diag.RequestSecure {
			t.Fatalf("unexpected diagnostic: %+v", diag)
		}
		if !strings.Contains(diag.Message, "X-Forwarded-Proto: https") || !strings.Contains(diag.Fix, "X-Forwarded-Proto: https") {
			t.Fatalf("expected X-Forwarded-Proto: https guidance, got message=%q fix=%q", diag.Message, diag.Fix)
		}
	})

	t.Run("https public URL with direct TLS cert and key reports ok", func(t *testing.T) {
		t.Parallel()
		cfg := mustResolveTestConfig(t, map[string]string{
			"OUTPOST_PUBLIC_URL":    "https://outpost.example.com",
			"OUTPOST_TLS_CERT_FILE": "/tmp/cert.pem",
			"OUTPOST_TLS_KEY_FILE":  "/tmp/key.pem",
		})
		req := httptest.NewRequest(http.MethodGet, "https://outpost.example.com/api/v1/admin/settings", nil)
		req.RemoteAddr = "192.0.2.10:40000"
		req.TLS = &tls.ConnectionState{}
		req = attachProxyContexts(req, cfg)

		diag := BuildHTTPSProxyDiagnostic(req, cfg)
		if diag.Status != "ok" || diag.Warning || !diag.DirectTLS || !diag.RequestSecure {
			t.Fatalf("unexpected diagnostic: %+v", diag)
		}
	})

	t.Run("non-loopback http public URL reports insecure_http and names OUTPOST_PUBLIC_URL", func(t *testing.T) {
		t.Parallel()
		cfg := mustResolveTestConfig(t, map[string]string{
			"OUTPOST_PUBLIC_URL":        "http://outpost.lan:8080",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		})
		req := httptest.NewRequest(http.MethodGet, "http://outpost.lan:8080/api/v1/admin/settings", nil)
		req.RemoteAddr = "127.0.0.1:40000"
		req = attachProxyContexts(req, cfg)

		diag := BuildHTTPSProxyDiagnostic(req, cfg)
		if diag.Status != "insecure_http" || !diag.Warning || diag.Enforcement != "enforce" {
			t.Fatalf("unexpected diagnostic: %+v", diag)
		}
		if !strings.Contains(diag.Fix, "OUTPOST_PUBLIC_URL") {
			t.Fatalf("expected fix to name OUTPOST_PUBLIC_URL, got %q", diag.Fix)
		}
	})

	t.Run("loopback http public URL reports ok", func(t *testing.T) {
		t.Parallel()
		cfg := mustResolveTestConfig(t, map[string]string{
			"OUTPOST_PUBLIC_URL": "http://127.0.0.1:8080",
		})
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/api/v1/admin/settings", nil)
		req.RemoteAddr = "127.0.0.1:40000"
		req = attachProxyContexts(req, cfg)

		diag := BuildHTTPSProxyDiagnostic(req, cfg)
		if diag.Status != "ok" || diag.Warning {
			t.Fatalf("unexpected diagnostic: %+v", diag)
		}
	})
}

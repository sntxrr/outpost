package auth_test

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

func TestUseSecureCookiesMatrix(t *testing.T) {
	t.Parallel()

	resolve := func(t *testing.T, env map[string]string) *config.Config {
		t.Helper()
		cfg, err := config.Resolve(config.Input{Env: env})
		if err != nil {
			t.Fatalf("config.Resolve(%v): %v", env, err)
		}
		return cfg
	}

	httpsWarn := resolve(t, map[string]string{
		"OUTPOST_PUBLIC_URL":        "https://outpost.example.com",
		"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1/32",
		"OUTPOST_HTTPS_ENFORCEMENT": "warn",
	})
	httpsEnforce := resolve(t, map[string]string{
		"OUTPOST_PUBLIC_URL":        "https://outpost.example.com",
		"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1/32",
		"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
	})
	lanWarn := resolve(t, map[string]string{
		"OUTPOST_PUBLIC_URL":        "http://192.168.1.50:8080",
		"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1/32",
		"OUTPOST_HTTPS_ENFORCEMENT": "warn",
	})
	lanEnforce := resolve(t, map[string]string{
		"OUTPOST_PUBLIC_URL":        "http://192.168.1.50:8080",
		"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1/32",
		"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
	})
	loopWarn := resolve(t, map[string]string{
		"OUTPOST_PUBLIC_URL":        "http://127.0.0.1:8080",
		"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1/32",
		"OUTPOST_HTTPS_ENFORCEMENT": "warn",
	})
	loopEnforce := resolve(t, map[string]string{
		"OUTPOST_PUBLIC_URL":        "http://127.0.0.1:8080",
		"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1/32",
		"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
	})

	cases := []struct {
		name       string
		cfg        *config.Config
		remoteAddr string
		directTLS  bool
		xfp        string
		xff        string
		wantSecure bool
	}{
		{name: "https warn direct TLS", cfg: httpsWarn, remoteAddr: "198.51.100.10:55555", directTLS: true, wantSecure: true},
		{name: "https enforce trusted proxy https", cfg: httpsEnforce, remoteAddr: "127.0.0.1:54321", xfp: "https", xff: "203.0.113.10", wantSecure: true},
		{name: "lan warn verified direct TLS emits Secure", cfg: lanWarn, remoteAddr: "198.51.100.10:55555", directTLS: true, wantSecure: true},
		{name: "lan warn verified trusted proxy https emits Secure", cfg: lanWarn, remoteAddr: "127.0.0.1:54321", xfp: "https", xff: "203.0.113.10", wantSecure: true},
		{name: "lan warn plain HTTP preserves non-Secure", cfg: lanWarn, remoteAddr: "192.168.1.20:54321", wantSecure: false},
		{name: "loopback warn plain HTTP non-loopback peer preserves non-Secure", cfg: loopWarn, remoteAddr: "192.168.1.20:54321", wantSecure: false},
		{name: "loopback enforce same-machine loopback allows non-Secure", cfg: loopEnforce, remoteAddr: "127.0.0.1:54321", wantSecure: false},
		{name: "loopback enforce same-machine IPv6 loopback allows non-Secure", cfg: loopEnforce, remoteAddr: "[::1]:54321", wantSecure: false},
		{name: "loopback enforce proxy forwarding off-loopback client forces Secure", cfg: loopEnforce, remoteAddr: "127.0.0.1:54321", xff: "203.0.113.10", wantSecure: true},
		{name: "loopback enforce non-loopback peer forces Secure", cfg: loopEnforce, remoteAddr: "192.168.1.20:54321", wantSecure: true},
		{name: "lan enforce plain HTTP forces Secure", cfg: lanEnforce, remoteAddr: "127.0.0.1:54321", wantSecure: true},
		{name: "https enforce plain HTTP forces Secure", cfg: httpsEnforce, remoteAddr: "127.0.0.1:54321", wantSecure: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			newReq := func() *http.Request {
				req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/v1/auth/login", nil)
				req.RemoteAddr = tc.remoteAddr
				if tc.directTLS {
					req.TLS = &tls.ConnectionState{}
				}
				if tc.xfp != "" {
					req.Header.Set("X-Forwarded-Proto", tc.xfp)
				}
				if tc.xff != "" {
					req.Header.Set("X-Forwarded-For", tc.xff)
				}
				return req
			}

			if got := auth.UseSecureCookies(newReq(), tc.cfg); got != tc.wantSecure {
				t.Fatalf("UseSecureCookies() = %v, want %v", got, tc.wantSecure)
			}

			var gotReq, gotCtx bool
			mw := httpx.TrustedProxyMiddleware(func() []netip.Prefix { return tc.cfg.TrustedProxyPrefixes() })
			mw(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
				gotReq = auth.UseSecureCookies(r, tc.cfg)
				gotCtx = auth.UseSecureCookiesContext(r.Context(), tc.cfg)
			})).ServeHTTP(httptest.NewRecorder(), newReq())
			if gotReq != tc.wantSecure || gotCtx != tc.wantSecure {
				t.Fatalf("middleware (UseSecureCookies=%v, UseSecureCookiesContext=%v), want %v", gotReq, gotCtx, tc.wantSecure)
			}
		})
	}
}

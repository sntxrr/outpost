package httpapi

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestVerifyCookieCSRF(t *testing.T) {
	t.Parallel()

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{"OUTPOST_PUBLIC_URL": "https://outpost.example.com"},
	})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	cfgFn := func() *config.Config { return cfg }

	cases := []struct {
		name         string
		method       string
		origin       string
		secFetchSite string
		host         string
		wantBlocked  bool
	}{
		{name: "safe GET allowed without headers", method: http.MethodGet, host: "outpost.example.com", wantBlocked: false},
		{name: "POST matching public origin", method: http.MethodPost, origin: "https://outpost.example.com", host: "outpost.example.com", wantBlocked: false},
		{name: "POST matching default port origin", method: http.MethodPost, origin: "https://outpost.example.com:443", host: "outpost.example.com", wantBlocked: false},
		{name: "POST Sec-Fetch-Site same-origin", method: http.MethodPost, secFetchSite: "same-origin", host: "outpost.example.com", wantBlocked: false},
		{name: "POST both same-origin", method: http.MethodPost, origin: "https://outpost.example.com", secFetchSite: "same-origin", host: "outpost.example.com", wantBlocked: false},
		{name: "DELETE missing both headers blocked", method: http.MethodDelete, host: "outpost.example.com", wantBlocked: true},
		{name: "POST cross-site Sec-Fetch-Site blocked", method: http.MethodPost, origin: "https://outpost.example.com", secFetchSite: "cross-site", host: "outpost.example.com", wantBlocked: true},
		{name: "POST same-site Sec-Fetch-Site blocked", method: http.MethodPost, secFetchSite: "same-site", host: "outpost.example.com", wantBlocked: true},
		{name: "POST evil Origin blocked even with same-origin fetch site", method: http.MethodPost, origin: "https://evil.example.com", secFetchSite: "same-origin", host: "outpost.example.com", wantBlocked: true},
		{name: "POST null Origin blocked", method: http.MethodPost, origin: "null", host: "outpost.example.com", wantBlocked: true},
		{name: "PATCH scheme downgrade Origin blocked", method: http.MethodPatch, origin: "http://outpost.example.com", host: "outpost.example.com", wantBlocked: true},
		{name: "POST scheme downgrade behind TLS proxy blocked", method: http.MethodPost, origin: "http://outpost.example.com", host: "outpost.example.com", wantBlocked: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			req := httptest.NewRequest(tc.method, "http://"+tc.host+"/api/v1/auth/logout", nil)
			req.Host = tc.host
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if tc.secFetchSite != "" {
				req.Header.Set("Sec-Fetch-Site", tc.secFetchSite)
			}
			prob := verifyCookieCSRF(req, cfgFn)
			if tc.wantBlocked {
				if prob == nil || prob.Status != http.StatusForbidden || prob.Code != "csrf_failed" {
					t.Fatalf("got prob=%+v, want 403 csrf_failed", prob)
				}
			} else if prob != nil {
				t.Fatalf("unexpected CSRF block: %+v", prob)
			}
		})
	}
}

func TestVerifyCookieCSRFUsesSharedSecureRequestHelper(t *testing.T) {
	t.Parallel()

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_PUBLIC_URL":      "https://outpost.example.com",
			"OUTPOST_TRUSTED_PROXIES": "10.0.0.0/8",
		},
	})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	cfgFn := func() *config.Config { return cfg }

	// Trusted proxy asserting X-Forwarded-Proto: https + X-Forwarded-Host allows that https origin.
	reqTrusted := httptest.NewRequest(http.MethodPost, "http://internal:8080/api/v1/auth/logout", nil)
	reqTrusted.RemoteAddr = "10.0.0.5:43210"
	reqTrusted.Host = "internal:8080"
	reqTrusted.Header.Set("X-Forwarded-Proto", "https")
	reqTrusted.Header.Set("X-Forwarded-Host", "alt.example.com")
	reqTrusted.Header.Set("Origin", "https://alt.example.com")
	if prob := verifyCookieCSRF(reqTrusted, cfgFn); prob != nil {
		t.Fatalf("trusted proxy HTTPS origin blocked unexpectedly: %+v", prob)
	}

	// Untrusted proxy spoofing X-Forwarded-Proto: https + X-Forwarded-Host is rejected.
	reqUntrusted := httptest.NewRequest(http.MethodPost, "http://internal:8080/api/v1/auth/logout", nil)
	reqUntrusted.RemoteAddr = "198.51.100.9:43210"
	reqUntrusted.Host = "internal:8080"
	reqUntrusted.Header.Set("X-Forwarded-Proto", "https")
	reqUntrusted.Header.Set("X-Forwarded-Host", "alt.example.com")
	reqUntrusted.Header.Set("Origin", "https://alt.example.com")
	if prob := verifyCookieCSRF(reqUntrusted, cfgFn); prob == nil || prob.Code != "csrf_failed" {
		t.Fatalf("untrusted proxy spoofed origin = %+v, want csrf_failed", prob)
	}

	// Direct TLS request allows its https:// Host origin.
	reqTLS := httptest.NewRequest(http.MethodPost, "https://direct.example.com/api/v1/auth/logout", nil)
	reqTLS.TLS = &tls.ConnectionState{}
	reqTLS.Host = "direct.example.com"
	reqTLS.Header.Set("Origin", "https://direct.example.com")
	if prob := verifyCookieCSRF(reqTLS, cfgFn); prob != nil {
		t.Fatalf("direct TLS origin blocked unexpectedly: %+v", prob)
	}
}

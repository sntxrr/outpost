package httpapi_test

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/fstest"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
)

func TestHSTSMiddleware(t *testing.T) {
	t.Parallel()

	const wantHSTS = "max-age=31536000"

	cases := []struct {
		name           string
		publicURL      string
		trustedProxies string
		remoteAddr     string
		host           string
		directTLS      bool
		xfp            string
		xfh            string
		path           string
		wantHeader     string
	}{
		{
			name:           "trusted HTTPS proxy sends HSTS on API route",
			publicURL:      "https://outpost.example.com",
			trustedProxies: "127.0.0.1/32",
			remoteAddr:     "127.0.0.1:54321",
			host:           "outpost.example.com",
			xfp:            "https",
			path:           "/api/v1/meta",
			wantHeader:     wantHSTS,
		},
		{
			name:           "trusted HTTPS proxy with X-Forwarded-Host sends HSTS on SPA",
			publicURL:      "https://outpost.example.com",
			trustedProxies: "10.0.0.0/8",
			remoteAddr:     "10.0.0.4:44321",
			host:           "outpost:8080",
			xfp:            "https",
			xfh:            "outpost.example.com",
			path:           "/",
			wantHeader:     wantHSTS,
		},
		{
			name:       "direct TLS domain sends HSTS",
			publicURL:  "https://outpost.example.com",
			remoteAddr: "198.51.100.12:55555",
			host:       "outpost.example.com",
			directTLS:  true,
			path:       "/healthz",
			wantHeader: wantHSTS,
		},
		{
			name:       "direct TLS on IPv4 loopback IP omits HSTS",
			publicURL:  "https://127.0.0.1:8443",
			remoteAddr: "127.0.0.1:54321",
			host:       "127.0.0.1:8443",
			directTLS:  true,
			path:       "/api/v1/meta",
			wantHeader: "",
		},
		{
			name:       "direct TLS on IPv6 loopback IP omits HSTS",
			publicURL:  "https://[::1]:8443",
			remoteAddr: "[::1]:54321",
			host:       "[::1]:8443",
			directTLS:  true,
			path:       "/api/v1/meta",
			wantHeader: "",
		},
		{
			name:           "trusted proxy HTTPS on IPv4 loopback IP omits HSTS",
			publicURL:      "https://127.0.0.1:8443",
			trustedProxies: "127.0.0.1/32",
			remoteAddr:     "127.0.0.1:54321",
			host:           "127.0.0.1:8443",
			xfp:            "https",
			path:           "/api/v1/meta",
			wantHeader:     "",
		},
		{
			name:           "trusted proxy HTTPS on IPv6 loopback IP omits HSTS",
			publicURL:      "https://[::1]:8443",
			trustedProxies: "::1/128",
			remoteAddr:     "[::1]:54321",
			host:           "[::1]:8443",
			xfp:            "https",
			path:           "/api/v1/meta",
			wantHeader:     "",
		},
		{
			name:           "request Host 127.0.0.1 omits HSTS even when public URL is non-loopback",
			publicURL:      "https://outpost.example.com",
			trustedProxies: "127.0.0.1/32",
			remoteAddr:     "127.0.0.1:54321",
			host:           "127.0.0.1:8443",
			xfp:            "https",
			path:           "/api/v1/meta",
			wantHeader:     "",
		},
		{
			name:           "request Host [::1] omits HSTS even when public URL is non-loopback",
			publicURL:      "https://outpost.example.com",
			trustedProxies: "::1/128",
			remoteAddr:     "[::1]:54321",
			host:           "[::1]:8443",
			xfp:            "https",
			path:           "/api/v1/meta",
			wantHeader:     "",
		},
		{
			name:           "localhost subdomain of real domain still sends HSTS",
			publicURL:      "https://localhost.example.com",
			trustedProxies: "127.0.0.1/32",
			remoteAddr:     "127.0.0.1:54321",
			host:           "localhost.example.com",
			xfp:            "https",
			path:           "/api/v1/meta",
			wantHeader:     wantHSTS,
		},
		{
			name:       "plain HTTP omits HSTS even when public URL is HTTPS",
			publicURL:  "https://outpost.example.com",
			remoteAddr: "198.51.100.12:55555",
			host:       "outpost.example.com",
			path:       "/api/v1/meta",
			wantHeader: "",
		},
		{
			name:           "trusted proxy forwarding http omits HSTS",
			publicURL:      "https://outpost.example.com",
			trustedProxies: "127.0.0.1/32",
			remoteAddr:     "127.0.0.1:54321",
			host:           "outpost.example.com",
			xfp:            "http",
			path:           "/api/v1/meta",
			wantHeader:     "",
		},
		{
			name:           "http public URL omits HSTS behind trusted HTTPS proxy",
			publicURL:      "http://outpost.example.com",
			trustedProxies: "127.0.0.1/32",
			remoteAddr:     "127.0.0.1:54321",
			host:           "outpost.example.com",
			xfp:            "https",
			path:           "/api/v1/meta",
			wantHeader:     "",
		},
		{
			name:       "http public URL omits HSTS on direct TLS",
			publicURL:  "http://outpost.example.com",
			remoteAddr: "198.51.100.12:55555",
			host:       "outpost.example.com",
			directTLS:  true,
			path:       "/api/v1/meta",
			wantHeader: "",
		},
		{
			name:           "spoofed X-Forwarded-Proto from untrusted peer omits HSTS",
			publicURL:      "https://outpost.example.com",
			trustedProxies: "10.0.0.0/8",
			remoteAddr:     "198.51.100.20:54321",
			host:           "outpost.example.com",
			xfp:            "https",
			path:           "/api/v1/meta",
			wantHeader:     "",
		},
		{
			name:       "spoofed X-Forwarded-Proto with empty trusted proxies omits HSTS",
			publicURL:  "https://outpost.example.com",
			remoteAddr: "127.0.0.1:54321",
			host:       "outpost.example.com",
			xfp:        "https",
			path:       "/api/v1/meta",
			wantHeader: "",
		},
		{
			name:           "localhost public URL omits HSTS behind trusted HTTPS proxy",
			publicURL:      "https://localhost:8443",
			trustedProxies: "127.0.0.1/32",
			remoteAddr:     "127.0.0.1:54321",
			host:           "localhost:8443",
			xfp:            "https",
			path:           "/api/v1/meta",
			wantHeader:     "",
		},
		{
			name:       "localhost public URL omits HSTS on direct TLS",
			publicURL:  "https://localhost:8443",
			remoteAddr: "127.0.0.1:54321",
			host:       "localhost:8443",
			directTLS:  true,
			path:       "/api/v1/meta",
			wantHeader: "",
		},
		{
			name:           "subdomain .localhost omits HSTS",
			publicURL:      "https://app.localhost:8443",
			trustedProxies: "127.0.0.1/32",
			remoteAddr:     "127.0.0.1:54321",
			host:           "app.localhost:8443",
			xfp:            "https",
			path:           "/api/v1/meta",
			wantHeader:     "",
		},
		{
			name:           "request Host localhost omits HSTS even when public URL is non-localhost",
			publicURL:      "https://outpost.example.com",
			trustedProxies: "127.0.0.1/32",
			remoteAddr:     "127.0.0.1:54321",
			host:           "LOCALHOST.:8443",
			xfp:            "https",
			path:           "/api/v1/meta",
			wantHeader:     "",
		},
		{
			name:           "X-Forwarded-Host *.localhost omits HSTS",
			publicURL:      "https://outpost.example.com",
			trustedProxies: "127.0.0.1/32",
			remoteAddr:     "127.0.0.1:54321",
			host:           "outpost:8080",
			xfp:            "https",
			xfh:            "dev.localhost:5173",
			path:           "/api/v1/meta",
			wantHeader:     "",
		},
	}

	spaFS := fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><html><body>Outpost</body></html>")},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			env := map[string]string{
				"OUTPOST_PUBLIC_URL": tc.publicURL,
			}
			if tc.trustedProxies != "" {
				env["OUTPOST_TRUSTED_PROXIES"] = tc.trustedProxies
			}
			cfg, err := config.Resolve(config.Input{Env: env})
			if err != nil {
				t.Fatalf("resolve config: %v", err)
			}

			router, err := httpapi.NewRouter(httpapi.Dependencies{
				Config:   func() *config.Config { return cfg },
				StaticFS: spaFS,
			})
			if err != nil {
				t.Fatalf("NewRouter: %v", err)
			}

			req := httptest.NewRequest(http.MethodGet, "http://"+tc.host+tc.path, nil)
			req.RemoteAddr = tc.remoteAddr
			req.Host = tc.host
			if tc.directTLS {
				req.TLS = &tls.ConnectionState{}
			}
			if tc.xfp != "" {
				req.Header.Set("X-Forwarded-Proto", tc.xfp)
			}
			if tc.xfh != "" {
				req.Header.Set("X-Forwarded-Host", tc.xfh)
			}

			rec := httptest.NewRecorder()
			router.Handler.ServeHTTP(rec, req)

			if got := rec.Header().Get("Strict-Transport-Security"); got != tc.wantHeader {
				t.Fatalf("Strict-Transport-Security = %q, want %q (status=%d)", got, tc.wantHeader, rec.Code)
			}
		})
	}
}

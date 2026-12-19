package httpx_test

import (
	"context"
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

func TestIsLoopbackHost(t *testing.T) {
	t.Parallel()

	cases := []struct {
		host string
		want bool
	}{
		// Accepted loopback hosts.
		{host: "localhost", want: true},
		{host: "LOCALHOST", want: true},
		{host: "localhost.", want: true},
		{host: "localhost:8080", want: true},
		{host: "LOCALHOST.:8443", want: true},
		{host: "app.localhost", want: true},
		{host: "a.b.localhost:8443", want: true},
		{host: "DEV.LOCALHOST.", want: true},
		{host: "127.0.0.1", want: true},
		{host: "127.0.0.1:8080", want: true},
		{host: "127.0.0.2:8080", want: true},
		{host: "::1", want: true},
		{host: "[::1]", want: true},
		{host: "[::1]:8080", want: true},
		{host: "[::ffff:127.0.0.1]:8080", want: true},

		// Rejected non-loopback and malformed hosts.
		{host: "", want: false},
		{host: "   ", want: false},
		{host: ".localhost", want: false},
		{host: "..localhost", want: false},
		{host: "a..localhost", want: false},
		{host: "[localhost]", want: false},
		{host: "[localhost]:8080", want: false},
		{host: "localhost.example.com", want: false},
		{host: "notlocalhost", want: false},
		{host: "outpost.example.com", want: false},
		{host: "outpost.lan:8080", want: false},
		{host: "192.168.1.50:8080", want: false},
		{host: "10.0.0.1", want: false},
		{host: "0.0.0.0", want: false},
		{host: "::", want: false},
		{host: "[2001:db8::1]:443", want: false},
		{host: "http://app.localhost", want: false},
		{host: "evil@localhost", want: false},
	}

	for _, tc := range cases {
		t.Run(tc.host, func(t *testing.T) {
			t.Parallel()
			if got := httpx.IsLoopbackHost(tc.host); got != tc.want {
				t.Fatalf("IsLoopbackHost(%q) = %v, want %v", tc.host, got, tc.want)
			}
		})
	}
}

func TestIsSecureRequest(t *testing.T) {
	t.Parallel()

	loopbackTrusted := []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32"), netip.MustParsePrefix("::1/128")}
	privateTrusted := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}

	cases := []struct {
		name           string
		remoteAddr     string
		directTLS      bool
		xfp            string
		trustedProxies []netip.Prefix
		want           bool
	}{
		{
			name:       "direct TLS without trusted proxies",
			remoteAddr: "198.51.100.10:55555",
			directTLS:  true,
			want:       true,
		},
		{
			name:           "direct TLS even when trusted proxy sends X-Forwarded-Proto http",
			remoteAddr:     "10.0.0.4:55555",
			directTLS:      true,
			xfp:            "http",
			trustedProxies: privateTrusted,
			want:           true,
		},
		{
			name:           "trusted proxy reporting https",
			remoteAddr:     "127.0.0.1:54321",
			xfp:            "https",
			trustedProxies: loopbackTrusted,
			want:           true,
		},
		{
			name:           "trusted IPv6 proxy reporting HTTPS mixed case and CSV",
			remoteAddr:     "[::1]:54321",
			xfp:            "HTTPS, http",
			trustedProxies: loopbackTrusted,
			want:           true,
		},
		{
			name:           "trusted proxy reporting http",
			remoteAddr:     "127.0.0.1:54321",
			xfp:            "http",
			trustedProxies: loopbackTrusted,
			want:           false,
		},
		{
			name:           "trusted proxy omitting X-Forwarded-Proto",
			remoteAddr:     "127.0.0.1:54321",
			trustedProxies: loopbackTrusted,
			want:           false,
		},
		{
			name:           "untrusted proxy claiming https with empty allowlist",
			remoteAddr:     "127.0.0.1:54321",
			xfp:            "https",
			trustedProxies: nil,
			want:           false,
		},
		{
			name:           "untrusted proxy claiming https outside CIDR",
			remoteAddr:     "198.51.100.20:54321",
			xfp:            "https",
			trustedProxies: privateTrusted,
			want:           false,
		},
		{
			name:       "plain HTTP direct request",
			remoteAddr: "127.0.0.1:54321",
			want:       false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			newReq := func() *http.Request {
				req := httptest.NewRequest(http.MethodGet, "http://outpost.example.com/api/v1/meta", nil)
				req.RemoteAddr = tc.remoteAddr
				if tc.directTLS {
					req.TLS = &tls.ConnectionState{}
				}
				if tc.xfp != "" {
					req.Header.Set("X-Forwarded-Proto", tc.xfp)
				}
				return req
			}

			// 1. Direct call without TrustedProxyMiddleware.
			if got := httpx.IsSecureRequest(newReq(), tc.trustedProxies); got != tc.want {
				t.Fatalf("direct IsSecureRequest() = %v, want %v", got, tc.want)
			}

			// 2. Through TrustedProxyMiddleware (checks both IsSecureRequest and IsSecureContext).
			var gotReq, gotCtx bool
			mw := httpx.TrustedProxyMiddleware(func() []netip.Prefix { return tc.trustedProxies })
			mw(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
				gotReq = httpx.IsSecureRequest(r, tc.trustedProxies)
				gotCtx = httpx.IsSecureContext(r.Context())
			})).ServeHTTP(httptest.NewRecorder(), newReq())
			if gotReq != tc.want || gotCtx != tc.want {
				t.Fatalf("middleware (IsSecureRequest=%v, IsSecureContext=%v), want %v", gotReq, gotCtx, tc.want)
			}
		})
	}

	if httpx.IsSecureRequest(nil, loopbackTrusted) {
		t.Fatal("IsSecureRequest(nil) = true, want false")
	}
	if httpx.IsSecureContext(context.Background()) {
		t.Fatal("IsSecureContext(empty) = true, want false")
	}
}

func TestIsSameMachineLoopback(t *testing.T) {
	t.Parallel()

	loopbackTrusted := []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32"), netip.MustParsePrefix("::1/128")}
	mustURL := func(raw string) *url.URL {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("url.Parse(%q): %v", raw, err)
		}
		return u
	}

	cases := []struct {
		name           string
		publicURL      *url.URL
		remoteAddr     string
		xff            string
		trustedProxies []netip.Prefix
		want           bool
	}{
		{
			name:       "loopback IPv4 peer + http://127.0.0.1 public URL",
			publicURL:  mustURL("http://127.0.0.1:8080"),
			remoteAddr: "127.0.0.1:54321",
			want:       true,
		},
		{
			name:       "loopback IPv6 peer + http://[::1] public URL",
			publicURL:  mustURL("http://[::1]:8080"),
			remoteAddr: "[::1]:54321",
			want:       true,
		},
		{
			name:       "loopback peer + http://localhost public URL",
			publicURL:  mustURL("http://localhost:8080"),
			remoteAddr: "127.0.0.1:54321",
			want:       true,
		},
		{
			name:       "loopback peer + http://app.localhost public URL",
			publicURL:  mustURL("http://app.localhost:8080"),
			remoteAddr: "127.0.0.1:54321",
			want:       true,
		},
		{
			name:           "loopback trusted proxy forwarding loopback client IP",
			publicURL:      mustURL("http://localhost:8080"),
			remoteAddr:     "127.0.0.1:54321",
			xff:            "::1",
			trustedProxies: loopbackTrusted,
			want:           true,
		},
		{
			name:           "loopback trusted proxy forwarding non-loopback client IP rejected",
			publicURL:      mustURL("http://localhost:8080"),
			remoteAddr:     "127.0.0.1:54321",
			xff:            "203.0.113.10",
			trustedProxies: loopbackTrusted,
			want:           false,
		},
		{
			name:           "loopback trusted proxy with unparseable X-Forwarded-For fails closed",
			publicURL:      mustURL("http://localhost:8080"),
			remoteAddr:     "127.0.0.1:54321",
			xff:            "not-an-ip",
			trustedProxies: loopbackTrusted,
			want:           false,
		},
		{
			name:           "loopback trusted proxy with spoofed loopback + malformed right-most XFF fails closed",
			publicURL:      mustURL("http://localhost:8080"),
			remoteAddr:     "127.0.0.1:54321",
			xff:            "127.0.0.1, garbage",
			trustedProxies: loopbackTrusted,
			want:           false,
		},
		{
			name:           "non-loopback peer hitting http://localhost rejected",
			publicURL:      mustURL("http://localhost:8080"),
			remoteAddr:     "192.168.1.50:54321",
			xff:            "127.0.0.1",
			trustedProxies: []netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")},
			want:           false,
		},
		{
			name:       "loopback peer + non-loopback http:// public URL rejected",
			publicURL:  mustURL("http://outpost.lan:8080"),
			remoteAddr: "127.0.0.1:54321",
			want:       false,
		},
		{
			name:       "loopback peer + https://localhost public URL rejected (not plain http exception)",
			publicURL:  mustURL("https://localhost:8443"),
			remoteAddr: "127.0.0.1:54321",
			want:       false,
		},
		{
			name:       "nil public URL rejected",
			publicURL:  nil,
			remoteAddr: "127.0.0.1:54321",
			want:       false,
		},
		{
			name:       "unparseable RemoteAddr rejected",
			publicURL:  mustURL("http://localhost:8080"),
			remoteAddr: "not-an-addr",
			want:       false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			newReq := func() *http.Request {
				req := httptest.NewRequest(http.MethodGet, "http://localhost:8080/api/v1/meta", nil)
				req.RemoteAddr = tc.remoteAddr
				if tc.xff != "" {
					req.Header.Set("X-Forwarded-For", tc.xff)
				}
				return req
			}

			// 1. Direct call without TrustedProxyMiddleware.
			if got := httpx.IsSameMachineLoopback(newReq(), tc.publicURL, tc.trustedProxies); got != tc.want {
				t.Fatalf("direct IsSameMachineLoopback() = %v, want %v", got, tc.want)
			}

			// 2. Through TrustedProxyMiddleware (checks both request and context forms).
			var gotReq, gotCtx bool
			mw := httpx.TrustedProxyMiddleware(func() []netip.Prefix { return tc.trustedProxies })
			mw(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
				gotReq = httpx.IsSameMachineLoopback(r, tc.publicURL, tc.trustedProxies)
				gotCtx = httpx.IsSameMachineLoopbackContext(r.Context(), tc.publicURL)
			})).ServeHTTP(httptest.NewRecorder(), newReq())
			if gotReq != tc.want || gotCtx != tc.want {
				t.Fatalf("middleware (IsSameMachineLoopback=%v, IsSameMachineLoopbackContext=%v), want %v", gotReq, gotCtx, tc.want)
			}
		})
	}

	if httpx.IsSameMachineLoopback(nil, mustURL("http://localhost:8080"), nil) {
		t.Fatal("IsSameMachineLoopback(nil) = true, want false")
	}
	if httpx.IsSameMachineLoopbackContext(context.Background(), mustURL("http://localhost:8080")) {
		t.Fatal("IsSameMachineLoopbackContext(empty) = true, want false")
	}
	missingIPCtx := httpx.WithClientInfo(context.Background(), httpx.ClientInfo{PeerIP: "127.0.0.1"})
	reqMissingIP := httptest.NewRequest(http.MethodGet, "http://localhost:8080/api/v1/meta", nil).WithContext(missingIPCtx)
	reqMissingIP.RemoteAddr = "127.0.0.1:54321"
	if httpx.IsSameMachineLoopback(reqMissingIP, mustURL("http://localhost:8080"), nil) {
		t.Fatal("IsSameMachineLoopback with empty ClientInfo.IP = true, want false")
	}
	if httpx.IsSameMachineLoopbackContext(missingIPCtx, mustURL("http://localhost:8080")) {
		t.Fatal("IsSameMachineLoopbackContext with empty ClientInfo.IP = true, want false")
	}
}

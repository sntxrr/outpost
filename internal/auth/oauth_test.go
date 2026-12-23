package auth

import (
	"errors"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

func TestNormalizeOAuthScopesForPurpose(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		purpose string
		raw     string
		want    string
		wantErr bool
	}{
		{name: "mcp omitted defaults to mcp", purpose: "mcp", raw: "", want: ScopeMCP},
		{name: "mcp explicit", purpose: "mcp", raw: "mcp", want: ScopeMCP},
		{name: "mcp with offline_access normalizes to single mcp", purpose: "mcp", raw: "mcp offline_access", want: ScopeMCP},
		{name: "mcp offline_access alone rejected", purpose: "mcp", raw: "offline_access", wantErr: true},
		{name: "mcp rejects workspace:read", purpose: "mcp", raw: "workspace:read", wantErr: true},
		{name: "mcp rejects mixed mcp and workspace:read", purpose: "mcp", raw: "mcp workspace:read", wantErr: true},
		{name: "mcp rejects dav", purpose: "mcp", raw: "dav", wantErr: true},
		{name: "mcp rejects admin", purpose: "mcp", raw: "admin", wantErr: true},
		{name: "mcp rejects unknown", purpose: "mcp", raw: "profile", wantErr: true},
		{name: "api omitted defaults to workspace:read", purpose: "api", raw: "", want: ScopeRead},
		{name: "api allows workspace:read offline_access", purpose: "api", raw: "workspace:read offline_access", want: "workspace:read offline_access"},
		{name: "api rejects mcp", purpose: "api", raw: "mcp", wantErr: true},
		{name: "api rejects mixed workspace:read mcp", purpose: "api", raw: "workspace:read mcp", wantErr: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := NormalizeOAuthScopesForPurpose(tc.purpose, tc.raw)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("NormalizeOAuthScopesForPurpose(%q, %q) = %q, nil; want error", tc.purpose, tc.raw, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("NormalizeOAuthScopesForPurpose(%q, %q) unexpected error: %v", tc.purpose, tc.raw, err)
			}
			if got != tc.want {
				t.Fatalf("NormalizeOAuthScopesForPurpose(%q, %q) = %q, want %q", tc.purpose, tc.raw, got, tc.want)
			}
		})
	}
}

func TestValidateOAuthResource(t *testing.T) {
	t.Parallel()

	const pubWithSlash = "https://outpost.example.com/"
	const canonical = "https://outpost.example.com/mcp"

	cases := []struct {
		name      string
		purpose   string
		raw       string
		publicURL string
		want      string
		wantErr   bool
	}{
		{name: "mcp omitted binds canonical resource", purpose: "mcp", raw: "", publicURL: pubWithSlash, want: canonical},
		{name: "mcp exact canonical match", purpose: "mcp", raw: canonical, publicURL: pubWithSlash, want: canonical},
		{name: "mcp case-insensitive scheme and host", purpose: "mcp", raw: "HTTPS://OUTPOST.EXAMPLE.COM/mcp", publicURL: pubWithSlash, want: canonical},
		{name: "mcp rejects trailing slash", purpose: "mcp", raw: canonical + "/", publicURL: pubWithSlash, wantErr: true},
		{name: "mcp rejects api path", purpose: "mcp", raw: "https://outpost.example.com/api/v1", publicURL: pubWithSlash, wantErr: true},
		{name: "mcp rejects other host", purpose: "mcp", raw: "https://evil.example.com/mcp", publicURL: pubWithSlash, wantErr: true},
		{name: "mcp rejects scheme downgrade", purpose: "mcp", raw: "http://outpost.example.com/mcp", publicURL: pubWithSlash, wantErr: true},
		{name: "mcp rejects query string", purpose: "mcp", raw: canonical + "?a=1", publicURL: pubWithSlash, wantErr: true},
		{name: "mcp rejects fragment", purpose: "mcp", raw: canonical + "#frag", publicURL: pubWithSlash, wantErr: true},
		{name: "api empty resource allowed", purpose: "api", raw: "", publicURL: pubWithSlash, want: ""},
		{name: "api rejects mcp resource", purpose: "api", raw: canonical, publicURL: pubWithSlash, wantErr: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := ValidateOAuthResource(tc.purpose, tc.raw, tc.publicURL)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("ValidateOAuthResource(%q, %q, %q) = %q, nil; want error", tc.purpose, tc.raw, tc.publicURL, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("ValidateOAuthResource(%q, %q, %q) unexpected error: %v", tc.purpose, tc.raw, tc.publicURL, err)
			}
			if got != tc.want {
				t.Fatalf("ValidateOAuthResource(%q, %q, %q) = %q, want %q", tc.purpose, tc.raw, tc.publicURL, got, tc.want)
			}
		})
	}
}

func TestMatchRegisteredRedirectURI(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name           string
		registered     string
		requested      string
		clientLoopback bool
		isMCP          bool
		want           bool
	}{
		{name: "exact https match", registered: "https://claude.ai/api/mcp/auth_callback", requested: "https://claude.ai/api/mcp/auth_callback", isMCP: true, want: true},
		{name: "exact https with query params", registered: "https://client.example/cb?flow=1", requested: "https://client.example/cb?flow=1", isMCP: true, want: true},
		{name: "rejects fragment", registered: "https://client.example/cb", requested: "https://client.example/cb#frag", isMCP: true, want: false},
		{name: "desktop ipv4 loopback ephemeral port", registered: "http://127.0.0.1/oauth/callback", requested: "http://127.0.0.1:49152/oauth/callback", clientLoopback: true, want: true},
		{name: "desktop rejects localhost when registered ipv4", registered: "http://127.0.0.1/oauth/callback", requested: "http://localhost:49152/oauth/callback", clientLoopback: true, want: false},
		{name: "mcp ipv6 loopback ephemeral port", registered: "http://[::1]/cb", requested: "http://[::1]:55123/cb", isMCP: true, want: true},
		{name: "mcp localhost ephemeral port with query", registered: "http://localhost/cb?mode=cli", requested: "http://localhost:55123/cb?mode=cli", isMCP: true, want: true},
		{name: "mcp loopback replaces registered port", registered: "http://127.0.0.1:8080/cb", requested: "http://127.0.0.1:59123/cb", isMCP: true, want: true},
		{name: "mcp loopback rejects path mismatch", registered: "http://127.0.0.1/cb", requested: "http://127.0.0.1:55123/other", isMCP: true, want: false},
		{name: "mcp loopback rejects extra query", registered: "http://127.0.0.1/cb", requested: "http://127.0.0.1:55123/cb?x=1", isMCP: true, want: false},
		{name: "mcp rejects port zero", registered: "http://127.0.0.1/cb", requested: "http://127.0.0.1:0/cb", isMCP: true, want: false},
		{name: "rfc 8252 rejects *.localhost subdomain ephemeral port", registered: "http://app.localhost/cb", requested: "http://app.localhost:55123/cb", isMCP: true, want: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := matchRegisteredRedirectURI(tc.registered, tc.requested, tc.clientLoopback, tc.isMCP)
			if got != tc.want {
				t.Fatalf("matchRegisteredRedirectURI(%q, %q, loopback=%v, mcp=%v) = %v, want %v",
					tc.registered, tc.requested, tc.clientLoopback, tc.isMCP, got, tc.want)
			}
		})
	}
}

func TestIsLoopbackRedirectHostSeparateFromHTTPXLoopback(t *testing.T) {
	t.Parallel()

	// RFC 8252 allows exact localhost, IPv4 loopback, and IPv6 loopback.
	for _, host := range []string{"localhost", "LOCALHOST", "127.0.0.1", "::1"} {
		if !isLoopbackRedirectHost(host) {
			t.Fatalf("isLoopbackRedirectHost(%q) = false, want true", host)
		}
		if !httpx.IsLoopbackHost(host) {
			t.Fatalf("httpx.IsLoopbackHost(%q) = false, want true", host)
		}
	}

	// *.localhost is a loopback host for HTTP/HSTS/public-URL policy,
	// but MUST be rejected by RFC 8252 loopback redirect matching.
	for _, host := range []string{"app.localhost", "sub.domain.localhost"} {
		if isLoopbackRedirectHost(host) {
			t.Fatalf("isLoopbackRedirectHost(%q) = true, want false (RFC 8252 rejects *.localhost)", host)
		}
		if !httpx.IsLoopbackHost(host) {
			t.Fatalf("httpx.IsLoopbackHost(%q) = false, want true", host)
		}
	}
}

func TestClientAllowsRefreshGrant(t *testing.T) {
	t.Parallel()

	cases := []struct {
		raw  string
		want bool
	}{
		{"", true},
		{"[]", true},
		{`["authorization_code","refresh_token"]`, true},
		{`["authorization_code"]`, false},
		{"not-json", false},
	}
	for _, tc := range cases {
		if got := clientAllowsRefreshGrant(tc.raw); got != tc.want {
			t.Fatalf("clientAllowsRefreshGrant(%q) = %v, want %v", tc.raw, got, tc.want)
		}
	}
}

func TestMCPDCRRateLimiterBurstAndHourlyCap(t *testing.T) {
	t.Parallel()

	clk := clock.NewFake(time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC))
	limiter := NewMCPDCRRateLimiter(clk)

	// Immediate burst of 3 succeeds; 4th is rejected with a 6-minute Retry-After.
	for i := range 3 {
		ok, retry := limiter.Allow("198.51.100.10")
		if !ok || retry != 0 {
			t.Fatalf("burst request %d = (%v, %v), want (true, 0)", i+1, ok, retry)
		}
	}
	ok, retry := limiter.Allow("198.51.100.10")
	if ok || retry != 6*time.Minute {
		t.Fatalf("4th burst request = (%v, %v), want (false, 6m)", ok, retry)
	}

	// Independent IP is unaffected.
	if okOther, _ := limiter.Allow("198.51.100.11"); !okOther {
		t.Fatal("independent IP was unexpectedly rate-limited")
	}

	// Refill 1 token every 6 minutes for 7 more requests -> 10 total in the hour.
	for i := range 7 {
		clk.Advance(6 * time.Minute)
		if ok, retry := limiter.Allow("198.51.100.10"); !ok || retry != 0 {
			t.Fatalf("sustained request %d = (%v, %v), want (true, 0)", i+4, ok, retry)
		}
	}

	// 6 minutes later a token has refilled, but the 10/hour sliding window blocks the 11th.
	clk.Advance(6 * time.Minute) // now at +48m
	ok, retry = limiter.Allow("198.51.100.10")
	if ok || retry != 12*time.Minute {
		t.Fatalf("11th request within 1h = (%v, %v), want (false, 12m)", ok, retry)
	}

	// Once the initial burst ages past 1 hour (+60m), registrations resume.
	clk.Advance(12 * time.Minute)
	if ok, retry := limiter.Allow("198.51.100.10"); !ok || retry != 0 {
		t.Fatalf("post-window request = (%v, %v), want (true, 0)", ok, retry)
	}
}

func TestValidateDCRMetadataSyntax(t *testing.T) {
	t.Parallel()

	// Valid public client using default grants/response_types and SEP-3149 plural array.
	got, err := validateDCRMetadataSyntax(DCRRegistrationRequest{
		ClientName:                        "Local CLI Agent",
		ClientURI:                         "https://agent.example.com",
		LogoURI:                           "https://agent.example.com/logo.png",
		RedirectURIs:                      []string{"http://127.0.0.1/cb", "http://127.0.0.1/cb"},
		TokenEndpointAuthMethodsSupported: []string{"none"},
		Scope:                             "mcp",
	})
	if err != nil {
		t.Fatalf("valid DCR metadata failed: %v", err)
	}
	if len(got.redirectURIs) != 1 || len(got.grantTypes) != 2 {
		t.Fatalf("unexpected normalized DCR metadata: %+v", got)
	}

	cases := []struct {
		name    string
		req     DCRRegistrationRequest
		wantErr error
	}{
		{
			name:    "empty redirect_uris",
			req:     DCRRegistrationRequest{},
			wantErr: ErrDCRInvalidRedirectURI,
		},
		{
			name:    "confidential auth method rejected",
			req:     DCRRegistrationRequest{RedirectURIs: []string{"http://127.0.0.1/cb"}, TokenEndpointAuthMethod: "client_secret_basic"},
			wantErr: ErrDCRInvalidMetadata,
		},
		{
			name:    "sep-3149 without none rejected",
			req:     DCRRegistrationRequest{RedirectURIs: []string{"http://127.0.0.1/cb"}, TokenEndpointAuthMethodsSupported: []string{"client_secret_post"}},
			wantErr: ErrDCRInvalidMetadata,
		},
		{
			name:    "client_credentials grant rejected",
			req:     DCRRegistrationRequest{RedirectURIs: []string{"http://127.0.0.1/cb"}, GrantTypes: []string{"authorization_code", "client_credentials"}},
			wantErr: ErrDCRInvalidMetadata,
		},
		{
			name:    "non-mcp scope rejected",
			req:     DCRRegistrationRequest{RedirectURIs: []string{"http://127.0.0.1/cb"}, Scope: "workspace:read"},
			wantErr: ErrDCRInvalidMetadata,
		},
		{
			name:    "javascript logo_uri rejected",
			req:     DCRRegistrationRequest{RedirectURIs: []string{"http://127.0.0.1/cb"}, LogoURI: "javascript:alert(1)"},
			wantErr: ErrDCRInvalidMetadata,
		},
		{
			name:    "control character in client_name rejected",
			req:     DCRRegistrationRequest{RedirectURIs: []string{"http://127.0.0.1/cb"}, ClientName: "Bad\nName"},
			wantErr: ErrDCRInvalidMetadata,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := validateDCRMetadataSyntax(tc.req); !errors.Is(err, tc.wantErr) {
				t.Fatalf("validateDCRMetadataSyntax(%s) err = %v, want %v", tc.name, err, tc.wantErr)
			}
		})
	}
}

func TestNormalizeOAuthScopesForClient(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		clientID string
		purpose  string
		raw      string
		want     string
		wantErr  bool
	}{
		{name: "mobile omitted defaults to workspace:read", clientID: ClientIDMobile, purpose: "api", raw: "", want: ScopeRead},
		{name: "mobile allows read write offline_access", clientID: ClientIDMobile, purpose: "api", raw: "workspace:read workspace:write offline_access", want: "workspace:read workspace:write offline_access"},
		{name: "mobile deduplicates allowed scopes", clientID: ClientIDMobile, purpose: "api", raw: "workspace:read offline_access workspace:read", want: "workspace:read offline_access"},
		{name: "mobile rejects admin", clientID: ClientIDMobile, purpose: "api", raw: "workspace:read admin", wantErr: true},
		{name: "mobile rejects dav", clientID: ClientIDMobile, purpose: "api", raw: "workspace:read dav", wantErr: true},
		{name: "mobile rejects mcp", clientID: ClientIDMobile, purpose: "api", raw: "mcp", wantErr: true},
		{name: "mobile rejects unknown", clientID: ClientIDMobile, purpose: "api", raw: "profile", wantErr: true},
		{name: "mobile rejects empty token", clientID: ClientIDMobile, purpose: "api", raw: "workspace:read  workspace:write", wantErr: true},
		{name: "desktop still allows admin and dav", clientID: ClientIDDesktop, purpose: "api", raw: "workspace:read workspace:write dav admin offline_access", want: "workspace:read workspace:write dav admin offline_access"},
		{name: "desktop still rejects mcp", clientID: ClientIDDesktop, purpose: "api", raw: "mcp", wantErr: true},
		{name: "desktop rejects drive:read", clientID: ClientIDDesktop, purpose: "api", raw: ScopeDriveRead, wantErr: true},
		{name: "desktop rejects drive:write", clientID: ClientIDDesktop, purpose: "api", raw: ScopeDriveWrite, wantErr: true},
		{name: "mobile rejects drive:read", clientID: ClientIDMobile, purpose: "api", raw: ScopeDriveRead, wantErr: true},
		{name: "mobile rejects drive:write", clientID: ClientIDMobile, purpose: "api", raw: ScopeDriveWrite, wantErr: true},
		{name: "mcp client enforces mcp scope", clientID: "https://claude.ai/oauth/client-metadata.json", purpose: "mcp", raw: "mcp offline_access", want: ScopeMCP},
		{name: "mcp client rejects workspace:read", clientID: "https://claude.ai/oauth/client-metadata.json", purpose: "mcp", raw: "workspace:read", wantErr: true},
		{name: "mcp client rejects drive:read", clientID: "https://claude.ai/oauth/client-metadata.json", purpose: "mcp", raw: ScopeDriveRead, wantErr: true},
		{name: "drive omitted defaults to drive:read", clientID: ClientIDDrive, purpose: "api", raw: "", want: ScopeDriveRead},
		{name: "drive allows read write offline_access", clientID: ClientIDDrive, purpose: "api", raw: "drive:read drive:write offline_access", want: "drive:read drive:write offline_access"},
		{name: "drive deduplicates allowed scopes", clientID: ClientIDDrive, purpose: "api", raw: "drive:read offline_access drive:read", want: "drive:read offline_access"},
		{name: "drive rejects workspace:read", clientID: ClientIDDrive, purpose: "api", raw: ScopeRead, wantErr: true},
		{name: "drive rejects workspace:write", clientID: ClientIDDrive, purpose: "api", raw: ScopeWrite, wantErr: true},
		{name: "drive rejects admin", clientID: ClientIDDrive, purpose: "api", raw: "drive:read admin", wantErr: true},
		{name: "drive rejects dav", clientID: ClientIDDrive, purpose: "api", raw: "drive:read dav", wantErr: true},
		{name: "drive rejects mcp", clientID: ClientIDDrive, purpose: "api", raw: ScopeMCP, wantErr: true},
		{name: "drive rejects empty token", clientID: ClientIDDrive, purpose: "api", raw: "drive:read  drive:write", wantErr: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := NormalizeOAuthScopesForClient(tc.clientID, tc.purpose, tc.raw)
			if tc.wantErr {
				if !errors.Is(err, ErrOAuthScope) {
					t.Fatalf("NormalizeOAuthScopesForClient(%q, %q, %q) = (%q, %v), want ErrOAuthScope", tc.clientID, tc.purpose, tc.raw, got, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("NormalizeOAuthScopesForClient(%q, %q, %q) unexpected error: %v", tc.clientID, tc.purpose, tc.raw, err)
			}
			if got != tc.want {
				t.Fatalf("NormalizeOAuthScopesForClient(%q, %q, %q) = %q, want %q", tc.clientID, tc.purpose, tc.raw, got, tc.want)
			}
		})
	}
}

func TestSanitizeOAuthDeviceMetadata(t *testing.T) {
	t.Parallel()

	t.Run("device_name strips controls format chars collapses spaces and bounds UTF-8 bytes", func(t *testing.T) {
		t.Parallel()
		if got := SanitizeOAuthDeviceName("  Maya\u2019s \x00iPhone\r\n 16  "); got != "Maya\u2019s iPhone 16" {
			t.Fatalf("SanitizeOAuthDeviceName = %q", got)
		}
		if got := SanitizeOAuthDeviceName("iPhone\n16\tPro\u2028Max\u2029Mini"); got != "iPhone 16 Pro Max Mini" {
			t.Fatalf("SanitizeOAuthDeviceName whitespace separators = %q, want %q", got, "iPhone 16 Pro Max Mini")
		}
		if got := SanitizeOAuthDeviceName("iPhone\u202E16\u2066\u200B\uFEFF"); got != "iPhone16" {
			t.Fatalf("SanitizeOAuthDeviceName Cf stripping = %q, want %q", got, "iPhone16")
		}
		// Multi-byte UTF-8 truncation must not split a rune or exceed 128 bytes.
		long := "é"
		for len(long) < 200 {
			long += "é"
		}
		got := SanitizeOAuthDeviceName(long)
		if len(got) > 128 || len(got) < 126 {
			t.Fatalf("SanitizeOAuthDeviceName bounded length = %d, want 126..128", len(got))
		}
		if got := SanitizeOAuthDeviceName("\xff\xfeinvalid"); got != "" {
			t.Fatalf("SanitizeOAuthDeviceName invalid UTF-8 = %q, want empty", got)
		}
	})

	t.Run("device_platform normalizes lowercase and rejects invalid chars", func(t *testing.T) {
		t.Parallel()
		if got := SanitizeOAuthDevicePlatform("  iOS\r\n "); got != "ios" {
			t.Fatalf("SanitizeOAuthDevicePlatform(iOS) = %q, want ios", got)
		}
		if got := SanitizeOAuthDevicePlatform("Android_15-beta"); got != "android_15-beta" {
			t.Fatalf("SanitizeOAuthDevicePlatform(Android) = %q", got)
		}
		if got := SanitizeOAuthDevicePlatform("ios; DROP TABLE users"); got != "" {
			t.Fatalf("SanitizeOAuthDevicePlatform(injection) = %q, want empty", got)
		}
		long := "abcdefghijklmnopqrstuvwxyz0123456789extra"
		if got := SanitizeOAuthDevicePlatform(long); len(got) != 32 {
			t.Fatalf("SanitizeOAuthDevicePlatform bounded length = %d, want 32", len(got))
		}
	})

	t.Run("app_version strips controls and bounds length", func(t *testing.T) {
		t.Parallel()
		if got := SanitizeOAuthAppVersion(" 0.3.0-dev.1+42\n "); got != "0.3.0-dev.1+42" {
			t.Fatalf("SanitizeOAuthAppVersion = %q", got)
		}
		long := ""
		for len(long) < 100 {
			long += "1.2.3."
		}
		if got := SanitizeOAuthAppVersion(long); len(got) != 64 {
			t.Fatalf("SanitizeOAuthAppVersion bounded length = %d, want 64", len(got))
		}
	})
}

func TestValidOAuthAttemptID(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		raw  string
		want bool
	}{
		{name: "uuid", raw: "550e8400-e29b-41d4-a716-446655440000", want: true},
		{name: "prefixed ulid-style", raw: "att_01950000-0000-7000-8000-000000000001", want: true},
		{name: "colon and dot", raw: "retry:v1.abc_DEF-123", want: true},
		{name: "max 128 bytes", raw: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", want: true},
		{name: "empty rejected", raw: "", want: false},
		{name: "too long 129 bytes", raw: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdefx", want: false},
		{name: "whitespace rejected", raw: "attempt 1", want: false},
		{name: "newline rejected", raw: "attempt\n1", want: false},
		{name: "control char rejected", raw: "attempt\x001", want: false},
		{name: "non-ascii rejected", raw: "attempt-é", want: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := validOAuthAttemptID(tc.raw); got != tc.want {
				t.Fatalf("validOAuthAttemptID(%q) = %v, want %v", tc.raw, got, tc.want)
			}
		})
	}
}

func TestIsLongLivedDeviceClient(t *testing.T) {
	t.Parallel()

	if !IsLongLivedDeviceClient(ClientIDMobile) {
		t.Fatal("IsLongLivedDeviceClient(outpost-mobile) = false, want true")
	}
	if !IsLongLivedDeviceClient(ClientIDDrive) {
		t.Fatal("IsLongLivedDeviceClient(outpost-drive) = false, want true")
	}
	for _, other := range []string{"", ClientIDDesktop, "https://claude.ai/oauth/client-metadata.json"} {
		if IsLongLivedDeviceClient(other) {
			t.Fatalf("IsLongLivedDeviceClient(%q) = true, want false", other)
		}
	}
}

func TestRetryGraceForClient(t *testing.T) {
	t.Parallel()

	if got := retryGraceForClient(ClientIDMobile); got != 72*time.Hour {
		t.Fatalf("retryGraceForClient(mobile) = %v, want 72h", got)
	}
	if got := retryGraceForClient(ClientIDDrive); got != 72*time.Hour {
		t.Fatalf("retryGraceForClient(drive) = %v, want 72h", got)
	}
	if got := retryGraceForClient(ClientIDDesktop); got != 20*time.Second {
		t.Fatalf("retryGraceForClient(desktop) = %v, want 20s", got)
	}
	if got := retryGraceForClient("https://claude.ai/oauth/client-metadata.json"); got != 20*time.Second {
		t.Fatalf("retryGraceForClient(mcp) = %v, want 20s", got)
	}
}

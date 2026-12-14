package auth

import "testing"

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

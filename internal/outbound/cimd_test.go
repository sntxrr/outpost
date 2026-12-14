package outbound

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func newCIMDTestNetwork(t *testing.T, srv *httptest.Server, answers map[string][]string) (Network, *atomic.Int32) {
	t.Helper()
	roots := x509.NewCertPool()
	if srv != nil {
		roots.AddCert(srv.Certificate())
	}
	var dials atomic.Int32
	netCfg := Network{
		RootCAs: roots,
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			ips, ok := answers[host]
			if !ok {
				return nil, errors.New("unknown host")
			}
			out := make([]netip.Addr, 0, len(ips))
			for _, raw := range ips {
				out = append(out, netip.MustParseAddr(raw))
			}
			return out, nil
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			dials.Add(1)
			if srv == nil {
				return nil, errors.New("unexpected dial")
			}
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		},
	}
	return netCfg, &dials
}

func mustCIMDJSON(t *testing.T, fields map[string]any) []byte {
	t.Helper()
	b, err := json.Marshal(fields)
	if err != nil {
		t.Fatalf("marshal CIMD JSON: %v", err)
	}
	return b
}

func TestValidateCIMDURL(t *testing.T) {
	t.Parallel()

	valid := map[string]string{
		"https://claude.ai/oauth/client-metadata.json":                                "https://claude.ai/oauth/client-metadata.json",
		"https://Claude.AI:443/oauth/client-metadata.json":                            "https://claude.ai/oauth/client-metadata.json",
		"https://chatgpt.com/.well-known/oauth-client.json":                           "https://chatgpt.com/.well-known/oauth-client.json",
		"https://example.com:8443/clients/mcp.json?v=1":                               "https://example.com:8443/clients/mcp.json?v=1",
		"https://nousresearch.github.io/hermes-agent/docs/oauth/client-metadata.json": "https://nousresearch.github.io/hermes-agent/docs/oauth/client-metadata.json",
	}
	for raw, want := range valid {
		got, err := ValidateCIMDURL(raw)
		if err != nil {
			t.Errorf("ValidateCIMDURL(%q) unexpected error: %v", raw, err)
			continue
		}
		if got.String() != want {
			t.Errorf("ValidateCIMDURL(%q) = %q, want %q", raw, got.String(), want)
		}
	}

	invalid := []string{
		"",
		"   ",
		" https://claude.ai/meta.json",
		"https://claude.ai/meta.json ",
		"https://claude.ai/meta json",
		"https://claude.ai/meta\n.json",
		// Non-HTTPS schemes
		"http://claude.ai/oauth/client-metadata.json",
		"ftp://claude.ai/oauth/client-metadata.json",
		"javascript://claude.ai/oauth/client-metadata.json",
		"claude.ai/oauth/client-metadata.json",
		"/oauth/client-metadata.json",
		// IP literals (both private and public IPv4/IPv6, plus octal/short/hex forms)
		"https://127.0.0.1/oauth/meta.json",
		"https://10.0.0.1/oauth/meta.json",
		"https://169.254.169.254/latest/meta-data",
		"https://93.184.216.34/oauth/meta.json",
		"https://[::1]/oauth/meta.json",
		"https://[2606:4700::1111]/oauth/meta.json",
		"https://[::ffff:93.184.216.34]/oauth/meta.json",
		"https://[fe80::1%25eth0]/oauth/meta.json",
		"https://0177.0.0.1/oauth/meta.json",
		"https://127.1/oauth/meta.json",
		"https://192.168.0x1/oauth/meta.json",
		// Single-label and reserved internal/metadata hostnames
		"https://localhost/oauth/meta.json",
		"https://app.localhost/oauth/meta.json",
		"https://app.localdomain/oauth/meta.json",
		"https://metadata.google.internal/computeMetadata/v1/",
		"https://instance-data.ec2.internal/latest/meta-data",
		"https://ollama/oauth/meta.json",
		"https://claude.ai./oauth/meta.json",
		// Root-path URLs and traversal/dot segments
		"https://claude.ai",
		"https://claude.ai/",
		"https://claude.ai///",
		"https://claude.ai/?client=1",
		"https://claude.ai/.",
		"https://claude.ai/..",
		"https://claude.ai/oauth/./meta.json",
		"https://claude.ai/oauth/../meta.json",
		"https://claude.ai/oauth/%2e/meta.json",
		"https://claude.ai/oauth/%2e%2e/meta.json",
		"https://claude.ai/oauth/a%2fb/meta.json",
		"https://claude.ai/oauth/a%5cb/meta.json",
		// Userinfo, fragment, bad ports
		"https://user:pass@claude.ai/oauth/meta.json",
		"https://claude.ai/oauth/meta.json#frag",
		"https://claude.ai/oauth/meta.json#",
		"https://claude.ai:0/oauth/meta.json",
		"https://claude.ai:70000/oauth/meta.json",
		"https://claude.ai:/oauth/meta.json",
	}
	for _, raw := range invalid {
		if got, err := ValidateCIMDURL(raw); !errors.Is(err, ErrCIMDURL) {
			t.Errorf("ValidateCIMDURL(%q) = (%v, %v), want ErrCIMDURL", raw, got, err)
		}
	}
}

func TestCIMDFetcherBlocksPrivateIPSSRFRegardlessOfPolicy(t *testing.T) {
	t.Parallel()

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(mustCIMDJSON(t, map[string]any{
			"client_id":                  "https://" + r.Host + r.URL.RequestURI(),
			"client_name":                "Public Client",
			"redirect_uris":              []string{"https://public.example.com/cb"},
			"token_endpoint_auth_method": "none",
		}))
	}))
	t.Cleanup(srv.Close)

	answers := map[string][]string{
		"public.example.com.":   {"93.184.216.34"},
		"lan.example.com.":      {"192.168.1.50"},
		"rfc1918.example.com.":  {"10.0.0.12"},
		"cgnat.example.com.":    {"100.64.0.10"},
		"loopback.example.com.": {"127.0.0.1"},
		"v6loop.example.com.":   {"::1"},
		"linklocal.example.com.": {
			"169.254.169.254",
		},
		"alibaba.example.com.": {"100.100.100.200"},
		"ec2v6.example.com.":   {"fd00:ec2::254"},
		"mapped.example.com.":  {"::ffff:10.0.0.5"},
		"mixed.example.com.":   {"93.184.216.34", "192.168.1.50"},
	}

	netCfg, dials := newCIMDTestNetwork(t, srv, answers)
	// Populate PrivateOrigins and PrivateHosts on Policy to prove CIMDFetcher
	// ALWAYS enforces allowPrivate: false regardless of Instance outbound policy.
	policy := Policy{
		PrivateOrigins: []string{
			"https://lan.example.com",
			"https://rfc1918.example.com",
			"https://cgnat.example.com",
			"https://mixed.example.com",
		},
		PrivateHosts: []string{
			"lan.example.com:443",
			"rfc1918.example.com:443",
		},
		Network: netCfg,
	}
	fetcher := policy.CIMDFetcher(CIMDFetcherOptions{})

	blockedURLs := []string{
		"https://lan.example.com/oauth/client.json",
		"https://rfc1918.example.com/oauth/client.json",
		"https://cgnat.example.com/oauth/client.json",
		"https://loopback.example.com/oauth/client.json",
		"https://v6loop.example.com/oauth/client.json",
		"https://linklocal.example.com/oauth/client.json",
		"https://alibaba.example.com/oauth/client.json",
		"https://ec2v6.example.com/oauth/client.json",
		"https://mapped.example.com/oauth/client.json",
		"https://mixed.example.com/oauth/client.json",
	}
	for _, raw := range blockedURLs {
		_, err := fetcher.Fetch(t.Context(), raw)
		if !errors.Is(err, ErrDestination) {
			t.Errorf("Fetch(%q) err = %v, want ErrDestination", raw, err)
		}
	}
	if got := dials.Load(); got != 0 {
		t.Fatalf("blocked SSRF targets triggered %d dials, want 0", got)
	}

	// Verify dialerControl with allowPrivate: false rejects private/loopback/metadata
	// and permits public unicast IPs at the raw socket level.
	control := dialerControl(func(ip netip.Addr) bool {
		return allowedIP(ip, false)
	})
	for _, addr := range []string{
		"127.0.0.1:443",
		"[::1]:443",
		"10.0.0.1:443",
		"192.168.1.50:443",
		"100.64.0.10:443",
		"169.254.169.254:443",
		"100.100.100.200:443",
		"[fd00:ec2::254]:443",
	} {
		if err := control("tcp", addr, nil); !errors.Is(err, ErrDestination) {
			t.Errorf("dialerControl(%q) = %v, want ErrDestination", addr, err)
		}
	}
	if err := control("tcp", "93.184.216.34:443", nil); err != nil {
		t.Errorf("dialerControl(public IP) unexpected err = %v", err)
	}

	// Public target succeeds.
	meta, err := fetcher.Fetch(t.Context(), "https://public.example.com/oauth/client.json")
	if err != nil {
		t.Fatalf("Fetch(public) failed: %v", err)
	}
	if meta.ClientID != "https://public.example.com/oauth/client.json" || meta.Origin != "https://public.example.com" {
		t.Fatalf("unexpected public metadata: %+v", meta)
	}
}

func TestCIMDFetcherRefusesAllRedirects(t *testing.T) {
	t.Parallel()

	var targetHits atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/r301":
			http.Redirect(w, r, "https://client.example.com/target.json", http.StatusMovedPermanently)
		case "/r302":
			http.Redirect(w, r, "https://client.example.com/target.json", http.StatusFound)
		case "/r303":
			http.Redirect(w, r, "https://client.example.com/target.json", http.StatusSeeOther)
		case "/r307":
			http.Redirect(w, r, "https://client.example.com/target.json", http.StatusTemporaryRedirect)
		case "/r308":
			http.Redirect(w, r, "https://client.example.com/target.json", http.StatusPermanentRedirect)
		case "/r302-no-location":
			w.WriteHeader(http.StatusFound)
		case "/target.json":
			targetHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(mustCIMDJSON(t, map[string]any{
				"client_id":                  "https://client.example.com/target.json",
				"redirect_uris":              []string{"https://client.example.com/cb"},
				"token_endpoint_auth_method": "none",
			}))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	netCfg, _ := newCIMDTestNetwork(t, srv, map[string][]string{
		"client.example.com.": {"93.184.216.34"},
	})
	fetcher := NewCIMDFetcher(CIMDFetcherOptions{Network: netCfg})

	for _, path := range []string{"/r301", "/r302", "/r303", "/r307", "/r308", "/r302-no-location"} {
		_, err := fetcher.Fetch(t.Context(), "https://client.example.com"+path)
		if !errors.Is(err, ErrCIMDRedirect) {
			t.Errorf("Fetch(%s) err = %v, want ErrCIMDRedirect", path, err)
		}
	}
	if got := targetHits.Load(); got != 0 {
		t.Fatalf("redirect target was hit %d times, want 0", got)
	}
}

func TestCIMDFetcherEnforces16KiBCap(t *testing.T) {
	t.Parallel()

	exactURL := "https://client.example.com/exact-16k.json"
	overURL := "https://client.example.com/over-16k.json"
	chunkedOverURL := "https://client.example.com/chunked-over-16k.json"

	buildSizedDoc := func(clientID string, targetLen int) []byte {
		base := fmt.Sprintf(`{"client_id":%q,"redirect_uris":["https://client.example.com/cb"],"token_endpoint_auth_method":"none","client_name":"`, clientID)
		suffix := `"}`
		padLen := targetLen - len(base) - len(suffix)
		if padLen < 0 {
			t.Fatalf("targetLen %d too small", targetLen)
		}
		return []byte(base + strings.Repeat("a", padLen) + suffix)
	}

	exactBody := buildSizedDoc(exactURL, MaxCIMDBodyBytes)
	if len(exactBody) != MaxCIMDBodyBytes {
		t.Fatalf("exactBody len = %d, want %d", len(exactBody), MaxCIMDBodyBytes)
	}
	overBody := buildSizedDoc(overURL, MaxCIMDBodyBytes+1)
	chunkedOverBody := buildSizedDoc(chunkedOverURL, MaxCIMDBodyBytes+1)

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/exact-16k.json":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(exactBody)
		case "/over-16k.json":
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(overBody)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(overBody)
		case "/chunked-over-16k.json":
			// Flush headers first so Go uses chunked transfer encoding with no Content-Length.
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			_, _ = w.Write(chunkedOverBody)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	netCfg, _ := newCIMDTestNetwork(t, srv, map[string][]string{
		"client.example.com.": {"93.184.216.34"},
	})
	fetcher := NewCIMDFetcher(CIMDFetcherOptions{Network: netCfg})

	meta, err := fetcher.Fetch(t.Context(), exactURL)
	if err != nil {
		t.Fatalf("Fetch(exact 16 KiB) failed: %v", err)
	}
	if meta.ClientID != exactURL {
		t.Fatalf("ClientID = %q, want %q", meta.ClientID, exactURL)
	}

	if _, err := fetcher.Fetch(t.Context(), overURL); !errors.Is(err, ErrCIMDResponseTooLarge) {
		t.Errorf("Fetch(over 16 KiB with Content-Length) err = %v, want ErrCIMDResponseTooLarge", err)
	}
	if _, err := fetcher.Fetch(t.Context(), chunkedOverURL); !errors.Is(err, ErrCIMDResponseTooLarge) {
		t.Errorf("Fetch(over 16 KiB chunked) err = %v, want ErrCIMDResponseTooLarge", err)
	}
}

func TestCIMDFetcherTimeoutAndCancellation(t *testing.T) {
	t.Parallel()

	// Verify default 4-second timeout and upper bound clamping.
	defaultFetcher := NewCIMDFetcher(CIMDFetcherOptions{})
	if got := defaultFetcher.Timeout(); got != 4*time.Second {
		t.Fatalf("default Timeout() = %v, want 4s", got)
	}
	clampedFetcher := NewCIMDFetcher(CIMDFetcherOptions{Timeout: 30 * time.Second})
	if got := clampedFetcher.Timeout(); got != 4*time.Second {
		t.Fatalf("clamped Timeout() = %v, want 4s", got)
	}

	cancelStarted := make(chan struct{})
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/hang-headers.json":
			<-r.Context().Done()
		case "/hang-body.json":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"client_id":`))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
		case "/cancel-me.json":
			close(cancelStarted)
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	netCfg, _ := newCIMDTestNetwork(t, srv, map[string][]string{
		"client.example.com.": {"93.184.216.34"},
	})

	// Use a short timeout against handlers that block solely on r.Context().Done()
	// so the test is deterministic with zero wall-clock races.
	fastTimeoutFetcher := NewCIMDFetcher(CIMDFetcherOptions{
		Network: netCfg,
		Timeout: 50 * time.Millisecond,
	})
	if _, err := fastTimeoutFetcher.Fetch(t.Context(), "https://client.example.com/hang-headers.json"); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("hang-headers err = %v, want context.DeadlineExceeded", err)
	}
	if _, err := fastTimeoutFetcher.Fetch(t.Context(), "https://client.example.com/hang-body.json"); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("hang-body err = %v, want context.DeadlineExceeded", err)
	}

	// Caller cancellation aborts promptly with context.Canceled.
	cancelFetcher := NewCIMDFetcher(CIMDFetcherOptions{Network: netCfg})
	cancelCtx, cancel := context.WithCancel(t.Context())
	errCh := make(chan error, 1)
	go func() {
		_, err := cancelFetcher.Fetch(cancelCtx, "https://client.example.com/cancel-me.json")
		errCh <- err
	}()
	<-cancelStarted
	cancel()
	if err := <-errCh; !errors.Is(err, context.Canceled) {
		t.Errorf("canceled fetch err = %v, want context.Canceled", err)
	}
}

func TestParseCIMDMetadataSEP3149AndClientIDMatch(t *testing.T) {
	t.Parallel()

	const clientID = "https://chatgpt.com/connector_platform_oauth_redirect/client-metadata.json"

	t.Run("singular public none", func(t *testing.T) {
		t.Parallel()
		body := mustCIMDJSON(t, map[string]any{
			"client_id":                  clientID,
			"client_name":                "ChatGPT",
			"redirect_uris":              []string{"https://chatgpt.com/connector_platform_oauth_redirect"},
			"grant_types":                []string{"authorization_code", "refresh_token"},
			"response_types":             []string{"code"},
			"token_endpoint_auth_method": "none",
		})
		meta, err := ParseCIMDMetadata(clientID, body)
		if err != nil {
			t.Fatalf("ParseCIMDMetadata failed: %v", err)
		}
		if meta.ClientName != "ChatGPT" || meta.Origin != "https://chatgpt.com" {
			t.Fatalf("unexpected metadata: %+v", meta)
		}
	})

	t.Run("SEP-3149 plural only with none", func(t *testing.T) {
		t.Parallel()
		body := mustCIMDJSON(t, map[string]any{
			"client_id":                             clientID,
			"client_name":                           "ChatGPT",
			"redirect_uris":                         []string{"https://chatgpt.com/connector_platform_oauth_redirect"},
			"token_endpoint_auth_methods_supported": []string{"private_key_jwt", "none"},
		})
		meta, err := ParseCIMDMetadata(clientID, body)
		if err != nil {
			t.Fatalf("ParseCIMDMetadata SEP-3149 failed: %v", err)
		}
		if len(meta.TokenEndpointAuthMethodsSupported) != 2 {
			t.Fatalf("unexpected auth methods: %+v", meta.TokenEndpointAuthMethodsSupported)
		}
	})

	t.Run("SEP-3149 plural overrides singular private_key_jwt", func(t *testing.T) {
		t.Parallel()
		body := mustCIMDJSON(t, map[string]any{
			"client_id":                             clientID,
			"redirect_uris":                         []string{"https://chatgpt.com/connector_platform_oauth_redirect"},
			"token_endpoint_auth_method":            "private_key_jwt",
			"token_endpoint_auth_methods_supported": []string{"private_key_jwt", "none"},
		})
		if _, err := ParseCIMDMetadata(clientID, body); err != nil {
			t.Fatalf("ParseCIMDMetadata SEP-3149 negotiation failed: %v", err)
		}
	})

	t.Run("rejects incompatible or missing auth methods", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name   string
			fields map[string]any
		}{
			{
				name: "missing auth method",
				fields: map[string]any{
					"client_id":     clientID,
					"redirect_uris": []string{"https://chatgpt.com/cb"},
				},
			},
			{
				name: "singular client_secret_basic",
				fields: map[string]any{
					"client_id":                  clientID,
					"redirect_uris":              []string{"https://chatgpt.com/cb"},
					"token_endpoint_auth_method": "client_secret_basic",
				},
			},
			{
				name: "singular client_secret_post even with plural none",
				fields: map[string]any{
					"client_id":                             clientID,
					"redirect_uris":                         []string{"https://chatgpt.com/cb"},
					"token_endpoint_auth_method":            "client_secret_post",
					"token_endpoint_auth_methods_supported": []string{"none"},
				},
			},
			{
				name: "singular private_key_jwt without plural",
				fields: map[string]any{
					"client_id":                  clientID,
					"redirect_uris":              []string{"https://chatgpt.com/cb"},
					"token_endpoint_auth_method": "private_key_jwt",
				},
			},
			{
				name: "SEP-3149 plural without none",
				fields: map[string]any{
					"client_id":                             clientID,
					"redirect_uris":                         []string{"https://chatgpt.com/cb"},
					"token_endpoint_auth_methods_supported": []string{"private_key_jwt"},
				},
			},
			{
				name: "SEP-3149 empty plural array",
				fields: map[string]any{
					"client_id":                             clientID,
					"redirect_uris":                         []string{"https://chatgpt.com/cb"},
					"token_endpoint_auth_methods_supported": []string{},
				},
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				_, err := ParseCIMDMetadata(clientID, mustCIMDJSON(t, tc.fields))
				if !errors.Is(err, ErrCIMDMetadata) {
					t.Errorf("ParseCIMDMetadata(%s) err = %v, want ErrCIMDMetadata", tc.name, err)
				}
			})
		}
	})

	t.Run("requires byte-for-byte client_id match", func(t *testing.T) {
		t.Parallel()
		mismatches := []string{
			"",
			"https://ChatGPT.com/connector_platform_oauth_redirect/client-metadata.json",
			"https://chatgpt.com:443/connector_platform_oauth_redirect/client-metadata.json",
			"https://chatgpt.com/connector_platform_oauth_redirect/client-metadata.json ",
			"https://chatgpt.com/other.json",
		}
		for _, docClientID := range mismatches {
			body := mustCIMDJSON(t, map[string]any{
				"client_id":                  docClientID,
				"redirect_uris":              []string{"https://chatgpt.com/cb"},
				"token_endpoint_auth_method": "none",
			})
			if _, err := ParseCIMDMetadata(clientID, body); !errors.Is(err, ErrCIMDClientIDMismatch) {
				t.Errorf("doc.client_id=%q err = %v, want ErrCIMDClientIDMismatch", docClientID, err)
			}
		}
	})

	t.Run("rejects trailing JSON, empty redirects, and wrong grant/response types", func(t *testing.T) {
		t.Parallel()
		validBody := mustCIMDJSON(t, map[string]any{
			"client_id":                  clientID,
			"redirect_uris":              []string{"https://chatgpt.com/cb"},
			"token_endpoint_auth_method": "none",
		})
		if _, err := ParseCIMDMetadata(clientID, append(validBody, []byte(` {"extra":1}`)...)); !errors.Is(err, ErrCIMDMetadata) {
			t.Errorf("trailing JSON err = %v, want ErrCIMDMetadata", err)
		}

		noRedirects := mustCIMDJSON(t, map[string]any{
			"client_id":                  clientID,
			"redirect_uris":              []string{},
			"token_endpoint_auth_method": "none",
		})
		if _, err := ParseCIMDMetadata(clientID, noRedirects); !errors.Is(err, ErrCIMDMetadata) {
			t.Errorf("empty redirect_uris err = %v, want ErrCIMDMetadata", err)
		}

		badGrant := mustCIMDJSON(t, map[string]any{
			"client_id":                  clientID,
			"redirect_uris":              []string{"https://chatgpt.com/cb"},
			"grant_types":                []string{"client_credentials"},
			"token_endpoint_auth_method": "none",
		})
		if _, err := ParseCIMDMetadata(clientID, badGrant); !errors.Is(err, ErrCIMDMetadata) {
			t.Errorf("non-authcode grant_types err = %v, want ErrCIMDMetadata", err)
		}

		for _, badRedirect := range []string{
			"javascript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"foo:bar",
			"https:///missing-host",
			"https://user:pass@chatgpt.com/cb",
			"https://chatgpt.com/cb#frag",
		} {
			body := mustCIMDJSON(t, map[string]any{
				"client_id":                  clientID,
				"redirect_uris":              []string{badRedirect},
				"token_endpoint_auth_method": "none",
			})
			if _, err := ParseCIMDMetadata(clientID, body); !errors.Is(err, ErrCIMDMetadata) {
				t.Errorf("redirect_uri %q err = %v, want ErrCIMDMetadata", badRedirect, err)
			}
		}
	})
}

func TestCIMDFetcherContentTypeValidation(t *testing.T) {
	t.Parallel()

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json-charset.json":
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
		case "/plus-json.json":
			w.Header().Set("Content-Type", "application/oauth-client-metadata+json")
		case "/html.json":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
		case "/missing-ct.json":
			// Prevent net/http from sniffing a Content-Type header.
			w.Header()["Content-Type"] = nil
		default:
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(mustCIMDJSON(t, map[string]any{
			"client_id":                  "https://client.example.com" + r.URL.Path,
			"redirect_uris":              []string{"https://client.example.com/cb"},
			"token_endpoint_auth_method": "none",
		}))
	}))
	t.Cleanup(srv.Close)

	netCfg, _ := newCIMDTestNetwork(t, srv, map[string][]string{
		"client.example.com.": {"93.184.216.34"},
	})
	fetcher := NewCIMDFetcher(CIMDFetcherOptions{Network: netCfg})

	for _, path := range []string{"/json-charset.json", "/plus-json.json"} {
		if _, err := fetcher.Fetch(t.Context(), "https://client.example.com"+path); err != nil {
			t.Errorf("Fetch(%s) unexpected err = %v", path, err)
		}
	}
	for _, path := range []string{"/html.json", "/missing-ct.json"} {
		if _, err := fetcher.Fetch(t.Context(), "https://client.example.com"+path); !errors.Is(err, ErrCIMDMetadata) {
			t.Errorf("Fetch(%s) err = %v, want ErrCIMDMetadata", path, err)
		}
	}
}

func TestCIMDFetcherBoundedConcurrency(t *testing.T) {
	t.Parallel()

	const maxConcurrent = 2

	var (
		inFlight atomic.Int32
		peak     atomic.Int32
		hits     atomic.Int32
	)
	entered := make(chan struct{}, 4)
	releaseOne := make(chan struct{})

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		cur := inFlight.Add(1)
		for {
			prev := peak.Load()
			if cur <= prev || peak.CompareAndSwap(prev, cur) {
				break
			}
		}
		entered <- struct{}{}
		select {
		case <-releaseOne:
		case <-r.Context().Done():
			inFlight.Add(-1)
			return
		}
		inFlight.Add(-1)

		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(mustCIMDJSON(t, map[string]any{
			"client_id":                  "https://client.example.com" + r.URL.Path,
			"redirect_uris":              []string{"https://client.example.com/cb"},
			"token_endpoint_auth_method": "none",
		}))
	}))
	t.Cleanup(srv.Close)

	netCfg, _ := newCIMDTestNetwork(t, srv, map[string][]string{
		"client.example.com.": {"93.184.216.34"},
	})
	fetcher := NewCIMDFetcher(CIMDFetcherOptions{
		Network:       netCfg,
		MaxConcurrent: maxConcurrent,
	})

	done := make(chan error, 3)
	startFetch := func(path string) {
		go func() {
			_, err := fetcher.Fetch(t.Context(), "https://client.example.com"+path)
			done <- err
		}()
	}

	// Fill both concurrency slots and confirm both requests entered the handler.
	startFetch("/c0.json")
	startFetch("/c1.json")
	<-entered
	<-entered

	if len(fetcher.sem) != cap(fetcher.sem) {
		t.Fatalf("semaphore len = %d, want full (%d)", len(fetcher.sem), cap(fetcher.sem))
	}

	// While both slots are held, a third live fetch must block on the semaphore
	// until its deadline expires and must NOT reach the server.
	blockedCtx, cancelBlocked := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancelBlocked()
	if _, err := fetcher.Fetch(blockedCtx, "https://client.example.com/blocked.json"); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("third fetch while slots full err = %v, want context.DeadlineExceeded", err)
	}
	if got := hits.Load(); got != maxConcurrent {
		t.Fatalf("server hits while slots full = %d, want %d (third request must not enter server)", got, maxConcurrent)
	}

	// Releasing one slot allows a new fetch to enter immediately without exceeding maxConcurrent.
	releaseOne <- struct{}{}
	if err := <-done; err != nil {
		t.Fatalf("first released fetch failed: %v", err)
	}
	startFetch("/c2.json")
	<-entered

	// Release the remaining two in-flight fetches.
	releaseOne <- struct{}{}
	releaseOne <- struct{}{}
	for i := 0; i < 2; i++ {
		if err := <-done; err != nil {
			t.Fatalf("remaining fetch failed: %v", err)
		}
	}

	if got := peak.Load(); got != maxConcurrent {
		t.Fatalf("peak concurrent fetches = %d, want %d", got, maxConcurrent)
	}
	if got := hits.Load(); got != 3 {
		t.Fatalf("total server hits = %d, want 3", got)
	}
}

func TestCIMDFetcherCacheBoundsAndRevalidation(t *testing.T) {
	t.Parallel()

	var (
		mu       sync.Mutex
		now      = time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
		hits     = map[string]int{}
		etagHits atomic.Int32
	)
	nowFn := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits[r.URL.Path]++
		mu.Unlock()

		switch r.URL.Path {
		case "/nostore.json":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
		case "/aged.json":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "max-age=60")
			w.Header().Set("Age", "50")
		case "/etag.json":
			if r.Header.Get("If-None-Match") == `"v1"` {
				etagHits.Add(1)
				w.Header().Set("Cache-Control", "max-age=60")
				w.Header().Set("ETag", `"v1"`)
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "max-age=30")
			w.Header().Set("ETag", `"v1"`)
		default:
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "max-age=300")
		}
		_, _ = w.Write(mustCIMDJSON(t, map[string]any{
			"client_id":                  "https://client.example.com" + r.URL.Path,
			"client_name":                "Client " + r.URL.Path,
			"redirect_uris":              []string{"https://client.example.com/cb"},
			"token_endpoint_auth_method": "none",
		}))
	}))
	t.Cleanup(srv.Close)

	netCfg, _ := newCIMDTestNetwork(t, srv, map[string][]string{
		"client.example.com.": {"93.184.216.34"},
	})

	// 1. Entry count LRU cap (CacheMaxEntries: 2).
	fetcher := NewCIMDFetcher(CIMDFetcherOptions{
		Network:         netCfg,
		CacheMaxEntries: 2,
		Now:             nowFn,
	})

	mA, err := fetcher.Fetch(t.Context(), "https://client.example.com/a.json")
	if err != nil {
		t.Fatal(err)
	}
	// Mutating the returned slice must not corrupt the cached copy.
	mA.RedirectURIs[0] = "https://mutated.example/cb"

	if _, err := fetcher.Fetch(t.Context(), "https://client.example.com/b.json"); err != nil {
		t.Fatal(err)
	}
	// Cache hit on /a.json promotes it to MRU and verifies clone isolation.
	mA2, err := fetcher.Fetch(t.Context(), "https://client.example.com/a.json")
	if err != nil {
		t.Fatal(err)
	}
	if mA2.RedirectURIs[0] != "https://client.example.com/cb" {
		t.Fatalf("cache was mutated through returned struct: %v", mA2.RedirectURIs)
	}
	// Fetching /c.json evicts LRU (/b.json), keeping cache length <= 2.
	if _, err := fetcher.Fetch(t.Context(), "https://client.example.com/c.json"); err != nil {
		t.Fatal(err)
	}
	if entries, _ := fetcher.cacheStats(); entries != 2 {
		t.Fatalf("cache entries = %d, want 2", entries)
	}
	// /a.json should still be cached; /b.json should miss and hit origin again.
	if _, err := fetcher.Fetch(t.Context(), "https://client.example.com/a.json"); err != nil {
		t.Fatal(err)
	}
	if _, err := fetcher.Fetch(t.Context(), "https://client.example.com/b.json"); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	aHits, bHits := hits["/a.json"], hits["/b.json"]
	mu.Unlock()
	if aHits != 1 || bHits != 2 {
		t.Fatalf("hits /a.json=%d (want 1), /b.json=%d (want 2)", aHits, bHits)
	}

	// 2. Cache-Control: no-store is never cached.
	if _, err := fetcher.Fetch(t.Context(), "https://client.example.com/nostore.json"); err != nil {
		t.Fatal(err)
	}
	if _, err := fetcher.Fetch(t.Context(), "https://client.example.com/nostore.json"); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	noStoreHits := hits["/nostore.json"]
	mu.Unlock()
	if noStoreHits != 2 {
		t.Fatalf("no-store hits = %d, want 2", noStoreHits)
	}

	// 3. TTL expiry + ETag conditional 304 Not Modified revalidation.
	etagMeta1, err := fetcher.Fetch(t.Context(), "https://client.example.com/etag.json")
	if err != nil {
		t.Fatal(err)
	}
	advance(31 * time.Second)
	etagMeta2, err := fetcher.Fetch(t.Context(), "https://client.example.com/etag.json")
	if err != nil {
		t.Fatal(err)
	}
	if etagHits.Load() != 1 || etagMeta2.ClientName != etagMeta1.ClientName {
		t.Fatalf("expected 304 revalidation (etagHits=%d, name=%q)", etagHits.Load(), etagMeta2.ClientName)
	}
	// Revalidated entry should now be fresh for 60s.
	advance(30 * time.Second)
	if _, err := fetcher.Fetch(t.Context(), "https://client.example.com/etag.json"); err != nil {
		t.Fatal(err)
	}
	if etagHits.Load() != 1 {
		t.Fatalf("expected fresh cache hit after 304, got etagHits=%d", etagHits.Load())
	}

	// 4. Age header reduces remaining max-age lifetime (max-age=60, Age=50 -> 10s).
	if _, err := fetcher.Fetch(t.Context(), "https://client.example.com/aged.json"); err != nil {
		t.Fatal(err)
	}
	advance(5 * time.Second)
	if _, err := fetcher.Fetch(t.Context(), "https://client.example.com/aged.json"); err != nil {
		t.Fatal(err)
	}
	advance(6 * time.Second)
	if _, err := fetcher.Fetch(t.Context(), "https://client.example.com/aged.json"); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	agedHits := hits["/aged.json"]
	mu.Unlock()
	if agedHits != 2 {
		t.Fatalf("aged entry hits = %d, want 2 (fresh at +5s, expired at +11s)", agedHits)
	}

	// 5. Byte-budget cap (CacheMaxBytes) evicts older entries to stay bounded.
	byteBounded := NewCIMDFetcher(CIMDFetcherOptions{
		Network:         netCfg,
		CacheMaxEntries: 10,
		CacheMaxBytes:   220, // Fits 1 document (~140 bytes), not 2 (~280 bytes).
		Now:             nowFn,
	})
	if _, err := byteBounded.Fetch(t.Context(), "https://client.example.com/b1.json"); err != nil {
		t.Fatal(err)
	}
	if _, err := byteBounded.Fetch(t.Context(), "https://client.example.com/b2.json"); err != nil {
		t.Fatal(err)
	}
	entries, totalBytes := byteBounded.cacheStats()
	if entries != 1 || totalBytes > 220 {
		t.Fatalf("byte-bounded cache stats = (%d entries, %d bytes), want 1 entry <= 220 bytes", entries, totalBytes)
	}
}

func TestAllowlistMatchingDistinctCIMDvsRedirectHosts(t *testing.T) {
	t.Parallel()

	cimdAllowlist := DefaultCIMDMetadataAllowlist()
	redirectAllowlist := DefaultRedirectHostAllowlist()

	// CIMD metadata allowlist: origin entries + Hermes Agent's exact URL.
	cimdCases := []struct {
		url  string
		want bool
	}{
		{"https://claude.ai/oauth/client-metadata.json", true},
		{"https://Claude.AI:443/oauth/client-metadata.json", true},
		{"https://chatgpt.com/connector_platform_oauth_redirect/client-metadata.json", true},
		{"https://antigravity.google/oauth/metadata.json", true},
		{"https://pi.dev/oauth/client.json", true},
		{HermesAgentCIMDMetadataURL, true},
		// Exact Hermes URL only — sibling paths or query params on nousresearch.github.io must fail.
		{"https://nousresearch.github.io/hermes-agent/docs/oauth/other.json", false},
		{"https://nousresearch.github.io/hermes-agent/docs/oauth/client-metadata.json?x=1", false},
		{"https://nousresearch.github.io/other-repo/client-metadata.json", false},
		// Subdomains, lookalike domains, non-default ports, and redirect-only hosts must fail.
		{"https://evil.claude.ai/oauth/client.json", false},
		{"https://evil-claude.ai/oauth/client.json", false},
		{"https://claude.ai:8443/oauth/client.json", false},
		{"https://antigravity.google.com/oauth/client.json", false},
		// Root path, HTTP, and IP literals must fail.
		{"https://claude.ai/", false},
		{"http://claude.ai/oauth/client.json", false},
		{"https://127.0.0.1/oauth/client.json", false},
	}
	for _, tc := range cimdCases {
		if got := MatchCIMDMetadataAllowlist(tc.url, cimdAllowlist); got != tc.want {
			t.Errorf("MatchCIMDMetadataAllowlist(%q) = %v, want %v", tc.url, got, tc.want)
		}
	}

	// Custom origin with explicit port and URL entries.
	customCIMD := []string{"https://custom.example:8443/", "https://exact.example/path/client.json"}
	if !MatchCIMDMetadataAllowlist("https://custom.example:8443/meta.json", customCIMD) {
		t.Error("expected custom origin with port to match")
	}
	if MatchCIMDMetadataAllowlist("https://custom.example/meta.json", customCIMD) {
		t.Error("portless URL should not match port-scoped origin entry")
	}
	if !MatchCIMDMetadataAllowlist("https://exact.example/path/client.json", customCIMD) {
		t.Error("expected exact custom URL to match")
	}
	if MatchCIMDMetadataAllowlist("https://exact.example/path/Client.json", customCIMD) {
		t.Error("path matching must be case-sensitive")
	}

	// Redirect-host allowlist: HTTPS hosts + automatic loopback (distinct from CIMD allowlist).
	redirectCases := []struct {
		uri           string
		allowLoopback bool
		want          bool
	}{
		// Seeded HTTPS hosts (including antigravity.google.com which is NOT in CIMD allowlist).
		{"https://claude.ai/api/mcp/auth_callback", false, true},
		{"https://claude.ai:443/api/mcp/auth_callback", false, true},
		{"https://chatgpt.com/connector_platform_oauth_redirect", false, true},
		{"https://antigravity.google/oauth/callback", false, true},
		{"https://antigravity.google.com/oauth/callback", false, true},
		// pi.dev and Hermes Agent GitHub Pages are in CIMD allowlist, NOT redirect-host allowlist.
		{"https://pi.dev/callback", true, false},
		{HermesAgentCIMDMetadataURL, true, false},
		{"https://nousresearch.github.io/callback", true, false},
		// Subdomains, non-default ports, plain HTTP, fragments, and userinfo rejected.
		{"https://sub.claude.ai/callback", true, false},
		{"https://claude.ai:8443/callback", true, false},
		{"http://claude.ai/callback", true, false},
		{"https://claude.ai/callback#frag", true, false},
		{"https://user@claude.ai/callback", true, false},
		// Automatic loopback allowed when allowLoopback=true.
		{"http://127.0.0.1/callback", true, true},
		{"http://127.0.0.1:54321/oauth/callback?state=1", true, true},
		{"http://[::1]/callback", true, true},
		{"http://[::1]:49152/callback", true, true},
		{"http://localhost/callback", true, true},
		{"http://localhost:3000/callback", true, true},
		// Loopback rejected when allowLoopback=false.
		{"http://127.0.0.1:54321/callback", false, false},
		{"http://[::1]:49152/callback", false, false},
		{"http://localhost:3000/callback", false, false},
		// Non-exact loopback variants rejected even when allowLoopback=true.
		{"https://127.0.0.1:54321/callback", true, false},
		{"https://localhost:3000/callback", true, false},
		{"http://127.0.0.2:54321/callback", true, false},
		{"http://0.0.0.0:54321/callback", true, false},
		{"http://sub.localhost:3000/callback", true, false},
		{"http://localhost.evil.com:3000/callback", true, false},
		{"http://[::ffff:127.0.0.1]:54321/callback", true, false},
		{"http://127.0.0.1:0/callback", true, false},
		{"http://127.0.0.1:/callback", true, false},
		{"http://127.0.0.1:54321/callback#frag", true, false},
		{"http://user@127.0.0.1:54321/callback", true, false},
	}
	for _, tc := range redirectCases {
		if got := MatchRedirectHostAllowlist(tc.uri, redirectAllowlist, tc.allowLoopback); got != tc.want {
			t.Errorf("MatchRedirectHostAllowlist(%q, allowLoopback=%v) = %v, want %v", tc.uri, tc.allowLoopback, got, tc.want)
		}
	}

	// Normalization rejects invalid allowlist entries (including path-scoped URLs in redirect allowlist).
	if _, err := NormalizeRedirectHostEntry(HermesAgentCIMDMetadataURL); err == nil {
		t.Error("NormalizeRedirectHostEntry must reject path-scoped URLs")
	}
	if _, err := NormalizeRedirectHostEntry("*.claude.ai"); err == nil {
		t.Error("NormalizeRedirectHostEntry must reject wildcards")
	}
	if _, err := NormalizeRedirectHostEntry("127.0.0.1"); err == nil {
		t.Error("NormalizeRedirectHostEntry must reject IP literals")
	}
	if _, err := NormalizeRedirectHostEntry("localhost"); err == nil {
		t.Error("NormalizeRedirectHostEntry must reject localhost")
	}
	if _, err := NormalizeCIMDAllowlistEntry("http://claude.ai/meta.json"); err == nil {
		t.Error("NormalizeCIMDAllowlistEntry must reject http:// URLs")
	}
	if _, err := NormalizeCIMDAllowlistEntry("*.claude.ai"); err == nil {
		t.Error("NormalizeCIMDAllowlistEntry must reject wildcards")
	}
	if got, err := NormalizeCIMDAllowlistEntry("https://Claude.AI/"); err != nil || got != "claude.ai" {
		t.Errorf("NormalizeCIMDAllowlistEntry(https://Claude.AI/) = (%q, %v), want (claude.ai, nil)", got, err)
	}
	if got, err := NormalizeCIMDAllowlistEntry(HermesAgentCIMDMetadataURL); err != nil || got != HermesAgentCIMDMetadataURL {
		t.Errorf("NormalizeCIMDAllowlistEntry(Hermes) = (%q, %v), want (%q, nil)", got, err, HermesAgentCIMDMetadataURL)
	}
}

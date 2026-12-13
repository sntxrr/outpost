package outbound

import (
	"context"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
)

func TestOptionBSingleLabelDockerOriginsStayStrictlyScoped(t *testing.T) {
	t.Parallel()

	// PrivateOrigin accepts explicit single-label Docker service hostnames.
	for raw, want := range map[string]string{
		"http://ollama:11434":        "http://ollama:11434",
		"http://OLLAMA:11434/":       "http://ollama:11434",
		"https://llama-server:8080":  "https://llama-server:8080",
		"http://vllm2:80/":           "http://vllm2",
		"https://embed-svc:443":      "https://embed-svc",
		"https://dav.home.lan:5232/": "https://dav.home.lan:5232",
	} {
		got, err := PrivateOrigin(raw)
		if err != nil || got != want {
			t.Errorf("PrivateOrigin(%q) = (%q, %v), want (%q, nil)", raw, got, err, want)
		}
	}

	// PrivateOrigin continues rejecting loopback, metadata, raw IPs, numeric/hex IP disguises, and paths.
	for _, raw := range []string{
		"http://localhost:11434",
		"http://api.localhost:11434",
		"http://localdomain:11434",
		"http://metadata:80",
		"http://instance-data:80",
		"http://metadata.google.internal",
		"http://instance-data.ec2.internal",
		"http://127.0.0.1:11434",
		"http://[::1]:11434",
		"http://192.168.1.50:11434",
		"http://10.0.0.5:11434",
		"http://169.254.169.254",
		"http://100.100.100.200",
		"http://2130706433:11434",
		"http://0x7f000001:11434",
		"http://ollama:11434/v1",
		"http://ollama:11434?x=1",
	} {
		if got, err := PrivateOrigin(raw); err == nil {
			t.Errorf("PrivateOrigin(%q) = %q, want error", raw, got)
		}
	}

	// URL, FeedURL, and PrivateHostPort must NEVER be relaxed globally for single-label names.
	for _, raw := range []string{"http://ollama:11434", "http://ollama:11434/v1/embeddings", "https://llama-server:8080/"} {
		if _, err := URL(raw); !errors.Is(err, ErrDestination) {
			t.Errorf("URL(%q) error = %v, want ErrDestination", raw, err)
		}
		if _, err := FeedURL(raw); !errors.Is(err, ErrDestination) {
			t.Errorf("FeedURL(%q) error = %v, want ErrDestination", raw, err)
		}
	}
	for _, raw := range []string{"ollama:11434", "llama-server:993", "localhost:1143", "metadata:80"} {
		if _, err := PrivateHostPort(raw); err == nil {
			t.Errorf("PrivateHostPort(%q) succeeded, want error", raw)
		}
	}

	// DialContext (used by Mail/IMAP/SMTP/POP3) must reject single-label hosts even if listed in PrivateOrigins.
	var dialed atomic.Int32
	policy := Policy{
		PrivateOrigins: []string{"https://ollama:993", "http://ollama:11434"},
		Network: Network{
			LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("172.18.0.5")}, nil
			},
			Dial: func(_ context.Context, _, _ string) (net.Conn, error) {
				dialed.Add(1)
				return nil, errors.New("should not dial")
			},
		},
	}
	if _, err := policy.DialContext(t.Context(), "tcp", "ollama:993"); !errors.Is(err, ErrDestination) {
		t.Fatalf("DialContext(ollama:993) error = %v, want ErrDestination", err)
	}
	if dialed.Load() != 0 {
		t.Fatalf("DialContext dialed %d times for single-label host, want 0", dialed.Load())
	}
}

func TestAIURLAndRemotePublicHostDetection(t *testing.T) {
	t.Parallel()

	for raw, wantLoopback := range map[string]bool{
		"http://127.0.0.1:11434":       true,
		"http://[::1]:11434":           true,
		"http://localhost:11434":       true,
		"http://embed.localhost:11434": true,
		"http://ollama:11434":          false,
		"https://api.openai.com/v1":    false,
		"https://93.184.216.34/v1":     false,
	} {
		u, err := AIURL(raw)
		if err != nil {
			t.Fatalf("AIURL(%q) error = %v", raw, err)
		}
		if got := IsAILoopbackURL(u); got != wantLoopback {
			t.Errorf("IsAILoopbackURL(%q) = %v, want %v", raw, got, wantLoopback)
		}
	}

	for _, raw := range []string{
		"http://192.168.1.10:11434",
		"http://10.0.0.2:11434",
		"http://172.16.0.5:11434",
		"http://100.64.0.10:11434",
		"http://169.254.169.254/latest",
		"http://100.100.100.200/latest",
		"http://168.63.129.16/",
		"http://[fd00:ec2::254]/",
		"http://[fe80::1%25eth0]:11434",
		"http://0.0.0.0:11434",
		"http://metadata:80",
		"http://instance-data:80",
		"http://metadata.google.internal/",
		"http://instance-data.ec2.internal/",
		"http://user:pass@127.0.0.1:11434",
		"https://api.openai.com/v1?x=1",
		"https://api.openai.com/v1#frag",
		"ftp://api.openai.com/v1",
	} {
		if _, err := AIURL(raw); err == nil {
			t.Errorf("AIURL(%q) succeeded, want error", raw)
		}
	}

	// Remote public host detection.
	policy := Policy{
		PrivateOrigins: []string{
			"http://ollama:11434",
			"https://lan.example.test:11434",
			"https://accidental-public.example.com",
		},
		Network: Network{
			LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				switch host {
				case "ollama":
					return []netip.Addr{netip.MustParseAddr("172.18.0.5")}, nil
				case "lan.example.test.":
					return []netip.Addr{netip.MustParseAddr("192.168.1.50")}, nil
				case "accidental-public.example.com.":
					return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
				default:
					return nil, errors.New("unknown host")
				}
			},
		},
	}

	for raw, wantPublic := range map[string]bool{
		"http://127.0.0.1:11434":                false,
		"http://localhost:11434":                false,
		"http://ollama:11434":                   false,
		"http://unapproved-docker:11434":        false,
		"https://lan.example.test:11434":        false,
		"https://api.openai.com/v1":             true,
		"https://93.184.216.34/v1":              true,
		"https://accidental-public.example.com": true, // DNS resolves to public IP even if listed in PrivateOrigins
	} {
		got, err := DetectRemotePublicAIHost(t.Context(), raw, policy)
		if err != nil {
			t.Fatalf("DetectRemotePublicAIHost(%q) error = %v", raw, err)
		}
		if got != wantPublic {
			t.Errorf("DetectRemotePublicAIHost(%q) = %v, want %v", raw, got, wantPublic)
		}
	}

	// DNS failure for an approved private origin surfaces an error instead of
	// silently claiming the host is non-public.
	failingPolicy := Policy{
		PrivateOrigins: []string{"https://unresolvable.example.test:11434"},
		Network: Network{
			LookupIP: func(context.Context, string, string) ([]netip.Addr, error) {
				return nil, errors.New("dns unavailable")
			},
		},
	}
	if _, err := DetectRemotePublicAIHost(t.Context(), "https://unresolvable.example.test:11434", failingPolicy); err == nil {
		t.Fatalf("DetectRemotePublicAIHost with DNS failure succeeded, want error")
	}
}

func TestAILoopbackClientAndZeroLeakage(t *testing.T) {
	t.Parallel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "loopback-ok")
		case "/redirect-same-origin":
			http.Redirect(w, r, "/ok", http.StatusTemporaryRedirect)
		case "/redirect-cross-port":
			http.Redirect(w, r, "http://127.0.0.1:1/secret", http.StatusFound)
		case "/redirect-metadata":
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusFound)
		case "/redirect-public":
			http.Redirect(w, r, "https://api.openai.com/v1/embeddings", http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)

	_, port, err := net.SplitHostPort(srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}

	var rebind atomic.Int32
	var dials atomic.Int32
	policy := Policy{
		PrivateOrigins: []string{"http://ollama:" + port, "https://lan.example.test:" + port},
		Network: Network{
			LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				switch host {
				case "localhost", "embed.localhost.":
					return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
				case "mixed.localhost.":
					return []netip.Addr{netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("192.168.1.5")}, nil
				case "rebind.localhost.":
					if rebind.Add(1) == 1 {
						return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
					}
					return []netip.Addr{netip.MustParseAddr("10.0.0.5")}, nil
				case "ollama", "lan.example.test.":
					return []netip.Addr{netip.MustParseAddr("192.168.1.5")}, nil
				case "public.example.com.":
					return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
				default:
					return nil, errors.New("unknown host")
				}
			},
			Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
				dials.Add(1)
				return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
			},
		},
	}

	// Real system dialer succeeds on 127.0.0.1.
	sysClient := (Policy{}).AILoopbackClient()
	resp, err := sysClient.Get(srv.URL + "/ok")
	if err != nil {
		t.Fatalf("system AILoopbackClient GET /ok error = %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if string(body) != "loopback-ok" {
		t.Fatalf("body = %q, want loopback-ok", string(body))
	}

	// Same-origin redirect succeeds; cross-origin redirects (including different loopback port, metadata, and public) are blocked.
	resp, err = sysClient.Get(srv.URL + "/redirect-same-origin")
	if err != nil {
		t.Fatalf("same-origin redirect error = %v", err)
	}
	_ = resp.Body.Close()
	for _, path := range []string{"/redirect-cross-port", "/redirect-metadata", "/redirect-public"} {
		if r, err := sysClient.Get(srv.URL + path); !errors.Is(err, ErrDestination) {
			if r != nil {
				_ = r.Body.Close()
			}
			t.Errorf("AILoopbackClient GET %s error = %v, want ErrDestination", path, err)
		}
	}

	// Loopback hostnames succeed via injected Network; non-loopback targets (even approved PrivateOrigins) are rejected.
	aiLoop := policy.AILoopbackClient()
	for _, target := range []string{
		"http://127.0.0.1:" + port + "/ok",
		"http://localhost:" + port + "/ok",
		"http://embed.localhost:" + port + "/ok",
	} {
		r, err := aiLoop.Get(target)
		if err != nil {
			t.Fatalf("AILoopbackClient(%q) error = %v", target, err)
		}
		_ = r.Body.Close()
	}

	beforeBlocked := dials.Load()
	for _, blocked := range []string{
		"http://ollama:" + port + "/ok",
		"https://lan.example.test:" + port + "/ok",
		"https://public.example.com/ok",
		"http://192.168.1.5:" + port + "/ok",
		"http://169.254.169.254/latest",
		"http://mixed.localhost:" + port + "/ok",
	} {
		if r, err := aiLoop.Get(blocked); !errors.Is(err, ErrDestination) {
			if r != nil {
				_ = r.Body.Close()
			}
			t.Errorf("AILoopbackClient(%q) error = %v, want ErrDestination", blocked, err)
		}
	}
	if dials.Load() != beforeBlocked {
		t.Fatalf("blocked loopback client requests triggered %d dials, want 0", dials.Load()-beforeBlocked)
	}

	// DNS rebinding from loopback to private is blocked by DialAILoopback.
	conn, err := policy.DialAILoopback(t.Context(), "tcp", "rebind.localhost:"+port)
	if err != nil {
		t.Fatalf("first DialAILoopback(rebind.localhost) = %v", err)
	}
	_ = conn.Close()
	if _, err := policy.DialAILoopback(t.Context(), "tcp", "rebind.localhost:"+port); !errors.Is(err, ErrDestination) {
		t.Fatalf("second DialAILoopback(rebind.localhost) = %v, want ErrDestination", err)
	}

	// Zero loopback leakage to standard Policy.Client() and Policy.DialContext().
	stdClient := policy.Client()
	for _, loopTarget := range []string{
		"http://127.0.0.1:" + port + "/ok",
		"http://localhost:" + port + "/ok",
		"http://embed.localhost:" + port + "/ok",
	} {
		if r, err := stdClient.Get(loopTarget); !errors.Is(err, ErrDestination) {
			if r != nil {
				_ = r.Body.Close()
			}
			t.Errorf("standard Policy.Client(%q) error = %v, want ErrDestination", loopTarget, err)
		}
	}
	if _, err := policy.DialContext(t.Context(), "tcp", "localhost:"+port); !errors.Is(err, ErrDestination) {
		t.Fatalf("Policy.DialContext(localhost) error = %v, want ErrDestination", err)
	}
}

func TestAIExternalClientDynamicPrivateOriginsAndKeepAlive(t *testing.T) {
	t.Parallel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/embeddings":
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "ok")
		case "/redirect-loopback":
			http.Redirect(w, r, "http://127.0.0.1:8080/admin", http.StatusFound)
		case "/redirect-other":
			http.Redirect(w, r, "https://other.example.com/v1/embeddings", http.StatusFound)
		case "/redirect-to-ollama":
			http.Redirect(w, r, "http://ollama:11434/v1/embeddings", http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)

	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "tls-ok")
	}))
	t.Cleanup(tlsSrv.Close)
	tlsRoots := x509.NewCertPool()
	tlsRoots.AddCert(tlsSrv.Certificate())

	var mu sync.Mutex
	var origins []string
	setOrigins := func(next []string) {
		mu.Lock()
		origins = append([]string(nil), next...)
		mu.Unlock()
	}
	loadOrigins := func(context.Context) ([]string, error) {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), origins...), nil
	}

	var dials atomic.Int32
	netHook := Network{
		RootCAs: tlsRoots,
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			switch host {
			case "ollama":
				return []netip.Addr{netip.MustParseAddr("172.18.0.5")}, nil
			case "lan.example.test.":
				return []netip.Addr{netip.MustParseAddr("192.168.1.25")}, nil
			case "example.com.":
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			case "meta-docker":
				return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
			case "loop-docker":
				return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
			default:
				return nil, errors.New("unknown host")
			}
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			dials.Add(1)
			_, port, _ := net.SplitHostPort(address)
			if port == "443" {
				return (&net.Dialer{}).DialContext(ctx, network, tlsSrv.Listener.Addr().String())
			}
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		},
	}

	client := NewAIExternalClient(netHook, loadOrigins)
	t.Cleanup(client.CloseIdleConnections)

	// 1. Before approval, Docker single-label and private LAN origins are blocked with zero dials.
	if r, err := client.Get("http://ollama:11434/v1/embeddings"); !errors.Is(err, ErrDestination) {
		if r != nil {
			_ = r.Body.Close()
		}
		t.Fatalf("unapproved ollama error = %v, want ErrDestination", err)
	}
	if r, err := client.Get("http://lan.example.test:11434/v1/embeddings"); !errors.Is(err, ErrDestination) {
		if r != nil {
			_ = r.Body.Close()
		}
		t.Fatalf("unapproved lan error = %v, want ErrDestination", err)
	}
	if dials.Load() != 0 {
		t.Fatalf("unapproved origins triggered %d dials, want 0", dials.Load())
	}

	// 2. Approving http://ollama:11434 takes effect immediately without restart, and reuses keep-alive connections.
	setOrigins([]string{"http://ollama:11434", "http://lan.example.test:11434", "http://meta-docker:11434", "http://loop-docker:11434"})
	for i := range 2 {
		r, err := client.Get("http://ollama:11434/v1/embeddings")
		if err != nil {
			t.Fatalf("approved ollama call %d error = %v", i, err)
		}
		_, _ = io.ReadAll(r.Body)
		_ = r.Body.Close()
	}
	if got := dials.Load(); got != 1 {
		t.Fatalf("keep-alive dials for 2 ollama requests = %d, want 1", got)
	}

	// Exact origin match only: wrong port or wrong scheme on ollama is still blocked.
	if r, err := client.Get("http://ollama:9999/v1/embeddings"); !errors.Is(err, ErrDestination) {
		if r != nil {
			_ = r.Body.Close()
		}
		t.Fatalf("unapproved ollama port error = %v, want ErrDestination", err)
	}
	if r, err := client.Get("https://ollama:11434/v1/embeddings"); !errors.Is(err, ErrDestination) {
		if r != nil {
			_ = r.Body.Close()
		}
		t.Fatalf("unapproved ollama scheme error = %v, want ErrDestination", err)
	}

	// Even when listed in PrivateOrigins, cloud metadata and loopback IPs stay blocked.
	if r, err := client.Get("http://meta-docker:11434/v1/embeddings"); !errors.Is(err, ErrDestination) {
		if r != nil {
			_ = r.Body.Close()
		}
		t.Fatalf("meta-docker error = %v, want ErrDestination", err)
	}
	if r, err := client.Get("http://loop-docker:11434/v1/embeddings"); !errors.Is(err, ErrDestination) {
		if r != nil {
			_ = r.Body.Close()
		}
		t.Fatalf("loop-docker error = %v, want ErrDestination", err)
	}

	// 3. Approve lan.example.test, establish keep-alive connection, then revoke and confirm idle socket is NOT reused.
	r, err := client.Get("http://lan.example.test:11434/v1/embeddings")
	if err != nil {
		t.Fatalf("approved lan call error = %v", err)
	}
	_, _ = io.ReadAll(r.Body)
	_ = r.Body.Close()

	setOrigins(nil)
	if r, err := client.Get("http://lan.example.test:11434/v1/embeddings"); !errors.Is(err, ErrDestination) {
		if r != nil {
			_ = r.Body.Close()
		}
		t.Fatalf("revoked lan origin error = %v, want ErrDestination", err)
	}
	if r, err := client.Get("http://ollama:11434/v1/embeddings"); !errors.Is(err, ErrDestination) {
		if r != nil {
			_ = r.Body.Close()
		}
		t.Fatalf("revoked ollama origin error = %v, want ErrDestination", err)
	}

	// 4. Loopback and cross-origin redirects are always blocked on the external AI client.
	if r, err := client.Get("http://127.0.0.1:11434/v1/embeddings"); !errors.Is(err, ErrDestination) {
		if r != nil {
			_ = r.Body.Close()
		}
		t.Fatalf("external client loopback error = %v, want ErrDestination", err)
	}
	setOrigins([]string{"http://ollama:11434"})
	for _, path := range []string{"/redirect-loopback", "/redirect-other"} {
		if r, err := client.Get("http://ollama:11434" + path); !errors.Is(err, ErrDestination) {
			if r != nil {
				_ = r.Body.Close()
			}
			t.Errorf("external client redirect %s error = %v, want ErrDestination", path, err)
		}
	}

	// 5. Public HTTPS endpoint verifies TLS ServerName while dialing vetted IP,
	// while plaintext HTTP with Authorization to a public host is refused.
	authHTTPSReq, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://example.com/v1/embeddings", nil)
	if err != nil {
		t.Fatal(err)
	}
	authHTTPSReq.Header.Set("Authorization", "Bearer sk-public")
	r, err = client.Do(authHTTPSReq)
	if err != nil {
		t.Fatalf("public HTTPS endpoint error = %v", err)
	}
	body, _ := io.ReadAll(r.Body)
	_ = r.Body.Close()
	if string(body) != "tls-ok" {
		t.Fatalf("public HTTPS body = %q, want tls-ok", string(body))
	}
	authPlainPublicReq, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://example.com/v1/embeddings", nil)
	if err != nil {
		t.Fatal(err)
	}
	authPlainPublicReq.Header.Set("Authorization", "Bearer sk-public")
	if r, err := client.Do(authPlainPublicReq); !errors.Is(err, ErrDestination) {
		if r != nil {
			_ = r.Body.Close()
		}
		t.Fatalf("plaintext HTTP with Authorization to public host error = %v, want ErrDestination", err)
	}
	// Plaintext HTTP with Authorization to an Admin-approved Docker/LAN origin is allowed.
	authDockerReq, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://ollama:11434/v1/embeddings", nil)
	if err != nil {
		t.Fatal(err)
	}
	authDockerReq.Header.Set("Authorization", "Bearer sk-docker")
	r, err = client.Do(authDockerReq)
	if err != nil {
		t.Fatalf("approved Docker origin with Authorization error = %v", err)
	}
	_ = r.Body.Close()

	// 6. Standard Policy.Client honors exact approved single-label private origin,
	// blocks unapproved ones, and blocks cross-origin redirects from public hosts
	// into an approved Docker/private origin.
	stdApproved := (Policy{PrivateOrigins: []string{"http://ollama:11434"}, Network: netHook}).Client()
	r, err = stdApproved.Get("http://ollama:11434/v1/embeddings")
	if err != nil {
		t.Fatalf("Policy.Client approved ollama error = %v", err)
	}
	_ = r.Body.Close()
	if r, err := stdApproved.Get("http://example.com/redirect-to-ollama"); !errors.Is(err, ErrDestination) {
		if r != nil {
			_ = r.Body.Close()
		}
		t.Fatalf("Policy.Client cross-origin redirect into approved ollama error = %v, want ErrDestination", err)
	}
	stdUnapproved := (Policy{Network: netHook}).Client()
	if r, err := stdUnapproved.Get("http://ollama:11434/v1/embeddings"); !errors.Is(err, ErrDestination) {
		if r != nil {
			_ = r.Body.Close()
		}
		t.Fatalf("Policy.Client unapproved ollama error = %v, want ErrDestination", err)
	}
}

func TestClassifyAIDestinationBlock(t *testing.T) {
	t.Parallel()

	netHook := Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			switch host {
			case "ollama.lan.example.":
				return []netip.Addr{netip.MustParseAddr("10.0.0.15")}, nil
			case "tailscale.lan.example.":
				return []netip.Addr{netip.MustParseAddr("100.64.1.2")}, nil
			case "meta.example.":
				return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
			case "mixed.example.":
				return []netip.Addr{netip.MustParseAddr("10.0.0.15"), netip.MustParseAddr("169.254.169.254")}, nil
			case "api.example.com.":
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			default:
				return nil, errors.New("not found")
			}
		},
	}

	unapproved := Policy{Network: netHook}
	approved := Policy{PrivateOrigins: []string{"http://ollama:11434", "http://ollama.lan.example:11434"}, Network: netHook}

	cases := []struct {
		name             string
		raw              string
		hasKey           bool
		policy           Policy
		wantPrivBlocked  bool
		wantInsecureHTTP bool
		wantOrigin       string
	}{
		{
			name:            "unapproved single-label Docker host",
			raw:             "http://ollama:11434/v1",
			policy:          unapproved,
			wantPrivBlocked: true,
			wantOrigin:      "http://ollama:11434",
		},
		{
			name:            "unapproved LAN DNS resolving to RFC1918",
			raw:             "http://ollama.lan.example:11434",
			hasKey:          true,
			policy:          unapproved,
			wantPrivBlocked: true,
			wantOrigin:      "http://ollama.lan.example:11434",
		},
		{
			name:            "unapproved Tailscale CGNAT DNS",
			raw:             "https://tailscale.lan.example:8443",
			policy:          unapproved,
			wantPrivBlocked: true,
			wantOrigin:      "https://tailscale.lan.example:8443",
		},
		{
			name:   "already approved origin is not reported as needing approval",
			raw:    "http://ollama:11434",
			policy: approved,
		},
		{
			name:   "cloud metadata IP cannot be approved",
			raw:    "https://meta.example",
			policy: unapproved,
		},
		{
			name:   "mixed private and metadata IP cannot be approved",
			raw:    "https://mixed.example",
			policy: unapproved,
		},
		{
			name:             "plain HTTP with API key to public host",
			raw:              "http://api.example.com/v1",
			hasKey:           true,
			policy:           unapproved,
			wantInsecureHTTP: true,
		},
		{
			name:   "raw private IP literal cannot be approved",
			raw:    "http://192.168.1.50:11434",
			policy: unapproved,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			priv, insecure, origin := ClassifyAIDestinationBlock(t.Context(), tc.raw, tc.hasKey, tc.policy)
			if priv != tc.wantPrivBlocked || insecure != tc.wantInsecureHTTP || origin != tc.wantOrigin {
				t.Fatalf("ClassifyAIDestinationBlock(%q) = (priv=%v, insecure=%v, origin=%q), want (%v, %v, %q)",
					tc.raw, priv, insecure, origin, tc.wantPrivBlocked, tc.wantInsecureHTTP, tc.wantOrigin)
			}
		})
	}
}

package bimi

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

func TestResolverEndToEnd(t *testing.T) {
	t.Parallel()

	t.Run("verified VMC and CMC with org-domain fallback", func(t *testing.T) {
		t.Parallel()
		pki := newTestPKI(t)
		_, _, vmcPEM := pki.issueLeaf(t, leafOptions{
			dnsNames:    []string{"brand.example"},
			markType:    MarkTypeRegistered,
			svg:         []byte(validSampleSVG),
			compressSVG: true,
		})
		_, _, cmcPEM := pki.issueLeaf(t, leafOptions{
			dnsNames:    []string{"cmc.example"},
			markType:    MarkTypePriorUse,
			svg:         []byte(alternateSampleSVG),
			compressSVG: false,
		})

		dns := newFakeDNS(map[string][]string{
			"default._bimi.brand.example": {
				"v=BIMI1; l=https://assets.brand.example/logo.svg; a=https://assets.brand.example/vmc.pem",
			},
			"default._bimi.cmc.example": {
				"v=BIMI1; l=https://assets.cmc.example/logo.svg; a=https://assets.cmc.example/cmc.pem",
			},
		})
		fetcher := newFakeFetcher(map[string]fakeResponse{
			"https://assets.brand.example/vmc.pem":  {body: vmcPEM, contentType: "application/x-pem-file"},
			"https://assets.brand.example/logo.svg": {body: []byte(validSampleSVG), contentType: SVGContentType},
			"https://assets.cmc.example/cmc.pem":    {body: cmcPEM, contentType: "application/x-pem-file"},
			"https://assets.cmc.example/logo.svg":   {body: []byte(alternateSampleSVG), contentType: SVGContentType},
		})
		clk := clock.NewFake(fixtureBaseTime)
		res := NewResolver(Config{DNS: dns, Fetcher: fetcher, Roots: pki.roots, Clock: clk})

		// Subdomain falls back to org domain brand.example.
		got := res.Lookup(t.Context(), "news.brand.example", "")
		if got.Status != StatusVerified || got.Err != nil {
			t.Fatalf("VMC lookup failed: %+v", got)
		}
		if got.CertKind != CertKindVMC || got.MarkType != MarkTypeRegistered || got.RecordDomain != "brand.example" || got.ContentType != SVGContentType || got.Cached {
			t.Errorf("unexpected VMC result: %+v", got)
		}
		if string(got.SVG) != validSampleSVG || len(got.SHA256) != 64 {
			t.Errorf("unexpected VMC SVG/SHA256: len=%d sha=%q", len(got.SVG), got.SHA256)
		}

		// CMC succeeds cleanly.
		gotCMC := res.Lookup(t.Context(), "cmc.example", "default")
		if gotCMC.Status != StatusVerified || gotCMC.CertKind != CertKindCMC || gotCMC.MarkType != MarkTypePriorUse {
			t.Fatalf("unexpected CMC result: %+v", gotCMC)
		}
	})

	t.Run("rejects self-asserted, declined, and mismatched logos", func(t *testing.T) {
		t.Parallel()
		pki := newTestPKI(t)
		_, _, vmcPEM := pki.issueLeaf(t, leafOptions{
			dnsNames:    []string{"mismatch.example"},
			svg:         []byte(validSampleSVG),
			compressSVG: true,
		})
		dns := newFakeDNS(map[string][]string{
			"default._bimi.self.example":     {"v=BIMI1; l=https://self.example/logo.svg; a=self;"},
			"default._bimi.declined.example": {"v=BIMI1; l=; a=;"},
			"default._bimi.mismatch.example": {"v=BIMI1; l=https://mismatch.example/logo.svg; a=https://mismatch.example/vmc.pem"},
		})
		fetcher := newFakeFetcher(map[string]fakeResponse{
			"https://mismatch.example/vmc.pem":  {body: vmcPEM},
			"https://mismatch.example/logo.svg": {body: []byte(alternateSampleSVG)},
		})
		res := NewResolver(Config{DNS: dns, Fetcher: fetcher, Roots: pki.roots, Clock: clock.NewFake(fixtureBaseTime)})

		selfRes := res.Lookup(t.Context(), "self.example", "")
		if selfRes.Status != StatusInvalid || !errors.Is(selfRes.Err, ErrNoAuthority) {
			t.Errorf("self-asserted got (%q, %v), want (invalid, ErrNoAuthority)", selfRes.Status, selfRes.Err)
		}
		if fetcher.calls.Load() != 0 {
			t.Errorf("self-asserted should not fetch anything, got %d fetch calls", fetcher.calls.Load())
		}

		decRes := res.Lookup(t.Context(), "declined.example", "")
		if decRes.Status != StatusDeclined || !errors.Is(decRes.Err, ErrDeclined) {
			t.Errorf("declined got (%q, %v), want (declined, ErrDeclined)", decRes.Status, decRes.Err)
		}
		if fetcher.calls.Load() != 0 {
			t.Errorf("declined should not fetch anything, got %d fetch calls", fetcher.calls.Load())
		}

		misRes := res.Lookup(t.Context(), "mismatch.example", "")
		if misRes.Status != StatusInvalid || !errors.Is(misRes.Err, ErrLogoMismatch) {
			t.Errorf("mismatch got (%q, %v), want (invalid, ErrLogoMismatch)", misRes.Status, misRes.Err)
		}
	})
}

func TestResolverCachingAndExpiry(t *testing.T) {
	t.Parallel()

	pki := newTestPKI(t)
	// Cert expires in 6 hours (shorter than 24h PositiveTTL).
	_, _, shortPEM := pki.issueLeaf(t, leafOptions{
		dnsNames:    []string{"short.example"},
		notAfter:    fixtureBaseTime.Add(6 * time.Hour),
		compressSVG: true,
	})
	dns := newFakeDNS(map[string][]string{
		"default._bimi.short.example": {
			"v=BIMI1; l=https://short.example/logo.svg; a=https://short.example/vmc.pem",
		},
		"default._bimi.flaky.example": {
			"v=BIMI1; l=https://flaky.example/logo.svg; a=https://flaky.example/vmc.pem",
		},
	})
	fetcher := newFakeFetcher(map[string]fakeResponse{
		"https://short.example/vmc.pem":  {body: shortPEM},
		"https://short.example/logo.svg": {body: []byte(validSampleSVG)},
		"https://flaky.example/vmc.pem":  {err: ErrFetchTimeout},
	})

	clk := clock.NewFake(fixtureBaseTime)
	res := NewResolver(Config{
		DNS:                  dns,
		Fetcher:              fetcher,
		Roots:                pki.roots,
		Clock:                clk,
		PositiveTTL:          24 * time.Hour,
		NegativeTTL:          1 * time.Hour,
		TransientNegativeTTL: 5 * time.Minute,
		MaxCacheEntries:      2,
	})

	// 1. Positive lookup & cache hit (with defensive copy check).
	r1 := res.Lookup(t.Context(), "short.example", "")
	if r1.Status != StatusVerified || r1.Cached {
		t.Fatalf("first lookup = %+v", r1)
	}
	if !r1.ExpiresAt.Equal(fixtureBaseTime.Add(6 * time.Hour)) {
		t.Errorf("ExpiresAt = %v, want cert NotAfter %v", r1.ExpiresAt, fixtureBaseTime.Add(6*time.Hour))
	}
	r1.SVG[0] = 'X' // mutate caller slice; cache must be unaffected.

	r2 := res.Lookup(t.Context(), "short.example", "")
	if r2.Status != StatusVerified || !r2.Cached || r2.SVG[0] != '<' {
		t.Fatalf("cached lookup = %+v", r2)
	}
	if dns.calls.Load() != 1 || fetcher.calls.Load() != 2 {
		t.Errorf("cache hit made extra calls: dns=%d fetch=%d", dns.calls.Load(), fetcher.calls.Load())
	}

	// 2. Transient error caches for 5m, then retries when fake clock advances.
	f1 := res.Lookup(t.Context(), "flaky.example", "")
	if f1.Status != StatusInvalid || !errors.Is(f1.Err, ErrFetchTimeout) || f1.Cached {
		t.Fatalf("flaky 1 = %+v", f1)
	}
	f2 := res.Lookup(t.Context(), "flaky.example", "")
	if !f2.Cached {
		t.Fatalf("expected flaky 2 to hit transient negative cache")
	}
	clk.Advance(6 * time.Minute)
	f3 := res.Lookup(t.Context(), "flaky.example", "")
	if f3.Cached {
		t.Fatalf("expected transient cache entry to expire after 6m")
	}

	// 3. Positive entry expires once cert NotAfter passes, re-fetching and failing on expired cert.
	clk.Set(fixtureBaseTime.Add(6*time.Hour + time.Minute))
	r3 := res.Lookup(t.Context(), "short.example", "")
	if r3.Status != StatusInvalid || !errors.Is(r3.Err, ErrUntrustedCertificate) || r3.Cached {
		t.Fatalf("post-expiry lookup = %+v, want expired ErrUntrustedCertificate", r3)
	}

	// 4. MaxCacheEntries=2 evicts LRU entry cleanly and ClearCache resets.
	_ = res.Lookup(t.Context(), "missing1.example", "")
	_ = res.Lookup(t.Context(), "missing2.example", "")
	_ = res.Lookup(t.Context(), "missing3.example", "")
	res.mu.Lock()
	nEntries := len(res.entries)
	res.mu.Unlock()
	if nEntries > 2 {
		t.Errorf("cache size = %d, exceeds MaxCacheEntries=2", nEntries)
	}
	res.ClearCache()
	res.mu.Lock()
	nEntries = len(res.entries)
	res.mu.Unlock()
	if nEntries != 0 {
		t.Errorf("cache size after ClearCache = %d, want 0", nEntries)
	}
}

func TestResolverCoalescingAndCallerCancel(t *testing.T) {
	t.Parallel()

	pki := newTestPKI(t)
	_, _, vmcPEM := pki.issueLeaf(t, leafOptions{
		dnsNames:    []string{"busy.example"},
		compressSVG: true,
	})

	dnsEntered := make(chan struct{})
	dnsRelease := make(chan struct{})
	var enteredOnce sync.Once

	dns := newFakeDNS(map[string][]string{
		"default._bimi.busy.example": {
			"v=BIMI1; l=https://busy.example/logo.svg; a=https://busy.example/vmc.pem",
		},
	})
	dns.hook = func(_ context.Context, _ string) {
		enteredOnce.Do(func() { close(dnsEntered) })
		<-dnsRelease
	}
	fetcher := newFakeFetcher(map[string]fakeResponse{
		"https://busy.example/vmc.pem":  {body: vmcPEM},
		"https://busy.example/logo.svg": {body: []byte(validSampleSVG)},
	})

	res := NewResolver(Config{
		DNS:     dns,
		Fetcher: fetcher,
		Roots:   pki.roots,
		Clock:   clock.NewFake(fixtureBaseTime),
	})

	// Launch first caller whose context we will cancel while DNS is blocked.
	ctx1, cancel1 := context.WithCancel(t.Context())
	res1Ch := make(chan Result, 1)
	go func() {
		res1Ch <- res.Lookup(ctx1, "busy.example", "")
	}()
	<-dnsEntered

	// Launch 4 more concurrent callers that coalesce onto the same flight.
	const waiters = 4
	results := make(chan Result, waiters)
	for i := 0; i < waiters; i++ {
		go func() {
			results <- res.Lookup(t.Context(), "busy.example", "")
		}()
	}

	// Cancel caller 1; it must unblock promptly with context.Canceled without
	// aborting the shared flight for the other 4 callers.
	cancel1()
	r1 := <-res1Ch
	if !errors.Is(r1.Err, context.Canceled) {
		t.Fatalf("cancelled caller err = %v, want context.Canceled", r1.Err)
	}

	close(dnsRelease)
	for i := 0; i < waiters; i++ {
		got := <-results
		if got.Status != StatusVerified {
			t.Fatalf("coalesced caller %d got status=%q err=%v, want verified", i, got.Status, got.Err)
		}
	}
	if dns.calls.Load() != 1 {
		t.Errorf("dns calls = %d, want 1 (coalesced)", dns.calls.Load())
	}
	if fetcher.calls.Load() != 2 {
		t.Errorf("fetch calls = %d, want 2 (1 cert + 1 svg)", fetcher.calls.Load())
	}
}

func TestHTTPFetcherAndSSRFPolicy(t *testing.T) {
	t.Parallel()

	pki := newTestPKI(t)
	_, _, vmcPEM := pki.issueLeaf(t, leafOptions{
		dnsNames:    []string{"brand.example"},
		compressSVG: true,
	})

	mux := http.NewServeMux()
	mux.HandleFunc("/vmc.pem", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" || r.Header.Get("Referer") != "" {
			t.Errorf("unexpected client headers forwarded: %v", r.Header)
		}
		w.Header().Set("Content-Type", "application/x-pem-file")
		_, _ = w.Write(vmcPEM)
	})
	mux.HandleFunc("/logo.svg", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", SVGContentType)
		_, _ = w.Write([]byte(validSampleSVG))
	})
	mux.HandleFunc("/big.svg", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(strings.Repeat("x", MaxSVGBytes+10)))
	})
	mux.HandleFunc("/not-found", func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	})
	mux.HandleFunc("/redirect-loop", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://"+r.Host+"/redirect-loop", http.StatusFound)
	})
	mux.HandleFunc("/redirect-http", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://"+r.Host+"/logo.svg", http.StatusFound)
	})
	mux.HandleFunc("/redirect-private", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://private.example/logo.svg", http.StatusFound)
	})
	mux.HandleFunc("/redirect-fragment", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://"+r.Host+"/logo.svg#logo", http.StatusFound)
	})

	// httptest's default TLS certificate includes example.com in its SANs.
	srv := httptest.NewUnstartedServer(mux)
	srv.EnableHTTP2 = false
	srv.StartTLS()
	t.Cleanup(srv.Close)

	srvAddr := srv.Listener.Addr().String()
	_, srvPort, err := net.SplitHostPort(srvAddr)
	if err != nil {
		t.Fatalf("split host port: %v", err)
	}
	tlsRoots := x509.NewCertPool()
	tlsRoots.AddCert(srv.Certificate())

	// Public synthetic IP 93.184.216.34 routes via custom Dial to our httptest server;
	// private.example resolves to 10.0.0.5 which outbound.Policy MUST block.
	netHook := outbound.Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			switch strings.TrimSuffix(strings.ToLower(host), ".") {
			case "example.com":
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			case "private.example":
				return []netip.Addr{netip.MustParseAddr("10.0.0.5")}, nil
			default:
				return nil, errors.New("unknown host")
			}
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, srvAddr)
		},
		RootCAs: tlsRoots,
	}

	// Intentionally pass a PrivateOrigins entry to prove HTTPFetcher strips it.
	fetcher := HTTPFetcher{
		Policy: outbound.Policy{
			PrivateOrigins: []string{fmt.Sprintf("https://private.example:%s", srvPort)},
			Network:        netHook,
		},
	}

	baseURL := fmt.Sprintf("https://example.com:%s", srvPort)

	// End-to-end Resolver with real HTTPFetcher over TLS.
	_, _, examplePEM := pki.issueLeaf(t, leafOptions{
		dnsNames:    []string{"example.com"},
		compressSVG: true,
	})
	mux.HandleFunc("/example.pem", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(examplePEM)
	})
	dns := newFakeDNS(map[string][]string{
		"default._bimi.example.com": {
			fmt.Sprintf("v=BIMI1; l=%s/logo.svg; a=%s/example.pem", baseURL, baseURL),
		},
	})
	resolver := NewResolver(Config{
		DNS:     dns,
		Fetcher: fetcher,
		Roots:   pki.roots,
		Clock:   clock.NewFake(fixtureBaseTime),
	})
	got := resolver.Lookup(t.Context(), "example.com", "")
	if got.Status != StatusVerified || got.Err != nil {
		t.Fatalf("HTTPFetcher end-to-end failed: %+v", got)
	}

	// Redirect Location with a #fragment drops the fragment and succeeds.
	if body, _, err := fetcher.Fetch(t.Context(), baseURL+"/redirect-fragment", MaxSVGBytes); err != nil || string(body) != validSampleSVG {
		t.Errorf("redirect with #fragment failed: err=%v bodyLen=%d", err, len(body))
	}

	// Security and limit cases.
	if _, _, err := fetcher.Fetch(t.Context(), fmt.Sprintf("http://example.com:%s/logo.svg", srvPort), MaxSVGBytes); !errors.Is(err, ErrFetchBlocked) {
		t.Errorf("http:// err = %v, want ErrFetchBlocked", err)
	}
	if _, _, err := fetcher.Fetch(t.Context(), fmt.Sprintf("https://private.example:%s/logo.svg", srvPort), MaxSVGBytes); !errors.Is(err, ErrFetchBlocked) {
		t.Errorf("private IP err = %v, want ErrFetchBlocked", err)
	}
	if _, _, err := fetcher.Fetch(t.Context(), "https://127.0.0.1/logo.svg", MaxSVGBytes); !errors.Is(err, ErrFetchBlocked) {
		t.Errorf("loopback literal err = %v, want ErrFetchBlocked", err)
	}
	if _, _, err := fetcher.Fetch(t.Context(), baseURL+"/redirect-http", MaxSVGBytes); !errors.Is(err, ErrFetchBlocked) {
		t.Errorf("https->http redirect err = %v, want ErrFetchBlocked", err)
	}
	if _, _, err := fetcher.Fetch(t.Context(), baseURL+"/redirect-private", MaxSVGBytes); !errors.Is(err, ErrFetchBlocked) {
		t.Errorf("redirect to private IP err = %v, want ErrFetchBlocked", err)
	}
	if _, _, err := fetcher.Fetch(t.Context(), baseURL+"/redirect-loop", MaxSVGBytes); !errors.Is(err, ErrFetchRedirects) {
		t.Errorf("redirect loop err = %v, want ErrFetchRedirects", err)
	}
	if _, _, err := fetcher.Fetch(t.Context(), baseURL+"/big.svg", MaxSVGBytes); !errors.Is(err, ErrFetchTooLarge) {
		t.Errorf("oversized SVG err = %v, want ErrFetchTooLarge", err)
	}
	if _, _, err := fetcher.Fetch(t.Context(), baseURL+"/not-found", MaxSVGBytes); !errors.Is(err, ErrFetchUnavailable) {
		t.Errorf("404 err = %v, want ErrFetchUnavailable", err)
	}
}

func TestResolverFetchesCertAndSVGConcurrently(t *testing.T) {
	t.Parallel()

	pki := newTestPKI(t)
	_, _, pemBytes := pki.issueLeaf(t, leafOptions{
		dnsNames:    []string{"example.com"},
		compressSVG: true,
	})
	dns := newFakeDNS(map[string][]string{
		"default._bimi.example.com": {
			"v=BIMI1; l=https://cdn.example.com/logo.svg; a=https://cdn.example.com/vmc.pem",
		},
	})
	fetcher := newFakeFetcher(map[string]fakeResponse{
		"https://cdn.example.com/vmc.pem":  {body: pemBytes},
		"https://cdn.example.com/logo.svg": {body: []byte(validSampleSVG), contentType: SVGContentType},
	})

	// Barrier: both cert and SVG fetches must enter Fetch concurrently before
	// either proceeds. A sequential implementation will never release the barrier.
	certEntered := make(chan struct{})
	svgEntered := make(chan struct{})
	fetcher.hook = func(ctx context.Context, rawURL string) {
		switch rawURL {
		case "https://cdn.example.com/vmc.pem":
			close(certEntered)
			select {
			case <-svgEntered:
			case <-ctx.Done():
			}
		case "https://cdn.example.com/logo.svg":
			close(svgEntered)
			select {
			case <-certEntered:
			case <-ctx.Done():
			}
		}
	}

	res := NewResolver(Config{
		DNS:     dns,
		Fetcher: fetcher,
		Roots:   pki.roots,
		Clock:   clock.NewFake(fixtureBaseTime),
	})
	got := res.Lookup(t.Context(), "example.com", "")
	if got.Status != StatusVerified || got.Err != nil {
		t.Fatalf("concurrent cert+SVG lookup failed: %+v", got)
	}
}

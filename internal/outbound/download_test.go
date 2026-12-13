package outbound

import (
	"bytes"
	"context"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func newDownloadTestPolicy(t *testing.T, srv *httptest.Server, answers map[string][]string, extraPrivateOrigins ...string) (Policy, *atomic.Int32) {
	t.Helper()
	roots := x509.NewCertPool()
	roots.AddCert(srv.Certificate())
	var dials atomic.Int32
	policy := Policy{
		PrivateOrigins: extraPrivateOrigins,
		Network: Network{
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
				return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
			},
		},
	}
	return policy, &dials
}

func TestDownloadClientEnforcesHTTPSOnlyAndSSRF(t *testing.T) {
	t.Parallel()

	var cdnAuthHeader, cdnCookieHeader, cdnRefererHeader atomic.Value
	payload := bytes.Repeat([]byte("GGUF-model-bytes-"), 2048)

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redirect-cdn":
			http.Redirect(w, r, "https://cdn.example.com/model.gguf", http.StatusFound)
		case "/model.gguf":
			cdnAuthHeader.Store(r.Header.Get("Authorization"))
			cdnCookieHeader.Store(r.Header.Get("Cookie"))
			cdnRefererHeader.Store(r.Header.Get("Referer"))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(payload)
		case "/redirect-http-downgrade":
			http.Redirect(w, r, "http://cdn.example.com/model.gguf", http.StatusFound)
		case "/redirect-private":
			http.Redirect(w, r, "https://lan.example.com/secret", http.StatusFound)
		case "/redirect-loopback":
			http.Redirect(w, r, "https://127.0.0.1/secret", http.StatusFound)
		case "/redirect-metadata":
			http.Redirect(w, r, "https://169.254.169.254/latest/meta-data", http.StatusFound)
		case "/redirect-loop":
			http.Redirect(w, r, "https://hf.example.com/redirect-loop", http.StatusFound)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	answers := map[string][]string{
		"hf.example.com.":    {"93.184.216.34"},
		"cdn.example.com.":   {"93.184.216.35"},
		"lan.example.com.":   {"192.168.1.50"},
		"cgnat.example.com.": {"100.64.0.10"},
	}
	// Populate PrivateOrigins on Policy to verify DownloadClient NEVER relaxes
	// private-IP SSRF protections for model downloads.
	policy, dials := newDownloadTestPolicy(t, srv, answers, "https://lan.example.com", "https://cgnat.example.com")
	client := policy.DownloadClient(DownloadClientOptions{MaxRedirects: 3})

	if client.Timeout != 0 {
		t.Fatalf("DownloadClient.Timeout = %v, want 0 (no hardcoded total timeout)", client.Timeout)
	}

	// 1. Valid HTTPS cross-origin redirect succeeds and strips sensitive headers.
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://hf.example.com/redirect-cdn", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer top-secret")
	req.Header.Set("Cookie", "session=secret")
	req.Header.Set("Referer", "https://hf.example.com/private")

	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("valid HTTPS redirect failed: %v", err)
	}
	got, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("body length = %d, want %d", len(got), len(payload))
	}
	if auth, _ := cdnAuthHeader.Load().(string); auth != "" {
		t.Errorf("Authorization leaked across redirect: %q", auth)
	}
	if cookie, _ := cdnCookieHeader.Load().(string); cookie != "" {
		t.Errorf("Cookie leaked across redirect: %q", cookie)
	}
	if ref, _ := cdnRefererHeader.Load().(string); ref != "" {
		t.Errorf("Referer leaked across redirect: %q", ref)
	}

	// 2. Plain HTTP initial requests and private/loopback/metadata targets are blocked before dialing.
	beforeBlocked := dials.Load()
	for _, raw := range []string{
		"http://hf.example.com/model.gguf",
		"https://lan.example.com/model.gguf",
		"https://cgnat.example.com/model.gguf",
		"https://127.0.0.1/model.gguf",
		"https://10.0.0.5/model.gguf",
		"https://169.254.169.254/latest/meta-data",
		"https://localhost/model.gguf",
		"https://ollama:11434/model.gguf",
	} {
		r, err := http.NewRequestWithContext(t.Context(), http.MethodGet, raw, nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := client.Do(r)
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, ErrDestination) {
			t.Errorf("GET %q err = %v, want ErrDestination", raw, err)
		}
	}
	if dials.Load() != beforeBlocked {
		t.Errorf("blocked targets triggered %d dials, want 0", dials.Load()-beforeBlocked)
	}

	// 3. Redirects to HTTP, private LAN (even if in PrivateOrigins), loopback, and metadata are blocked.
	for _, path := range []string{
		"/redirect-http-downgrade",
		"/redirect-private",
		"/redirect-loopback",
		"/redirect-metadata",
	} {
		r, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://hf.example.com"+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := client.Do(r)
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, ErrDestination) {
			t.Errorf("redirect %q err = %v, want ErrDestination", path, err)
		}
	}

	// 4. Redirect cap is enforced.
	r, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://hf.example.com/redirect-loop", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err = client.Do(r)
	if resp != nil {
		_ = resp.Body.Close()
	}
	if err == nil || !strings.Contains(err.Error(), "redirected too many times") {
		t.Errorf("redirect loop err = %v, want redirect cap error", err)
	}
}

func TestDownloadClientIdleTimeoutAndContextCancellation(t *testing.T) {
	t.Parallel()

	chunk1 := []byte("chunk-one-")
	chunk2 := []byte("chunk-two-")
	releaseSecondChunk := make(chan struct{})
	stallStarted := make(chan struct{})
	cancelStarted := make(chan struct{})

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		switch r.URL.Path {
		case "/stream-ok":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(chunk1)
			if flusher != nil {
				flusher.Flush()
			}
			select {
			case <-releaseSecondChunk:
			case <-r.Context().Done():
				return
			}
			_, _ = w.Write(chunk2)
			if flusher != nil {
				flusher.Flush()
			}
		case "/stream-stall":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(chunk1)
			if flusher != nil {
				flusher.Flush()
			}
			close(stallStarted)
			<-r.Context().Done()
		case "/stream-cancel":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(chunk1)
			if flusher != nil {
				flusher.Flush()
			}
			close(cancelStarted)
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	policy, _ := newDownloadTestPolicy(t, srv, map[string][]string{
		"hf.example.com.": {"93.184.216.34"},
	})

	// 1. Active streaming succeeds when chunks keep arriving.
	activeClient := policy.DownloadClient(DownloadClientOptions{
		ResponseHeaderTimeout: 5 * time.Second,
		ReadIdleTimeout:       5 * time.Second,
	})
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://hf.example.com/stream-ok", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := activeClient.Do(req)
	if err != nil {
		t.Fatalf("stream-ok Do: %v", err)
	}
	buf := make([]byte, len(chunk1))
	if _, err := io.ReadFull(resp.Body, buf); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("read chunk1: %v", err)
	}
	close(releaseSecondChunk)
	rest, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read chunk2: %v", err)
	}
	if string(buf)+string(rest) != string(chunk1)+string(chunk2) {
		t.Fatalf("streamed = %q, want %q", string(buf)+string(rest), string(chunk1)+string(chunk2))
	}

	// 2. Stalled stream aborts on per-read idle timeout.
	idleClient := policy.DownloadClient(DownloadClientOptions{
		ResponseHeaderTimeout: 5 * time.Second,
		ReadIdleTimeout:       75 * time.Millisecond,
	})
	req, err = http.NewRequestWithContext(t.Context(), http.MethodGet, "https://hf.example.com/stream-stall", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err = idleClient.Do(req)
	if err != nil {
		t.Fatalf("stream-stall Do: %v", err)
	}
	first := make([]byte, len(chunk1))
	if _, err := io.ReadFull(resp.Body, first); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("read first chunk before stall: %v", err)
	}
	<-stallStarted
	_, readErr := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if !errors.Is(readErr, ErrDownloadIdleTimeout) || !errors.Is(readErr, context.DeadlineExceeded) {
		t.Fatalf("stalled stream err = %v, want ErrDownloadIdleTimeout / context.DeadlineExceeded", readErr)
	}

	// 3. Request context cancellation aborts promptly with context.Canceled (not idle timeout).
	cancelCtx, cancel := context.WithCancel(t.Context())
	req, err = http.NewRequestWithContext(cancelCtx, http.MethodGet, "https://hf.example.com/stream-cancel", nil)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	resp, err = activeClient.Do(req)
	if err != nil {
		cancel()
		t.Fatalf("stream-cancel Do: %v", err)
	}
	first = make([]byte, len(chunk1))
	if _, err := io.ReadFull(resp.Body, first); err != nil {
		cancel()
		_ = resp.Body.Close()
		t.Fatalf("read first chunk before cancel: %v", err)
	}
	<-cancelStarted
	cancel()
	_, cancelErr := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if !errors.Is(cancelErr, context.Canceled) {
		t.Fatalf("cancelled stream err = %v, want context.Canceled", cancelErr)
	}
	if errors.Is(cancelErr, ErrDownloadIdleTimeout) {
		t.Fatalf("cancelled stream misclassified as ErrDownloadIdleTimeout: %v", cancelErr)
	}
}

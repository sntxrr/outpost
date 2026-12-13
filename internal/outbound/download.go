package outbound

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// DefaultDownloadResponseHeaderTimeout bounds how long a streaming download
	// waits for response headers on each hop.
	DefaultDownloadResponseHeaderTimeout = 30 * time.Second
	// DefaultDownloadReadIdleTimeout bounds how long a streaming download may
	// block waiting for the next chunk of response body bytes before aborting.
	DefaultDownloadReadIdleTimeout = 30 * time.Second
	// DefaultDownloadMaxRedirects bounds HTTPS redirect hops for streaming
	// downloads (e.g., Hugging Face resolve -> LFS CDN -> signed object URL).
	DefaultDownloadMaxRedirects = 5

	downloadTLSHandshakeTimeout = 10 * time.Second
)

// ErrDownloadIdleTimeout is returned when a streaming download stalls without
// receiving body bytes for longer than ReadIdleTimeout.
var ErrDownloadIdleTimeout = fmt.Errorf("download read idle timeout: %w", context.DeadlineExceeded)

// DownloadClientOptions tunes timeouts and redirect limits for streaming
// outbound HTTPS downloads (such as curated AI model files). Zero values use
// safe defaults.
type DownloadClientOptions struct {
	ResponseHeaderTimeout time.Duration
	ReadIdleTimeout       time.Duration
	MaxRedirects          int
}

func downloadRequestURL(u *url.URL) (*url.URL, error) {
	if u == nil {
		return nil, ErrURL
	}
	vetted, err := RequestURL(u)
	if err != nil {
		return nil, err
	}
	if vetted.Scheme != "https" {
		return nil, ErrDestination
	}
	return vetted, nil
}

// DownloadClient returns a streaming HTTPS-only HTTP client for large public
// artifact downloads (such as curated GGUF models). Unlike Policy.Client(), it
// imposes no hardcoded total transfer timeout (http.Client.Timeout == 0) so
// multi-hundred-MiB downloads succeed on slow links while still bounding stall
// times via ResponseHeaderTimeout, per-read idle timeouts, and request context
// cancellation.
//
// SSRF protections are enforced unconditionally:
//   - HTTPS-only on the initial request and every redirect hop
//   - Never allows loopback, private LAN, CGNAT, link-local, metadata, or
//     single-label hosts (even if PrivateOrigins is configured on p)
//   - Vets every resolved IP at dial time and strips sensitive headers across origins
func (p Policy) DownloadClient(opts DownloadClientOptions) *http.Client {
	respHeaderTimeout := opts.ResponseHeaderTimeout
	if respHeaderTimeout <= 0 {
		respHeaderTimeout = DefaultDownloadResponseHeaderTimeout
	}
	readIdleTimeout := opts.ReadIdleTimeout
	if readIdleTimeout <= 0 {
		readIdleTimeout = DefaultDownloadReadIdleTimeout
	}
	maxRedirects := opts.MaxRedirects
	if maxRedirects <= 0 {
		maxRedirects = DefaultDownloadMaxRedirects
	}

	// Curated model downloads are always public HTTPS targets; never inherit
	// Admin-approved PrivateOrigins or PrivateHosts.
	publicPolicy := Policy{Network: p.Network}

	baseTransport := &http.Transport{
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			// Offer HTTP/1.1 only so per-request Transport.Clone() never negotiates
			// h2 without an HTTP/2 handler attached.
			NextProtos: []string{"http/1.1"},
			RootCAs:    publicPolicy.Network.RootCAs,
		},
		DisableKeepAlives:      true,
		MaxResponseHeaderBytes: 32 << 10,
		TLSHandshakeTimeout:    downloadTLSHandshakeTimeout,
		ResponseHeaderTimeout:  respHeaderTimeout,
	}

	return &http.Client{
		// No total client timeout; bounded by ResponseHeaderTimeout,
		// per-read idle timeouts, and caller context cancellation.
		Timeout: 0,
		Transport: &downloadTransport{
			policy:          publicPolicy,
			transport:       baseTransport,
			readIdleTimeout: readIdleTimeout,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > maxRedirects {
				return errors.New("The download redirected too many times.")
			}
			if req.Method != http.MethodGet && req.Method != http.MethodHead {
				return ErrDestination
			}
			initial, err := downloadRequestURL(via[0].URL)
			if err != nil {
				return err
			}
			prev, err := downloadRequestURL(via[len(via)-1].URL)
			if err != nil {
				return err
			}
			target, err := downloadRequestURL(req.URL)
			if err != nil {
				return err
			}
			req.Header.Del("Referer")
			if Origin(initial) != Origin(target) || Origin(prev) != Origin(target) {
				req.Header.Del("Authorization")
				req.Header.Del("Cookie")
				req.Header.Del("Cookie2")
			}
			return nil
		},
	}
}

type downloadTransport struct {
	policy          Policy
	transport       *http.Transport
	readIdleTimeout time.Duration
}

func (t *downloadTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Host != "" && req.Host != req.URL.Host {
		return nil, ErrDestination
	}
	if req.Method != http.MethodGet && req.Method != http.MethodHead {
		return nil, ErrDestination
	}
	u, err := downloadRequestURL(req.URL)
	if err != nil {
		return nil, err
	}

	streamCtx, cancelStream := context.WithCancel(req.Context())
	var (
		connMu     sync.Mutex
		activeConn net.Conn
	)

	transport := t.transport.Clone()
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		_, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		ips, err := t.policy.addresses(ctx, u)
		if err != nil {
			return nil, err
		}
		conn, err := t.policy.dialAddresses(ctx, network, ips, port, func(ip netip.Addr) bool {
			return allowedIP(ip, false)
		})
		if err != nil {
			return nil, err
		}
		connMu.Lock()
		activeConn = conn
		connMu.Unlock()
		return conn, nil
	}

	cloned := req.Clone(streamCtx)
	cloned.URL = u
	cloned.Host = u.Host
	cloned.Header.Del("Referer")

	resp, err := transport.RoundTrip(cloned)
	if err != nil {
		cancelStream()
		return nil, err
	}

	abort := func() {
		cancelStream()
		connMu.Lock()
		conn := activeConn
		connMu.Unlock()
		if conn != nil {
			_ = conn.SetReadDeadline(time.Now())
		}
	}

	resp.Body = &idleTimeoutReadCloser{
		rc:          resp.Body,
		idleTimeout: t.readIdleTimeout,
		abort:       abort,
		cancel:      cancelStream,
	}
	return resp, nil
}

type idleTimeoutReadCloser struct {
	rc          io.ReadCloser
	idleTimeout time.Duration
	abort       func()
	cancel      context.CancelFunc
	timedOut    atomic.Bool
	closed      atomic.Bool
}

func (r *idleTimeoutReadCloser) Read(p []byte) (int, error) {
	var timer *time.Timer
	if r.idleTimeout > 0 {
		timer = time.AfterFunc(r.idleTimeout, func() {
			if r.closed.Load() {
				return
			}
			r.timedOut.Store(true)
			r.abort()
		})
	}
	n, err := r.rc.Read(p)
	if timer != nil {
		timer.Stop()
	}
	if r.timedOut.Load() && err != nil && !errors.Is(err, io.EOF) {
		return n, ErrDownloadIdleTimeout
	}
	return n, err
}

func (r *idleTimeoutReadCloser) Close() error {
	r.closed.Store(true)
	err := r.rc.Close()
	r.cancel()
	return err
}

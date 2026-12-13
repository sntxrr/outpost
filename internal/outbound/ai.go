package outbound

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

// AIURL validates and normalizes an Admin-configured AI endpoint base URL under
// Option B destination rules. It accepts:
//   - Same-host loopback endpoints (127.0.0.0/8, ::1, localhost, *.localhost)
//   - Explicit single-label Docker service hostnames (such as http://ollama:11434),
//     which still require an exact match in Admin-approved PrivateOrigins at request time
//   - Multi-label DNS hostnames (public APIs, or LAN hosts approved in PrivateOrigins)
//   - Public global-unicast IP literals
//
// Raw private LAN/CGNAT IP literals, link-local/cloud metadata hosts and IPs,
// credentials in URLs, query strings, and fragments are always rejected.
func AIURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || strings.ContainsFunc(raw, unicode.IsControl) {
		return nil, ErrURL
	}
	u, err := parseAIURL(raw, false)
	if err != nil {
		return nil, err
	}
	if u.RawQuery != "" || u.ForceQuery {
		return nil, ErrURL
	}
	return u, nil
}

func parseAIURL(raw string, dropFragment bool) (*url.URL, error) {
	if !dropFragment && strings.Contains(raw, "#") {
		return nil, ErrURL
	}
	u, err := url.Parse(raw)
	if err != nil || u.Opaque != "" || (u.Scheme != "http" && u.Scheme != "https") ||
		u.User != nil || u.Host == "" {
		return nil, ErrURL
	}
	if dropFragment {
		u.Fragment, u.RawFragment = "", ""
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	ip, ipErr := netip.ParseAddr(host)
	if ipErr == nil {
		if !isLoopbackIP(ip) && !allowedIP(ip, false) {
			return nil, ErrDestination
		}
		host = ip.Unmap().String()
	} else if !isAILoopbackHostname(host) && !isAllowedHostname(host) && !isSingleLabelDockerHost(host) {
		return nil, ErrDestination
	}
	port := u.Port()
	if port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return nil, ErrURL
		}
		port = strconv.FormatUint(n, 10)
	}
	if (u.Scheme == "http" && port == "80") || (u.Scheme == "https" && port == "443") {
		port = ""
	}
	u.Host = host
	if port != "" {
		u.Host = net.JoinHostPort(host, port)
	} else if ipErr == nil && ip.Unmap().Is6() {
		u.Host = "[" + host + "]"
	}
	return u, nil
}

func isAILoopbackHostname(host string) bool {
	if host == "localhost" {
		return true
	}
	return len(host) <= 253 && strings.HasSuffix(host, ".localhost") && dnsName.MatchString(host)
}

// IsAILoopbackURL reports whether u targets a same-host loopback address
// (127.0.0.0/8, ::1, localhost, or *.localhost).
func IsAILoopbackURL(u *url.URL) bool {
	if u == nil {
		return false
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if ip, err := netip.ParseAddr(host); err == nil {
		return isLoopbackIP(ip)
	}
	return isAILoopbackHostname(host)
}

// DetectRemotePublicAIHost reports whether raw targets a public (non-loopback,
// non-private) remote AI host, meaning Note, Drive, and Email text leaves the
// Instance over the public internet. When raw matches an Admin-approved private
// origin, it resolves DNS via policy so an accidentally allowlisted public host
// still triggers the warning and DNS failures are surfaced rather than silently
// treated as private.
func DetectRemotePublicAIHost(ctx context.Context, raw string, policy Policy) (bool, error) {
	u, err := AIURL(raw)
	if err != nil {
		return false, err
	}
	if IsAILoopbackURL(u) {
		return false, nil
	}
	host := u.Hostname()
	if ip, err := netip.ParseAddr(host); err == nil {
		return allowedIP(ip, false), nil
	}
	if !policy.allowsPrivateOrigin(u) {
		return strings.Contains(host, "."), nil
	}
	lookupName := host
	if strings.Contains(host, ".") {
		lookupName = host + "."
	}
	ips, err := policy.lookupIP(ctx, "ip", lookupName)
	if err != nil || len(ips) == 0 {
		return false, errors.New("Could not resolve the AI host.")
	}
	for _, ip := range ips {
		if allowedIP(ip, false) {
			return true, nil
		}
	}
	return false, nil
}

// ClassifyAIDestinationBlock inspects why a non-loopback AI URL failed with
// ErrDestination under policy. It reports:
//   - privateOriginBlocked: true when adding origin to Admin PrivateOrigins
//     would allow the connection (either an unapproved single-label Docker host
//     or a multi-label DNS name whose resolved IPs are all allowed once
//     allowPrivate is enabled, with at least one private/CGNAT IP).
//   - insecureHTTPWithKey: true when the block is due to sending an API key
//     over plain http:// to a non-private, unapproved host.
//   - origin: the normalized PrivateOrigin string when privateOriginBlocked is true.
func ClassifyAIDestinationBlock(ctx context.Context, raw string, hasAPIKey bool, policy Policy) (privateOriginBlocked bool, insecureHTTPWithKey bool, origin string) {
	u, err := AIURL(raw)
	if err != nil || IsAILoopbackURL(u) {
		return false, false, ""
	}
	host := u.Hostname()
	if ip, ipErr := netip.ParseAddr(host); ipErr == nil {
		if u.Scheme == "http" && hasAPIKey && allowedIP(ip, false) {
			return false, true, ""
		}
		return false, false, ""
	}
	privOrigin, privErr := PrivateOrigin(Origin(u))
	if privErr != nil {
		return false, false, ""
	}
	if policy.allowsPrivateOrigin(u) {
		// Already approved; ErrDestination came from a blocked IP (e.g. metadata/loopback) or redirect.
		return false, false, ""
	}
	if !strings.Contains(host, ".") {
		// Unapproved single-label Docker service name (such as http://ollama:11434).
		return true, false, privOrigin
	}
	ips, lookupErr := policy.lookupIP(ctx, "ip", host+".")
	if lookupErr != nil || len(ips) == 0 {
		if u.Scheme == "http" && hasAPIKey {
			return false, true, ""
		}
		return false, false, ""
	}
	allAllowedWithPrivate := true
	hasPrivateIP := false
	allPublic := true
	for _, ip := range ips {
		if !allowedIP(ip, true) {
			allAllowedWithPrivate = false
		}
		if !allowedIP(ip, false) {
			allPublic = false
			if allowedIP(ip, true) {
				hasPrivateIP = true
			}
		}
	}
	if allAllowedWithPrivate && hasPrivateIP {
		return true, false, privOrigin
	}
	if allPublic && u.Scheme == "http" && hasAPIKey {
		return false, true, ""
	}
	return false, false, ""
}

// DialAILoopback opens a TCP connection strictly to loopback addresses
// (127.0.0.0/8, ::1, localhost, or *.localhost) for Admin-configured AI
// endpoints. Any non-loopback host or resolved IP is refused at dial time.
func (p Policy) DialAILoopback(ctx context.Context, network, address string) (net.Conn, error) {
	ipNet, err := ipNetworkForTCP(network)
	if err != nil {
		return nil, err
	}
	host, port, err := parseHostPort(address)
	if err != nil {
		return nil, err
	}
	if ip, ipErr := netip.ParseAddr(host); ipErr == nil {
		if !isLoopbackIP(ip) {
			return nil, ErrDestination
		}
		return p.dialAddresses(ctx, network, []netip.Addr{ip}, port, isLoopbackIP)
	}
	if !isAILoopbackHostname(host) {
		return nil, ErrDestination
	}
	lookupName := host
	if strings.Contains(host, ".") {
		lookupName = host + "."
	}
	ips, err := p.lookupIP(ctx, ipNet, lookupName)
	if err != nil || len(ips) == 0 {
		return nil, errors.New("Could not resolve the local AI host.")
	}
	for _, ip := range ips {
		if !isLoopbackIP(ip) {
			return nil, ErrDestination
		}
	}
	return p.dialAddresses(ctx, network, ips, port, isLoopbackIP)
}

func aiLoopbackRequestURL(u *url.URL) (*url.URL, error) {
	if u == nil {
		return nil, ErrURL
	}
	vetted, err := parseAIURL(u.String(), true)
	if err != nil {
		return nil, err
	}
	if !IsAILoopbackURL(vetted) {
		return nil, ErrDestination
	}
	return vetted, nil
}

// AILoopbackClient returns a dedicated keep-alive HTTP client strictly for
// Admin-configured loopback AI endpoints (127.0.0.1, ::1, localhost). It
// refuses all non-loopback targets and blocks every cross-origin redirect.
// Callers supply per-request interactive or batch timeouts via context.
func (p Policy) AILoopbackClient() *http.Client {
	base := &http.Transport{
		TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: p.Network.RootCAs},
		DisableKeepAlives:      false,
		MaxIdleConns:           16,
		MaxIdleConnsPerHost:    8,
		IdleConnTimeout:        90 * time.Second,
		MaxResponseHeaderBytes: 32 << 10,
		TLSHandshakeTimeout:    defaultTLSHandshakeTimeout,
		DialContext:            p.DialAILoopback,
	}
	return &http.Client{
		Transport: &aiLoopbackTransport{transport: base},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 3 {
				return errors.New("The AI endpoint redirected too many times.")
			}
			previous := via[len(via)-1].URL
			if previous.Scheme == "https" && req.URL.Scheme != "https" {
				return ErrDestination
			}
			initial, err := aiLoopbackRequestURL(via[0].URL)
			if err != nil {
				return err
			}
			target, err := aiLoopbackRequestURL(req.URL)
			if err != nil {
				return err
			}
			if Origin(initial) != Origin(target) {
				return ErrDestination
			}
			return nil
		},
	}
}

type aiLoopbackTransport struct {
	transport *http.Transport
}

func (t *aiLoopbackTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Host != "" && req.Host != req.URL.Host {
		return nil, ErrDestination
	}
	u, err := aiLoopbackRequestURL(req.URL)
	if err != nil {
		return nil, err
	}
	cloned := req.Clone(req.Context())
	cloned.URL = u
	cloned.Host = u.Host
	cloned.Header.Del("Referer")
	return t.transport.RoundTrip(cloned)
}

func (t *aiLoopbackTransport) CloseIdleConnections() {
	t.transport.CloseIdleConnections()
}

type aiDialCtxKey struct{}

type aiDialRequest struct {
	policy       Policy
	url          *url.URL
	allowPrivate bool
}

// NewAIExternalClient returns a dedicated keep-alive HTTP client for external
// (non-loopback) Admin-configured AI endpoints under Option B rules. When
// loadPrivateOrigins is non-nil, it is called on every request so newly
// approved or revoked Admin private origins take effect immediately without
// restarting (swapping to a fresh transport pool whenever the allowlist changes
// so an in-flight connection from an earlier allowlist can never be reused).
// Loopback addresses, raw private IP literals, cloud metadata hosts/IPs, and
// all cross-origin redirects are always blocked. Callers supply per-request
// interactive or batch timeouts via context.
func NewAIExternalClient(network Network, loadPrivateOrigins func(context.Context) ([]string, error)) *http.Client {
	rt := &aiExternalTransport{
		network:            network,
		loadPrivateOrigins: loadPrivateOrigins,
	}
	rt.transport = rt.newTransport()
	return &http.Client{
		Transport: rt,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 3 {
				return errors.New("The AI endpoint redirected too many times.")
			}
			previous := via[len(via)-1].URL
			if previous.Scheme == "https" && req.URL.Scheme != "https" {
				return ErrDestination
			}
			policy, _, err := rt.policyForRequest(req.Context())
			if err != nil {
				return err
			}
			initial, err := policy.requestURL(via[0].URL)
			if err != nil {
				return err
			}
			target, err := policy.requestURL(req.URL)
			if err != nil {
				return err
			}
			if Origin(initial) != Origin(target) {
				return ErrDestination
			}
			return nil
		},
	}
}

type aiExternalTransport struct {
	network            Network
	loadPrivateOrigins func(context.Context) ([]string, error)

	mu            sync.Mutex
	transport     *http.Transport
	hasOriginsKey bool
	lastOrigins   string
}

func (t *aiExternalTransport) newTransport() *http.Transport {
	base := &http.Transport{
		TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: t.network.RootCAs},
		DisableKeepAlives:      false,
		MaxIdleConns:           16,
		MaxIdleConnsPerHost:    8,
		IdleConnTimeout:        90 * time.Second,
		MaxResponseHeaderBytes: 32 << 10,
		TLSHandshakeTimeout:    defaultTLSHandshakeTimeout,
	}
	base.DialContext = func(ctx context.Context, netName, address string) (net.Conn, error) {
		dr, ok := ctx.Value(aiDialCtxKey{}).(aiDialRequest)
		if !ok {
			return nil, ErrDestination
		}
		_, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		ips, err := dr.policy.addresses(ctx, dr.url)
		if err != nil {
			return nil, err
		}
		return dr.policy.dialAddresses(ctx, netName, ips, port, func(ip netip.Addr) bool {
			return allowedIP(ip, dr.allowPrivate)
		})
	}
	return base
}

func (t *aiExternalTransport) policyForRequest(ctx context.Context) (Policy, *http.Transport, error) {
	var origins []string
	if t.loadPrivateOrigins != nil {
		loaded, err := t.loadPrivateOrigins(ctx)
		if err != nil {
			return Policy{}, nil, err
		}
		origins = loaded
	}
	key := canonicalOriginsKey(origins)
	var oldTransport *http.Transport
	t.mu.Lock()
	if t.hasOriginsKey && key != t.lastOrigins {
		oldTransport = t.transport
		t.transport = t.newTransport()
	}
	t.lastOrigins = key
	t.hasOriginsKey = true
	tr := t.transport
	t.mu.Unlock()
	if oldTransport != nil {
		oldTransport.CloseIdleConnections()
	}
	return Policy{
		PrivateOrigins: origins,
		Network:        t.network,
	}, tr, nil
}

func canonicalOriginsKey(origins []string) string {
	if len(origins) == 0 {
		return ""
	}
	norm := make([]string, 0, len(origins))
	for _, raw := range origins {
		if o, err := PrivateOrigin(strings.TrimSpace(raw)); err == nil {
			norm = append(norm, o)
		}
	}
	slices.Sort(norm)
	norm = slices.Compact(norm)
	return strings.Join(norm, "\n")
}

func (t *aiExternalTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Host != "" && req.Host != req.URL.Host {
		return nil, ErrDestination
	}
	policy, tr, err := t.policyForRequest(req.Context())
	if err != nil {
		return nil, err
	}
	u, err := policy.requestURL(req.URL)
	if err != nil {
		return nil, err
	}
	allowPrivate := policy.allowsPrivateOrigin(u)
	// Never transmit API credentials in plaintext over HTTP to a public remote host.
	if u.Scheme == "http" && !allowPrivate && req.Header.Get("Authorization") != "" {
		return nil, ErrDestination
	}
	dialCtx := context.WithValue(req.Context(), aiDialCtxKey{}, aiDialRequest{
		policy:       policy,
		url:          u,
		allowPrivate: allowPrivate,
	})
	cloned := req.Clone(dialCtx)
	cloned.URL = u
	cloned.Host = u.Host
	cloned.Header.Del("Referer")
	return tr.RoundTrip(cloned)
}

func (t *aiExternalTransport) CloseIdleConnections() {
	t.mu.Lock()
	tr := t.transport
	t.mu.Unlock()
	if tr != nil {
		tr.CloseIdleConnections()
	}
}

// Package outbound applies the Instance destination policy to provider HTTP,
// TCP, TLS, and Local bridge connections.
package outbound

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var ErrDestination = errors.New("The provider destination is blocked by the Instance outbound policy.")
var ErrURL = errors.New("Enter an absolute HTTP or HTTPS URL without credentials or a fragment.")
var ErrAddress = errors.New("Enter a valid host name or IP address and port.")

var dnsName = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)
var singleLabelDNS = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

// Network allows integration tests to supply deterministic DNS, a local
// socket, and optional test root CAs for a vetted address. Production always
// uses the system network and system root CAs.
type Network struct {
	LookupIP func(context.Context, string, string) ([]netip.Addr, error)
	Dial     func(context.Context, string, string) (net.Conn, error)
	// LookupSRV answers DNS SRV queries (service, proto, name) the way
	// net.Resolver.LookupSRV does.
	LookupSRV func(context.Context, string, string, string) (string, []*net.SRV, error)
	RootCAs   *x509.CertPool
}

func URL(raw string) (*url.URL, error) {
	return parseURL(raw, false)
}

func parseURL(raw string, allowSingleLabel bool) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Opaque != "" || (u.Scheme != "http" && u.Scheme != "https") ||
		u.User != nil || u.Host == "" || strings.Contains(raw, "#") {
		return nil, ErrURL
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	ip, ipErr := netip.ParseAddr(host)
	if ipErr == nil {
		if !allowedIP(ip, false) {
			return nil, ErrDestination
		}
		host = ip.Unmap().String()
	} else if !isAllowedHostname(host) && (!allowSingleLabel || !isSingleLabelDockerHost(host)) {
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

// RequestURL vets the URL of an outgoing request. A fragment is never sent,
// so one in a redirect Location is dropped rather than rejected.
func RequestURL(u *url.URL) (*url.URL, error) {
	clean := *u
	clean.Fragment, clean.RawFragment = "", ""
	return URL(clean.String())
}

// FeedURL accepts the webcal:// and webcals:// links that "Subscribe" buttons
// hand out and fetches them over HTTPS.
func FeedURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	for _, scheme := range []string{"webcals://", "webcal://"} {
		if len(raw) > len(scheme) && strings.EqualFold(raw[:len(scheme)], scheme) {
			raw = "https://" + raw[len(scheme):]
			break
		}
	}
	return URL(raw)
}

func Origin(u *url.URL) string { return u.Scheme + "://" + u.Host }

// PrivateOrigin accepts a named, exact origin, including scheme and port.
// Explicit single-label Docker service hostnames (such as http://ollama:11434)
// are accepted here without relaxing URL, FeedURL, or PrivateHostPort globally.
func PrivateOrigin(raw string) (string, error) {
	u, err := parseURL(raw, true)
	if err != nil {
		return "", err
	}
	if _, err := netip.ParseAddr(u.Hostname()); err == nil || u.RawQuery != "" || u.ForceQuery ||
		(u.EscapedPath() != "" && u.EscapedPath() != "/") {
		return "", errors.New("Approved private origins must use a DNS name and may include a port.")
	}
	return Origin(u), nil
}

// PrivateHostPort accepts an exact named TCP/TLS host:port approval (for
// example "mail.lan.example:993") for non-HTTP protocols such as IMAP, SMTP,
// and POP3. IP literals and reserved local/metadata names are rejected.
func PrivateHostPort(raw string) (string, error) {
	host, port, err := parseHostPort(raw)
	if err != nil {
		return "", errors.New("Approved private hosts must use a DNS name and explicit port.")
	}
	if _, err := netip.ParseAddr(host); err == nil || !isAllowedHostname(host) {
		return "", errors.New("Approved private hosts must use a DNS name and explicit port.")
	}
	return net.JoinHostPort(host, port), nil
}

// Special-use address blocks that can otherwise pass IsGlobalUnicast.
// https://www.iana.org/assignments/iana-ipv4-special-registry/
// https://www.iana.org/assignments/iana-ipv6-special-registry/
var blockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.100.100.200/32"), // Alibaba Cloud metadata inside CGNAT space
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.31.196.0/24"),
	netip.MustParsePrefix("192.52.193.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("192.175.48.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("168.63.129.16/32"), // Azure platform virtual IP
	netip.MustParsePrefix("fd00:ec2::254/128"),
	netip.MustParsePrefix("fd20:ce::254/128"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("2620:4f:8000::/48"),
	netip.MustParsePrefix("3fff::/20"),
}

var globalIPv6 = netip.MustParsePrefix("2000::/3")

// sharedAddressSpace (RFC 6598) carries Tailscale and other overlay networks,
// so an Admin can approve it like a private LAN address.
var sharedAddressSpace = netip.MustParsePrefix("100.64.0.0/10")

func allowedIP(ip netip.Addr, allowPrivate bool) bool {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.Zone() != "" {
		return false
	}
	for _, blocked := range blockedPrefixes {
		if blocked.Contains(ip) {
			return false
		}
	}
	if ip.IsPrivate() || sharedAddressSpace.Contains(ip) {
		return allowPrivate
	}
	return ip.Is4() || globalIPv6.Contains(ip)
}

func isLoopbackIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsValid() && ip.Zone() == "" && ip.IsLoopback()
}

func ipNetworkForTCP(network string) (string, error) {
	switch network {
	case "tcp":
		return "ip", nil
	case "tcp4":
		return "ip4", nil
	case "tcp6":
		return "ip6", nil
	default:
		return "", ErrAddress
	}
}

func parseHostPort(address string) (host, port string, err error) {
	rawHost, rawPort, err := net.SplitHostPort(strings.TrimSpace(address))
	if err != nil || rawHost == "" || rawPort == "" {
		return "", "", ErrAddress
	}
	n, err := strconv.ParseUint(rawPort, 10, 16)
	if err != nil || n == 0 {
		return "", "", ErrAddress
	}
	host = strings.ToLower(strings.TrimSuffix(rawHost, "."))
	if host == "" {
		return "", "", ErrAddress
	}
	return host, strconv.FormatUint(n, 10), nil
}

func isAllowedHostname(host string) bool {
	if len(host) > 253 || !dnsName.MatchString(host) {
		return false
	}
	if strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".localdomain") ||
		host == "metadata.google.internal" || host == "instance-data.ec2.internal" {
		return false
	}
	return true
}

func isSingleLabelDockerHost(host string) bool {
	if !singleLabelDNS.MatchString(host) {
		return false
	}
	switch host {
	case "localhost", "localdomain", "metadata", "instance-data", "wpad", "broadcasthost":
		return false
	}
	hasLetter := false
	for i := 0; i < len(host); i++ {
		if host[i] >= 'a' && host[i] <= 'z' {
			hasLetter = true
			break
		}
	}
	if !hasLetter {
		return false
	}
	if strings.HasPrefix(host, "0x") && len(host) > 2 && isAllHex(host[2:]) {
		return false
	}
	return true
}

func isAllHex(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func isLocalBridgeHostname(host string) bool {
	if host == "localhost" {
		return true
	}
	return len(host) <= 253 && dnsName.MatchString(host)
}

func dialerControl(check func(netip.Addr) bool) func(string, string, syscall.RawConn) error {
	return func(_, address string, _ syscall.RawConn) error {
		host, _, err := net.SplitHostPort(address)
		if err != nil {
			return ErrDestination
		}
		ip, err := netip.ParseAddr(host)
		if err != nil || !check(ip) {
			return ErrDestination
		}
		return nil
	}
}

const (
	defaultDialTimeout         = 5 * time.Second
	defaultTLSHandshakeTimeout = 5 * time.Second
)

type Policy struct {
	// PrivateOrigins holds Admin-approved HTTP/HTTPS origins (e.g.
	// "https://nas.lan.example:5232"). For TCP/TLS dials, only https:// entries
	// with an explicit port match the same host:port; plain http:// origins and
	// default-port web origins never grant raw TCP/TLS access.
	PrivateOrigins []string
	// PrivateHosts holds explicit host:port approvals (e.g. "mail.lan.example:993")
	// for private TCP/TLS destinations.
	PrivateHosts []string
	Network      Network
}

func (p Policy) allowsPrivateOrigin(u *url.URL) bool {
	target := Origin(u)
	for _, raw := range p.PrivateOrigins {
		if normalized, err := PrivateOrigin(strings.TrimSpace(raw)); err == nil && normalized == target {
			return true
		}
	}
	return false
}

// requestURL vets u for an HTTP request under p. Standard URLs follow
// RequestURL; a single-label Docker service hostname is accepted only when it
// matches an exact Admin-approved PrivateOrigins entry.
func (p Policy) requestURL(u *url.URL) (*url.URL, error) {
	if vetted, err := RequestURL(u); err == nil {
		return vetted, nil
	}
	clean := *u
	clean.Fragment, clean.RawFragment = "", ""
	candidate, err := parseURL(clean.String(), true)
	if err != nil {
		return nil, err
	}
	if !p.allowsPrivateOrigin(candidate) {
		return nil, ErrDestination
	}
	return candidate, nil
}

func (p Policy) allowsPrivateHostPort(host, port string) bool {
	target := net.JoinHostPort(host, port)
	for _, raw := range p.PrivateHosts {
		if normalized, err := PrivateHostPort(raw); err == nil && normalized == target {
			return true
		}
	}
	for _, raw := range p.PrivateOrigins {
		u, err := url.Parse(raw)
		if err != nil || u.Scheme != "https" || u.Port() == "" {
			continue
		}
		if strings.EqualFold(u.Hostname(), host) && u.Port() == port {
			return true
		}
	}
	return false
}

func (p Policy) lookupIP(ctx context.Context, ipNet, name string) ([]netip.Addr, error) {
	lookup := p.Network.LookupIP
	if lookup == nil {
		lookup = net.DefaultResolver.LookupNetIP
	}
	return lookup(ctx, ipNet, name)
}

func (p Policy) dialAddresses(ctx context.Context, network string, ips []netip.Addr, port string, check func(netip.Addr) bool) (net.Conn, error) {
	dial := p.Network.Dial
	if dial == nil {
		dial = (&net.Dialer{
			Timeout: defaultDialTimeout,
			Control: dialerControl(check),
		}).DialContext
	}
	var lastErr error
	for _, ip := range ips {
		if !check(ip) {
			return nil, ErrDestination
		}
		conn, err := dial(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		return nil, ErrDestination
	}
	return nil, lastErr
}

// LookupSRV looks up DNS SRV records through the policy's Network hook, or the
// system resolver. The targets it returns are names only: dialing one still
// goes through DialContext, which vets every resolved address.
func (p Policy) LookupSRV(ctx context.Context, service, proto, name string) (string, []*net.SRV, error) {
	lookup := p.Network.LookupSRV
	if lookup == nil {
		lookup = net.DefaultResolver.LookupSRV
	}
	return lookup(ctx, service, proto, name)
}

// DialContext opens a TCP connection through the Instance outbound policy and
// ProviderNetwork hook, resolving and vetting every IP address at dial time.
func (p Policy) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	ipNet, err := ipNetworkForTCP(network)
	if err != nil {
		return nil, err
	}
	host, port, err := parseHostPort(address)
	if err != nil {
		return nil, err
	}
	if ip, ipErr := netip.ParseAddr(host); ipErr == nil {
		if !allowedIP(ip, false) {
			return nil, ErrDestination
		}
		return p.dialAddresses(ctx, network, []netip.Addr{ip}, port, func(addr netip.Addr) bool {
			return allowedIP(addr, false)
		})
	}
	if !isAllowedHostname(host) {
		return nil, ErrDestination
	}
	allowPrivate := p.allowsPrivateHostPort(host, port)
	ips, err := p.lookupIP(ctx, ipNet, host+".")
	if err != nil || len(ips) == 0 {
		return nil, errors.New("Could not resolve the provider host.")
	}
	for _, ip := range ips {
		if !allowedIP(ip, allowPrivate) {
			return nil, ErrDestination
		}
	}
	return p.dialAddresses(ctx, network, ips, port, func(addr netip.Addr) bool {
		return allowedIP(addr, allowPrivate)
	})
}

// TLSConfig returns a verified TLS client configuration for serverName bound to
// the policy's Network root CAs when supplied by integration tests.
func (p Policy) TLSConfig(serverName string, base *tls.Config) *tls.Config {
	var cfg *tls.Config
	if base != nil {
		cfg = base.Clone()
	} else {
		cfg = &tls.Config{}
	}
	if cfg.MinVersion == 0 {
		cfg.MinVersion = tls.VersionTLS12
	}
	if cfg.ServerName == "" {
		cfg.ServerName = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(serverName), "."))
	}
	if cfg.RootCAs == nil && p.Network.RootCAs != nil {
		cfg.RootCAs = p.Network.RootCAs
	}
	return cfg
}

// DialTLSContext opens a TLS-over-TCP connection through the Instance outbound
// policy and ProviderNetwork hook. Every resolved IP is vetted at dial time
// while TLS verification keeps the original hostname as ServerName.
func (p Policy) DialTLSContext(ctx context.Context, network, address string, tlsConfig *tls.Config) (net.Conn, error) {
	host, _, err := parseHostPort(address)
	if err != nil {
		return nil, err
	}
	conn, err := p.DialContext(ctx, network, address)
	if err != nil {
		return nil, err
	}
	cfg := p.TLSConfig(host, tlsConfig)
	tlsConn := tls.Client(conn, cfg)
	handshakeCtx, cancel := context.WithTimeout(ctx, defaultTLSHandshakeTimeout)
	defer cancel()
	if err := tlsConn.HandshakeContext(handshakeCtx); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return tlsConn, nil
}

// DialLocalBridge opens a plain TCP connection strictly to loopback addresses
// (127.0.0.0/8 or ::1) for local mail bridges such as Proton Mail Bridge.
// Any non-loopback address is refused at dial time.
func (p Policy) DialLocalBridge(ctx context.Context, network, address string) (net.Conn, error) {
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
	if !isLocalBridgeHostname(host) {
		return nil, ErrDestination
	}
	lookupName := host
	if strings.Contains(host, ".") {
		lookupName = host + "."
	}
	ips, err := p.lookupIP(ctx, ipNet, lookupName)
	if err != nil || len(ips) == 0 {
		return nil, errors.New("Could not resolve the local bridge host.")
	}
	for _, ip := range ips {
		if !isLoopbackIP(ip) {
			return nil, ErrDestination
		}
	}
	return p.dialAddresses(ctx, network, ips, port, isLoopbackIP)
}

func (p Policy) addresses(ctx context.Context, u *url.URL) ([]netip.Addr, error) {
	host := u.Hostname()
	if ip, err := netip.ParseAddr(host); err == nil {
		if !allowedIP(ip, false) {
			return nil, ErrDestination
		}
		return []netip.Addr{ip}, nil
	}
	allowPrivate := p.allowsPrivateOrigin(u)
	if !strings.Contains(host, ".") && !allowPrivate {
		return nil, ErrDestination
	}
	lookupName := host
	if strings.Contains(host, ".") {
		lookupName = host + "."
	}
	ips, err := p.lookupIP(ctx, "ip", lookupName)
	if err != nil || len(ips) == 0 {
		return nil, errors.New("Could not resolve the provider host.")
	}
	for _, ip := range ips {
		if !allowedIP(ip, allowPrivate) {
			return nil, ErrDestination
		}
	}
	return ips, nil
}

// Client vets the URL and all DNS results immediately before each connection.
// It dials a vetted literal while retaining the original Host and TLS name.
func (p Policy) Client() *http.Client {
	transport := &http.Transport{
		// RoundTrip clones this transport per request. Clone fills in "h2"
		// for TLS protocol negotiation but leaves out the HTTP/2 handler, so
		// a server that picks HTTP/2 (iCloud does) gets HTTP/1.1 and the
		// reply can't be read. Offer only HTTP/1.1.
		TLSClientConfig:        &tls.Config{NextProtos: []string{"http/1.1"}, RootCAs: p.Network.RootCAs},
		DisableKeepAlives:      true,
		MaxResponseHeaderBytes: 32 << 10,
		TLSHandshakeTimeout:    5 * time.Second,
		ResponseHeaderTimeout:  10 * time.Second,
	}
	client := &http.Client{
		Timeout: 15 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 3 {
				return errors.New("The provider redirected too many times.")
			}
			previous := via[len(via)-1].URL
			if previous.Scheme == "https" && req.URL.Scheme != "https" {
				return ErrDestination
			}
			initial, err := p.requestURL(via[0].URL)
			if err != nil {
				return err
			}
			target, err := p.requestURL(req.URL)
			if err != nil {
				return err
			}
			if Origin(initial) != Origin(target) {
				if p.allowsPrivateOrigin(target) {
					return ErrDestination
				}
				if req.Method != http.MethodGet && req.Method != http.MethodHead {
					return ErrDestination
				}
				req.Header.Del("Authorization")
				req.Header.Del("Cookie")
				req.Header.Del("Cookie2")
			}
			return nil
		},
	}
	client.Transport = policyTransport{policy: p, transport: transport}
	return client
}

type policyTransport struct {
	policy    Policy
	transport *http.Transport
}

func (t policyTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Host != "" && req.Host != req.URL.Host {
		return nil, ErrDestination
	}
	u, err := t.policy.requestURL(req.URL)
	if err != nil {
		return nil, err
	}
	allowPrivate := t.policy.allowsPrivateOrigin(u)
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
		return t.policy.dialAddresses(ctx, network, ips, port, func(ip netip.Addr) bool {
			return allowedIP(ip, allowPrivate)
		})
	}
	cloned := req.Clone(req.Context())
	cloned.URL = u
	cloned.Host = u.Host
	// Send Referer neither to an unrelated redirect target nor to a service
	// handling another credential-bearing URL of the same origin.
	cloned.Header.Del("Referer")
	return transport.RoundTrip(cloned)
}

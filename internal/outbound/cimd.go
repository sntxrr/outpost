package outbound

import (
	"bytes"
	"container/list"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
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

const (
	// MaxCIMDBodyBytes caps fetched Client ID Metadata Document response bodies
	// at 16 KiB to prevent memory exhaustion.
	MaxCIMDBodyBytes = 16 << 10

	// DefaultCIMDTimeout caps the total duration of a single CIMD metadata fetch
	// (including concurrency slot wait, DNS lookup, TCP/TLS dial, and body read).
	DefaultCIMDTimeout = 4 * time.Second

	// DefaultCIMDMaxConcurrent caps simultaneous outbound CIMD HTTP fetches.
	DefaultCIMDMaxConcurrent = 8

	// DefaultCIMDCacheMaxEntries caps the number of cached CIMD documents.
	DefaultCIMDCacheMaxEntries = 256

	// DefaultCIMDCacheMaxBytes caps the aggregate cached response byte budget.
	DefaultCIMDCacheMaxBytes = 2 << 20

	// DefaultCIMDCacheTTL is used when a CIMD response omits Cache-Control
	// max-age and Expires headers.
	DefaultCIMDCacheTTL = 5 * time.Minute

	// DefaultCIMDMaxCacheTTL caps how long any CIMD response may stay fresh in
	// memory regardless of upstream Cache-Control/Expires values.
	DefaultCIMDMaxCacheTTL = 24 * time.Hour

	// HermesAgentCIMDMetadataURL is Hermes Agent's exact allowlisted CIMD
	// metadata URL on GitHub Pages.
	HermesAgentCIMDMetadataURL = "https://nousresearch.github.io/hermes-agent/docs/oauth/client-metadata.json"

	cimdMaxResponseHeaderBytes = 16 << 10
)

var (
	// ErrCIMDURL indicates an invalid CIMD metadata URL or allowlist entry.
	ErrCIMDURL = errors.New("CIMD metadata URL must be an HTTPS URL with a public DNS hostname and non-root path.")
	// ErrCIMDRedirect indicates a CIMD metadata endpoint attempted an HTTP redirect.
	ErrCIMDRedirect = errors.New("CIMD metadata endpoints must not redirect.")
	// ErrCIMDResponseTooLarge indicates a CIMD metadata response exceeded 16 KiB.
	ErrCIMDResponseTooLarge = errors.New("CIMD metadata response exceeds 16 KiB limit.")
	// ErrCIMDMetadata indicates a malformed or incompatible CIMD metadata document.
	ErrCIMDMetadata = errors.New("Invalid CIMD client metadata document.")
	// ErrCIMDClientIDMismatch indicates doc.client_id did not match client_id byte-for-byte.
	ErrCIMDClientIDMismatch = errors.New("CIMD metadata client_id does not match requested client_id.")
	// ErrCIMDFetchFailed indicates a non-OK HTTP response from a CIMD endpoint.
	ErrCIMDFetchFailed = errors.New("Failed to fetch CIMD client metadata document.")
)

// DefaultCIMDMetadataAllowlist returns the default seeded CIMD metadata
// allowlist (origins and Hermes Agent's exact metadata URL).
func DefaultCIMDMetadataAllowlist() []string {
	return []string{
		"claude.ai",
		"chatgpt.com",
		"antigravity.google",
		"pi.dev",
		HermesAgentCIMDMetadataURL,
	}
}

// DefaultRedirectHostAllowlist returns the default seeded HTTPS redirect-host
// allowlist ("Allowed web apps"), kept distinct from the CIMD metadata allowlist.
func DefaultRedirectHostAllowlist() []string {
	return []string{
		"claude.ai",
		"chatgpt.com",
		"antigravity.google",
		"antigravity.google.com",
	}
}

// CIMDMetadata represents a validated OAuth Client ID Metadata Document,
// including SEP-3149 plural token_endpoint_auth_methods_supported.
type CIMDMetadata struct {
	ClientID                          string   `json:"client_id"`
	ClientName                        string   `json:"client_name,omitempty"`
	ClientURI                         string   `json:"client_uri,omitempty"`
	LogoURI                           string   `json:"logo_uri,omitempty"`
	RedirectURIs                      []string `json:"redirect_uris"`
	GrantTypes                        []string `json:"grant_types,omitempty"`
	ResponseTypes                     []string `json:"response_types,omitempty"`
	Scope                             string   `json:"scope,omitempty"`
	TokenEndpointAuthMethod           string   `json:"token_endpoint_auth_method,omitempty"`
	TokenEndpointAuthMethodsSupported []string `json:"token_endpoint_auth_methods_supported,omitempty"`
	// Origin is the verified normalized HTTPS origin derived from ClientID
	// (e.g. "https://claude.ai").
	Origin string `json:"-"`
}

func (m *CIMDMetadata) clone() *CIMDMetadata {
	if m == nil {
		return nil
	}
	cp := *m
	cp.RedirectURIs = slices.Clone(m.RedirectURIs)
	cp.GrantTypes = slices.Clone(m.GrantTypes)
	cp.ResponseTypes = slices.Clone(m.ResponseTypes)
	cp.TokenEndpointAuthMethodsSupported = slices.Clone(m.TokenEndpointAuthMethodsSupported)
	return &cp
}

// ValidateCIMDURL strictly validates a Client ID Metadata Document URL:
//   - https:// scheme only
//   - public multi-label DNS hostname only (no IP literals, no localhost/internal hosts)
//   - non-root path required, with no dot-segments ('.' or '..')
//   - no userinfo, fragment, control characters, or surrounding whitespace
//
// The returned *url.URL has a normalized host (lowercased, default :443 stripped)
// while preserving path and query.
func ValidateCIMDURL(raw string) (*url.URL, error) {
	if raw == "" || strings.ContainsFunc(raw, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) {
		return nil, ErrCIMDURL
	}
	if strings.Contains(raw, "#") {
		return nil, ErrCIMDURL
	}
	u, err := url.Parse(raw)
	if err != nil || u.Opaque != "" || u.Scheme != "https" || u.User != nil || u.Host == "" {
		return nil, ErrCIMDURL
	}
	rawHost := u.Hostname()
	if strings.HasSuffix(rawHost, ".") {
		return nil, ErrCIMDURL
	}
	hostPort, err := normalizeHTTPSHostPort(u.Host, rawHost, u.Port())
	if err != nil {
		return nil, ErrCIMDURL
	}
	if !hasValidCIMDPath(u) {
		return nil, ErrCIMDURL
	}
	u.Host = hostPort
	return u, nil
}

func hasValidCIMDPath(u *url.URL) bool {
	if !strings.HasPrefix(u.Path, "/") || strings.Trim(u.Path, "/") == "" {
		return false
	}
	for _, p := range []string{u.Path, u.EscapedPath()} {
		for _, seg := range strings.Split(p, "/") {
			if seg == "." || seg == ".." {
				return false
			}
		}
	}
	escaped := strings.ToLower(u.EscapedPath())
	if strings.Contains(escaped, "%2f") || strings.Contains(escaped, "%5c") || strings.Contains(u.Path, "\\") {
		return false
	}
	return true
}

func normalizeHTTPSHostPort(rawHostPort, hostname, port string) (string, error) {
	if strings.HasSuffix(rawHostPort, ":") {
		return "", ErrCIMDURL
	}
	host := strings.ToLower(strings.TrimSuffix(hostname, "."))
	if !isPublicDNSHostname(host) {
		return "", ErrCIMDURL
	}
	if port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return "", ErrCIMDURL
		}
		port = strconv.FormatUint(n, 10)
	}
	if port == "443" {
		port = ""
	}
	if port != "" {
		return net.JoinHostPort(host, port), nil
	}
	return host, nil
}

func isPublicDNSHostname(host string) bool {
	if _, err := netip.ParseAddr(host); err == nil {
		return false
	}
	if !isAllowedHostname(host) {
		return false
	}
	lastDot := strings.LastIndexByte(host, '.')
	if lastDot < 0 || lastDot == len(host)-1 {
		return false
	}
	tld := host[lastDot+1:]
	if isAllDigits(tld) || (strings.HasPrefix(tld, "0x") && len(tld) > 2 && isAllHex(tld[2:])) {
		return false
	}
	return true
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// NormalizeCIMDAllowlistEntry validates and normalizes an entry for the CIMD
// metadata allowlist. It accepts either:
//   - an HTTPS origin or bare DNS host (e.g. "claude.ai", "https://claude.ai",
//     "example.com:8443"), returned as a normalized host[:port] string, or
//   - an exact CIMD metadata URL with a non-root path (e.g.
//     "https://nousresearch.github.io/hermes-agent/docs/oauth/client-metadata.json"),
//     returned as a normalized https:// URL string.
func NormalizeCIMDAllowlistEntry(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" || strings.ContainsFunc(s, unicode.IsControl) {
		return "", ErrCIMDURL
	}
	if strings.Contains(s, "://") {
		if strings.Contains(s, "#") {
			return "", ErrCIMDURL
		}
		u, err := url.Parse(s)
		if err != nil || u.Opaque != "" || u.Scheme != "https" || u.User != nil || u.Host == "" {
			return "", ErrCIMDURL
		}
		if (u.EscapedPath() == "" || u.EscapedPath() == "/") && u.RawQuery == "" && !u.ForceQuery {
			return normalizeHTTPSHostPort(u.Host, u.Hostname(), u.Port())
		}
		vetted, err := ValidateCIMDURL(s)
		if err != nil {
			return "", err
		}
		return vetted.String(), nil
	}
	if strings.ContainsAny(s, "/?#@ \t") {
		return "", ErrCIMDURL
	}
	u, err := url.Parse("https://" + s)
	if err != nil || u.Opaque != "" || u.User != nil || u.Host == "" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", ErrCIMDURL
	}
	return normalizeHTTPSHostPort(u.Host, u.Hostname(), u.Port())
}

// MatchCIMDMetadataAllowlist reports whether clientID is a valid CIMD URL that
// matches at least one valid entry in the CIMD metadata allowlist. Origin/host
// entries match exact normalized HTTPS origins only (never subdomains); full
// URL entries match the exact normalized URL (including path and query).
func MatchCIMDMetadataAllowlist(clientID string, entries []string) bool {
	u, err := ValidateCIMDURL(clientID)
	if err != nil {
		return false
	}
	normalizedURL := u.String()
	hostPort := u.Host
	for _, entry := range entries {
		norm, err := NormalizeCIMDAllowlistEntry(entry)
		if err != nil {
			continue
		}
		if strings.HasPrefix(norm, "https://") {
			if norm == normalizedURL {
				return true
			}
		} else if norm == hostPort {
			return true
		}
	}
	return false
}

// NormalizeRedirectHostEntry validates and normalizes an entry for the
// redirect-host allowlist ("Allowed web apps"). Only public HTTPS DNS hosts
// (with optional non-default port) are accepted; paths, queries, fragments,
// http://, wildcards, IP literals, and loopback hosts are rejected.
func NormalizeRedirectHostEntry(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" || strings.ContainsFunc(s, unicode.IsControl) {
		return "", ErrCIMDURL
	}
	if strings.Contains(s, "://") {
		if strings.Contains(s, "#") {
			return "", ErrCIMDURL
		}
		u, err := url.Parse(s)
		if err != nil || u.Opaque != "" || u.Scheme != "https" || u.User != nil || u.Host == "" ||
			u.RawQuery != "" || u.ForceQuery || (u.EscapedPath() != "" && u.EscapedPath() != "/") {
			return "", ErrCIMDURL
		}
		return normalizeHTTPSHostPort(u.Host, u.Hostname(), u.Port())
	}
	if strings.ContainsAny(s, "/?#@ \t") {
		return "", ErrCIMDURL
	}
	u, err := url.Parse("https://" + s)
	if err != nil || u.Opaque != "" || u.User != nil || u.Host == "" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", ErrCIMDURL
	}
	return normalizeHTTPSHostPort(u.Host, u.Hostname(), u.Port())
}

// IsLoopbackRedirectURI reports whether raw is a valid OAuth loopback redirect
// URI using plain http:// to strictly 127.0.0.1, [::1], or localhost (with any
// valid port or default port, no userinfo, and no fragment).
func IsLoopbackRedirectURI(raw string) bool {
	if raw == "" || strings.ContainsFunc(raw, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) {
		return false
	}
	if strings.Contains(raw, "#") {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Opaque != "" || u.Scheme != "http" || u.User != nil || u.Host == "" {
		return false
	}
	if strings.HasSuffix(u.Host, ":") {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return false
		}
	}
	host := u.Hostname()
	if strings.ToLower(host) == "localhost" {
		return true
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || ip.Zone() != "" || ip.Is4In6() {
		return false
	}
	return ip == netip.AddrFrom4([4]byte{127, 0, 0, 1}) || ip == netip.IPv6Loopback()
}

// MatchRedirectHostAllowlist reports whether redirectURI is permitted by the
// redirect-host allowlist (exact HTTPS host[:port] match against allowedHosts)
// or, when allowLoopback is true, automatic loopback (http://127.0.0.1,
// http://[::1], http://localhost).
func MatchRedirectHostAllowlist(redirectURI string, allowedHosts []string, allowLoopback bool) bool {
	if redirectURI == "" || strings.ContainsFunc(redirectURI, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) {
		return false
	}
	if strings.Contains(redirectURI, "#") {
		return false
	}
	u, err := url.Parse(redirectURI)
	if err != nil || u.Opaque != "" || u.User != nil || u.Host == "" {
		return false
	}
	if u.Scheme == "http" {
		return allowLoopback && IsLoopbackRedirectURI(redirectURI)
	}
	if u.Scheme != "https" {
		return false
	}
	if strings.HasSuffix(u.Hostname(), ".") {
		return false
	}
	targetHostPort, err := normalizeHTTPSHostPort(u.Host, u.Hostname(), u.Port())
	if err != nil {
		return false
	}
	for _, entry := range allowedHosts {
		norm, err := NormalizeRedirectHostEntry(entry)
		if err != nil {
			continue
		}
		if norm == targetHostPort {
			return true
		}
	}
	return false
}

// ParseCIMDMetadata parses and validates a Client ID Metadata Document body
// fetched for clientID. It requires:
//   - valid CIMD clientID URL
//   - body size <= 16 KiB and single valid JSON object
//   - byte-for-byte doc.client_id == clientID
//   - public client authentication ("none") via SEP-3149 plural
//     token_endpoint_auth_methods_supported or singular token_endpoint_auth_method
//     (symmetric client_secret_* methods are always rejected)
//   - at least one valid hierarchical absolute redirect URI without fragment
//
// Callers must still verify any requested redirect_uri against
// MatchRedirectHostAllowlist before honoring an OAuth redirect.
func ParseCIMDMetadata(clientID string, body []byte) (*CIMDMetadata, error) {
	u, err := ValidateCIMDURL(clientID)
	if err != nil {
		return nil, err
	}
	if len(body) > MaxCIMDBodyBytes {
		return nil, ErrCIMDResponseTooLarge
	}
	if len(bytes.TrimSpace(body)) == 0 {
		return nil, fmt.Errorf("%w: empty response body", ErrCIMDMetadata)
	}

	var doc CIMDMetadata
	dec := json.NewDecoder(bytes.NewReader(body))
	if err := dec.Decode(&doc); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrCIMDMetadata, err)
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return nil, fmt.Errorf("%w: unexpected trailing JSON data", ErrCIMDMetadata)
	}

	if doc.ClientID != clientID {
		return nil, ErrCIMDClientIDMismatch
	}

	if err := validateCIMDAuthMethods(&doc); err != nil {
		return nil, err
	}

	if len(doc.RedirectURIs) == 0 {
		return nil, fmt.Errorf("%w: redirect_uris must not be empty", ErrCIMDMetadata)
	}
	for _, rawURI := range doc.RedirectURIs {
		if !isValidCIMDRedirectURI(rawURI) {
			return nil, fmt.Errorf("%w: invalid redirect_uri", ErrCIMDMetadata)
		}
	}

	if len(doc.GrantTypes) > 0 && !slices.Contains(doc.GrantTypes, "authorization_code") {
		return nil, fmt.Errorf("%w: grant_types must include authorization_code", ErrCIMDMetadata)
	}
	if len(doc.ResponseTypes) > 0 && !slices.Contains(doc.ResponseTypes, "code") {
		return nil, fmt.Errorf("%w: response_types must include code", ErrCIMDMetadata)
	}

	doc.Origin = Origin(u)
	return &doc, nil
}

func isValidCIMDRedirectURI(rawURI string) bool {
	if rawURI == "" || strings.ContainsFunc(rawURI, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) ||
		strings.Contains(rawURI, "#") {
		return false
	}
	ru, err := url.Parse(rawURI)
	if err != nil || ru.Scheme == "" || ru.Opaque != "" || ru.User != nil {
		return false
	}
	switch strings.ToLower(ru.Scheme) {
	case "javascript", "data", "vbscript", "blob", "file":
		return false
	case "http", "https":
		if ru.Host == "" {
			return false
		}
	default:
		if ru.Host == "" && ru.Path == "" {
			return false
		}
	}
	return true
}

func validateCIMDAuthMethods(doc *CIMDMetadata) error {
	switch doc.TokenEndpointAuthMethod {
	case "client_secret_basic", "client_secret_post", "client_secret_jwt":
		return fmt.Errorf("%w: shared secret auth method %q is not permitted in CIMD", ErrCIMDMetadata, doc.TokenEndpointAuthMethod)
	}
	// SEP-3149: when plural token_endpoint_auth_methods_supported is present,
	// accept if the client advertises public client method "none".
	if doc.TokenEndpointAuthMethodsSupported != nil {
		if slices.Contains(doc.TokenEndpointAuthMethodsSupported, "none") {
			return nil
		}
		return fmt.Errorf("%w: token_endpoint_auth_methods_supported must include \"none\"", ErrCIMDMetadata)
	}
	if doc.TokenEndpointAuthMethod != "none" {
		return fmt.Errorf("%w: public client auth method \"none\" is required", ErrCIMDMetadata)
	}
	return nil
}

// CIMDFetcherOptions configures a CIMDFetcher. Zero values select safe defaults.
// Negative CacheMaxEntries disables in-memory caching.
type CIMDFetcherOptions struct {
	Network         Network
	Timeout         time.Duration
	MaxConcurrent   int
	CacheMaxEntries int
	CacheMaxBytes   int
	DefaultCacheTTL time.Duration
	MaxCacheTTL     time.Duration
	Now             func() time.Time
}

// CIMDFetcher fetches, validates, and caches OAuth Client ID Metadata Documents
// with unconditional public-only SSRF protection (allowPrivate: false), zero
// redirects, 16 KiB response body limit, 4s timeout cap, bounded concurrency,
// and bounded LRU HTTP caching.
type CIMDFetcher struct {
	client          *http.Client
	timeout         time.Duration
	sem             chan struct{}
	now             func() time.Time
	defaultCacheTTL time.Duration
	maxCacheTTL     time.Duration

	cacheMu         sync.Mutex
	cacheMaxEntries int
	cacheMaxBytes   int
	cacheBytes      int
	cacheList       *list.List
	cacheEntries    map[string]*list.Element
}

type cimdCacheEntry struct {
	key          string
	meta         *CIMDMetadata
	sizeBytes    int
	expiresAt    time.Time
	etag         string
	lastModified string
}

// CIMDFetcher returns a dedicated CIMD metadata fetcher using only p.Network.
// Admin-approved PrivateOrigins and PrivateHosts on p are unconditionally
// ignored (allowPrivate is always false).
func (p Policy) CIMDFetcher(opts CIMDFetcherOptions) *CIMDFetcher {
	opts.Network = p.Network
	return NewCIMDFetcher(opts)
}

// NewCIMDFetcher constructs a standalone CIMD metadata fetcher.
func NewCIMDFetcher(opts CIMDFetcherOptions) *CIMDFetcher {
	timeout := opts.Timeout
	if timeout <= 0 || timeout > DefaultCIMDTimeout {
		timeout = DefaultCIMDTimeout
	}
	maxConcurrent := opts.MaxConcurrent
	if maxConcurrent <= 0 {
		maxConcurrent = DefaultCIMDMaxConcurrent
	}
	cacheMaxEntries := opts.CacheMaxEntries
	if cacheMaxEntries == 0 {
		cacheMaxEntries = DefaultCIMDCacheMaxEntries
	} else if cacheMaxEntries < 0 {
		cacheMaxEntries = 0
	}
	cacheMaxBytes := opts.CacheMaxBytes
	if cacheMaxBytes <= 0 {
		cacheMaxBytes = DefaultCIMDCacheMaxBytes
	}
	defaultCacheTTL := opts.DefaultCacheTTL
	if defaultCacheTTL <= 0 {
		defaultCacheTTL = DefaultCIMDCacheTTL
	}
	maxCacheTTL := opts.MaxCacheTTL
	if maxCacheTTL <= 0 {
		maxCacheTTL = DefaultCIMDMaxCacheTTL
	}
	if defaultCacheTTL > maxCacheTTL {
		defaultCacheTTL = maxCacheTTL
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	baseTransport := &http.Transport{
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			// Offer HTTP/1.1 only so per-request Transport.Clone() never
			// negotiates h2 without an HTTP/2 handler attached.
			NextProtos: []string{"http/1.1"},
			RootCAs:    opts.Network.RootCAs,
		},
		DisableKeepAlives:      true,
		MaxResponseHeaderBytes: cimdMaxResponseHeaderBytes,
		// Leave per-step transport timeouts at 0 and rely on fetchCtx's total
		// deadline so slow handshakes or headers always report context.DeadlineExceeded.
	}

	client := &http.Client{
		// Total timeout (including concurrency wait, DNS, dial, TLS handshake,
		// headers, and body read) is enforced via fetchCtx in Fetch so
		// context.DeadlineExceeded vs context.Canceled stays accurate.
		Timeout: 0,
		Transport: &cimdTransport{
			network:   opts.Network,
			transport: baseTransport,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return ErrCIMDRedirect
		},
	}

	return &CIMDFetcher{
		client:          client,
		timeout:         timeout,
		sem:             make(chan struct{}, maxConcurrent),
		now:             nowFn,
		defaultCacheTTL: defaultCacheTTL,
		maxCacheTTL:     maxCacheTTL,
		cacheMaxEntries: cacheMaxEntries,
		cacheMaxBytes:   cacheMaxBytes,
		cacheList:       list.New(),
		cacheEntries:    make(map[string]*list.Element),
	}
}

// Timeout returns the effective per-fetch timeout (at most 4 seconds).
func (f *CIMDFetcher) Timeout() time.Duration {
	return f.timeout
}

// Fetch retrieves, validates, and parses the Client ID Metadata Document at
// clientID, using the bounded in-memory HTTP cache when fresh and conditionally
// revalidating stale entries with ETag / Last-Modified when available.
//
// Fetch enforces URL, SSRF (allowPrivate: false), redirect, size, timeout, and
// metadata-schema invariants for any public HTTPS CIMD URL. Callers must check
// MatchCIMDMetadataAllowlist (and any session/rate-limit gates) before calling
// Fetch.
func (f *CIMDFetcher) Fetch(ctx context.Context, clientID string) (*CIMDMetadata, error) {
	u, err := ValidateCIMDURL(clientID)
	if err != nil {
		return nil, err
	}

	now := f.now()
	if fresh, _ := f.cacheLookup(clientID, now); fresh != nil {
		return fresh, nil
	}

	fetchCtx, cancel := context.WithTimeout(ctx, f.timeout)
	defer cancel()

	if err := fetchCtx.Err(); err != nil {
		return nil, err
	}

	select {
	case f.sem <- struct{}{}:
		defer func() { <-f.sem }()
	case <-fetchCtx.Done():
		return nil, fetchCtx.Err()
	}

	// Re-check cache after acquiring a concurrency slot in case a concurrent
	// fetch for the same clientID just populated it.
	now = f.now()
	fresh, stale := f.cacheLookup(clientID, now)
	if fresh != nil {
		return fresh, nil
	}

	req, err := http.NewRequestWithContext(fetchCtx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "Outpost-MCP-CIMD/1.0")

	var sentConditional bool
	if stale != nil {
		if stale.etag != "" {
			req.Header.Set("If-None-Match", stale.etag)
			sentConditional = true
		}
		if stale.lastModified != "" {
			req.Header.Set("If-Modified-Since", stale.lastModified)
			sentConditional = true
		}
	}

	resp, err := f.client.Do(req)
	if resp != nil && resp.Body != nil {
		defer resp.Body.Close()
	}
	if err != nil {
		return nil, err
	}

	if resp.StatusCode == http.StatusNotModified && sentConditional && stale != nil {
		f.updateCacheOnNotModified(clientID, stale, resp.Header, f.now())
		return stale.meta.clone(), nil
	}
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return nil, ErrCIMDRedirect
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w: HTTP %d", ErrCIMDFetchFailed, resp.StatusCode)
	}

	if err := validateCIMDContentType(resp.Header.Get("Content-Type")); err != nil {
		return nil, err
	}
	if resp.ContentLength > MaxCIMDBodyBytes {
		return nil, ErrCIMDResponseTooLarge
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, MaxCIMDBodyBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > MaxCIMDBodyBytes {
		return nil, ErrCIMDResponseTooLarge
	}

	meta, err := ParseCIMDMetadata(clientID, body)
	if err != nil {
		return nil, err
	}

	f.cacheStoreResponse(clientID, meta, len(body), resp.Header, f.now())
	return meta.clone(), nil
}

func validateCIMDContentType(raw string) error {
	if strings.TrimSpace(raw) == "" {
		return fmt.Errorf("%w: missing Content-Type header", ErrCIMDMetadata)
	}
	mediaType, _, err := mime.ParseMediaType(raw)
	if err != nil {
		return fmt.Errorf("%w: unsupported Content-Type %q", ErrCIMDMetadata, raw)
	}
	mediaType = strings.ToLower(mediaType)
	if mediaType == "application/json" || (strings.HasPrefix(mediaType, "application/") && strings.HasSuffix(mediaType, "+json")) {
		return nil
	}
	return fmt.Errorf("%w: unsupported Content-Type %q", ErrCIMDMetadata, raw)
}

func (f *CIMDFetcher) cacheLookup(key string, now time.Time) (fresh *CIMDMetadata, stale *cimdCacheEntry) {
	if f.cacheMaxEntries <= 0 {
		return nil, nil
	}
	f.cacheMu.Lock()
	defer f.cacheMu.Unlock()

	elem, ok := f.cacheEntries[key]
	if !ok {
		return nil, nil
	}
	entry := elem.Value.(*cimdCacheEntry)
	if now.Before(entry.expiresAt) {
		f.cacheList.MoveToFront(elem)
		return entry.meta.clone(), nil
	}
	cp := *entry
	cp.meta = entry.meta.clone()
	return nil, &cp
}

func (f *CIMDFetcher) updateCacheOnNotModified(key string, stale *cimdCacheEntry, hdr http.Header, now time.Time) {
	noStore, ttl := f.computeCachePolicy(hdr, now)
	if noStore {
		f.cacheDelete(key)
		return
	}
	etag := strings.TrimSpace(hdr.Get("ETag"))
	if etag == "" {
		etag = stale.etag
	}
	lastMod := strings.TrimSpace(hdr.Get("Last-Modified"))
	if lastMod == "" {
		lastMod = stale.lastModified
	}
	if ttl <= 0 && etag == "" && lastMod == "" {
		f.cacheDelete(key)
		return
	}
	f.cachePut(&cimdCacheEntry{
		key:          key,
		meta:         stale.meta.clone(),
		sizeBytes:    stale.sizeBytes,
		expiresAt:    now.Add(ttl),
		etag:         etag,
		lastModified: lastMod,
	})
}

func (f *CIMDFetcher) cacheStoreResponse(key string, meta *CIMDMetadata, sizeBytes int, hdr http.Header, now time.Time) {
	if f.cacheMaxEntries <= 0 {
		return
	}
	noStore, ttl := f.computeCachePolicy(hdr, now)
	if noStore {
		f.cacheDelete(key)
		return
	}
	etag := strings.TrimSpace(hdr.Get("ETag"))
	lastMod := strings.TrimSpace(hdr.Get("Last-Modified"))
	if ttl <= 0 && etag == "" && lastMod == "" {
		f.cacheDelete(key)
		return
	}
	f.cachePut(&cimdCacheEntry{
		key:          key,
		meta:         meta.clone(),
		sizeBytes:    sizeBytes,
		expiresAt:    now.Add(ttl),
		etag:         etag,
		lastModified: lastMod,
	})
}

func (f *CIMDFetcher) computeCachePolicy(hdr http.Header, now time.Time) (noStore bool, ttl time.Duration) {
	var (
		noCache   bool
		hasMaxAge bool
		maxAge    time.Duration
	)
	maxSecs := int64(f.maxCacheTTL / time.Second)

	for _, rawVal := range hdr.Values("Cache-Control") {
		for _, part := range strings.Split(rawVal, ",") {
			directive := strings.TrimSpace(part)
			if directive == "" {
				continue
			}
			name, val, hasEq := strings.Cut(directive, "=")
			name = strings.ToLower(strings.TrimSpace(name))
			val = strings.TrimSpace(val)
			if len(val) >= 2 && val[0] == '"' && val[len(val)-1] == '"' {
				val = val[1 : len(val)-1]
			}
			switch name {
			case "no-store":
				return true, 0
			case "no-cache":
				noCache = true
			case "max-age":
				if !hasEq || val == "" {
					continue
				}
				secs, err := strconv.ParseInt(val, 10, 64)
				if err != nil || secs < 0 {
					continue
				}
				if secs > maxSecs {
					maxAge = f.maxCacheTTL
				} else {
					maxAge = time.Duration(secs) * time.Second
				}
				hasMaxAge = true
			}
		}
	}

	if noCache {
		return false, 0
	}
	if hasMaxAge {
		if age := parseHTTPHeaderAge(hdr.Get("Age"), f.maxCacheTTL); age > 0 {
			if age >= maxAge {
				return false, 0
			}
			maxAge -= age
		}
		return false, maxAge
	}
	if rawExpires := strings.TrimSpace(hdr.Get("Expires")); rawExpires != "" {
		if exp, err := http.ParseTime(rawExpires); err == nil {
			d := exp.Sub(now)
			if d <= 0 {
				return false, 0
			}
			if d > f.maxCacheTTL {
				d = f.maxCacheTTL
			}
			return false, d
		}
		return false, 0
	}
	return false, f.defaultCacheTTL
}

func parseHTTPHeaderAge(raw string, capTTL time.Duration) time.Duration {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0
	}
	secs, err := strconv.ParseInt(s, 10, 64)
	if err != nil || secs <= 0 {
		return 0
	}
	maxSecs := int64(capTTL / time.Second)
	if secs > maxSecs {
		return capTTL
	}
	return time.Duration(secs) * time.Second
}

func (f *CIMDFetcher) cacheDelete(key string) {
	f.cacheMu.Lock()
	defer f.cacheMu.Unlock()
	if elem, ok := f.cacheEntries[key]; ok {
		entry := elem.Value.(*cimdCacheEntry)
		f.cacheBytes -= entry.sizeBytes
		f.cacheList.Remove(elem)
		delete(f.cacheEntries, key)
	}
}

func (f *CIMDFetcher) cachePut(entry *cimdCacheEntry) {
	if f.cacheMaxEntries <= 0 {
		return
	}
	f.cacheMu.Lock()
	defer f.cacheMu.Unlock()

	if existing, ok := f.cacheEntries[entry.key]; ok {
		old := existing.Value.(*cimdCacheEntry)
		f.cacheBytes -= old.sizeBytes
		f.cacheList.Remove(existing)
		delete(f.cacheEntries, entry.key)
	}

	if entry.sizeBytes > f.cacheMaxBytes {
		return
	}

	elem := f.cacheList.PushFront(entry)
	f.cacheEntries[entry.key] = elem
	f.cacheBytes += entry.sizeBytes

	for f.cacheList.Len() > f.cacheMaxEntries || f.cacheBytes > f.cacheMaxBytes {
		back := f.cacheList.Back()
		if back == nil {
			break
		}
		evicted := back.Value.(*cimdCacheEntry)
		f.cacheBytes -= evicted.sizeBytes
		f.cacheList.Remove(back)
		delete(f.cacheEntries, evicted.key)
	}
}

func (f *CIMDFetcher) cacheStats() (entries int, totalBytes int) {
	f.cacheMu.Lock()
	defer f.cacheMu.Unlock()
	return f.cacheList.Len(), f.cacheBytes
}

type cimdTransport struct {
	network   Network
	transport *http.Transport
}

func (t *cimdTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Method != http.MethodGet {
		return nil, ErrDestination
	}
	if req.Host != "" && req.Host != req.URL.Host {
		return nil, ErrDestination
	}
	u, err := ValidateCIMDURL(req.URL.String())
	if err != nil {
		return nil, err
	}

	// Never inherit Admin-approved PrivateOrigins or PrivateHosts.
	publicPolicy := Policy{Network: t.network}

	transport := t.transport.Clone()
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		ipNet, err := ipNetworkForTCP(network)
		if err != nil {
			return nil, err
		}
		_, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		host := u.Hostname()
		if !isPublicDNSHostname(host) {
			return nil, ErrDestination
		}
		ips, err := publicPolicy.lookupIP(ctx, ipNet, host+".")
		if err != nil || len(ips) == 0 {
			return nil, errors.New("Could not resolve the CIMD metadata host.")
		}
		check := func(ip netip.Addr) bool {
			return allowedIP(ip, false)
		}
		for _, ip := range ips {
			if !check(ip) {
				return nil, ErrDestination
			}
		}
		return publicPolicy.dialAddresses(ctx, network, ips, port, check)
	}

	cloned := req.Clone(req.Context())
	cloned.URL = u
	cloned.Host = u.Host
	cloned.Header.Del("Referer")
	cloned.Header.Del("Authorization")
	cloned.Header.Del("Cookie")
	cloned.Header.Del("Cookie2")
	return transport.RoundTrip(cloned)
}

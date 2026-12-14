package mcp

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

const (
	// MaxRequestBodyBytes is the fixed v1 /mcp request body cap (1 MiB).
	MaxRequestBodyBytes int64 = 1 << 20
	// DefaultReadDeadline is the fixed v1 /mcp request body read deadline (10s).
	DefaultReadDeadline = 10 * time.Second
	// DefaultHandlerTimeout is the fixed v1 /mcp handler execution timeout (30s).
	DefaultHandlerTimeout = 30 * time.Second
)

// ServeHTTP enforces Instance opt-in, transport hardening (canonical Host,
// Origin, mandatory verified HTTPS off-loopback), per-IP auth-failure rate
// limiting, MCP credential authentication, User opt-in, per-credential and
// per-Workspace rate/concurrency limits, body cap, read deadline, and handler
// timeout before dispatching to the shared stateless MCP server.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := h.clk.Now()
	ctx := r.Context()

	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")

	var cfg *config.Config
	if h.deps.Config != nil {
		cfg = h.deps.Config()
	}
	var authSvc *auth.Service
	if h.deps.Auth != nil {
		authSvc = h.deps.Auth()
	}

	// 1. Instance MCP enabled check: true 404 when off (including boot-time
	// OUTPOST_MCP_ENABLED=false non-destructive hiding).
	if authSvc == nil {
		h.metrics.RecordRequest("other", OutcomeNotFound)
		h.logMCPEvent(ctx, nil, "", "", "", OutcomeNotFound, h.clk.Now().Sub(start))
		http.NotFound(w, r)
		return
	}
	enabled, err := authSvc.IsMCPInstanceEnabled(ctx)
	if err != nil {
		h.metrics.RecordRequest("other", OutcomeError)
		h.logMCPEvent(ctx, nil, "", "", "", OutcomeError, h.clk.Now().Sub(start))
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	if !enabled {
		h.metrics.RecordRequest("other", OutcomeNotFound)
		h.logMCPEvent(ctx, nil, "", "", "", OutcomeNotFound, h.clk.Now().Sub(start))
		http.NotFound(w, r)
		return
	}

	// 2. Canonical Host validation against normalized OUTPOST_PUBLIC_URL.
	if !canonicalHostMatches(r, cfg) {
		h.metrics.RecordRequest("other", OutcomeForbidden)
		h.logMCPEvent(ctx, nil, "", "", "", OutcomeForbidden, h.clk.Now().Sub(start))
		http.Error(w, "Forbidden: Host header does not match OUTPOST_PUBLIC_URL", http.StatusForbidden)
		return
	}

	// 3. Origin validation: absent Origin allowed; cross-origin rejected with 403
	// and zero CORS headers.
	if !mcpOriginAllowed(r, cfg) {
		h.metrics.RecordRequest("other", OutcomeForbidden)
		h.logMCPEvent(ctx, nil, "", "", "", OutcomeForbidden, h.clk.Now().Sub(start))
		http.Error(w, "Forbidden: cross-origin requests are not allowed on /mcp", http.StatusForbidden)
		return
	}

	// 4. Mandatory verified HTTPS off-loopback.
	if !mcpTransportHTTPSAllowed(r, cfg) {
		h.metrics.RecordRequest("other", OutcomeForbidden)
		h.logMCPEvent(ctx, nil, "", "", "", OutcomeForbidden, h.clk.Now().Sub(start))
		http.Error(w, "Forbidden: verified HTTPS is required for /mcp off-loopback", http.StatusForbidden)
		return
	}

	// 5. Shared per-IP auth-failure rate limit (30 failures / 5m across /mcp
	// and /api/v1/oauth/token).
	clientIP := resolveClientIP(r)
	if err := authSvc.CheckMCPAuthRateLimit(ctx, clientIP, "mcp"); err != nil {
		var rlErr *auth.RateLimitedError
		if errors.As(err, &rlErr) {
			writeRetryAfter(w, rlErr.RetryAfter)
			h.metrics.RecordRequest("other", OutcomeRateLimited)
			h.logMCPEvent(ctx, nil, "", "", "", OutcomeRateLimited, h.clk.Now().Sub(start))
			http.Error(w, rlErr.Error(), http.StatusTooManyRequests)
			return
		}
		h.metrics.RecordRequest("other", OutcomeError)
		h.logMCPEvent(ctx, nil, "", "", "", OutcomeError, h.clk.Now().Sub(start))
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}

	// 6. Authenticate MCP Bearer credential (MCP Access Token or MCP OAuth 2.1 token).
	principal, err := authSvc.Authenticate(ctx, r)
	if err != nil || principal == nil || principal.AuthKind != authctx.AuthKindMCP {
		if errors.Is(err, auth.ErrMCPDisabled) {
			h.metrics.RecordRequest("other", OutcomeNotFound)
			h.logMCPEvent(ctx, nil, "", "", "", OutcomeNotFound, h.clk.Now().Sub(start))
			http.NotFound(w, r)
			return
		}
		if errors.Is(err, auth.ErrMCPUserDisabled) {
			// Valid credential against a User who turned MCP off: 403 Forbidden
			// WITHOUT error="insufficient_scope" so clients never enter an OAuth loop.
			h.metrics.RecordRequest("other", OutcomeForbidden)
			h.logMCPEvent(ctx, nil, "", "", "", OutcomeForbidden, h.clk.Now().Sub(start))
			http.Error(w, auth.ErrMCPUserDisabled.Error(), http.StatusForbidden)
			return
		}
		authSvc.RecordMCPAuthFailure(clientIP)
		w.Header().Set("WWW-Authenticate", mcpWWWAuthenticate(cfg, r))
		h.metrics.RecordRequest("other", OutcomeUnauthorized)
		h.logMCPEvent(ctx, nil, "", "", "", OutcomeUnauthorized, h.clk.Now().Sub(start))
		http.Error(w, http.StatusText(http.StatusUnauthorized), http.StatusUnauthorized)
		return
	}

	// 7. Resolve live Admin ceiling ∩ connection/token grant for this request.
	grant, err := authSvc.ResolveMCPGrant(ctx, principal)
	if err != nil {
		if errors.Is(err, auth.ErrMCPDisabled) {
			h.metrics.RecordRequest("other", OutcomeNotFound)
			h.logMCPEvent(ctx, principal, "", "", "", OutcomeNotFound, h.clk.Now().Sub(start))
			http.NotFound(w, r)
			return
		}
		if errors.Is(err, auth.ErrMCPUserDisabled) || errors.Is(err, auth.ErrMCPPermissionDenied) {
			h.metrics.RecordRequest("other", OutcomeForbidden)
			h.logMCPEvent(ctx, principal, "", "", "", OutcomeForbidden, h.clk.Now().Sub(start))
			http.Error(w, err.Error(), http.StatusForbidden)
			return
		}
		if errors.Is(err, authctx.ErrUnauthenticated) {
			authSvc.RecordMCPAuthFailure(clientIP)
			w.Header().Set("WWW-Authenticate", mcpWWWAuthenticate(cfg, r))
			h.metrics.RecordRequest("other", OutcomeUnauthorized)
			h.logMCPEvent(ctx, principal, "", "", "", OutcomeUnauthorized, h.clk.Now().Sub(start))
			http.Error(w, http.StatusText(http.StatusUnauthorized), http.StatusUnauthorized)
			return
		}
		h.metrics.RecordRequest("other", OutcomeError)
		h.logMCPEvent(ctx, principal, "", "", "", OutcomeError, h.clk.Now().Sub(start))
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}

	// 8. Fixed built-in per-credential & per-Workspace rate + concurrency caps.
	release, allowed, retryAfter, _ := h.limiter.Acquire(principal.MCPCredentialID, principal.WorkspaceID)
	if !allowed {
		writeRetryAfter(w, retryAfter)
		h.metrics.RecordRequest("other", OutcomeRateLimited)
		h.logMCPEvent(ctx, principal, "", "", "", OutcomeRateLimited, h.clk.Now().Sub(start))
		http.Error(w, http.StatusText(http.StatusTooManyRequests), http.StatusTooManyRequests)
		return
	}
	defer release()

	// 9. Enforce 10s read deadline on the underlying connection (cleared on return
	// so keep-alive connections remain reusable), 1 MiB body limit, and 30s handler
	// execution timeout.
	h.serveStreamableWithLimits(w, r, principal, grant, start)
}

func (h *Handler) applyReadDeadline(w http.ResponseWriter) func() {
	if h.readDeadline == 0 {
		return func() {}
	}
	rc := http.NewResponseController(w)
	deadline := time.Now().Add(h.readDeadline)
	if h.readDeadline < 0 {
		deadline = time.Unix(1, 0)
	}
	if err := rc.SetReadDeadline(deadline); err == nil {
		return func() {
			_ = rc.SetReadDeadline(time.Time{})
		}
	}
	return func() {}
}

func (h *Handler) serveStreamableWithLimits(w http.ResponseWriter, r *http.Request, principal *authctx.Principal, grant auth.MCPGrant, start time.Time) {
	ctx := r.Context()
	defer h.applyReadDeadline(w)()

	if r.Body != nil {
		r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodyBytes)
	}

	var dispatched atomic.Bool
	reqCtx := authctx.WithPrincipal(ctx, principal)
	reqCtx = WithGrant(reqCtx, grant)
	reqCtx = withDispatchedFlag(reqCtx, &dispatched)
	if h.handlerTimeout > 0 {
		var cancel context.CancelFunc
		reqCtx, cancel = context.WithTimeout(reqCtx, h.handlerTimeout)
		defer cancel()
	}
	reqCtx = withHTTPCancelContext(reqCtx)

	sw := &statusCaptureWriter{ResponseWriter: w, status: http.StatusOK}
	h.streamable.ServeHTTP(sw, r.WithContext(reqCtx))

	if !sw.wroteHeader && (errors.Is(reqCtx.Err(), context.DeadlineExceeded) || errors.Is(context.Cause(reqCtx), context.DeadlineExceeded)) {
		http.Error(sw, "Gateway Timeout: MCP request exceeded handler timeout", http.StatusGatewayTimeout)
		if !dispatched.Load() {
			h.metrics.RecordRequest("other", OutcomeError)
			h.logMCPEvent(ctx, principal, "", "", "", OutcomeError, h.clk.Now().Sub(start))
		}
		return
	}
	if !dispatched.Load() && sw.status >= http.StatusBadRequest {
		h.metrics.RecordRequest("other", OutcomeError)
		h.logMCPEvent(ctx, principal, "", "", "", OutcomeError, h.clk.Now().Sub(start))
	}
}

type statusCaptureWriter struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (s *statusCaptureWriter) WriteHeader(code int) {
	if !s.wroteHeader {
		s.status = code
		s.wroteHeader = true
		s.ResponseWriter.WriteHeader(code)
	}
}

func (s *statusCaptureWriter) Write(p []byte) (int, error) {
	if !s.wroteHeader {
		s.WriteHeader(http.StatusOK)
	}
	return s.ResponseWriter.Write(p)
}

func (s *statusCaptureWriter) Unwrap() http.ResponseWriter {
	return s.ResponseWriter
}

func mcpWWWAuthenticate(cfg *config.Config, r *http.Request) string {
	baseURL := ""
	if cfg != nil {
		baseURL = strings.TrimRight(strings.TrimSpace(cfg.PublicURL), "/")
	}
	metaURL := baseURL + auth.OAuthProtectedResourceMCPPath
	header := fmt.Sprintf(`Bearer resource_metadata=%q, scope=%q`, metaURL, auth.ScopeMCP)
	if fields := strings.Fields(r.Header.Get("Authorization")); len(fields) > 0 && strings.EqualFold(fields[0], "Bearer") {
		header += `, error="invalid_token"`
	}
	return header
}

func writeRetryAfter(w http.ResponseWriter, d time.Duration) {
	secs := int(math.Ceil(d.Seconds()))
	if secs < 1 {
		secs = 1
	}
	w.Header().Set("Retry-After", strconv.Itoa(secs))
}

func resolveClientIP(r *http.Request) string {
	if r == nil {
		return ""
	}
	if info := httpx.ClientInfoFromContext(r.Context()); info.IP != "" {
		return info.IP
	}
	host := strings.TrimSpace(r.RemoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		return h
	}
	return strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")
}

// canonicalHostMatches compares the effective request Host against the
// normalized host from OUTPOST_PUBLIC_URL.
func canonicalHostMatches(r *http.Request, cfg *config.Config) bool {
	if r == nil || cfg == nil {
		return false
	}
	pub := parsedPublicURL(cfg)
	if pub == nil || pub.Host == "" {
		return false
	}
	expectedHost, ok := normalizeHostForScheme(pub.Scheme, pub.Host)
	if !ok {
		return false
	}

	info := httpx.ClientInfoFromContext(r.Context())
	reqHost := strings.TrimSpace(r.Host)
	reqScheme := "http"
	if r.TLS != nil {
		reqScheme = "https"
	}
	if info.FromTrustedProxy {
		if info.Host != "" {
			reqHost = info.Host
		}
		if info.Scheme != "" {
			reqScheme = info.Scheme
		}
	}
	actualHost, ok := normalizeHostForScheme(reqScheme, reqHost)
	if !ok {
		return false
	}
	return actualHost == expectedHost
}

// mcpOriginAllowed allows absent Origin headers (CLI/server-to-server clients)
// and rejects any cross-origin Origin header (403, zero CORS).
func mcpOriginAllowed(r *http.Request, cfg *config.Config) bool {
	if r == nil {
		return false
	}
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	normOrigin, ok := normalizeOrigin(origin)
	if !ok {
		return false
	}
	pub := parsedPublicURL(cfg)
	if pub == nil {
		return false
	}
	pubOrigin, ok := normalizeOriginParts(pub.Scheme, pub.Host)
	if !ok {
		return false
	}
	return normOrigin == pubOrigin
}

// mcpTransportHTTPSAllowed enforces verified HTTPS (direct TLS or trusted
// X-Forwarded-Proto: https) for all non-loopback deployments. Plain HTTP is
// allowed only when OUTPOST_PUBLIC_URL is an http:// loopback URL and both the
// peer and resolved client IP are loopback addresses.
func mcpTransportHTTPSAllowed(r *http.Request, cfg *config.Config) bool {
	if r == nil {
		return false
	}
	if r.TLS != nil {
		return true
	}
	info := httpx.ClientInfoFromContext(r.Context())
	if info.FromTrustedProxy && strings.EqualFold(info.Scheme, "https") {
		return true
	}
	pub := parsedPublicURL(cfg)
	if pub == nil {
		return false
	}
	if !strings.EqualFold(pub.Scheme, "http") || !isLoopbackHost(pub.Hostname()) {
		return false
	}
	if !isLoopbackAddrString(r.RemoteAddr) {
		return false
	}
	if info.IP != "" && !isLoopbackAddrString(info.IP) {
		return false
	}
	return true
}

func parsedPublicURL(cfg *config.Config) *url.URL {
	if cfg == nil {
		return nil
	}
	if u := cfg.ParsedPublicURL(); u != nil {
		return u
	}
	raw := strings.TrimRight(strings.TrimSpace(cfg.PublicURL), "/")
	if raw == "" {
		return nil
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil
	}
	return u
}

func normalizeOrigin(raw string) (string, bool) {
	if raw == "" || strings.EqualFold(raw, "null") {
		return "", false
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", false
	}
	if u.Path != "" && u.Path != "/" {
		return "", false
	}
	if u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return "", false
	}
	return normalizeOriginParts(u.Scheme, u.Host)
}

func normalizeOriginParts(scheme, host string) (string, bool) {
	normScheme := strings.ToLower(strings.TrimSpace(scheme))
	if normScheme != "http" && normScheme != "https" {
		return "", false
	}
	normHost, ok := normalizeHostForScheme(normScheme, host)
	if !ok {
		return "", false
	}
	return normScheme + "://" + normHost, true
}

func normalizeHostForScheme(scheme, rawHost string) (string, bool) {
	normScheme := strings.ToLower(strings.TrimSpace(scheme))
	trimmed := strings.TrimSpace(rawHost)
	if trimmed == "" || strings.ContainsAny(trimmed, "/\\@? ") {
		return "", false
	}
	u, err := url.Parse("http://" + trimmed)
	if err != nil || u.Hostname() == "" || u.Host != trimmed {
		return "", false
	}
	h := strings.ToLower(u.Hostname())
	port := u.Port()
	if (normScheme == "http" && port == "80") || (normScheme == "https" && port == "443") {
		port = ""
	}
	if strings.Contains(h, ":") {
		h = "[" + h + "]"
	}
	if port != "" {
		return h + ":" + port, true
	}
	return h, true
}

func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	addr, err := netip.ParseAddr(h)
	return err == nil && addr.Unmap().IsLoopback()
}

func isLoopbackAddrString(raw string) bool {
	host := strings.TrimSpace(raw)
	if host == "" {
		return false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")
	addr, err := netip.ParseAddr(host)
	return err == nil && addr.Unmap().IsLoopback()
}

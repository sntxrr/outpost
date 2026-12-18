package httpapi

import (
	"context"
	"net/http"
	"net/netip"
	"net/url"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const (
	// HTTPSRefusedReasonRequired indicates the request arrived over plain HTTP
	// without untrusted reverse-proxy headers while HTTPS enforcement is active.
	HTTPSRefusedReasonRequired = "https_required"
	// HTTPSRefusedReasonUntrustedProxy indicates the request arrived over plain
	// HTTP carrying forwarding headers from a peer outside OUTPOST_TRUSTED_PROXIES.
	HTTPSRefusedReasonUntrustedProxy = "untrusted_proxy"
	// HTTPSRefusedReasonPublicURLNotHTTPS indicates OUTPOST_PUBLIC_URL uses
	// non-loopback http:// while OUTPOST_HTTPS_ENFORCEMENT=enforce (limited
	// start state).
	HTTPSRefusedReasonPublicURLNotHTTPS = "public_url_not_https"
)

// HTTPSDecision summarizes the Enforce-mode HTTPS policy evaluation for a
// single HTTP request.
type HTTPSDecision struct {
	Allowed             bool
	RefusedReason       string
	SecureRequest       bool
	SameMachineLoopback bool
	UntrustedProxyHint  bool
	FromTrustedProxy    bool
}

// HTTPSProxyDiagnostic reports Instance-level HTTPS and reverse-proxy trust
// diagnostics for Admins, decoupled from whether MCP is enabled.
type HTTPSProxyDiagnostic struct {
	Status                 string `json:"status" enum:"ok,untrusted_proxy,insecure_http" doc:"Overall HTTPS and reverse-proxy status (ok, untrusted_proxy, or insecure_http)."`
	Warning                bool   `json:"warning" doc:"True when Outpost detects an untrusted reverse proxy or non-loopback plain HTTP configuration."`
	Message                string `json:"message,omitempty" doc:"Plain-English explanation of the detected HTTPS or reverse-proxy issue."`
	Fix                    string `json:"fix,omitempty" doc:"Actionable configuration fix naming OUTPOST_TRUSTED_PROXIES or OUTPOST_PUBLIC_URL."`
	Enforcement            string `json:"enforcement" enum:"warn,enforce" doc:"Effective OUTPOST_HTTPS_ENFORCEMENT policy (warn or enforce)."`
	PublicURL              string `json:"public_url" doc:"Canonical configured OUTPOST_PUBLIC_URL."`
	DirectTLS              bool   `json:"direct_tls" doc:"True when direct TLS certificate and key files are configured."`
	TrustedProxiesCount    int    `json:"trusted_proxies_count" minimum:"0" doc:"Number of configured OUTPOST_TRUSTED_PROXIES IP/CIDR entries."`
	UntrustedProxyDetected bool   `json:"untrusted_proxy_detected" doc:"True when an untrusted reverse proxy is detected via request headers or missing OUTPOST_TRUSTED_PROXIES on an https:// public URL without direct TLS."`
	RequestSecure          bool   `json:"request_secure" doc:"True when the current request arrived over verified HTTPS (direct TLS or trusted proxy)."`
}

type httpsRequestInfoCtxKey struct{}

// httpsRequestInfo carries request-derived diagnostic hints alongside
// httpx.ClientInfo so Huma handlers can inspect untrusted-proxy hints without
// direct access to *http.Request.
//
// SECURITY: UntrustedProxyHint is strictly a diagnostic hint for choosing a
// refusal reason or Admin diagnostic message; it MUST NEVER grant trust or
// treat an insecure request as secure.
type httpsRequestInfo struct {
	UntrustedProxyHint bool
}

func withHTTPSRequestInfo(ctx context.Context, info httpsRequestInfo) context.Context {
	return context.WithValue(ctx, httpsRequestInfoCtxKey{}, info)
}

func httpsRequestInfoFromContext(ctx context.Context) httpsRequestInfo {
	if ctx == nil {
		return httpsRequestInfo{}
	}
	info, _ := ctx.Value(httpsRequestInfoCtxKey{}).(httpsRequestInfo)
	return info
}

func httpsRequestContextMiddleware(cfgFn func() *config.Config) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var trusted []netip.Prefix
			if cfgFn != nil {
				if cfg := cfgFn(); cfg != nil {
					trusted = cfg.TrustedProxyPrefixes()
				}
			}
			info := httpsRequestInfo{
				UntrustedProxyHint: hasUntrustedProxyHeaders(r, trusted),
			}
			next.ServeHTTP(w, r.WithContext(withHTTPSRequestInfo(r.Context(), info)))
		})
	}
}

// hasUntrustedProxyHeaders reports whether r arrived without direct TLS from a
// peer not listed in trusted while carrying reverse-proxy forwarding headers.
//
// Strictly a diagnostic hint for selecting refusal reasons and messages; never
// used to grant trust or treat a request as secure.
func hasUntrustedProxyHeaders(r *http.Request, trusted []netip.Prefix) bool {
	if r == nil || r.TLS != nil {
		return false
	}
	info := httpx.ClientInfoFromContext(r.Context())
	if info.PeerIP == "" && !info.FromTrustedProxy && !info.DirectTLS {
		info = httpx.ResolveClientInfo(r, trusted)
	}
	if info.DirectTLS || info.FromTrustedProxy {
		return false
	}
	return hasForwardedProxyHeader(r.Header)
}

func hasForwardedProxyHeader(h http.Header) bool {
	if h == nil {
		return false
	}
	for _, key := range []string{"X-Forwarded-Proto", "X-Forwarded-For", "X-Forwarded-Host", "Forwarded"} {
		for _, v := range h.Values(key) {
			if strings.TrimSpace(v) != "" {
				return true
			}
		}
	}
	return false
}

// EvaluateHTTPSPolicy evaluates Outpost's Enforce-mode HTTPS policy for r.
//
// In Warn mode (!cfg.HTTPSEnforced()), Allowed is always true and RefusedReason
// is empty.
//
// In Enforce mode:
//   - Limited-state refusal: when OUTPOST_PUBLIC_URL is non-loopback http://,
//     the request is refused with RefusedReason="public_url_not_https" even if
//     r arrived over TLS.
//   - Otherwise, r is allowed iff httpx.IsSecureRequest(r, trustedProxies) or
//     httpx.IsSameMachineLoopback(r, publicURL, trustedProxies).
//   - Otherwise, r is refused with "untrusted_proxy" when forwarding headers
//     arrived from an untrusted peer, or "https_required" otherwise.
func EvaluateHTTPSPolicy(r *http.Request, cfg *config.Config) HTTPSDecision {
	var trusted []netip.Prefix
	var publicURL *url.URL
	if cfg != nil {
		trusted = cfg.TrustedProxyPrefixes()
		publicURL = cfg.ParsedPublicURL()
	}
	var info httpx.ClientInfo
	if r != nil {
		info = httpx.ClientInfoFromContext(r.Context())
		if info.PeerIP == "" && !info.FromTrustedProxy && !info.DirectTLS {
			info = httpx.ResolveClientInfo(r, trusted)
		}
	}
	secure := httpx.IsSecureRequest(r, trusted)
	sameMachine := !secure && httpx.IsSameMachineLoopback(r, publicURL, trusted)
	untrustedProxy := !secure && hasUntrustedProxyHeaders(r, trusted)
	return decideHTTPSPolicy(cfg, secure, sameMachine, untrustedProxy, info.FromTrustedProxy)
}

// EvaluateHTTPSPolicyContext is the context-based equivalent of
// EvaluateHTTPSPolicy for Huma handlers whose ctx was populated by
// TrustedProxyMiddleware and httpsRequestContextMiddleware.
func EvaluateHTTPSPolicyContext(ctx context.Context, cfg *config.Config) HTTPSDecision {
	var publicURL *url.URL
	if cfg != nil {
		publicURL = cfg.ParsedPublicURL()
	}
	info := httpx.ClientInfoFromContext(ctx)
	secure := httpx.IsSecureContext(ctx)
	sameMachine := !secure && httpx.IsSameMachineLoopbackContext(ctx, publicURL)
	untrustedProxy := !secure && httpsRequestInfoFromContext(ctx).UntrustedProxyHint
	return decideHTTPSPolicy(cfg, secure, sameMachine, untrustedProxy, info.FromTrustedProxy)
}

func decideHTTPSPolicy(cfg *config.Config, secure, sameMachine, untrustedProxy, fromTrustedProxy bool) HTTPSDecision {
	d := HTTPSDecision{
		Allowed:             true,
		SecureRequest:       secure,
		SameMachineLoopback: sameMachine,
		UntrustedProxyHint:  untrustedProxy,
		FromTrustedProxy:    fromTrustedProxy,
	}
	if cfg == nil || !cfg.HTTPSEnforced() {
		return d
	}
	if cfg.InLimitedHTTPState() {
		d.Allowed = false
		d.RefusedReason = HTTPSRefusedReasonPublicURLNotHTTPS
		return d
	}
	if secure || sameMachine {
		return d
	}
	d.Allowed = false
	if untrustedProxy {
		d.RefusedReason = HTTPSRefusedReasonUntrustedProxy
	} else {
		d.RefusedReason = HTTPSRefusedReasonRequired
	}
	return d
}

// NewHTTPSRequiredProblem builds the HTTP 403 RFC 9457 Problem Details payload
// for a refused HTTPS enforcement decision.
func NewHTTPSRequiredProblem(ctx context.Context, decision HTTPSDecision) *Problem {
	var detail string
	switch decision.RefusedReason {
	case HTTPSRefusedReasonPublicURLNotHTTPS:
		detail = "HTTPS is required. OUTPOST_PUBLIC_URL must use https:// before sign-in and API requests are accepted."
	case HTTPSRefusedReasonUntrustedProxy:
		detail = "HTTPS is required. This request arrived through a reverse proxy not listed in OUTPOST_TRUSTED_PROXIES."
	default:
		detail = "HTTPS is required for this endpoint."
	}
	p := NewProblem(http.StatusForbidden, "https_required", detail).
		WithHeader("Cache-Control", "no-store")
	if ctx != nil {
		p.RequestID = logging.RequestIDFromContext(ctx)
	}
	return p
}

func enforceHTTPSProblem(r *http.Request, cfg *config.Config) *Problem {
	decision := EvaluateHTTPSPolicy(r, cfg)
	if decision.Allowed {
		return nil
	}
	var ctx context.Context
	if r != nil {
		ctx = r.Context()
	}
	return NewHTTPSRequiredProblem(ctx, decision)
}

// RequireHTTPSMiddleware enforces Outpost's Enforce-mode HTTPS policy on raw
// chi handlers, writing HTTP 403 RFC 9457 Problem Details (code: https_required)
// when the request is refused.
func RequireHTTPSMiddleware(cfgFn func() *config.Config) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var cfg *config.Config
			if cfgFn != nil {
				cfg = cfgFn()
			}
			if prob := enforceHTTPSProblem(r, cfg); prob != nil {
				WriteProblem(w, r, prob)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

func writeHumaProblem(api huma.API, ctx huma.Context, prob *Problem) {
	for k, vals := range prob.Headers {
		for i, v := range vals {
			if i == 0 {
				ctx.SetHeader(k, v)
			} else {
				ctx.AppendHeader(k, v)
			}
		}
	}
	_ = huma.WriteErr(api, ctx, prob.Status, prob.Detail, prob)
}

func humaHTTPSEnforceMiddleware(api huma.API, cfgFn func() *config.Config) func(ctx huma.Context, next func(huma.Context)) {
	return func(ctx huma.Context, next func(huma.Context)) {
		r, _ := humachi.Unwrap(ctx)
		var cfg *config.Config
		if cfgFn != nil {
			cfg = cfgFn()
		}
		if prob := enforceHTTPSProblem(r, cfg); prob != nil {
			writeHumaProblem(api, ctx, prob)
			return
		}
		next(ctx)
	}
}

func newHTTPSEnforcedGroup(api huma.API, cfgFn func() *config.Config) *huma.Group {
	grp := huma.NewGroup(api)
	grp.UseMiddleware(humaHTTPSEnforceMiddleware(api, cfgFn))
	return grp
}

// BuildHTTPSProxyDiagnostic computes the general Admin HTTPS and reverse-proxy
// diagnostic for r and cfg, independent of whether MCP is enabled.
func BuildHTTPSProxyDiagnostic(r *http.Request, cfg *config.Config) HTTPSProxyDiagnostic {
	return buildHTTPSProxyDiagnosticFromDecision(EvaluateHTTPSPolicy(r, cfg), cfg)
}

// BuildHTTPSProxyDiagnosticContext computes the general Admin HTTPS and
// reverse-proxy diagnostic from a request context populated by
// TrustedProxyMiddleware and httpsRequestContextMiddleware.
func BuildHTTPSProxyDiagnosticContext(ctx context.Context, cfg *config.Config) HTTPSProxyDiagnostic {
	return buildHTTPSProxyDiagnosticFromDecision(EvaluateHTTPSPolicyContext(ctx, cfg), cfg)
}

func buildHTTPSProxyDiagnosticFromDecision(decision HTTPSDecision, cfg *config.Config) HTTPSProxyDiagnostic {
	enforcement := config.HTTPSEnforcementWarn
	publicURL := canonicalPublicURL(cfg)
	hasDirectTLS := false
	trustedCount := 0
	isHTTPS := false
	isNonLoopbackHTTP := false
	enforced := false

	if cfg != nil {
		if cfg.HTTPSEnforcement != "" {
			enforcement = cfg.HTTPSEnforcement
		}
		hasDirectTLS = strings.TrimSpace(cfg.TLSCertFile) != "" && strings.TrimSpace(cfg.TLSKeyFile) != ""
		trustedCount = len(cfg.TrustedProxies)
		isHTTPS = cfg.IsHTTPS()
		isNonLoopbackHTTP = cfg.IsNonLoopbackHTTP()
		enforced = cfg.HTTPSEnforced()
	}

	diag := HTTPSProxyDiagnostic{
		Status:              "ok",
		Enforcement:         enforcement,
		PublicURL:           publicURL,
		DirectTLS:           hasDirectTLS,
		TrustedProxiesCount: trustedCount,
		RequestSecure:       decision.SecureRequest,
	}

	if isNonLoopbackHTTP {
		diag.Status = "insecure_http"
		diag.Warning = true
		diag.UntrustedProxyDetected = decision.UntrustedProxyHint
		if enforced {
			diag.Message = "OUTPOST_PUBLIC_URL uses plain http:// on a non-loopback host while HTTPS enforcement is enabled; sign-in, authenticated requests, and Share Links are refused."
		} else {
			diag.Message = "OUTPOST_PUBLIC_URL uses plain http:// on a non-loopback host. The next release will refuse plain-HTTP sign-in and authenticated requests."
		}
		diag.Fix = "Set OUTPOST_PUBLIC_URL to an https:// address, and configure either direct TLS (tls.cert_file and tls.key_file) or OUTPOST_TRUSTED_PROXIES for your TLS-terminating reverse proxy."
		return diag
	}

	missingTrustedProxyForHTTPS := isHTTPS && !hasDirectTLS && trustedCount == 0
	trustedProxyMissingHTTPSProto := isHTTPS && !hasDirectTLS && trustedCount > 0 && decision.FromTrustedProxy && !decision.SecureRequest
	if decision.UntrustedProxyHint || missingTrustedProxyForHTTPS || trustedProxyMissingHTTPSProto {
		diag.Status = "untrusted_proxy"
		diag.Warning = true
		if decision.UntrustedProxyHint {
			diag.UntrustedProxyDetected = true
			diag.Message = "This request arrived through a reverse proxy that is not listed in OUTPOST_TRUSTED_PROXIES, so Outpost sees plain HTTP."
			diag.Fix = "Set OUTPOST_TRUSTED_PROXIES to your reverse proxy's IP or CIDR (and forward X-Forwarded-Proto: https), or configure tls.cert_file and tls.key_file for direct HTTPS."
		} else if missingTrustedProxyForHTTPS {
			diag.UntrustedProxyDetected = true
			diag.Message = "OUTPOST_PUBLIC_URL uses https:// without direct TLS or OUTPOST_TRUSTED_PROXIES configured, so requests behind a reverse proxy appear as plain HTTP."
			diag.Fix = "Set OUTPOST_TRUSTED_PROXIES to your reverse proxy's IP or CIDR (and forward X-Forwarded-Proto: https), or configure tls.cert_file and tls.key_file for direct HTTPS."
		} else {
			diag.Message = "This request arrived from a trusted reverse proxy without X-Forwarded-Proto: https, so Outpost sees plain HTTP and will refuse requests when OUTPOST_HTTPS_ENFORCEMENT=enforce."
			diag.Fix = "Configure your reverse proxy to forward X-Forwarded-Proto: https on HTTPS requests so Outpost verifies HTTPS."
		}
		return diag
	}

	return diag
}

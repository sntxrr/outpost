package httpapi

import (
	"net/http"
	"net/netip"
	"net/url"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

func isSafeHTTPMethod(method string) bool {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodOptions, http.MethodTrace:
		return true
	default:
		return false
	}
}

// verifyCookieCSRF enforces Origin and Sec-Fetch-Site same-origin verification on
// cookie-authenticated unsafe HTTP methods (POST, PUT, PATCH, DELETE).
// Requests must present a valid same-origin Origin and/or Sec-Fetch-Site: same-origin
// (or none). If both headers are present, both must satisfy same-origin checks.
func verifyCookieCSRF(r *http.Request, cfgFn func() *config.Config) *Problem {
	if r == nil || isSafeHTTPMethod(r.Method) {
		return nil
	}

	secFetchSite := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	origin := strings.TrimSpace(r.Header.Get("Origin"))

	if secFetchSite == "" && origin == "" {
		return newCSRFProblem(r, "missing Origin or Sec-Fetch-Site header for cookie-authenticated request")
	}

	if secFetchSite != "" {
		switch secFetchSite {
		case "same-origin", "none":
		default:
			return newCSRFProblem(r, "cross-site request blocked by CSRF policy")
		}
	}

	if origin != "" {
		normOrigin, ok := normalizeOriginURL(origin)
		if !ok {
			return newCSRFProblem(r, "invalid Origin header")
		}
		allowed := allowedOriginsForRequest(r, cfgFn)
		if _, match := allowed[normOrigin]; !match {
			return newCSRFProblem(r, "origin mismatch blocked by CSRF policy")
		}
	}

	return nil
}

func newCSRFProblem(r *http.Request, detail string) *Problem {
	p := NewProblem(http.StatusForbidden, "csrf_failed", detail)
	if r != nil {
		p.RequestID = logging.RequestIDFromContext(r.Context())
	}
	return p
}

func allowedOriginsForRequest(r *http.Request, cfgFn func() *config.Config) map[string]struct{} {
	allowed := make(map[string]struct{}, 2)

	publicHTTPS := false
	var trusted []netip.Prefix
	if cfgFn != nil {
		if cfg := cfgFn(); cfg != nil {
			publicHTTPS = cfg.IsHTTPS()
			trusted = cfg.TrustedProxyPrefixes()
			if u := cfg.ParsedPublicURL(); u != nil {
				if norm, ok := normalizeOriginFromParts(u.Scheme, u.Host); ok {
					allowed[norm] = struct{}{}
				}
			}
		}
	}

	if r != nil {
		reqScheme := "http"
		if httpx.IsSecureRequest(r, trusted) {
			reqScheme = "https"
		}
		reqHost := ClientInfoFromContext(r.Context()).Host
		if reqHost == "" {
			reqHost = httpx.ResolveClientInfo(r, trusted).Host
		}
		if reqHost == "" {
			reqHost = r.Host
		}
		// Never allow an http:// request origin when OUTPOST_PUBLIC_URL requires https://
		// (prevents scheme-downgrade CSRF bypass behind a TLS-terminating reverse proxy).
		if reqHost != "" && (!publicHTTPS || reqScheme == "https") {
			if norm, ok := normalizeOriginFromParts(reqScheme, reqHost); ok {
				allowed[norm] = struct{}{}
			}
		}
	}

	return allowed
}

func normalizeOriginURL(raw string) (string, bool) {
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
	return normalizeOriginFromParts(u.Scheme, u.Host)
}

func normalizeOriginFromParts(scheme, host string) (string, bool) {
	scheme = strings.ToLower(strings.TrimSpace(scheme))
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	u, err := url.Parse(scheme + "://" + strings.TrimSpace(host))
	if err != nil || u.Hostname() == "" {
		return "", false
	}
	h := strings.ToLower(u.Hostname())
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	if strings.Contains(h, ":") {
		h = "[" + h + "]"
	}
	if port != "" {
		return scheme + "://" + h + ":" + port, true
	}
	return scheme + "://" + h, true
}

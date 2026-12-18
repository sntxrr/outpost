package httpx

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"strings"
)

type clientInfoCtxKey struct{}

// ClientInfo holds the resolved client IP, connecting peer IP, scheme, host,
// and User-Agent after applying fail-closed trusted_proxies verification.
type ClientInfo struct {
	IP                 string
	PeerIP             string
	Scheme             string
	Host               string
	UserAgent          string
	DirectTLS          bool
	FromTrustedProxy   bool
	ForwardedIPInvalid bool
}

// IsSecure reports whether the request arrived over verified HTTPS:
// direct TLS or X-Forwarded-Proto: https from a trusted proxy.
func (c ClientInfo) IsSecure() bool {
	return c.DirectTLS || (c.FromTrustedProxy && strings.EqualFold(c.Scheme, "https"))
}

// WithClientInfo attaches resolved ClientInfo to ctx.
func WithClientInfo(ctx context.Context, info ClientInfo) context.Context {
	return context.WithValue(ctx, clientInfoCtxKey{}, info)
}

func clientInfoFromContext(ctx context.Context) (ClientInfo, bool) {
	if ctx == nil {
		return ClientInfo{}, false
	}
	v, ok := ctx.Value(clientInfoCtxKey{}).(ClientInfo)
	return v, ok
}

// ClientInfoFromContext returns the resolved ClientInfo for the request.
func ClientInfoFromContext(ctx context.Context) ClientInfo {
	info, _ := clientInfoFromContext(ctx)
	return info
}

// ResolveClientInfo resolves client IP, peer IP, scheme, host, and User-Agent
// from r using fail-closed trusted_proxies verification.
func ResolveClientInfo(r *http.Request, trustedProxies []netip.Prefix) ClientInfo {
	if r == nil {
		return ClientInfo{}
	}
	peerAddr, peerOK := parseRemoteAddr(r.RemoteAddr)
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	info := ClientInfo{
		IP:        r.RemoteAddr,
		Scheme:    scheme,
		Host:      r.Host,
		UserAgent: r.UserAgent(),
		DirectTLS: r.TLS != nil,
	}
	if peerOK {
		info.IP = peerAddr.String()
		info.PeerIP = peerAddr.String()
	}

	if peerOK && matchesAnyPrefix(peerAddr, trustedProxies) {
		info.FromTrustedProxy = true
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			if resolvedIP, ok := resolveForwardedFor(xff, trustedProxies); ok {
				info.IP = resolvedIP.String()
			} else {
				info.ForwardedIPInvalid = true
			}
		}
		if xfp := firstCSVToken(r.Header.Get("X-Forwarded-Proto")); xfp != "" {
			lower := strings.ToLower(xfp)
			if lower == "http" || lower == "https" {
				info.Scheme = lower
			}
		}
		if xfh := firstCSVToken(r.Header.Get("X-Forwarded-Host")); xfh != "" && isSafeHostHeader(xfh) {
			info.Host = xfh
		}
	}
	return info
}

// TrustedProxyMiddleware enforces fail-closed trusted_proxies handling:
// X-Forwarded-For, X-Forwarded-Proto, and X-Forwarded-Host are completely
// ignored unless the connecting peer's IP matches the configured CIDR allowlist.
func TrustedProxyMiddleware(getPrefixes func() []netip.Prefix) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var prefixes []netip.Prefix
			if getPrefixes != nil {
				prefixes = getPrefixes()
			}
			info := ResolveClientInfo(r, prefixes)
			ctx := WithClientInfo(r.Context(), info)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

func parseRemoteAddr(remoteAddr string) (netip.Addr, bool) {
	host := strings.TrimSpace(remoteAddr)
	if host == "" {
		return netip.Addr{}, false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}, false
	}
	return addr.Unmap(), true
}

func matchesAnyPrefix(addr netip.Addr, prefixes []netip.Prefix) bool {
	for _, p := range prefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// resolveForwardedFor walks X-Forwarded-For from right to left (closest hop to
// furthest) and returns the right-most valid IP that is not itself a trusted
// proxy, preventing spoofing via client-prepended X-Forwarded-For entries.
func resolveForwardedFor(header string, trusted []netip.Prefix) (netip.Addr, bool) {
	parts := strings.Split(header, ",")
	var fallback netip.Addr
	var haveFallback bool
	for i := len(parts) - 1; i >= 0; i-- {
		tok := strings.TrimSpace(parts[i])
		if tok == "" {
			continue
		}
		addr, err := netip.ParseAddr(tok)
		if err != nil {
			// Fail closed on unparseable right-most/hop token so a malformed
			// proxy entry never falls through to an earlier spoofed IP.
			return netip.Addr{}, false
		}
		addr = addr.Unmap()
		fallback = addr
		haveFallback = true
		if !matchesAnyPrefix(addr, trusted) {
			return addr, true
		}
	}
	return fallback, haveFallback
}

func firstCSVToken(v string) string {
	tok, _, _ := strings.Cut(v, ",")
	return strings.TrimSpace(tok)
}

func isSafeHostHeader(host string) bool {
	if host == "" || strings.ContainsAny(host, " \t\r\n/\\@") {
		return false
	}
	return true
}

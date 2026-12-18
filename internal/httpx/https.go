package httpx

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
)

// IsSecureRequest reports whether r arrived over verified HTTPS: either direct
// TLS (r.TLS != nil) or through a trusted proxy asserting X-Forwarded-Proto: https.
func IsSecureRequest(r *http.Request, trustedProxies []netip.Prefix) bool {
	if r == nil {
		return false
	}
	if r.TLS != nil {
		return true
	}
	if info, ok := clientInfoFromContext(r.Context()); ok {
		return info.IsSecure()
	}
	return ResolveClientInfo(r, trustedProxies).IsSecure()
}

// IsSecureContext reports whether the request associated with ctx (populated by
// TrustedProxyMiddleware) arrived over verified HTTPS.
func IsSecureContext(ctx context.Context) bool {
	return ClientInfoFromContext(ctx).IsSecure()
}

// IsLoopbackHost reports whether rawHost identifies a loopback host:
// localhost, *.localhost, 127.0.0.0/8 (such as 127.0.0.1), or ::1.
// Ports, IPv6 brackets, letter case, and a trailing DNS root dot are ignored.
func IsLoopbackHost(rawHost string) bool {
	host := strings.TrimSpace(rawHost)
	if host == "" || strings.ContainsAny(host, " \t\r\n/\\@") {
		return false
	}
	bracketed := strings.HasPrefix(host, "[")
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	} else if bracketed && strings.HasSuffix(host, "]") {
		host = host[1 : len(host)-1]
	}
	host = strings.TrimSpace(host)
	if host == "" {
		return false
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		if bracketed && !addr.Is6() {
			return false
		}
		return addr.Unmap().IsLoopback()
	}
	if bracketed {
		return false
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if host == "localhost" {
		return true
	}
	if label, ok := strings.CutSuffix(host, ".localhost"); ok {
		return label != "" && !strings.HasPrefix(label, ".") && !strings.HasSuffix(label, ".") && !strings.Contains(label, "..")
	}
	return false
}

// IsSameMachineLoopback reports whether r qualifies for the permanent
// same-machine plain-http:// loopback exception: publicURL uses http:// with a
// loopback host AND both the connecting peer IP and resolved client IP are
// loopback addresses (127.0.0.0/8 or ::1).
func IsSameMachineLoopback(r *http.Request, publicURL *url.URL, trustedProxies []netip.Prefix) bool {
	if r == nil || !isLoopbackHTTPPublicURL(publicURL) {
		return false
	}
	peerAddr, peerOK := parseRemoteAddr(r.RemoteAddr)
	if !peerOK || !peerAddr.IsLoopback() {
		return false
	}
	info, ok := clientInfoFromContext(r.Context())
	if !ok {
		info = ResolveClientInfo(r, trustedProxies)
	}
	if info.ForwardedIPInvalid || info.IP == "" {
		return false
	}
	clientAddr, clientOK := parseRemoteAddr(info.IP)
	return clientOK && clientAddr.IsLoopback()
}

// IsSameMachineLoopbackContext is the context-based equivalent of
// IsSameMachineLoopback for handlers whose ctx was populated by
// TrustedProxyMiddleware.
func IsSameMachineLoopbackContext(ctx context.Context, publicURL *url.URL) bool {
	if !isLoopbackHTTPPublicURL(publicURL) {
		return false
	}
	info, ok := clientInfoFromContext(ctx)
	if !ok {
		return false
	}
	peerAddr, peerOK := parseRemoteAddr(info.PeerIP)
	if !peerOK || !peerAddr.IsLoopback() {
		return false
	}
	if info.ForwardedIPInvalid || info.IP == "" {
		return false
	}
	clientAddr, clientOK := parseRemoteAddr(info.IP)
	return clientOK && clientAddr.IsLoopback()
}

func isLoopbackHTTPPublicURL(publicURL *url.URL) bool {
	if publicURL == nil || !strings.EqualFold(publicURL.Scheme, "http") {
		return false
	}
	host := publicURL.Hostname()
	return host != "" && IsLoopbackHost(host)
}

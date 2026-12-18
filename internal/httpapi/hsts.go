package httpapi

import (
	"net/http"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

const hstsHeaderValue = "max-age=31536000"

// HSTSMiddleware emits Strict-Transport-Security on verified HTTPS requests
// (direct TLS or X-Forwarded-Proto: https from a trusted proxy) when
// OUTPOST_PUBLIC_URL uses https://, skipping all loopback hosts (localhost,
// *.localhost, 127.0.0.1, ::1) so local development never pins sticky HSTS.
func HSTSMiddleware(getConfig func() *config.Config) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if shouldSendHSTS(getConfig, r) {
				w.Header().Set("Strict-Transport-Security", hstsHeaderValue)
			}
			next.ServeHTTP(w, r)
		})
	}
}

func shouldSendHSTS(getConfig func() *config.Config, r *http.Request) bool {
	if getConfig == nil || r == nil {
		return false
	}
	cfg := getConfig()
	if cfg == nil || !cfg.IsHTTPS() {
		return false
	}
	if !httpx.IsSecureRequest(r, cfg.TrustedProxyPrefixes()) {
		return false
	}
	if u := cfg.ParsedPublicURL(); u != nil && httpx.IsLoopbackHost(u.Hostname()) {
		return false
	}
	host := httpx.ClientInfoFromContext(r.Context()).Host
	if host == "" {
		host = httpx.ResolveClientInfo(r, cfg.TrustedProxyPrefixes()).Host
	}
	if host == "" {
		host = r.Host
	}
	return !httpx.IsLoopbackHost(host)
}

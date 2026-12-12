package httpapi

import (
	"net"
	"net/http"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

const hstsHeaderValue = "max-age=31536000"

// HSTSMiddleware emits Strict-Transport-Security on verified HTTPS requests
// (direct TLS or X-Forwarded-Proto: https from a trusted proxy) when
// OUTPOST_PUBLIC_URL uses https://, skipping localhost and *.localhost hosts
// so local development never pins sticky HSTS.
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
	info := httpx.ClientInfoFromContext(r.Context())
	if info.Scheme != "https" {
		return false
	}
	if u := cfg.ParsedPublicURL(); u != nil && isLocalhostHost(u.Hostname()) {
		return false
	}
	host := info.Host
	if host == "" {
		host = r.Host
	}
	return !isLocalhostHost(host)
}

func isLocalhostHost(rawHost string) bool {
	host := strings.TrimSpace(rawHost)
	if host == "" {
		return false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	} else if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		host = host[1 : len(host)-1]
	}
	host = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	return host == "localhost" || strings.HasSuffix(host, ".localhost")
}

package httpapi

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

type oauthProtectedResourceMetadata struct {
	Resource               string   `json:"resource"`
	AuthorizationServers   []string `json:"authorization_servers"`
	ScopesSupported        []string `json:"scopes_supported"`
	BearerMethodsSupported []string `json:"bearer_methods_supported"`
}

type oauthAuthorizationServerMetadata struct {
	Issuer                                     string   `json:"issuer"`
	AuthorizationEndpoint                      string   `json:"authorization_endpoint"`
	TokenEndpoint                              string   `json:"token_endpoint"`
	RevocationEndpoint                         string   `json:"revocation_endpoint"`
	RegistrationEndpoint                       string   `json:"registration_endpoint,omitempty"`
	ResponseTypesSupported                     []string `json:"response_types_supported"`
	GrantTypesSupported                        []string `json:"grant_types_supported"`
	TokenEndpointAuthMethodsSupported          []string `json:"token_endpoint_auth_methods_supported"`
	RevocationEndpointAuthMethodsSupported     []string `json:"revocation_endpoint_auth_methods_supported"`
	CodeChallengeMethodsSupported              []string `json:"code_challenge_methods_supported"`
	ScopesSupported                            []string `json:"scopes_supported"`
	AuthorizationResponseIssParameterSupported bool     `json:"authorization_response_iss_parameter_supported"`
	ClientIDMetadataDocumentSupported          bool     `json:"client_id_metadata_document_supported,omitempty"`
}

func registerOAuthDiscoveryRoutes(root chi.Router, deps Dependencies) {
	protectedResourceHandler := func(w http.ResponseWriter, r *http.Request) {
		policy, err := resolveDiscoveryMCPPolicy(r.Context(), deps)
		if err != nil {
			http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
			return
		}
		if !policy.Enabled {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
			return
		}
		if !checkWellKnownOrigin(r, deps.Config) {
			http.Error(w, http.StatusText(http.StatusForbidden), http.StatusForbidden)
			return
		}
		baseURL := canonicalPublicURL(deps.Config())
		w.Header().Set("Cache-Control", "no-store")
		writeDiscoveryJSON(w, r, oauthProtectedResourceMetadata{
			Resource:               auth.CanonicalMCPResourceURL(baseURL),
			AuthorizationServers:   []string{baseURL},
			ScopesSupported:        []string{auth.ScopeMCP},
			BearerMethodsSupported: []string{"header"},
		})
	}

	root.HandleFunc(auth.OAuthProtectedResourcePath, protectedResourceHandler)
	root.HandleFunc(auth.OAuthProtectedResourceMCPPath, protectedResourceHandler)

	root.HandleFunc(auth.OAuthAuthorizationServerPath, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
			return
		}
		if !checkWellKnownOrigin(r, deps.Config) {
			http.Error(w, http.StatusText(http.StatusForbidden), http.StatusForbidden)
			return
		}
		policy, err := resolveDiscoveryMCPPolicy(r.Context(), deps)
		if err != nil {
			http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
			return
		}
		baseURL := canonicalPublicURL(deps.Config())
		scopes := []string{
			auth.ScopeRead,
			auth.ScopeWrite,
			auth.ScopeDAV,
			auth.ScopeAdmin,
			"offline_access",
		}
		meta := oauthAuthorizationServerMetadata{
			Issuer:                                     baseURL,
			AuthorizationEndpoint:                      baseURL + auth.OAuthAuthorizePath,
			TokenEndpoint:                              baseURL + auth.OAuthTokenPath,
			RevocationEndpoint:                         baseURL + auth.OAuthRevokePath,
			ResponseTypesSupported:                     []string{"code"},
			GrantTypesSupported:                        []string{"authorization_code", "refresh_token"},
			TokenEndpointAuthMethodsSupported:          []string{"none"},
			RevocationEndpointAuthMethodsSupported:     []string{"none"},
			CodeChallengeMethodsSupported:              []string{"S256"},
			ScopesSupported:                            scopes,
			AuthorizationResponseIssParameterSupported: true,
		}
		if policy.Enabled {
			meta.ScopesSupported = append(meta.ScopesSupported, auth.ScopeMCP)
			if policy.CIMDMode != settings.MCPRegistrationOff {
				meta.ClientIDMetadataDocumentSupported = true
			}
			if policy.DCRMode != settings.MCPRegistrationOff {
				meta.RegistrationEndpoint = baseURL + auth.OAuthRegisterPath
			}
		}
		w.Header().Set("Cache-Control", "no-store")
		writeDiscoveryJSON(w, r, meta)
	})
}

func writeDiscoveryJSON(w http.ResponseWriter, r *http.Request, payload any) {
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func resolveDiscoveryMCPPolicy(ctx context.Context, deps Dependencies) (settings.MCPRuntimePolicy, error) {
	var cfg *config.Config
	if deps.Config != nil {
		cfg = deps.Config()
	}
	if deps.Store != nil {
		if store := deps.Store(); store != nil {
			return settings.ResolveMCPRuntimePolicy(ctx, store.Queries(), cfg)
		}
	}
	return settings.MCPRuntimePolicy{
		Enabled:             cfg != nil && cfg.MCP.Enabled,
		AccessTokensEnabled: true,
		CIMDMode:            settings.MCPRegistrationAllowlisted,
		DCRMode:             settings.MCPRegistrationOff,
	}, nil
}

func canonicalPublicURL(cfg *config.Config) string {
	if cfg == nil {
		return ""
	}
	return strings.TrimRight(strings.TrimSpace(cfg.PublicURL), "/")
}

// checkWellKnownOrigin allows absent Origin (server-to-server / CLI discovery)
// and same-origin requests, rejecting cross-origin browser requests with zero
// CORS headers.
func checkWellKnownOrigin(r *http.Request, cfgFn func() *config.Config) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	normOrigin, ok := normalizeOriginURL(origin)
	if !ok {
		return false
	}
	allowed := allowedOriginsForRequest(r, cfgFn)
	_, match := allowed[normOrigin]
	return match
}

// isVerifiedHTTPS reports whether r arrived over direct TLS or a trusted proxy
// asserting X-Forwarded-Proto: https.
func isVerifiedHTTPS(r *http.Request) bool {
	if r == nil {
		return false
	}
	if r.TLS != nil {
		return true
	}
	info := ClientInfoFromContext(r.Context())
	return info.FromTrustedProxy && strings.EqualFold(info.Scheme, "https")
}

// mcpTokenTransportAllowed enforces mandatory verified HTTPS on off-loopback
// MCP token exchanges. Plain HTTP is allowed only when OUTPOST_PUBLIC_URL is
// an http:// loopback URL and both the connecting peer and resolved client IP
// are loopback addresses.
func mcpTokenTransportAllowed(r *http.Request, cfg *config.Config) bool {
	if isVerifiedHTTPS(r) {
		return true
	}
	if cfg == nil {
		return false
	}
	u := cfg.ParsedPublicURL()
	if u == nil {
		parsed, err := url.Parse(canonicalPublicURL(cfg))
		if err != nil {
			return false
		}
		u = parsed
	}
	if !strings.EqualFold(u.Scheme, "http") || !isLoopbackHost(u.Hostname()) {
		return false
	}
	if !isLoopbackAddrString(r.RemoteAddr) {
		return false
	}
	if info := ClientInfoFromContext(r.Context()); info.IP != "" && !isLoopbackAddrString(info.IP) {
		return false
	}
	return true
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

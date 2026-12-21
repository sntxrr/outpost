package httpx

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// AuthorizeMutationFunc rechecks authentication, Admin role, and Step-up
// Re-authentication inside the same SQLite write transaction as a mutation.
type AuthorizeMutationFunc func(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, requireAdmin, requireStepUp bool) error

// SessionSecurity returns the OpenAPI security requirement allowing a web
// session cookie (either the HTTPS __Host- cookie or the plain-HTTP / legacy
// transition cookie).
func SessionSecurity() []map[string][]string {
	return []map[string][]string{
		{"hostSessionCookie": {}},
		{"sessionCookie": {}},
	}
}

// AuthenticatedSecurity returns the OpenAPI security requirement allowing
// either a session cookie or an OAuth bearer token.
func AuthenticatedSecurity() []map[string][]string {
	return []map[string][]string{
		{"hostSessionCookie": {}},
		{"sessionCookie": {}},
		{"oauthBearer": {}},
	}
}

// BearerSecurity returns the OpenAPI security requirement allowing only an
// OAuth 2.0 Bearer token.
func BearerSecurity() []map[string][]string {
	return []map[string][]string{
		{"oauthBearer": {}},
	}
}

// RegisterSecuritySchemes registers Outpost's session cookie and OAuth bearer
// security schemes on oas.
func RegisterSecuritySchemes(oas *huma.OpenAPI) {
	if oas.Components == nil {
		oas.Components = &huma.Components{}
	}
	if oas.Components.SecuritySchemes == nil {
		oas.Components.SecuritySchemes = make(map[string]*huma.SecurityScheme)
	}
	oas.Components.SecuritySchemes["hostSessionCookie"] = &huma.SecurityScheme{
		Type:        "apiKey",
		In:          "cookie",
		Name:        "__Host-outpost_session",
		Description: "Server-side revocable Outpost web session cookie issued on HTTPS Instances (Secure, HttpOnly, SameSite=Lax, Path=/, no Domain).",
	}
	oas.Components.SecuritySchemes["sessionCookie"] = &huma.SecurityScheme{
		Type:        "apiKey",
		In:          "cookie",
		Name:        "outpost_session",
		Description: "Server-side revocable Outpost web session cookie on plain HTTP Instances (and accepted as a one-release transition fallback on HTTPS Instances, where it is transparently reissued as __Host-outpost_session).",
	}
	oas.Components.SecuritySchemes["oauthBearer"] = &huma.SecurityScheme{
		Type:        "http",
		Scheme:      "bearer",
		Description: "Opaque OAuth 2.0 access token issued via Authorization Code + PKCE.",
	}
}

// RegisterNamedSchema registers Go type T under name in reg and returns a
// JSON Schema $ref pointing to "#/components/schemas/<name>".
func RegisterNamedSchema[T any](reg huma.Registry, name string) *huma.Schema {
	s := reg.Schema(reflect.TypeFor[T](), false, name)
	reg.Map()[name] = s
	return &huma.Schema{Ref: "#/components/schemas/" + name}
}

// AuthenticatedOperation builds a baseline authenticated Huma operation with
// standard security schemes and a 64 KiB default body limit.
func AuthenticatedOperation(id, method, path, summary, tag string) huma.Operation {
	return huma.Operation{
		OperationID:  id,
		Method:       method,
		Path:         path,
		Summary:      summary,
		Tags:         []string{tag},
		Security:     AuthenticatedSecurity(),
		MaxBodyBytes: 64 << 10,
	}
}

// RequirePrincipal extracts the authenticated Principal from ctx or returns an
// RFC 9457 401 Problem with RequestID populated.
func RequirePrincipal(ctx context.Context) (*authctx.Principal, error) {
	principal, ok := authctx.FromContext(ctx)
	if !ok || principal == nil {
		return nil, NewProblemWithContext(ctx, http.StatusUnauthorized, "unauthenticated", "authentication required")
	}
	return principal, nil
}

// ResourceETag fingerprints a JSON-serializable public representation as a
// strong quoted SHA-256 ETag.
func ResourceETag(value any) string {
	encoded, _ := json.Marshal(value)
	sum := sha256.Sum256(encoded)
	return fmt.Sprintf("\"%x\"", sum)
}

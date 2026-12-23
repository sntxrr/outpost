package authctx

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
)

// AuthKind identifies how an authenticated Principal proved its identity.
type AuthKind string

const (
	AuthKindSession     AuthKind = "session"
	AuthKindOAuthBearer AuthKind = "oauth_bearer"
	AuthKindMCP         AuthKind = "mcp"
)

// MCPCredentialKind identifies whether an AuthKindMCP Principal authenticated
// with an OAuth MCP Connection or a static MCP Access Token.
type MCPCredentialKind string

const (
	MCPCredentialConnection MCPCredentialKind = "connection"
	MCPCredentialToken      MCPCredentialKind = "token"
)

// MCPPermissionRequirement names the (app, tier) cell that AuthorizeMutation
// must re-verify inside the SQLite write transaction for an AuthKindMCP call.
type MCPPermissionRequirement struct {
	App  string
	Tier string
}

// ErrUnauthenticated signals that a request carries no valid authentication credentials.
var ErrUnauthenticated = errors.New("unauthenticated")

// AuthError is an optional error interface Authenticators may implement to
// surface a specific HTTP status code and RFC 9457 machine-readable code
// (for example, 403 forbidden when an App Password is used on /api/v1).
type AuthError interface {
	error
	HTTPStatus() int
	ProblemCode() string
}

// Principal represents the authenticated User and auth-derived Workspace for a request.
// Per ADR-0013, workspace_id is derived exclusively from the authenticated session or
// OAuth 2.0 Bearer token — never from URL path segments.
type Principal struct {
	UserID                 string
	WorkspaceID            string
	IsAdmin                bool
	AuthKind               AuthKind
	TokenID                string
	OAuthFamilyID          string
	OAuthClientID          string
	MCPCredentialKind      MCPCredentialKind
	MCPCredentialID        string
	MCPRequired            MCPPermissionRequirement
	ExpiresAt              *time.Time
	SessionCookieExpiresAt *time.Time
	StepUpAt               *time.Time
	Scopes                 []string
}

// WithMCPRequired returns a shallow copy of p carrying the required MCP
// (app, tier) permission for transactional AuthorizeMutation verification.
func (p *Principal) WithMCPRequired(app, tier string) *Principal {
	if p == nil {
		return nil
	}
	cp := *p
	cp.MCPRequired = MCPPermissionRequirement{App: app, Tier: tier}
	return &cp
}

// HasScope reports whether the Principal holds the named OAuth scope.
// Session-authenticated Principals implicitly hold all workspace scopes.
func (p *Principal) HasScope(scope string) bool {
	if p == nil {
		return false
	}
	if p.AuthKind == AuthKindSession {
		return true
	}
	for _, s := range p.Scopes {
		if s == scope {
			return true
		}
	}
	return false
}

// IsDriveScoped reports whether the Principal is an OAuth Bearer credential
// bound to the least-privilege Outpost Drive client or any drive:* scope.
func (p *Principal) IsDriveScoped() bool {
	if p == nil || p.AuthKind != AuthKindOAuthBearer {
		return false
	}
	if p.OAuthClientID == "outpost-drive" {
		return true
	}
	for _, s := range p.Scopes {
		if strings.HasPrefix(s, "drive:") {
			return true
		}
	}
	return false
}

// Authenticator authenticates an incoming HTTP request into a Principal.
// Returning (nil, nil) or (nil, err) treats the request as unauthenticated.
type Authenticator interface {
	Authenticate(ctx context.Context, r *http.Request) (*Principal, error)
}

// AuthenticatorFunc adapts a plain function to the Authenticator interface.
type AuthenticatorFunc func(ctx context.Context, r *http.Request) (*Principal, error)

func (f AuthenticatorFunc) Authenticate(ctx context.Context, r *http.Request) (*Principal, error) {
	return f(ctx, r)
}

// DenyAllAuthenticator rejects every request as unauthenticated.
// It is the fail-closed default until session/OAuth authenticators are wired in.
type DenyAllAuthenticator struct{}

func (DenyAllAuthenticator) Authenticate(_ context.Context, _ *http.Request) (*Principal, error) {
	return nil, ErrUnauthenticated
}

type principalCtxKey struct{}

// WithPrincipal attaches p to ctx.
func WithPrincipal(ctx context.Context, p *Principal) context.Context {
	return context.WithValue(ctx, principalCtxKey{}, p)
}

// FromContext retrieves the authenticated Principal from ctx, if present.
func FromContext(ctx context.Context) (*Principal, bool) {
	if ctx == nil {
		return nil, false
	}
	p, ok := ctx.Value(principalCtxKey{}).(*Principal)
	if !ok || p == nil {
		return nil, false
	}
	return p, true
}

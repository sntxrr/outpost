package authctx

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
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
	DeviceName             string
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

const maxDeviceNameBytes = 128

// SanitizeDeviceName strips Unicode format/control characters, collapses
// whitespace, trims, and bounds the result to at most 128 valid UTF-8 bytes.
func SanitizeDeviceName(raw string) string {
	if !utf8.ValidString(raw) {
		return ""
	}
	var b strings.Builder
	pendingSpace := false
	for _, r := range raw {
		if unicode.In(r, unicode.Cf) {
			continue
		}
		if unicode.IsSpace(r) {
			if b.Len() > 0 {
				pendingSpace = true
			}
			continue
		}
		if unicode.IsControl(r) {
			continue
		}
		runeLen := utf8.RuneLen(r)
		needed := runeLen
		if pendingSpace {
			needed++
		}
		if b.Len()+needed > maxDeviceNameBytes {
			break
		}
		if pendingSpace {
			b.WriteByte(' ')
			pendingSpace = false
		}
		b.WriteRune(r)
	}
	return b.String()
}

type uaRule struct {
	pattern *regexp.Regexp
	name    string
}

var browserUARules = []uaRule{
	{regexp.MustCompile(`\bEdg(e|A|iOS)?/`), "Edge"},
	{regexp.MustCompile(`\b(OPR|Opera)/`), "Opera"},
	{regexp.MustCompile(`\bVivaldi/`), "Vivaldi"},
	{regexp.MustCompile(`\bSamsungBrowser/`), "Samsung Internet"},
	{regexp.MustCompile(`\b(Firefox|FxiOS)/`), "Firefox"},
	{regexp.MustCompile(`\b(HeadlessChrome|Chrome|Chromium|CriOS)/`), "Chrome"},
	{regexp.MustCompile(`\bVersion/[\d.]+.*Safari/`), "Safari"},
}

var systemUARules = []uaRule{
	{regexp.MustCompile(`\biPhone\b`), "iPhone"},
	{regexp.MustCompile(`\biPad\b`), "iPad"},
	{regexp.MustCompile(`\bAndroid\b`), "Android"},
	{regexp.MustCompile(`\bCrOS\b`), "ChromeOS"},
	{regexp.MustCompile(`\bWindows\b`), "Windows"},
	{regexp.MustCompile(`\bMac OS X\b|\bMacintosh\b`), "Mac"},
	{regexp.MustCompile(`\bLinux\b`), "Linux"},
}

// FormatBrowserDeviceLabel formats a browser User-Agent string into a concise,
// human-readable browser/OS label (e.g. "Chrome on Linux", "Safari on Mac"),
// defaulting to "Web browser" when the User-Agent is empty or unrecognized.
func FormatBrowserDeviceLabel(userAgent string) string {
	ua := strings.TrimSpace(userAgent)
	if ua == "" {
		return "Web browser"
	}
	var browser, system string
	for _, r := range browserUARules {
		if r.pattern.MatchString(ua) {
			browser = r.name
			break
		}
	}
	for _, r := range systemUARules {
		if r.pattern.MatchString(ua) {
			system = r.name
			break
		}
	}
	if browser != "" && system != "" {
		return browser + " on " + system
	}
	if browser != "" {
		return browser
	}
	if system != "" {
		return system
	}
	return "Web browser"
}

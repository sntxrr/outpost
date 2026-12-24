package auth

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	// ScopeMCP is the single OAuth 2.1 scope reserved exclusively for /mcp.
	ScopeMCP = "mcp"

	// MCPAccessTokenScheme is the literal token prefix for static /mcp Bearer tokens.
	MCPAccessTokenScheme = "op_mcp_"

	// MCP Access Token expiry presets.
	MCPTokenExpiry30d  = "30d"
	MCPTokenExpiry90d  = "90d"
	MCPTokenExpiry365d = "365d"
	MCPTokenExpiryNone = "none"

	// Operational instance_settings keys shared with internal/settings.
	mcpAccessTokensEnabledSettingKey   = "mcp.access_tokens_enabled"
	mcpCeilingSettingKey               = "mcp.ceiling"
	mcpCIMDModeSettingKey              = "mcp.cimd_mode"
	mcpDCRModeSettingKey               = "mcp.dcr_mode"
	mcpCIMDAllowlistSettingKey         = "mcp.cimd_allowlist"
	mcpRedirectHostAllowlistSettingKey = "mcp.redirect_host_allowlist"

	mcpRegistrationModeOff         = "off"
	mcpRegistrationModeAllowlisted = "allowlisted"

	// Audit action codes for User/runtime MCP events. Exported so downstream
	// OAuth/DCR/MCP packages reuse the exact canonical strings.
	AuditActionMCPEnabled           = "mcp.enabled"
	AuditActionMCPDisabled          = "mcp.disabled"
	AuditActionMCPClientRegistered  = "mcp.client_registered"
	AuditActionMCPConnectionCreated = "mcp.connection_created"
	AuditActionMCPConnectionUpdated = "mcp.connection_updated"
	AuditActionMCPConnectionRenamed = "mcp.connection_renamed"
	AuditActionMCPConnectionRevoked = "mcp.connection_revoked"
	AuditActionMCPTokenCreated      = "mcp.token_created"
	AuditActionMCPTokenUpdated      = "mcp.token_updated"
	AuditActionMCPTokenRenamed      = "mcp.token_renamed"
	AuditActionMCPTokenRevoked      = "mcp.token_revoked"
	AuditActionMCPAuthRateLimited   = "mcp.auth_rate_limited"
)

// Shared MCP permission matrix types aliased from internal/config.
type (
	MCPAppPermissions  = config.MCPAppPermissions
	MCPMailPermissions = config.MCPMailPermissions
	MCPPermissions     = config.MCPPermissions
)

var (
	// ErrMCPDisabled signals that Instance-wide MCP is turned off.
	ErrMCPDisabled = errors.New("AI assistants (MCP) are disabled on this Instance")
	// ErrMCPUserDisabled signals that the authenticated User has not opted into
	// MCP on their Workspace. It implements authctx.AuthError (403 Forbidden
	// without WWW-Authenticate error="insufficient_scope").
	ErrMCPUserDisabled error = mcpUserDisabledError{}
	// ErrMCPAccessTokensDisabled signals that the Instance Admin disabled
	// static MCP Access Tokens.
	ErrMCPAccessTokensDisabled = errors.New("MCP Access Tokens are disabled on this Instance")
	// ErrMCPPermissionDenied signals that the live Admin ceiling ∩ credential
	// permissions do not grant the required (app, tier).
	ErrMCPPermissionDenied = errors.New("MCP permission denied")
	// ErrMCPAdminCeilingEmpty signals that the Instance Admin ceiling currently
	// has every App and tier disabled, so no MCP Connection can be approved.
	ErrMCPAdminCeilingEmpty = errors.New("no MCP permissions are currently enabled on this Instance")
	// ErrMCPNoPermissionsSelected signals that the User tried to approve an MCP
	// Connection with zero effective permissions selected.
	ErrMCPNoPermissionsSelected = errors.New("select at least one permitted MCP capability before allowing access")
	// ErrDCRDisabled signals that Instance MCP or DCR onboarding is off.
	ErrDCRDisabled = errors.New("dynamic client registration is not available")
	// ErrDCRInvalidRedirectURI signals a DCR redirect_uri disallowed by the
	// Instance redirect-host allowlist / loopback policy.
	ErrDCRInvalidRedirectURI = errors.New("redirect URI is not permitted by the Instance allowlist")
	// ErrDCRInvalidMetadata signals malformed or unsupported RFC 7591 client
	// metadata (e.g. non-public auth method or unsupported grant/scope).
	ErrDCRInvalidMetadata = errors.New("invalid client registration metadata")
	// ErrDCRClientCapReached signals the Instance cap of 100 active DCR clients
	// has been reached.
	ErrDCRClientCapReached = errors.New("Instance limit of 100 active dynamically registered MCP clients reached")
)

type mcpUserDisabledError struct{}

func (mcpUserDisabledError) Error() string {
	return "AI assistants (MCP) are turned off for this Workspace"
}
func (mcpUserDisabledError) HTTPStatus() int     { return http.StatusForbidden }
func (mcpUserDisabledError) ProblemCode() string { return "mcp_user_disabled" }

// UserMCPDisableConfirmationError is returned when a User attempts to turn MCP
// off without explicit confirmation, carrying live credential counts for the
// confirmation dialog.
type UserMCPDisableConfirmationError struct {
	ActiveConnections  int64
	ActiveAccessTokens int64
}

func (e *UserMCPDisableConfirmationError) Error() string {
	return fmt.Sprintf(
		"turning MCP off permanently revokes %d MCP Connection(s) and %d MCP Access Token(s); confirm to proceed",
		e.ActiveConnections,
		e.ActiveAccessTokens,
	)
}

// MCPSendingIdentity summarizes one Mail Sending Identity available for
// Mail: Send allowlist restrictions on MCP Connections and MCP Access Tokens.
type MCPSendingIdentity struct {
	ID          string `json:"id"`
	Email       string `json:"email"`
	DisplayName string `json:"display_name"`
	IsPrimary   bool   `json:"is_primary"`
}

// MCPConnectionResource is the User-facing view of an OAuth MCP Connection.
type MCPConnectionResource struct {
	ID                   string         `json:"id"`
	Kind                 string         `json:"kind" enum:"connection"`
	DisplayName          string         `json:"display_name"`
	ClientID             string         `json:"client_id"`
	ClientName           string         `json:"client_name"`
	RegistrationType     string         `json:"registration_type" enum:"builtin,cimd,dcr"`
	MetadataOrigin       string         `json:"metadata_origin"`
	RedirectURI          string         `json:"redirect_uri"`
	RedirectHost         string         `json:"redirect_host"`
	Permissions          MCPPermissions `json:"permissions"`
	EffectivePermissions MCPPermissions `json:"effective_permissions"`
	MutedByAdmin         bool           `json:"muted_by_admin"`
	AllowedIdentityIDs   []string       `json:"allowed_identity_ids" nullable:"false"`
	CreatedAt            time.Time      `json:"created_at"`
	UpdatedAt            time.Time      `json:"updated_at"`
	LastUsedAt           *time.Time     `json:"last_used_at,omitempty"`
	MaxExpiresAt         time.Time      `json:"max_expires_at"`
	IdleExpiresAt        time.Time      `json:"idle_expires_at"`
	Expired              bool           `json:"expired"`
}

// MCPAccessTokenResource is the User-facing view of a static MCP Access Token.
type MCPAccessTokenResource struct {
	ID                   string         `json:"id"`
	Kind                 string         `json:"kind" enum:"token"`
	Label                string         `json:"label"`
	Permissions          MCPPermissions `json:"permissions"`
	EffectivePermissions MCPPermissions `json:"effective_permissions"`
	MutedByAdmin         bool           `json:"muted_by_admin"`
	AllowedIdentityIDs   []string       `json:"allowed_identity_ids" nullable:"false"`
	ExpiresAt            *time.Time     `json:"expires_at,omitempty"`
	CreatedAt            time.Time      `json:"created_at"`
	UpdatedAt            time.Time      `json:"updated_at"`
	LastUsedAt           *time.Time     `json:"last_used_at,omitempty"`
	Expired              bool           `json:"expired"`
}

// CreatedMCPAccessToken is returned once on token creation with the raw
// copy-once op_mcp_... bearer secret.
type CreatedMCPAccessToken struct {
	MCPAccessTokenResource
	Token string `json:"token"`
}

// UserMCPCredential is one entry in the unified MCP Connections + MCP Access
// Tokens list returned by GET /api/v1/me/mcp.
type UserMCPCredential struct {
	ID                   string         `json:"id"`
	Kind                 string         `json:"kind" enum:"connection,token"`
	Name                 string         `json:"name"`
	ClientID             string         `json:"client_id,omitempty"`
	ClientName           string         `json:"client_name,omitempty"`
	RegistrationType     string         `json:"registration_type,omitempty" enum:"builtin,cimd,dcr"`
	MetadataOrigin       string         `json:"metadata_origin,omitempty"`
	RedirectHost         string         `json:"redirect_host,omitempty"`
	Permissions          MCPPermissions `json:"permissions"`
	EffectivePermissions MCPPermissions `json:"effective_permissions"`
	MutedByAdmin         bool           `json:"muted_by_admin"`
	AllowedIdentityIDs   []string       `json:"allowed_identity_ids" nullable:"false"`
	CreatedAt            time.Time      `json:"created_at"`
	UpdatedAt            time.Time      `json:"updated_at"`
	LastUsedAt           *time.Time     `json:"last_used_at,omitempty"`
	ExpiresAt            *time.Time     `json:"expires_at,omitempty"`
	ReconnectBy          *time.Time     `json:"reconnect_by,omitempty"`
	Expired              bool           `json:"expired"`
}

// UserMCPRevokeSummary reports the MCP state irreversibly revoked when a User
// turns MCP off.
type UserMCPRevokeSummary struct {
	RevokedConnections      int64 `json:"revoked_connections"`
	RevokedAccessTokens     int64 `json:"revoked_access_tokens"`
	PendingApprovalsCleared int64 `json:"pending_approvals_cleared"`
	PendingCodesCleared     int64 `json:"pending_codes_cleared"`
}

// UserMCPResource is the complete User-level view returned by GET /api/v1/me/mcp.
type UserMCPResource struct {
	InstanceEnabled     bool                     `json:"instance_enabled"`
	Enabled             bool                     `json:"enabled"`
	EndpointURL         string                   `json:"endpoint_url"`
	AccessTokensEnabled bool                     `json:"access_tokens_enabled"`
	AdminCeiling        MCPPermissions           `json:"admin_ceiling"`
	AdminCeilingEmpty   bool                     `json:"admin_ceiling_empty"`
	ActiveConnections   int64                    `json:"active_connections"`
	ActiveAccessTokens  int64                    `json:"active_access_tokens"`
	Items               []UserMCPCredential      `json:"items" nullable:"false"`
	Connections         []MCPConnectionResource  `json:"connections" nullable:"false"`
	AccessTokens        []MCPAccessTokenResource `json:"access_tokens" nullable:"false"`
	SendingIdentities   []MCPSendingIdentity     `json:"sending_identities" nullable:"false"`
	Revoked             *UserMCPRevokeSummary    `json:"revoked,omitempty"`
}

// UserMCPPatch updates the authenticated User's Workspace MCP opt-in state.
type UserMCPPatch struct {
	Enabled        *bool `json:"enabled,omitempty"`
	ConfirmDisable bool  `json:"confirm_disable,omitempty"`
}

// UserMCPDisableResponse is returned by POST /api/v1/me/mcp/disable on confirm.
type UserMCPDisableResponse struct {
	MCP     UserMCPResource      `json:"mcp"`
	Revoked UserMCPRevokeSummary `json:"revoked"`
}

// CreateMCPAccessTokenInput configures creation of a static MCP Access Token.
type CreateMCPAccessTokenInput struct {
	Label              string          `json:"label" minLength:"1" maxLength:"128"`
	Expiry             string          `json:"expiry,omitempty" enum:"30d,90d,365d,none" default:"90d"`
	Permissions        *MCPPermissions `json:"permissions,omitempty"`
	AllowedIdentityIDs []string        `json:"allowed_identity_ids,omitempty"`
}

// UpdateMCPAccessTokenInput updates a static MCP Access Token's label,
// permissions, and/or Sending Identity allowlist.
type UpdateMCPAccessTokenInput struct {
	Label              *string         `json:"label,omitempty" minLength:"1" maxLength:"128"`
	Permissions        *MCPPermissions `json:"permissions,omitempty"`
	AllowedIdentityIDs *[]string       `json:"allowed_identity_ids,omitempty"`
}

// UpdateMCPConnectionInput updates an OAuth MCP Connection's display name,
// permissions, and/or Sending Identity allowlist.
type UpdateMCPConnectionInput struct {
	DisplayName        *string         `json:"display_name,omitempty" minLength:"1" maxLength:"128"`
	Permissions        *MCPPermissions `json:"permissions,omitempty"`
	AllowedIdentityIDs *[]string       `json:"allowed_identity_ids,omitempty"`
}

// CanonicalMCPResourceURL returns the canonical RFC 8707 MCP resource URI
// derived from publicURL by stripping trailing slashes and appending "/mcp".
func CanonicalMCPResourceURL(publicURL string) string {
	base := strings.TrimRight(strings.TrimSpace(publicURL), "/")
	if base == "" {
		return "/mcp"
	}
	return base + "/mcp"
}

// isMCPSurfaceRequest reports whether r targets the /mcp authentication surface.
func isMCPSurfaceRequest(r *http.Request) bool {
	if r == nil || r.URL == nil {
		return false
	}
	cleaned := path.Clean("/" + r.URL.Path)
	return cleaned == "/mcp" || strings.HasPrefix(cleaned, "/mcp/")
}

// ParseMCPAccessToken validates the op_mcp_<24-hex>_<43-b64url> format and
// decodes its 24-hex lookup prefix and 32-byte secret. Callers must clear the
// returned secret slice after verification.
func ParseMCPAccessToken(raw string) (prefix string, secret []byte, ok bool) {
	body, hasPrefix := strings.CutPrefix(raw, MCPAccessTokenScheme)
	if !hasPrefix {
		return "", nil, false
	}
	p, encodedSecret, separated := strings.Cut(body, "_")
	if !separated || len(p) != 24 || len(encodedSecret) != base64.RawURLEncoding.EncodedLen(32) {
		return "", nil, false
	}
	for i := 0; i < len(p); i++ {
		c := p[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return "", nil, false
		}
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(encodedSecret)
	if err != nil || len(decoded) != 32 {
		return "", nil, false
	}
	return p, decoded, true
}

type liveMCPPolicy struct {
	enabled                  bool
	accessTokensEnabled      bool
	ceiling                  MCPPermissions
	cimdMode                 string
	dcrMode                  string
	cimdAllowlist            []string
	redirectHostAllowlist    []string
	loopbackRedirectsAllowed bool
}

// loadMCPPolicyTx reads live Instance MCP enablement, access-token toggle,
// Admin ceiling, and CIMD/DCR onboarding modes & allowlists inside the caller's
// read or write transaction q.
func loadMCPPolicyTx(ctx context.Context, q *sqlcgen.Queries, cfg *config.Config) (liveMCPPolicy, error) {
	var mcpCfg config.MCPSettings
	var prov config.MCPConfigProvenance
	if cfg != nil {
		mcpCfg = cfg.MCP
		prov = cfg.MCPProvenance()
	}

	out := liveMCPPolicy{
		enabled:               mcpCfg.Enabled,
		accessTokensEnabled:   true,
		cimdMode:              mcpRegistrationModeAllowlisted,
		dcrMode:               mcpRegistrationModeOff,
		cimdAllowlist:         outbound.DefaultCIMDMetadataAllowlist(),
		redirectHostAllowlist: outbound.DefaultRedirectHostAllowlist(),
	}

	if !prov.Enabled.Locked {
		row, err := q.GetSetting(ctx, config.MCPEnabledKey)
		if err == nil {
			out.enabled = out.enabled && strings.EqualFold(strings.TrimSpace(row.Value), "true")
		} else if !errors.Is(err, sql.ErrNoRows) {
			return liveMCPPolicy{}, err
		} else {
			out.enabled = false
		}
	}

	if row, err := q.GetSetting(ctx, mcpAccessTokensEnabledSettingKey); err == nil {
		out.accessTokensEnabled = strings.EqualFold(strings.TrimSpace(row.Value), "true")
	} else if !errors.Is(err, sql.ErrNoRows) {
		return liveMCPPolicy{}, err
	}

	var storedCeiling MCPPermissions
	if row, err := q.GetSetting(ctx, mcpCeilingSettingKey); err == nil {
		if parsed, perr := config.ParseMCPPermissions(row.Value); perr == nil {
			storedCeiling = parsed
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return liveMCPPolicy{}, err
	}
	out.ceiling = storedCeiling.ApplyConfig(mcpCfg, prov)

	if row, err := q.GetSetting(ctx, mcpCIMDModeSettingKey); err == nil {
		switch strings.ToLower(strings.TrimSpace(row.Value)) {
		case mcpRegistrationModeOff:
			out.cimdMode = mcpRegistrationModeOff
		case mcpRegistrationModeAllowlisted:
			out.cimdMode = mcpRegistrationModeAllowlisted
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return liveMCPPolicy{}, err
	}

	if row, err := q.GetSetting(ctx, mcpDCRModeSettingKey); err == nil {
		switch strings.ToLower(strings.TrimSpace(row.Value)) {
		case mcpRegistrationModeOff:
			out.dcrMode = mcpRegistrationModeOff
		case mcpRegistrationModeAllowlisted:
			out.dcrMode = mcpRegistrationModeAllowlisted
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return liveMCPPolicy{}, err
	}

	if row, err := q.GetSetting(ctx, mcpCIMDAllowlistSettingKey); err == nil {
		var list []string
		if json.Unmarshal([]byte(row.Value), &list) == nil {
			if list == nil {
				list = []string{}
			}
			out.cimdAllowlist = list
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return liveMCPPolicy{}, err
	}

	if row, err := q.GetSetting(ctx, mcpRedirectHostAllowlistSettingKey); err == nil {
		var list []string
		if json.Unmarshal([]byte(row.Value), &list) == nil {
			if list == nil {
				list = []string{}
			}
			out.redirectHostAllowlist = list
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return liveMCPPolicy{}, err
	}

	out.loopbackRedirectsAllowed = out.cimdMode != mcpRegistrationModeOff || out.dcrMode != mcpRegistrationModeOff
	return out, nil
}

// authenticateMCP authenticates incoming /mcp HTTP requests strictly with an
// MCP Access Token (op_mcp_...) or an MCP-purpose OAuth 2.1 Bearer access
// token. Browser sessions, Basic Auth, DAV App Passwords, and REST/DAV OAuth
// tokens are always rejected.
func (s *Service) authenticateMCP(ctx context.Context, r *http.Request) (*authctx.Principal, error) {
	values := r.Header.Values("Authorization")
	if len(values) != 1 {
		return nil, authctx.ErrUnauthenticated
	}
	fields := strings.Fields(values[0])
	if len(fields) != 2 || !strings.EqualFold(fields[0], "Bearer") {
		return nil, authctx.ErrUnauthenticated
	}
	raw := fields[1]
	if strings.HasPrefix(raw, appPasswordScheme) {
		return nil, authctx.ErrUnauthenticated
	}

	cfg := s.cfgFn()
	if cfg == nil || !cfg.MCP.Enabled {
		return nil, ErrMCPDisabled
	}

	if strings.HasPrefix(raw, MCPAccessTokenScheme) {
		return s.authenticateMCPAccessToken(ctx, cfg, raw)
	}
	return s.authenticateMCPOAuth(ctx, cfg, raw)
}

func (s *Service) authenticateMCPAccessToken(ctx context.Context, cfg *config.Config, raw string) (*authctx.Principal, error) {
	prefix, secret, ok := ParseMCPAccessToken(raw)
	if !ok {
		return nil, authctx.ErrUnauthenticated
	}
	defer clear(secret)

	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)

	policy, err := loadMCPPolicyTx(ctx, s.store.Queries(), cfg)
	if err != nil {
		return nil, err
	}
	if !policy.enabled {
		return nil, ErrMCPDisabled
	}
	if !policy.accessTokensEnabled {
		return nil, authctx.ErrUnauthenticated
	}

	row, err := s.store.Queries().GetMCPAccessTokenCredentialByPrefix(ctx, prefix)
	if err != nil || row.UserStatus != "active" {
		return nil, authctx.ErrUnauthenticated
	}
	valid, err := s.crypto.Ring().VerifyMCPTokenHMAC(secret, row.SecretMac, row.KeyID)
	if err != nil || !valid {
		return nil, authctx.ErrUnauthenticated
	}

	var expiresAt *time.Time
	if row.ExpiresAt.Valid && row.ExpiresAt.String != "" {
		exp, perr := parseTimestamp(row.ExpiresAt.String)
		if perr != nil || !now.Before(exp) {
			return nil, authctx.ErrUnauthenticated
		}
		expiresAt = &exp
	}

	// Token is valid and active; now check User-level opt-in so a valid token
	// against a disabled User returns 403 without error="insufficient_scope".
	if row.McpEnabled == 0 {
		return nil, ErrMCPUserDisabled
	}

	if s.shouldTouchMCPCredential(row.ID, now) {
		_ = s.store.WriteQueries().TouchMCPAccessToken(ctx, sqlcgen.TouchMCPAccessTokenParams{
			LastUsedAt: nullStr(nowStr),
			ID:         row.ID,
		})
	}

	return &authctx.Principal{
		UserID:            row.UserID,
		WorkspaceID:       row.WorkspaceID,
		IsAdmin:           false,
		AuthKind:          authctx.AuthKindMCP,
		TokenID:           row.ID,
		DeviceName:        SanitizeOAuthDeviceName(row.Label),
		MCPCredentialKind: authctx.MCPCredentialToken,
		MCPCredentialID:   row.ID,
		ExpiresAt:         expiresAt,
		Scopes:            []string{ScopeMCP},
	}, nil
}

func (s *Service) authenticateMCPOAuth(ctx context.Context, cfg *config.Config, raw string) (*authctx.Principal, error) {
	if !ValidOpaqueToken(raw) {
		return nil, authctx.ErrUnauthenticated
	}
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)

	policy, err := loadMCPPolicyTx(ctx, s.store.Queries(), cfg)
	if err != nil {
		return nil, err
	}
	if !policy.enabled {
		return nil, ErrMCPDisabled
	}

	hash := hashOpaqueToken("oauth.access", raw)
	row, err := s.store.Queries().GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{TokenHash: hash, Kind: "access"})
	if err != nil {
		return nil, authctx.ErrUnauthenticated
	}
	if row.Purpose != "mcp" || !isStrictlyMCPScopes(row.Scopes) {
		return nil, authctx.ErrUnauthenticated
	}
	expectedResource := CanonicalMCPResourceURL(cfg.PublicURL)
	if strings.TrimSpace(row.Resource) == "" || row.Resource != expectedResource {
		return nil, authctx.ErrUnauthenticated
	}
	expires, err := parseTimestamp(row.ExpiresAt)
	if err != nil || !now.Before(expires) ||
		!row.IdleExpiresAt.Valid || row.IdleExpiresAt.String <= nowStr ||
		!row.AbsoluteExpiresAt.Valid || row.AbsoluteExpiresAt.String <= nowStr {
		return nil, authctx.ErrUnauthenticated
	}

	conn, err := s.store.Queries().GetMCPConnectionByFamilyID(ctx, row.FamilyID)
	if err != nil || conn.UserID != row.UserID || conn.WorkspaceID != row.WorkspaceID || conn.MaxExpiresAt <= nowStr {
		return nil, authctx.ErrUnauthenticated
	}

	// Token and connection are valid; check User-level opt-in for 403 (no insufficient_scope).
	if row.McpEnabled == 0 {
		return nil, ErrMCPUserDisabled
	}

	if s.shouldTouchMCPCredential(conn.ID, now) {
		_ = s.store.WriteQueries().TouchMCPConnection(ctx, sqlcgen.TouchMCPConnectionParams{
			LastUsedAt: nullStr(nowStr),
			ID:         conn.ID,
		})
	}

	return &authctx.Principal{
		UserID:            row.UserID,
		WorkspaceID:       row.WorkspaceID,
		IsAdmin:           false,
		AuthKind:          authctx.AuthKindMCP,
		TokenID:           hash,
		OAuthFamilyID:     row.FamilyID,
		DeviceName:        SanitizeOAuthDeviceName(conn.DisplayName),
		MCPCredentialKind: authctx.MCPCredentialConnection,
		MCPCredentialID:   conn.ID,
		ExpiresAt:         &expires,
		Scopes:            strings.Fields(row.Scopes),
	}, nil
}

const mcpLastUsedTouchInterval = time.Minute

// shouldTouchMCPCredential throttles last_used_at SQLite writes to at most
// once per minute per credential so high-frequency /mcp tool calls do not
// contend on the single SQLite writer.
func (s *Service) shouldTouchMCPCredential(credID string, now time.Time) bool {
	if credID == "" {
		return false
	}
	s.mcpLastTouchMu.Lock()
	defer s.mcpLastTouchMu.Unlock()
	if s.mcpLastTouch == nil {
		s.mcpLastTouch = make(map[string]time.Time)
	}
	if last, ok := s.mcpLastTouch[credID]; ok && now.Sub(last) < mcpLastUsedTouchInterval {
		return false
	}
	if len(s.mcpLastTouch) >= maxRateLimitBuckets {
		for k, ts := range s.mcpLastTouch {
			if now.Sub(ts) >= mcpLastUsedTouchInterval {
				delete(s.mcpLastTouch, k)
			}
		}
	}
	s.mcpLastTouch[credID] = now
	return true
}

// isStrictlyMCPScopes verifies that an OAuth token carries the mcp scope and
// never mixes REST, DAV, or Admin scopes.
func isStrictlyMCPScopes(raw string) bool {
	hasMCP := false
	for _, sc := range strings.Fields(raw) {
		switch sc {
		case ScopeMCP:
			hasMCP = true
		case "offline_access":
		default:
			return false
		}
	}
	return hasMCP
}

// checkMCPPrincipal re-verifies inside the caller's SQLite write transaction q
// that:
//  1. Instance MCP is enabled
//  2. users.mcp_enabled = 1 (active user was already verified by AuthorizeMutation)
//  3. The backing MCP Connection or MCP Access Token still exists, belongs to
//     (UserID, WorkspaceID), and is not expired
//  4. Live Admin ceiling ∩ credential permissions grants p.MCPRequired (app, tier).
func (s *Service) checkMCPPrincipal(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal) error {
	if p == nil || strings.TrimSpace(p.MCPRequired.App) == "" || strings.TrimSpace(p.MCPRequired.Tier) == "" {
		return ErrMCPPermissionDenied
	}

	cfg := s.cfgFn()
	policy, err := loadMCPPolicyTx(ctx, q, cfg)
	if err != nil {
		return err
	}
	if !policy.enabled {
		return ErrMCPDisabled
	}

	userEnabled, err := q.GetUserMCPEnabled(ctx, p.UserID)
	if errors.Is(err, sql.ErrNoRows) {
		return authctx.ErrUnauthenticated
	}
	if err != nil {
		return err
	}
	if userEnabled == 0 {
		return ErrMCPUserDisabled
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	var credPerms MCPPermissions

	switch p.MCPCredentialKind {
	case authctx.MCPCredentialConnection:
		if p.TokenID == "" || p.OAuthFamilyID == "" || p.MCPCredentialID == "" {
			return authctx.ErrUnauthenticated
		}
		tokRow, err := q.GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{TokenHash: p.TokenID, Kind: "access"})
		if errors.Is(err, sql.ErrNoRows) {
			return authctx.ErrUnauthenticated
		}
		if err != nil {
			return err
		}
		if tokRow.Purpose != "mcp" || !isStrictlyMCPScopes(tokRow.Scopes) ||
			tokRow.UserID != p.UserID || tokRow.WorkspaceID != p.WorkspaceID ||
			tokRow.FamilyID != p.OAuthFamilyID ||
			tokRow.ExpiresAt <= nowStr ||
			!tokRow.IdleExpiresAt.Valid || tokRow.IdleExpiresAt.String <= nowStr ||
			!tokRow.AbsoluteExpiresAt.Valid || tokRow.AbsoluteExpiresAt.String <= nowStr {
			return authctx.ErrUnauthenticated
		}
		if cfg != nil && tokRow.Resource != CanonicalMCPResourceURL(cfg.PublicURL) {
			return authctx.ErrUnauthenticated
		}
		conn, err := q.GetMCPConnectionByID(ctx, sqlcgen.GetMCPConnectionByIDParams{
			ID:     p.MCPCredentialID,
			UserID: p.UserID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return authctx.ErrUnauthenticated
		}
		if err != nil {
			return err
		}
		if conn.WorkspaceID != p.WorkspaceID || conn.OauthFamilyID != p.OAuthFamilyID || conn.MaxExpiresAt <= nowStr {
			return authctx.ErrUnauthenticated
		}
		parsed, err := config.ParseMCPPermissions(conn.PermissionsJson)
		if err != nil {
			return ErrMCPPermissionDenied
		}
		credPerms = parsed

	case authctx.MCPCredentialToken:
		if !policy.accessTokensEnabled {
			return authctx.ErrUnauthenticated
		}
		if p.MCPCredentialID == "" {
			return authctx.ErrUnauthenticated
		}
		tok, err := q.GetMCPAccessTokenByID(ctx, sqlcgen.GetMCPAccessTokenByIDParams{
			ID:     p.MCPCredentialID,
			UserID: p.UserID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return authctx.ErrUnauthenticated
		}
		if err != nil {
			return err
		}
		if tok.WorkspaceID != p.WorkspaceID {
			return authctx.ErrUnauthenticated
		}
		if tok.ExpiresAt.Valid && tok.ExpiresAt.String != "" && tok.ExpiresAt.String <= nowStr {
			return authctx.ErrUnauthenticated
		}
		parsed, err := config.ParseMCPPermissions(tok.PermissionsJson)
		if err != nil {
			return ErrMCPPermissionDenied
		}
		credPerms = parsed

	default:
		return authctx.ErrUnauthenticated
	}

	effective := policy.ceiling.Intersect(credPerms)
	if !effective.Allows(p.MCPRequired.App, p.MCPRequired.Tier) {
		return ErrMCPPermissionDenied
	}
	return nil
}

// MCPGrant carries the live effective permissions (Admin ceiling ∩ credential
// permissions) and Sending Identity allowlist resolved for an authenticated
// AuthKindMCP Principal on a single /mcp request.
type MCPGrant struct {
	AdminCeiling       MCPPermissions
	CredentialPerms    MCPPermissions
	Effective          MCPPermissions
	AllowedIdentityIDs []string
	CredentialLabel    string
}

// IsMCPInstanceEnabled reports whether Instance-wide MCP is currently enabled
// according to live runtime config (including OUTPOST_MCP_ENABLED locks) and
// SQLite instance_settings.
func (s *Service) IsMCPInstanceEnabled(ctx context.Context) (bool, error) {
	cfg := s.cfgFn()
	if cfg == nil || !cfg.MCP.Enabled {
		return false, nil
	}
	var enabled bool
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		policy, err := loadMCPPolicyTx(ctx, q, cfg)
		if err != nil {
			return err
		}
		enabled = policy.enabled
		return nil
	})
	return enabled, err
}

// ResolveMCPGrant resolves the live Admin ceiling ∩ credential permissions,
// Sending Identity allowlist, and credential display label for an authenticated
// AuthKindMCP Principal.
func (s *Service) ResolveMCPGrant(ctx context.Context, p *authctx.Principal) (MCPGrant, error) {
	if p == nil || p.AuthKind != authctx.AuthKindMCP {
		return MCPGrant{}, authctx.ErrUnauthenticated
	}
	cfg := s.cfgFn()
	if cfg == nil || !cfg.MCP.Enabled {
		return MCPGrant{}, ErrMCPDisabled
	}

	var out MCPGrant
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		policy, err := loadMCPPolicyTx(ctx, q, cfg)
		if err != nil {
			return err
		}
		if !policy.enabled {
			return ErrMCPDisabled
		}

		userEnabled, err := q.GetUserMCPEnabled(ctx, p.UserID)
		if errors.Is(err, sql.ErrNoRows) {
			return authctx.ErrUnauthenticated
		}
		if err != nil {
			return err
		}
		if userEnabled == 0 {
			return ErrMCPUserDisabled
		}

		nowStr := db.FormatTime(s.clock.Now().UTC())
		var (
			credPerms  MCPPermissions
			allowedIDs []string
			label      string
		)

		switch p.MCPCredentialKind {
		case authctx.MCPCredentialConnection:
			if p.TokenID == "" || p.OAuthFamilyID == "" || p.MCPCredentialID == "" {
				return authctx.ErrUnauthenticated
			}
			tokRow, err := q.GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{TokenHash: p.TokenID, Kind: "access"})
			if errors.Is(err, sql.ErrNoRows) {
				return authctx.ErrUnauthenticated
			}
			if err != nil {
				return err
			}
			if tokRow.Purpose != "mcp" || !isStrictlyMCPScopes(tokRow.Scopes) ||
				tokRow.UserID != p.UserID || tokRow.WorkspaceID != p.WorkspaceID ||
				tokRow.FamilyID != p.OAuthFamilyID ||
				tokRow.ExpiresAt <= nowStr ||
				!tokRow.IdleExpiresAt.Valid || tokRow.IdleExpiresAt.String <= nowStr ||
				!tokRow.AbsoluteExpiresAt.Valid || tokRow.AbsoluteExpiresAt.String <= nowStr {
				return authctx.ErrUnauthenticated
			}
			if tokRow.Resource != CanonicalMCPResourceURL(cfg.PublicURL) {
				return authctx.ErrUnauthenticated
			}
			conn, err := q.GetMCPConnectionByID(ctx, sqlcgen.GetMCPConnectionByIDParams{
				ID:     p.MCPCredentialID,
				UserID: p.UserID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return authctx.ErrUnauthenticated
			}
			if err != nil {
				return err
			}
			if conn.WorkspaceID != p.WorkspaceID || conn.OauthFamilyID != p.OAuthFamilyID || conn.MaxExpiresAt <= nowStr {
				return authctx.ErrUnauthenticated
			}
			parsed, err := config.ParseMCPPermissions(conn.PermissionsJson)
			if err != nil {
				return ErrMCPPermissionDenied
			}
			credPerms = parsed
			allowedIDs = parseStringSliceJSON(conn.AllowedIdentityIdsJson)
			label = conn.DisplayName

		case authctx.MCPCredentialToken:
			if !policy.accessTokensEnabled || p.MCPCredentialID == "" {
				return authctx.ErrUnauthenticated
			}
			tok, err := q.GetMCPAccessTokenByID(ctx, sqlcgen.GetMCPAccessTokenByIDParams{
				ID:     p.MCPCredentialID,
				UserID: p.UserID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return authctx.ErrUnauthenticated
			}
			if err != nil {
				return err
			}
			if tok.WorkspaceID != p.WorkspaceID {
				return authctx.ErrUnauthenticated
			}
			if tok.ExpiresAt.Valid && tok.ExpiresAt.String != "" && tok.ExpiresAt.String <= nowStr {
				return authctx.ErrUnauthenticated
			}
			parsed, err := config.ParseMCPPermissions(tok.PermissionsJson)
			if err != nil {
				return ErrMCPPermissionDenied
			}
			credPerms = parsed
			allowedIDs = parseStringSliceJSON(tok.AllowedIdentityIdsJson)
			label = tok.Label

		default:
			return authctx.ErrUnauthenticated
		}

		out = MCPGrant{
			AdminCeiling:       policy.ceiling,
			CredentialPerms:    credPerms,
			Effective:          policy.ceiling.Intersect(credPerms),
			AllowedIdentityIDs: allowedIDs,
			CredentialLabel:    label,
		}
		return nil
	})
	return out, err
}

// GetUserMCP returns the authenticated User's MCP opt-in status, live Admin
// ceiling, unified list of MCP Connections and MCP Access Tokens, and Sending
// Identities available for Mail: Send allowlists.
func (s *Service) GetUserMCP(ctx context.Context, p *authctx.Principal) (UserMCPResource, error) {
	if p == nil {
		return UserMCPResource{}, authctx.ErrUnauthenticated
	}
	var out UserMCPResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		out, err = s.loadUserMCPResourceTx(ctx, q, p)
		return err
	})
	return out, err
}

func (s *Service) loadUserMCPResourceTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal) (UserMCPResource, error) {
	cfg := s.cfgFn()
	policy, err := loadMCPPolicyTx(ctx, q, cfg)
	if err != nil {
		return UserMCPResource{}, err
	}
	userEnabled, err := q.GetUserMCPEnabled(ctx, p.UserID)
	if errors.Is(err, sql.ErrNoRows) {
		return UserMCPResource{}, authctx.ErrUnauthenticated
	}
	if err != nil {
		return UserMCPResource{}, err
	}

	connRows, err := q.ListMCPConnectionsForUser(ctx, p.UserID)
	if err != nil {
		return UserMCPResource{}, err
	}
	tokRows, err := q.ListMCPAccessTokensForUser(ctx, p.UserID)
	if err != nil {
		return UserMCPResource{}, err
	}
	idRows, err := q.ListMailIdentities(ctx, p.WorkspaceID)
	if err != nil {
		return UserMCPResource{}, err
	}

	now := s.clock.Now().UTC()
	conns := make([]MCPConnectionResource, 0, len(connRows))
	for _, r := range connRows {
		conns = append(conns, mcpConnectionResourceFromListRow(r, policy.ceiling, now))
	}
	tokens := make([]MCPAccessTokenResource, 0, len(tokRows))
	for _, r := range tokRows {
		tokens = append(tokens, mcpAccessTokenResourceFromListRow(r, policy.ceiling, now))
	}
	items := buildUnifiedMCPCredentials(conns, tokens)

	identities := make([]MCPSendingIdentity, 0, len(idRows))
	for _, r := range idRows {
		identities = append(identities, MCPSendingIdentity{
			ID:          r.ID,
			Email:       r.Email,
			DisplayName: r.DisplayName,
			IsPrimary:   r.IsPrimary,
		})
	}

	endpointURL := ""
	if cfg != nil {
		endpointURL = CanonicalMCPResourceURL(cfg.PublicURL)
	}

	var activeConns, activeTokens int64
	for _, c := range conns {
		if !c.Expired {
			activeConns++
		}
	}
	for _, tok := range tokens {
		if !tok.Expired {
			activeTokens++
		}
	}

	return UserMCPResource{
		InstanceEnabled:     policy.enabled,
		Enabled:             userEnabled != 0,
		EndpointURL:         endpointURL,
		AccessTokensEnabled: policy.accessTokensEnabled,
		AdminCeiling:        policy.ceiling,
		AdminCeilingEmpty:   policy.ceiling.IsAllZero(),
		ActiveConnections:   activeConns,
		ActiveAccessTokens:  activeTokens,
		Items:               items,
		Connections:         conns,
		AccessTokens:        tokens,
		SendingIdentities:   identities,
	}, nil
}

// UpdateUserMCP toggles the authenticated User's Workspace MCP opt-in switch.
// Enabling requires Instance MCP to be on and fresh Step-up Re-authentication.
// Disabling without confirm_disable=true returns UserMCPDisableConfirmationError
// with live active counts; confirmed disable irreversibly revokes all of the
// User's MCP Connections, MCP Access Tokens, and pending MCP approvals/codes
// while preserving existing pending_approval Mail Outbox rows.
func (s *Service) UpdateUserMCP(ctx context.Context, p *authctx.Principal, patch UserMCPPatch, clientIP string) (UserMCPResource, error) {
	if patch.Enabled == nil {
		return UserMCPResource{}, fmt.Errorf("%w: enabled is required", ErrValidation)
	}
	if !*patch.Enabled {
		res, err := s.DisableUserMCP(ctx, p, patch.ConfirmDisable, clientIP)
		if err != nil {
			return UserMCPResource{}, err
		}
		out := res.MCP
		revoked := res.Revoked
		out.Revoked = &revoked
		return out, nil
	}

	var out UserMCPResource
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, true); err != nil {
			return err
		}
		policy, err := loadMCPPolicyTx(ctx, q, s.cfgFn())
		if err != nil {
			return err
		}
		if !policy.enabled {
			return ErrMCPDisabled
		}
		current, err := q.GetUserMCPEnabled(ctx, p.UserID)
		if errors.Is(err, sql.ErrNoRows) {
			return authctx.ErrUnauthenticated
		}
		if err != nil {
			return err
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		if current == 0 {
			if err := q.SetUserMCPEnabled(ctx, sqlcgen.SetUserMCPEnabledParams{
				McpEnabled: 1,
				UpdatedAt:  nowStr,
				ID:         p.UserID,
			}); err != nil {
				return err
			}
			if err := insertAuditLog(ctx, q, nowStr, auditEntry{
				WorkspaceID: p.WorkspaceID,
				ActorType:   "user",
				ActorID:     p.UserID,
				Action:      AuditActionMCPEnabled,
				TargetType:  "user",
				TargetID:    p.UserID,
				ClientIP:    clientIP,
				Metadata:    map[string]any{"enabled": true},
			}); err != nil {
				return err
			}
		}
		out, err = s.loadUserMCPResourceTx(ctx, q, p)
		return err
	})
	return out, err
}

// DisableUserMCP irreversibly turns off MCP for the authenticated User and
// revokes all their MCP Connections, MCP Access Tokens, and pending MCP
// approvals/codes while preserving existing pending_approval Mail Outbox rows.
// When confirm is false, it returns UserMCPDisableConfirmationError carrying
// live counts.
func (s *Service) DisableUserMCP(ctx context.Context, p *authctx.Principal, confirm bool, clientIP string) (UserMCPDisableResponse, error) {
	var resp UserMCPDisableResponse
	var revokedFamilies []string

	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		wasEnabled, err := q.GetUserMCPEnabled(ctx, p.UserID)
		if errors.Is(err, sql.ErrNoRows) {
			return authctx.ErrUnauthenticated
		}
		if err != nil {
			return err
		}
		connRows, err := q.ListMCPConnectionsForUser(ctx, p.UserID)
		if err != nil {
			return err
		}
		tokRows, err := q.ListMCPAccessTokensForUser(ctx, p.UserID)
		if err != nil {
			return err
		}
		now := s.clock.Now().UTC()
		var activeConns, activeTokens int64
		for _, r := range connRows {
			if !mcpConnectionResourceFromListRow(r, MCPPermissions{}, now).Expired {
				activeConns++
			}
		}
		for _, r := range tokRows {
			if !mcpAccessTokenResourceFromListRow(r, MCPPermissions{}, now).Expired {
				activeTokens++
			}
		}
		if !confirm {
			return &UserMCPDisableConfirmationError{
				ActiveConnections:  activeConns,
				ActiveAccessTokens: activeTokens,
			}
		}

		nowStr := db.FormatTime(now)
		families, err := q.DeleteUserMCPOAuthFamilies(ctx, p.UserID)
		if err != nil {
			return err
		}
		revokedFamilies = families

		revokedTokens, err := q.DeleteUserMCPAccessTokens(ctx, p.UserID)
		if err != nil {
			return err
		}
		clearedApprovals, err := q.DeleteUserPendingMCPApprovals(ctx, p.UserID)
		if err != nil {
			return err
		}
		clearedCodes, err := q.DeleteUserPendingMCPCodes(ctx, p.UserID)
		if err != nil {
			return err
		}
		if err := q.SetUserMCPEnabled(ctx, sqlcgen.SetUserMCPEnabledParams{
			McpEnabled: 0,
			UpdatedAt:  nowStr,
			ID:         p.UserID,
		}); err != nil {
			return err
		}

		summary := UserMCPRevokeSummary{
			RevokedConnections:      int64(len(connRows)),
			RevokedAccessTokens:     revokedTokens,
			PendingApprovalsCleared: clearedApprovals,
			PendingCodesCleared:     clearedCodes,
		}
		if wasEnabled != 0 || summary.RevokedConnections > 0 || summary.RevokedAccessTokens > 0 ||
			summary.PendingApprovalsCleared > 0 || summary.PendingCodesCleared > 0 {
			if err := insertAuditLog(ctx, q, nowStr, auditEntry{
				WorkspaceID: p.WorkspaceID,
				ActorType:   "user",
				ActorID:     p.UserID,
				Action:      AuditActionMCPDisabled,
				TargetType:  "user",
				TargetID:    p.UserID,
				ClientIP:    clientIP,
				Metadata: map[string]any{
					"revoked_connections":       summary.RevokedConnections,
					"revoked_access_tokens":     summary.RevokedAccessTokens,
					"pending_approvals_cleared": summary.PendingApprovalsCleared,
					"pending_codes_cleared":     summary.PendingCodesCleared,
				},
			}); err != nil {
				return err
			}
		}

		view, err := s.loadUserMCPResourceTx(ctx, q, p)
		if err != nil {
			return err
		}
		resp = UserMCPDisableResponse{
			MCP:     view,
			Revoked: summary,
		}
		return nil
	})
	if err != nil {
		return UserMCPDisableResponse{}, err
	}
	for _, fid := range revokedFamilies {
		s.disconnectCredential(fid, OAuthTeardownReasonRevoke)
	}
	if s.onMCPWorkspaceDisabled != nil && p != nil {
		s.onMCPWorkspaceDisabled(p.WorkspaceID)
	}
	return resp, nil
}

// ListMCPAccessTokens lists all static MCP Access Tokens owned by p.
func (s *Service) ListMCPAccessTokens(ctx context.Context, p *authctx.Principal) ([]MCPAccessTokenResource, error) {
	if p == nil {
		return nil, authctx.ErrUnauthenticated
	}
	var out []MCPAccessTokenResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		policy, err := loadMCPPolicyTx(ctx, q, s.cfgFn())
		if err != nil {
			return err
		}
		rows, err := q.ListMCPAccessTokensForUser(ctx, p.UserID)
		if err != nil {
			return err
		}
		now := s.clock.Now().UTC()
		out = make([]MCPAccessTokenResource, 0, len(rows))
		for _, r := range rows {
			out = append(out, mcpAccessTokenResourceFromListRow(r, policy.ceiling, now))
		}
		return nil
	})
	return out, err
}

// CreateMCPAccessToken creates a Step-up gated copy-once op_mcp_... static
// token. Permissions default to all-unchecked when omitted, and any cell
// currently disabled in the Admin ceiling cannot be pre-granted on creation.
func (s *Service) CreateMCPAccessToken(ctx context.Context, p *authctx.Principal, in CreateMCPAccessTokenInput, clientIP string) (CreatedMCPAccessToken, error) {
	var out CreatedMCPAccessToken
	label, err := validateMCPLabel(in.Label, "MCP Access Token label")
	if err != nil {
		return out, err
	}
	expiryPreset, expiresDur, err := parseMCPTokenExpiry(in.Expiry)
	if err != nil {
		return out, err
	}
	normIdentities, err := normalizeMCPIdentityIDsSyntax(in.AllowedIdentityIDs)
	if err != nil {
		return out, err
	}

	tokenID, err := id.New(id.PrefixMCPToken)
	if err != nil {
		return out, err
	}
	var prefixBytes [12]byte
	if _, err := rand.Read(prefixBytes[:]); err != nil {
		return out, err
	}
	prefix := hex.EncodeToString(prefixBytes[:])
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return out, err
	}
	defer clear(secret[:])

	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, true); err != nil {
			return err
		}
		policy, err := loadMCPPolicyTx(ctx, q, s.cfgFn())
		if err != nil {
			return err
		}
		if !policy.enabled {
			return ErrMCPDisabled
		}
		if !policy.accessTokensEnabled {
			return ErrMCPAccessTokensDisabled
		}
		userEnabled, err := q.GetUserMCPEnabled(ctx, p.UserID)
		if errors.Is(err, sql.ErrNoRows) {
			return authctx.ErrUnauthenticated
		}
		if err != nil {
			return err
		}
		if userEnabled == 0 {
			return ErrMCPUserDisabled
		}
		if err := verifyWorkspaceSendingIdentitiesTx(ctx, q, p.WorkspaceID, normIdentities); err != nil {
			return err
		}

		keyID, mac, err := s.crypto.Ring().MCPTokenHMAC(secret[:])
		if err != nil {
			return err
		}

		perms := MCPPermissions{}
		if in.Permissions != nil {
			perms = in.Permissions.Intersect(policy.ceiling)
		}

		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		var expNull sql.NullString
		if expiresDur > 0 {
			expNull = nullStr(db.FormatTime(now.Add(expiresDur)))
		}

		row, err := q.InsertMCPAccessToken(ctx, sqlcgen.InsertMCPAccessTokenParams{
			ID:                     tokenID,
			UserID:                 p.UserID,
			WorkspaceID:            p.WorkspaceID,
			Prefix:                 prefix,
			SecretMac:              mac,
			KeyID:                  keyID,
			Label:                  label,
			PermissionsJson:        config.MarshalMCPPermissions(perms),
			AllowedIdentityIdsJson: marshalStringSliceJSON(normIdentities),
			ExpiresAt:              expNull,
			CreatedAt:              nowStr,
			UpdatedAt:              nowStr,
		})
		if err != nil {
			return err
		}
		if err := insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: p.WorkspaceID,
			ActorType:   "user",
			ActorID:     p.UserID,
			Action:      AuditActionMCPTokenCreated,
			TargetType:  "mcp_token",
			TargetID:    row.ID,
			ClientIP:    clientIP,
			Metadata: map[string]any{
				"expiry":                   expiryPreset,
				"allowed_identities_count": len(normIdentities),
			},
		}); err != nil {
			return err
		}

		out = CreatedMCPAccessToken{
			MCPAccessTokenResource: mcpAccessTokenResourceFromRow(row, policy.ceiling, now),
			Token:                  MCPAccessTokenScheme + prefix + "_" + base64.RawURLEncoding.EncodeToString(secret[:]),
		}
		return nil
	})
	return out, err
}

// UpdateMCPAccessToken updates a static MCP Access Token's label, permissions
// (preserving Admin-muted cells), and/or Sending Identity allowlist.
func (s *Service) UpdateMCPAccessToken(ctx context.Context, p *authctx.Principal, tokenID string, in UpdateMCPAccessTokenInput, clientIP string) (MCPAccessTokenResource, error) {
	var out MCPAccessTokenResource
	if in.Label == nil && in.Permissions == nil && in.AllowedIdentityIDs == nil {
		return out, fmt.Errorf("%w: at least one of label, permissions, or allowed_identity_ids is required", ErrValidation)
	}
	var newLabel string
	if in.Label != nil {
		var err error
		newLabel, err = validateMCPLabel(*in.Label, "MCP Access Token label")
		if err != nil {
			return out, err
		}
	}
	var normIdentities []string
	if in.AllowedIdentityIDs != nil {
		var err error
		normIdentities, err = normalizeMCPIdentityIDsSyntax(*in.AllowedIdentityIDs)
		if err != nil {
			return out, err
		}
	}

	effectivePermsChanged := false
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		existing, err := q.GetMCPAccessTokenByID(ctx, sqlcgen.GetMCPAccessTokenByIDParams{
			ID:     tokenID,
			UserID: p.UserID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		policy, err := loadMCPPolicyTx(ctx, q, s.cfgFn())
		if err != nil {
			return err
		}

		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		updated := existing

		renamed := false
		if in.Label != nil && newLabel != existing.Label {
			updated, err = q.RenameMCPAccessToken(ctx, sqlcgen.RenameMCPAccessTokenParams{
				Label:     newLabel,
				UpdatedAt: nowStr,
				ID:        tokenID,
				UserID:    p.UserID,
			})
			if err != nil {
				return err
			}
			renamed = true
		}

		permsUpdated := false
		if in.Permissions != nil || in.AllowedIdentityIDs != nil {
			curPerms, perr := config.ParseMCPPermissions(updated.PermissionsJson)
			if perr != nil {
				return fmt.Errorf("auth: parse stored MCP permissions: %w", perr)
			}
			nextPerms := curPerms
			if in.Permissions != nil {
				nextPerms = curPerms.MergePreservingAdminMuted(*in.Permissions, policy.ceiling)
			}
			curIdentities := parseStringSliceJSON(updated.AllowedIdentityIdsJson)
			nextIdentities := curIdentities
			if in.AllowedIdentityIDs != nil {
				if err := verifyWorkspaceSendingIdentitiesTx(ctx, q, p.WorkspaceID, normIdentities); err != nil {
					return err
				}
				nextIdentities = normIdentities
			}
			if mcpPermissionsWidened(curPerms, nextPerms) || mcpIdentityAllowlistWidened(curIdentities, nextIdentities) {
				if err := s.AuthorizeMutation(ctx, q, p, false, true); err != nil {
					return err
				}
			}
			nextPermsJSON := config.MarshalMCPPermissions(nextPerms)
			nextIDsJSON := marshalStringSliceJSON(nextIdentities)
			if nextPermsJSON != updated.PermissionsJson || nextIDsJSON != updated.AllowedIdentityIdsJson {
				updated, err = q.UpdateMCPAccessTokenPermissions(ctx, sqlcgen.UpdateMCPAccessTokenPermissionsParams{
					PermissionsJson:        nextPermsJSON,
					AllowedIdentityIdsJson: nextIDsJSON,
					UpdatedAt:              nowStr,
					ID:                     tokenID,
					UserID:                 p.UserID,
				})
				if err != nil {
					return err
				}
				permsUpdated = true
				if curPerms.Intersect(policy.ceiling) != nextPerms.Intersect(policy.ceiling) {
					effectivePermsChanged = true
				}
			}
		}

		if renamed {
			if err := insertAuditLog(ctx, q, nowStr, auditEntry{
				WorkspaceID: p.WorkspaceID,
				ActorType:   "user",
				ActorID:     p.UserID,
				Action:      AuditActionMCPTokenRenamed,
				TargetType:  "mcp_token",
				TargetID:    tokenID,
				ClientIP:    clientIP,
			}); err != nil {
				return err
			}
		}
		if permsUpdated {
			nextIDs := parseStringSliceJSON(updated.AllowedIdentityIdsJson)
			if err := insertAuditLog(ctx, q, nowStr, auditEntry{
				WorkspaceID: p.WorkspaceID,
				ActorType:   "user",
				ActorID:     p.UserID,
				Action:      AuditActionMCPTokenUpdated,
				TargetType:  "mcp_token",
				TargetID:    tokenID,
				ClientIP:    clientIP,
				Metadata: map[string]any{
					"allowed_identities_count": len(nextIDs),
				},
			}); err != nil {
				return err
			}
		}

		out = mcpAccessTokenResourceFromRow(updated, policy.ceiling, now)
		return nil
	})
	if err == nil && effectivePermsChanged && s.onMCPToolsChanged != nil {
		s.onMCPToolsChanged(tokenID)
	}
	return out, err
}

// RevokeMCPAccessToken permanently deletes a single MCP Access Token belonging
// to p while preserving existing pending_approval Mail Outbox rows.
func (s *Service) RevokeMCPAccessToken(ctx context.Context, p *authctx.Principal, tokenID, clientIP string) error {
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		n, err := q.DeleteMCPAccessToken(ctx, sqlcgen.DeleteMCPAccessTokenParams{
			ID:     tokenID,
			UserID: p.UserID,
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrNotFound
		}
		return insertAuditLog(ctx, q, db.FormatTime(s.clock.Now().UTC()), auditEntry{
			WorkspaceID: p.WorkspaceID,
			ActorType:   "user",
			ActorID:     p.UserID,
			Action:      AuditActionMCPTokenRevoked,
			TargetType:  "mcp_token",
			TargetID:    tokenID,
			ClientIP:    clientIP,
		})
	})
	if err != nil {
		return err
	}
	if s.onMCPCredentialRevoked != nil {
		s.onMCPCredentialRevoked(tokenID)
	}
	return nil
}

// ListMCPConnections lists all OAuth MCP Connections owned by p.
func (s *Service) ListMCPConnections(ctx context.Context, p *authctx.Principal) ([]MCPConnectionResource, error) {
	if p == nil {
		return nil, authctx.ErrUnauthenticated
	}
	var out []MCPConnectionResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		policy, err := loadMCPPolicyTx(ctx, q, s.cfgFn())
		if err != nil {
			return err
		}
		rows, err := q.ListMCPConnectionsForUser(ctx, p.UserID)
		if err != nil {
			return err
		}
		now := s.clock.Now().UTC()
		out = make([]MCPConnectionResource, 0, len(rows))
		for _, r := range rows {
			out = append(out, mcpConnectionResourceFromListRow(r, policy.ceiling, now))
		}
		return nil
	})
	return out, err
}

// UpdateMCPConnection updates an OAuth MCP Connection's display name,
// permissions (preserving Admin-muted cells), and/or Sending Identity allowlist.
func (s *Service) UpdateMCPConnection(ctx context.Context, p *authctx.Principal, connID string, in UpdateMCPConnectionInput, clientIP string) (MCPConnectionResource, error) {
	var out MCPConnectionResource
	if in.DisplayName == nil && in.Permissions == nil && in.AllowedIdentityIDs == nil {
		return out, fmt.Errorf("%w: at least one of display_name, permissions, or allowed_identity_ids is required", ErrValidation)
	}
	var newName string
	if in.DisplayName != nil {
		var err error
		newName, err = validateMCPLabel(*in.DisplayName, "MCP Connection display_name")
		if err != nil {
			return out, err
		}
	}
	var normIdentities []string
	if in.AllowedIdentityIDs != nil {
		var err error
		normIdentities, err = normalizeMCPIdentityIDsSyntax(*in.AllowedIdentityIDs)
		if err != nil {
			return out, err
		}
	}

	effectivePermsChanged := false
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		existing, err := q.GetMCPConnectionByID(ctx, sqlcgen.GetMCPConnectionByIDParams{
			ID:     connID,
			UserID: p.UserID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		policy, err := loadMCPPolicyTx(ctx, q, s.cfgFn())
		if err != nil {
			return err
		}

		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		updated := existing

		renamed := false
		if in.DisplayName != nil && newName != existing.DisplayName {
			updated, err = q.RenameMCPConnection(ctx, sqlcgen.RenameMCPConnectionParams{
				DisplayName: newName,
				UpdatedAt:   nowStr,
				ID:          connID,
				UserID:      p.UserID,
			})
			if err != nil {
				return err
			}
			renamed = true
		}

		permsUpdated := false
		if in.Permissions != nil || in.AllowedIdentityIDs != nil {
			curPerms, perr := config.ParseMCPPermissions(updated.PermissionsJson)
			if perr != nil {
				return fmt.Errorf("auth: parse stored MCP permissions: %w", perr)
			}
			nextPerms := curPerms
			if in.Permissions != nil {
				nextPerms = curPerms.MergePreservingAdminMuted(*in.Permissions, policy.ceiling)
			}
			curIdentities := parseStringSliceJSON(updated.AllowedIdentityIdsJson)
			nextIdentities := curIdentities
			if in.AllowedIdentityIDs != nil {
				if err := verifyWorkspaceSendingIdentitiesTx(ctx, q, p.WorkspaceID, normIdentities); err != nil {
					return err
				}
				nextIdentities = normIdentities
			}
			if mcpPermissionsWidened(curPerms, nextPerms) || mcpIdentityAllowlistWidened(curIdentities, nextIdentities) {
				if err := s.AuthorizeMutation(ctx, q, p, false, true); err != nil {
					return err
				}
			}
			nextPermsJSON := config.MarshalMCPPermissions(nextPerms)
			nextIDsJSON := marshalStringSliceJSON(nextIdentities)
			if nextPermsJSON != updated.PermissionsJson || nextIDsJSON != updated.AllowedIdentityIdsJson {
				updated, err = q.UpdateMCPConnectionPermissions(ctx, sqlcgen.UpdateMCPConnectionPermissionsParams{
					PermissionsJson:        nextPermsJSON,
					AllowedIdentityIdsJson: nextIDsJSON,
					UpdatedAt:              nowStr,
					ID:                     connID,
					UserID:                 p.UserID,
				})
				if err != nil {
					return err
				}
				permsUpdated = true
				if curPerms.Intersect(policy.ceiling) != nextPerms.Intersect(policy.ceiling) {
					effectivePermsChanged = true
				}
			}
		}

		if renamed {
			if err := insertAuditLog(ctx, q, nowStr, auditEntry{
				WorkspaceID: p.WorkspaceID,
				ActorType:   "user",
				ActorID:     p.UserID,
				Action:      AuditActionMCPConnectionRenamed,
				TargetType:  "mcp_connection",
				TargetID:    connID,
				ClientIP:    clientIP,
			}); err != nil {
				return err
			}
		}
		if permsUpdated {
			nextIDs := parseStringSliceJSON(updated.AllowedIdentityIdsJson)
			if err := insertAuditLog(ctx, q, nowStr, auditEntry{
				WorkspaceID: p.WorkspaceID,
				ActorType:   "user",
				ActorID:     p.UserID,
				Action:      AuditActionMCPConnectionUpdated,
				TargetType:  "mcp_connection",
				TargetID:    connID,
				ClientIP:    clientIP,
				Metadata: map[string]any{
					"allowed_identities_count": len(nextIDs),
				},
			}); err != nil {
				return err
			}
		}

		// Reload joined row so client metadata and family expiry stay accurate.
		rows, err := q.ListMCPConnectionsForUser(ctx, p.UserID)
		if err != nil {
			return err
		}
		for _, r := range rows {
			if r.ID == connID {
				out = mcpConnectionResourceFromListRow(r, policy.ceiling, now)
				return nil
			}
		}
		return ErrNotFound
	})
	if err == nil && effectivePermsChanged && s.onMCPToolsChanged != nil {
		s.onMCPToolsChanged(connID)
	}
	return out, err
}

// RevokeMCPConnection permanently deletes an OAuth MCP Connection and its
// backing OAuth family/tokens while preserving existing pending_approval Mail
// Outbox rows.
func (s *Service) RevokeMCPConnection(ctx context.Context, p *authctx.Principal, connID, clientIP string) error {
	var deletedFamilies []string
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		families, err := q.DeleteMCPConnectionOAuthFamily(ctx, sqlcgen.DeleteMCPConnectionOAuthFamilyParams{
			ID:     connID,
			UserID: p.UserID,
		})
		if err != nil {
			return err
		}
		if len(families) == 0 {
			return ErrNotFound
		}
		deletedFamilies = families
		return insertAuditLog(ctx, q, db.FormatTime(s.clock.Now().UTC()), auditEntry{
			WorkspaceID: p.WorkspaceID,
			ActorType:   "user",
			ActorID:     p.UserID,
			Action:      AuditActionMCPConnectionRevoked,
			TargetType:  "mcp_connection",
			TargetID:    connID,
			ClientIP:    clientIP,
			Metadata: map[string]any{
				"oauth_family_id": families[0],
			},
		})
	})
	if err != nil {
		return err
	}
	for _, fid := range deletedFamilies {
		s.disconnectCredential(fid, OAuthTeardownReasonDeviceRevoked)
	}
	if s.onMCPCredentialRevoked != nil {
		s.onMCPCredentialRevoked(connID)
	}
	return nil
}

func validateMCPLabel(raw, fieldName string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) == 0 || len(trimmed) > 128 || !utf8.ValidString(trimmed) || strings.ContainsFunc(trimmed, unicode.IsControl) {
		return "", fmt.Errorf("%w: %s must be between 1 and 128 valid printable UTF-8 bytes", ErrValidation, fieldName)
	}
	return trimmed, nil
}

func parseMCPTokenExpiry(raw string) (preset string, dur time.Duration, err error) {
	p := strings.ToLower(strings.TrimSpace(raw))
	if p == "" {
		p = MCPTokenExpiry90d
	}
	switch p {
	case MCPTokenExpiry30d:
		return p, 30 * 24 * time.Hour, nil
	case MCPTokenExpiry90d:
		return p, 90 * 24 * time.Hour, nil
	case MCPTokenExpiry365d:
		return p, 365 * 24 * time.Hour, nil
	case MCPTokenExpiryNone:
		return p, 0, nil
	default:
		return "", 0, fmt.Errorf("%w: expiry must be one of 30d, 90d, 365d, or none", ErrValidation)
	}
}

func normalizeMCPIdentityIDsSyntax(ids []string) ([]string, error) {
	if len(ids) == 0 {
		return []string{}, nil
	}
	out := make([]string, 0, len(ids))
	seen := make(map[string]struct{}, len(ids))
	for _, raw := range ids {
		trimmed := strings.TrimSpace(raw)
		if !id.IsValid(id.PrefixSendingIdentity, trimmed) {
			return nil, fmt.Errorf("%w: invalid Sending Identity ID %q", ErrValidation, raw)
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out, nil
}

func verifyWorkspaceSendingIdentitiesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, identityIDs []string) error {
	for _, sid := range identityIDs {
		_, err := q.GetMailIdentity(ctx, sqlcgen.GetMailIdentityParams{
			WorkspaceID: workspaceID,
			ID:          sid,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func parseStringSliceJSON(raw string) []string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "[]" {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal([]byte(trimmed), &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func marshalStringSliceJSON(items []string) string {
	if len(items) == 0 {
		return "[]"
	}
	b, err := json.Marshal(items)
	if err != nil {
		return "[]"
	}
	return string(b)
}

func parseRedirectHost(rawURI string) string {
	u, err := url.Parse(strings.TrimSpace(rawURI))
	if err != nil || u.Host == "" {
		return ""
	}
	return u.Hostname()
}

func mcpConnectionResourceFromListRow(r sqlcgen.ListMCPConnectionsForUserRow, ceiling MCPPermissions, now time.Time) MCPConnectionResource {
	perms, _ := config.ParseMCPPermissions(r.PermissionsJson)
	effective := ceiling.Intersect(perms)
	createdAt, _ := parseTimestamp(r.CreatedAt)
	updatedAt, _ := parseTimestamp(r.UpdatedAt)
	maxExp, _ := parseTimestamp(r.MaxExpiresAt)
	var idleExp time.Time
	if r.IdleExpiresAt.Valid {
		idleExp, _ = parseTimestamp(r.IdleExpiresAt.String)
	}
	expired := (!maxExp.IsZero() && !now.Before(maxExp)) || (!idleExp.IsZero() && !now.Before(idleExp))
	return MCPConnectionResource{
		ID:                   r.ID,
		Kind:                 "connection",
		DisplayName:          r.DisplayName,
		ClientID:             r.ClientID,
		ClientName:           r.ClientName,
		RegistrationType:     r.RegistrationType,
		MetadataOrigin:       r.MetadataOrigin,
		RedirectURI:          r.RedirectUri,
		RedirectHost:         parseRedirectHost(r.RedirectUri),
		Permissions:          perms,
		EffectivePermissions: effective,
		MutedByAdmin:         perms.HasMutedCells(ceiling),
		AllowedIdentityIDs:   parseStringSliceJSON(r.AllowedIdentityIdsJson),
		CreatedAt:            createdAt,
		UpdatedAt:            updatedAt,
		LastUsedAt:           optionalTimestamp(r.LastUsedAt),
		MaxExpiresAt:         maxExp,
		IdleExpiresAt:        idleExp,
		Expired:              expired,
	}
}

func mcpAccessTokenResourceFromRow(r sqlcgen.McpAccessToken, ceiling MCPPermissions, now time.Time) MCPAccessTokenResource {
	return buildMCPAccessTokenResource(r.ID, r.Label, r.PermissionsJson, r.AllowedIdentityIdsJson, r.ExpiresAt, r.CreatedAt, r.UpdatedAt, r.LastUsedAt, ceiling, now)
}

func mcpAccessTokenResourceFromListRow(r sqlcgen.ListMCPAccessTokensForUserRow, ceiling MCPPermissions, now time.Time) MCPAccessTokenResource {
	return buildMCPAccessTokenResource(r.ID, r.Label, r.PermissionsJson, r.AllowedIdentityIdsJson, r.ExpiresAt, r.CreatedAt, r.UpdatedAt, r.LastUsedAt, ceiling, now)
}

func buildMCPAccessTokenResource(idVal, label, permsJSON, idsJSON string, expiresAt sql.NullString, createdAtRaw, updatedAtRaw string, lastUsedAt sql.NullString, ceiling MCPPermissions, now time.Time) MCPAccessTokenResource {
	perms, _ := config.ParseMCPPermissions(permsJSON)
	effective := ceiling.Intersect(perms)
	createdAt, _ := parseTimestamp(createdAtRaw)
	updatedAt, _ := parseTimestamp(updatedAtRaw)
	exp := optionalTimestamp(expiresAt)
	expired := exp != nil && !now.Before(*exp)
	return MCPAccessTokenResource{
		ID:                   idVal,
		Kind:                 "token",
		Label:                label,
		Permissions:          perms,
		EffectivePermissions: effective,
		MutedByAdmin:         perms.HasMutedCells(ceiling),
		AllowedIdentityIDs:   parseStringSliceJSON(idsJSON),
		ExpiresAt:            exp,
		CreatedAt:            createdAt,
		UpdatedAt:            updatedAt,
		LastUsedAt:           optionalTimestamp(lastUsedAt),
		Expired:              expired,
	}
}

func buildUnifiedMCPCredentials(conns []MCPConnectionResource, tokens []MCPAccessTokenResource) []UserMCPCredential {
	items := make([]UserMCPCredential, 0, len(conns)+len(tokens))
	for _, c := range conns {
		reconnect := c.MaxExpiresAt
		items = append(items, UserMCPCredential{
			ID:                   c.ID,
			Kind:                 "connection",
			Name:                 c.DisplayName,
			ClientID:             c.ClientID,
			ClientName:           c.ClientName,
			RegistrationType:     c.RegistrationType,
			MetadataOrigin:       c.MetadataOrigin,
			RedirectHost:         c.RedirectHost,
			Permissions:          c.Permissions,
			EffectivePermissions: c.EffectivePermissions,
			MutedByAdmin:         c.MutedByAdmin,
			AllowedIdentityIDs:   c.AllowedIdentityIDs,
			CreatedAt:            c.CreatedAt,
			UpdatedAt:            c.UpdatedAt,
			LastUsedAt:           c.LastUsedAt,
			ReconnectBy:          &reconnect,
			Expired:              c.Expired,
		})
	}
	for _, t := range tokens {
		items = append(items, UserMCPCredential{
			ID:                   t.ID,
			Kind:                 "token",
			Name:                 t.Label,
			Permissions:          t.Permissions,
			EffectivePermissions: t.EffectivePermissions,
			MutedByAdmin:         t.MutedByAdmin,
			AllowedIdentityIDs:   t.AllowedIdentityIDs,
			CreatedAt:            t.CreatedAt,
			UpdatedAt:            t.UpdatedAt,
			LastUsedAt:           t.LastUsedAt,
			ExpiresAt:            t.ExpiresAt,
			Expired:              t.Expired,
		})
	}
	slices.SortFunc(items, func(a, b UserMCPCredential) int {
		if !a.CreatedAt.Equal(b.CreatedAt) {
			if a.CreatedAt.After(b.CreatedAt) {
				return -1
			}
			return 1
		}
		return strings.Compare(b.ID, a.ID)
	})
	return items
}

// mcpPermissionsWidened reports whether next grants any App × Tier permission
// that cur did not already grant.
func mcpPermissionsWidened(cur, next config.MCPPermissions) bool {
	appWidened := func(a, b config.MCPAppPermissions) bool {
		return (!a.Read && b.Read) || (!a.Write && b.Write) || (!a.Delete && b.Delete)
	}
	return (!cur.Mail.Read && next.Mail.Read) ||
		(!cur.Mail.Write && next.Mail.Write) ||
		(!cur.Mail.Delete && next.Mail.Delete) ||
		(!cur.Mail.Send && next.Mail.Send) ||
		appWidened(cur.Drive, next.Drive) ||
		appWidened(cur.Notes, next.Notes) ||
		appWidened(cur.Calendar, next.Calendar) ||
		appWidened(cur.Contacts, next.Contacts) ||
		appWidened(cur.Tasks, next.Tasks)
}

// mcpIdentityAllowlistWidened reports whether next allows any Sending Identity
// that cur did not already allow (empty means unrestricted "Any Sending Identity").
func mcpIdentityAllowlistWidened(cur, next []string) bool {
	if len(cur) == 0 {
		return false
	}
	if len(next) == 0 {
		return true
	}
	allowed := make(map[string]struct{}, len(cur))
	for _, id := range cur {
		allowed[id] = struct{}{}
	}
	for _, id := range next {
		if _, ok := allowed[id]; !ok {
			return true
		}
	}
	return false
}

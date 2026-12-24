package auth

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	OAuthAuthorizePath            = "/api/v1/oauth/authorize"
	OAuthConsentPath              = "/api/v1/oauth/consent"
	OAuthTokenPath                = "/api/v1/oauth/token"
	OAuthRevokePath               = "/api/v1/oauth/revoke"
	OAuthRegisterPath             = "/api/v1/oauth/register"
	OAuthProtectedResourcePath    = "/.well-known/oauth-protected-resource"
	OAuthProtectedResourceMCPPath = "/.well-known/oauth-protected-resource/mcp"
	OAuthAuthorizationServerPath  = "/.well-known/oauth-authorization-server"

	ClientIDDesktop = "outpost-desktop"
	ClientIDMobile  = "outpost-mobile"
	ClientIDDrive   = "outpost-drive"

	ScopeRead       = "workspace:read"
	ScopeWrite      = "workspace:write"
	ScopeDriveRead  = "drive:read"
	ScopeDriveWrite = "drive:write"
	ScopeDAV        = "dav"
	ScopeAdmin      = "admin"

	maxOAuthDeviceNameBytes     = 128
	maxOAuthDevicePlatformBytes = 32
	maxOAuthAppVersionBytes     = 64
	maxOAuthAttemptIDBytes      = 128

	accessLifetime           = 15 * time.Minute
	codeLifetime             = 5 * time.Minute
	oauthApprovalLifetime    = 10 * time.Minute
	mcpRefreshIdleLifetime   = 30 * 24 * time.Hour
	mcpRefreshMaxLifetime    = 90 * 24 * time.Hour
	refreshGrace             = 20 * time.Second
	longLivedRefreshGrace    = 72 * time.Hour
	driveRevocationRetention = 90 * 24 * time.Hour
	retryPurpose             = "oauth.refresh_retry"

	// longLivedRefreshNeverExpiresAt is the non-null UTC RFC 3339 sentinel stored
	// in oauth_tokens.expires_at for non-expiring long-lived device refresh tokens
	// (outpost-mobile and outpost-drive, whose oauth_families idle/absolute expiry
	// columns are NULL). A far-future RFC 3339 timestamp prevents any future
	// expires_at <= now comparison from silently treating them as expired.
	longLivedRefreshNeverExpiresAt = "9999-12-31T23:59:59.000000Z"
)

var (
	ErrOAuthClient   = errors.New("unknown OAuth client")
	ErrOAuthRedirect = errors.New("unregistered OAuth redirect URI")
	ErrOAuthRequest  = errors.New("invalid OAuth request")
	ErrOAuthScope    = errors.New("invalid OAuth scope")
	ErrOAuthTarget   = errors.New("invalid OAuth resource target")
	ErrOAuthGrant    = errors.New("invalid or expired OAuth grant")
)

type OAuthAuthorization struct {
	ClientID, RedirectURI, Challenge, Scopes, State string
	Purpose, Resource                               string
	CIMDMetadataJSON                                string
	PermissionsJSON, AllowedIdentityIDsJSON         string
	DisplayName                                     string
	DeviceName, DevicePlatform, AppVersion          string
}

// OAuthClientInfo summarizes a registered OAuth client record.
type OAuthClientInfo struct {
	ID               string
	Purpose          string
	RegistrationType string
	ClientName       string
	MetadataOrigin   string
	RedirectURIs     []string
	GrantTypes       []string
	Loopback         bool
}

type OAuthTokens struct {
	AccessToken  string `json:"access_token"`
	TokenType    string `json:"token_type"`
	ExpiresIn    int64  `json:"expires_in"`
	RefreshToken string `json:"refresh_token,omitempty"`
	Scope        string `json:"scope"`
	FamilyID     string `json:"family_id,omitempty"`
}

func parseClientGrantTypes(raw string) ([]string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "[]" {
		return []string{"authorization_code", "refresh_token"}, true
	}
	var grants []string
	if err := json.Unmarshal([]byte(trimmed), &grants); err != nil {
		return nil, false
	}
	if len(grants) == 0 {
		return []string{"authorization_code", "refresh_token"}, true
	}
	return grants, true
}

func oauthClientInfoFromRow(row sqlcgen.OauthClient) OAuthClientInfo {
	uris := parseStringSliceJSON(row.RedirectUrisJson)
	if len(uris) == 0 && row.RedirectUri != "" {
		uris = []string{row.RedirectUri}
	}
	grants, _ := parseClientGrantTypes(row.GrantTypesJson)
	purpose := row.Purpose
	if purpose == "" {
		purpose = "api"
	}
	regType := row.RegistrationType
	if regType == "" {
		regType = "builtin"
	}
	return OAuthClientInfo{
		ID:               row.ID,
		Purpose:          purpose,
		RegistrationType: regType,
		ClientName:       row.ClientName,
		MetadataOrigin:   row.MetadataOrigin,
		RedirectURIs:     uris,
		GrantTypes:       grants,
		Loopback:         row.Loopback != 0,
	}
}

func clientAllowsRefreshGrant(raw string) bool {
	grants, ok := parseClientGrantTypes(raw)
	if !ok {
		return false
	}
	return slices.Contains(grants, "refresh_token")
}

func (s *Service) LookupOAuthClient(ctx context.Context, clientID string) (OAuthClientInfo, error) {
	if clientID == "" {
		return OAuthClientInfo{}, ErrOAuthClient
	}
	row, err := s.store.Queries().GetOAuthClient(ctx, clientID)
	if errors.Is(err, sql.ErrNoRows) {
		return OAuthClientInfo{}, ErrOAuthClient
	}
	if err != nil {
		return OAuthClientInfo{}, err
	}
	return oauthClientInfoFromRow(row), nil
}

func (s *Service) OAuthClientRegistered(ctx context.Context, clientID string) bool {
	_, err := s.LookupOAuthClient(ctx, clientID)
	return err == nil
}

func (s *Service) CheckOAuthRedirect(ctx context.Context, clientID, redirect string) error {
	client, err := s.LookupOAuthClient(ctx, clientID)
	if err != nil {
		return err
	}
	if client.Purpose == "mcp" {
		policy, perr := loadMCPPolicyTx(ctx, s.store.Queries(), s.cfgFn())
		if perr != nil {
			return perr
		}
		if !policy.enabled {
			return ErrOAuthClient
		}
	}
	if !matchAnyRegisteredRedirectURI(client, redirect) {
		return ErrOAuthRedirect
	}
	return nil
}

func matchAnyRegisteredRedirectURI(client OAuthClientInfo, redirect string) bool {
	if redirect == "" || strings.Contains(redirect, "#") {
		return false
	}
	for _, registered := range client.RedirectURIs {
		if matchRegisteredRedirectURI(registered, redirect, client.Loopback, client.Purpose == "mcp") {
			return true
		}
	}
	return false
}

func matchRegisteredRedirectURI(registered, requested string, clientLoopback, isMCP bool) bool {
	if registered == "" || requested == "" || strings.Contains(requested, "#") {
		return false
	}
	if requested == registered {
		return true
	}
	regURL, err := url.Parse(registered)
	if err != nil || regURL.Scheme != "http" || regURL.User != nil || regURL.Fragment != "" {
		return false
	}
	regHost := regURL.Hostname()
	if !isLoopbackRedirectHost(regHost) {
		return false
	}
	// Built-in non-MCP clients only allow ephemeral ports when flagged loopback=1
	// and registered without a port; MCP clients follow RFC 8252 §7.3 for any
	// registered loopback HTTP redirect URI.
	if !isMCP {
		if !clientLoopback || regURL.Port() != "" {
			return false
		}
	}

	reqURL, err := url.Parse(requested)
	if err != nil || reqURL.Scheme != "http" || reqURL.User != nil || reqURL.Fragment != "" {
		return false
	}
	if !strings.EqualFold(reqURL.Hostname(), regHost) {
		return false
	}
	port, err := strconv.ParseUint(reqURL.Port(), 10, 16)
	if err != nil || port == 0 {
		return false
	}
	if reqURL.EscapedPath() != regURL.EscapedPath() || reqURL.RawQuery != regURL.RawQuery || reqURL.ForceQuery != regURL.ForceQuery {
		return false
	}
	// Reconstruct the expected URI verbatim so malformed authority/path variants
	// cannot slip through url.Parse normalization.
	hostPort := reqURL.Hostname()
	if strings.Contains(hostPort, ":") {
		hostPort = "[" + hostPort + "]"
	}
	expected := "http://" + hostPort + ":" + reqURL.Port() + regURL.EscapedPath()
	if regURL.ForceQuery || regURL.RawQuery != "" {
		expected += "?" + regURL.RawQuery
	}
	return requested == expected
}

// isLoopbackRedirectHost enforces RFC 8252 §7.3 loopback redirect URI matching.
// It intentionally stays separate from httpx.IsLoopbackHost because RFC 8252
// permits localhost, 127.0.0.0/8, and ::1, NOT *.localhost subdomains.
func isLoopbackRedirectHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "localhost" {
		return true
	}
	addr, err := netip.ParseAddr(h)
	return err == nil && addr.Unmap().IsLoopback()
}

func ValidOpaqueToken(challenge string) bool {
	digest, err := base64.RawURLEncoding.Strict().DecodeString(challenge)
	return err == nil && len(digest) == sha256.Size && len(challenge) == 43
}

func NormalizeOAuthScopes(raw string) (string, error) {
	if raw == "" {
		raw = ScopeRead
	}
	seen := make(map[string]bool)
	var scopes []string
	for _, scope := range strings.Split(raw, " ") {
		switch scope {
		case ScopeRead, ScopeWrite, ScopeDAV, ScopeAdmin, "offline_access":
		default:
			return "", ErrOAuthScope
		}
		if !seen[scope] {
			scopes = append(scopes, scope)
			seen[scope] = true
		}
	}
	return strings.Join(scopes, " "), nil
}

// OAuthDeviceMetadata carries sanitized client device and app metadata
// propagated through OAuth authorization, code exchange, and token refresh.
type OAuthDeviceMetadata struct {
	DeviceName     string
	DevicePlatform string
	AppVersion     string
}

func sanitizeOAuthDeviceMetadata(meta OAuthDeviceMetadata) OAuthDeviceMetadata {
	return OAuthDeviceMetadata{
		DeviceName:     SanitizeOAuthDeviceName(meta.DeviceName),
		DevicePlatform: SanitizeOAuthDevicePlatform(meta.DevicePlatform),
		AppVersion:     SanitizeOAuthAppVersion(meta.AppVersion),
	}
}

// SanitizeOAuthDeviceName strips control characters, trims whitespace, and
// bounds the result to at most 128 valid UTF-8 bytes.
func SanitizeOAuthDeviceName(raw string) string {
	return sanitizeBoundedUTF8(raw, maxOAuthDeviceNameBytes)
}

// SanitizeOAuthDevicePlatform normalizes a platform identifier (e.g. "ios",
// "android") to lowercase ASCII [a-z0-9_-] bounded to 32 bytes. Invalid
// strings return "".
func SanitizeOAuthDevicePlatform(raw string) string {
	cleaned := strings.ToLower(sanitizeBoundedUTF8(raw, maxOAuthDevicePlatformBytes))
	if cleaned == "" {
		return ""
	}
	for i := 0; i < len(cleaned); i++ {
		c := cleaned[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
			return ""
		}
	}
	return cleaned
}

// SanitizeOAuthAppVersion strips control characters, trims whitespace, and
// bounds the app version string to at most 64 valid UTF-8 bytes.
func SanitizeOAuthAppVersion(raw string) string {
	return sanitizeBoundedUTF8(raw, maxOAuthAppVersionBytes)
}

func sanitizeBoundedUTF8(raw string, maxBytes int) string {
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
		if b.Len()+needed > maxBytes {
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

func normalizeAllowedOAuthScopes(raw, defaultScope string, allowed ...string) (string, error) {
	if raw == "" {
		raw = defaultScope
	}
	seen := make(map[string]bool)
	var scopes []string
	for _, scope := range strings.Split(raw, " ") {
		if !slices.Contains(allowed, scope) {
			return "", ErrOAuthScope
		}
		if !seen[scope] {
			scopes = append(scopes, scope)
			seen[scope] = true
		}
	}
	return strings.Join(scopes, " "), nil
}

// NormalizeOAuthScopesForClient validates and normalizes OAuth scopes for the
// given client ID and purpose ("api" or "mcp"). The first-party mobile client
// ("outpost-mobile") is strictly limited to workspace:read, workspace:write,
// and offline_access — never admin, dav, drive:*, or mcp. The first-party Drive
// client ("outpost-drive") is strictly limited to drive:read, drive:write, and
// offline_access (defaulting omitted scope to drive:read), and drive:* scopes
// are never issued to any other client.
func NormalizeOAuthScopesForClient(clientID, purpose, raw string) (string, error) {
	if purpose == "mcp" {
		return NormalizeOAuthScopesForPurpose("mcp", raw)
	}
	switch clientID {
	case ClientIDMobile:
		return normalizeAllowedOAuthScopes(raw, ScopeRead, ScopeRead, ScopeWrite, "offline_access")
	case ClientIDDrive:
		return normalizeAllowedOAuthScopes(raw, ScopeDriveRead, ScopeDriveRead, ScopeDriveWrite, "offline_access")
	default:
		return NormalizeOAuthScopesForPurpose(purpose, raw)
	}
}

// NormalizeOAuthScopesForPurpose validates and normalizes OAuth scopes for the
// given client purpose ("api" or "mcp"). MCP clients default to and enforce
// the single "mcp" scope while rejecting REST, DAV, and Admin scopes.
func NormalizeOAuthScopesForPurpose(purpose, raw string) (string, error) {
	if purpose != "mcp" {
		return NormalizeOAuthScopes(raw)
	}
	if raw == "" {
		return ScopeMCP, nil
	}
	hasMCP := false
	for _, scope := range strings.Split(raw, " ") {
		switch scope {
		case ScopeMCP:
			hasMCP = true
		case "offline_access":
		default:
			return "", ErrOAuthScope
		}
	}
	if !hasMCP {
		return "", ErrOAuthScope
	}
	return ScopeMCP, nil
}

// ValidateOAuthResource enforces RFC 8707 resource audience binding.
// For "mcp" clients, an omitted resource binds to CanonicalMCPResourceURL(publicURL)
// and any supplied resource must match it. For "api" clients, resource must be empty.
func ValidateOAuthResource(purpose, raw, publicURL string) (string, error) {
	if purpose != "mcp" {
		if strings.TrimSpace(raw) != "" {
			return "", ErrOAuthTarget
		}
		return "", nil
	}
	canonical := CanonicalMCPResourceURL(publicURL)
	if raw == "" {
		return canonical, nil
	}
	if !matchesCanonicalMCPResource(raw, canonical) {
		return "", ErrOAuthTarget
	}
	return canonical, nil
}

func matchesCanonicalMCPResource(raw, expected string) bool {
	if raw == "" || expected == "" {
		return false
	}
	if raw == expected {
		return true
	}
	u, err := url.Parse(raw)
	if err != nil || !u.IsAbs() || u.User != nil || u.Fragment != "" || u.RawQuery != "" || u.ForceQuery {
		return false
	}
	exp, err := url.Parse(expected)
	if err != nil {
		return false
	}
	if !strings.EqualFold(u.Scheme, exp.Scheme) || !strings.EqualFold(u.Host, exp.Host) {
		return false
	}
	return u.EscapedPath() == exp.EscapedPath()
}

func hasOAuthScope(scopes, scope string) bool {
	return strings.Contains(" "+scopes+" ", " "+scope+" ")
}

// IsLongLivedDeviceClient reports whether clientID is a first-party long-lived
// device OAuth client (outpost-mobile or outpost-drive) that is decoupled from
// browser sessions, carries non-expiring offline_access refresh tokens, uses
// 72-hour attempt_id retry grace, and appears in /api/v1/me/devices.
func IsLongLivedDeviceClient(clientID string) bool {
	return clientID == ClientIDMobile || clientID == ClientIDDrive
}

func (s *Service) BeginOAuthApproval(ctx context.Context, p *authctx.Principal, input OAuthAuthorization) (string, error) {
	if p == nil || p.AuthKind != authctx.AuthKindSession {
		return "", authctx.ErrUnauthenticated
	}
	raw, err := generateOpaqueToken(32)
	if err != nil {
		return "", err
	}
	if input.Purpose == "mcp" {
		permsJSON := strings.TrimSpace(input.PermissionsJSON)
		if permsJSON == "" {
			permsJSON = "{}"
		}
		identitiesJSON := strings.TrimSpace(input.AllowedIdentityIDsJSON)
		if identitiesJSON == "" {
			identitiesJSON = "[]"
		}
		err = s.store.WriteQueries().InsertMCPOAuthApproval(ctx, sqlcgen.InsertMCPOAuthApprovalParams{
			ApprovalHash:            hashOpaqueToken("oauth.approval", raw),
			ClientID:                input.ClientID,
			SessionID:               p.TokenID,
			RedirectUri:             input.RedirectURI,
			Challenge:               input.Challenge,
			Scopes:                  input.Scopes,
			State:                   input.State,
			Purpose:                 "mcp",
			Resource:                input.Resource,
			CimdMetadataJson:        input.CIMDMetadataJSON,
			SelectedPermissionsJson: permsJSON,
			AllowedIdentityIdsJson:  identitiesJSON,
			DisplayName:             input.DisplayName,
			ExpiresAt:               db.FormatTime(s.clock.Now().Add(oauthApprovalLifetime)),
		})
		return raw, err
	}
	var meta OAuthDeviceMetadata
	if IsLongLivedDeviceClient(input.ClientID) {
		meta = sanitizeOAuthDeviceMetadata(OAuthDeviceMetadata{
			DeviceName:     input.DeviceName,
			DevicePlatform: input.DevicePlatform,
			AppVersion:     input.AppVersion,
		})
	}
	err = s.store.WriteQueries().InsertOAuthApproval(ctx, sqlcgen.InsertOAuthApprovalParams{
		ApprovalHash: hashOpaqueToken("oauth.approval", raw), ClientID: input.ClientID, SessionID: p.TokenID,
		RedirectUri: input.RedirectURI, Challenge: input.Challenge, Scopes: input.Scopes, State: input.State,
		DeviceName: meta.DeviceName, DevicePlatform: meta.DevicePlatform, AppVersion: meta.AppVersion,
		ExpiresAt: db.FormatTime(s.clock.Now().Add(oauthApprovalLifetime)),
	})
	return raw, err
}

func validVerifier(verifier string) bool {
	if len(verifier) < 43 || len(verifier) > 128 {
		return false
	}
	for _, c := range verifier {
		if !strings.ContainsRune("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~", c) {
			return false
		}
	}
	return true
}

func (s *Service) ExchangeOAuthCode(ctx context.Context, clientID, redirect, rawCode, verifier, requestedResource string, meta OAuthDeviceMetadata, clientIP string) (OAuthTokens, error) {
	var tokens OAuthTokens
	if !ValidOpaqueToken(rawCode) || !validVerifier(verifier) {
		return tokens, ErrOAuthGrant
	}
	cleanMeta := sanitizeOAuthDeviceMetadata(meta)
	digest := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(digest[:])
	codeHash := hashOpaqueToken("oauth.code", rawCode)
	var replayed bool
	var revoked []RevokedOAuthFamily
	var pushChanges []wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		code, err := q.GetOAuthCode(ctx, codeHash)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrOAuthGrant
		}
		if err != nil {
			return err
		}
		if code.ClientID != clientID || code.RedirectUri != redirect || code.ExpiresAt <= nowStr ||
			subtle.ConstantTimeCompare([]byte(code.Challenge), []byte(challenge)) != 1 {
			return ErrOAuthGrant
		}
		if code.FamilyID.Valid {
			replayed = true
			revoked, err = teardownOAuthFamilyByIDTx(ctx, q, code.FamilyID.String, oauthTeardownParams{
				WorkspaceID: code.WorkspaceID,
				ActorType:   "user",
				ActorID:     code.UserID,
				Reason:      OAuthTeardownReasonCodeReplayed,
				ClientIP:    clientIP,
				NowStr:      nowStr,
				Clock:       s.clock,
				PushChanges: &pushChanges,
				TxHook:      s.pushRelayTxHook(),
			})
			return err
		}

		p := &authctx.Principal{UserID: code.UserID, WorkspaceID: code.WorkspaceID, TokenID: code.SessionID, AuthKind: authctx.AuthKindSession}
		cfg := s.cfgFn()

		switch code.Purpose {
		case "api":
			if strings.TrimSpace(requestedResource) != "" {
				return ErrOAuthTarget
			}
			normScopes, err := NormalizeOAuthScopesForClient(clientID, "api", code.Scopes)
			if err != nil {
				return err
			}
			if err := s.AuthorizeMutation(ctx, q, p, hasOAuthScope(normScopes, ScopeAdmin), false); err != nil {
				if errors.Is(err, authctx.ErrUnauthenticated) || errors.Is(err, ErrAdminRequired) {
					return ErrOAuthGrant
				}
				return err
			}
			familyID, err := newInternalID("oaf")
			if err != nil {
				return err
			}
			issueRefresh := hasOAuthScope(normScopes, "offline_access")
			var deviceName, devicePlatform, appVersion string
			if IsLongLivedDeviceClient(clientID) {
				// Consented metadata stored on the authorization code wins; form
				// values on /token only fill omitted fields.
				deviceName = SanitizeOAuthDeviceName(code.DeviceName)
				if deviceName == "" {
					deviceName = cleanMeta.DeviceName
				}
				devicePlatform = SanitizeOAuthDevicePlatform(code.DevicePlatform)
				if devicePlatform == "" {
					devicePlatform = cleanMeta.DevicePlatform
				}
				appVersion = SanitizeOAuthAppVersion(code.AppVersion)
				if appVersion == "" {
					appVersion = cleanMeta.AppVersion
				}
			}

			var (
				sessionID     sql.NullString
				idleExp       sql.NullString
				absExp        sql.NullString
				refreshExpiry string
			)
			if IsLongLivedDeviceClient(clientID) {
				// Long-lived device sign-ins (outpost-mobile, outpost-drive) are
				// decoupled from browser sessions and have no idle or absolute
				// expiry when offline_access is granted.
				if issueRefresh {
					refreshExpiry = longLivedRefreshNeverExpiresAt
				} else {
					accessExp := db.FormatTime(now.Add(accessLifetime))
					idleExp = nullStr(accessExp)
					absExp = nullStr(accessExp)
					refreshExpiry = accessExp
				}
			} else {
				sessionID = nullStr(code.SessionID)
				idle := now.Add(time.Duration(cfg.OAuthRefreshIdleDays) * 24 * time.Hour)
				absolute := now.Add(time.Duration(cfg.OAuthRefreshMaxDays) * 24 * time.Hour)
				if !issueRefresh {
					idle, absolute = now.Add(accessLifetime), now.Add(accessLifetime)
				}
				idleStr := db.FormatTime(idle)
				idleExp = nullStr(idleStr)
				absExp = nullStr(db.FormatTime(absolute))
				refreshExpiry = idleStr
			}
			if err := q.InsertOAuthFamily(ctx, sqlcgen.InsertOAuthFamilyParams{
				ID:                familyID,
				ClientID:          clientID,
				UserID:            code.UserID,
				SessionID:         sessionID,
				IdleExpiresAt:     idleExp,
				AbsoluteExpiresAt: absExp,
				CreatedAt:         nowStr,
				DeviceName:        deviceName,
				DevicePlatform:    devicePlatform,
				AppVersion:        appVersion,
				LastSeenAt:        nullStr(nowStr),
				LastClientIp:      clientIP,
			}); err != nil {
				return err
			}
			if clientID == ClientIDDrive && deviceName != "" {
				// Re-signing in on a locked Outpost Drive device clears its
				// "Locked — pending re-sign-in" entry only when uniquely
				// identified (strictly 1 unexpired locked entry matching
				// (user_id, device_name, device_platform)) so identically named
				// or unnamed computers never lose Remote wipe on a stolen device.
				if err := q.UnlistSingleLockedDriveRevocationForDevice(ctx, sqlcgen.UnlistSingleLockedDriveRevocationForDeviceParams{
					UserID:         code.UserID,
					Cutoff:         db.FormatTime(now.Add(-driveRevocationRetention)),
					DeviceName:     deviceName,
					DevicePlatform: devicePlatform,
				}); err != nil {
					return err
				}
			}
			tokens, err = mintOAuthTokens(ctx, q, now, familyID, normScopes, refreshExpiry, "", issueRefresh, true)
			if err != nil {
				return err
			}
			return q.MarkOAuthCodeUsed(ctx, sqlcgen.MarkOAuthCodeUsedParams{CodeHash: codeHash, FamilyID: nullStr(familyID)})

		case "mcp":
			policy, err := loadMCPPolicyTx(ctx, q, cfg)
			if err != nil {
				return err
			}
			if !policy.enabled {
				return ErrOAuthGrant
			}
			client, err := q.GetOAuthClient(ctx, clientID)
			if errors.Is(err, sql.ErrNoRows) {
				return ErrOAuthGrant
			}
			if err != nil {
				return err
			}
			if client.Purpose != "mcp" || !isStrictlyMCPScopes(code.Scopes) {
				return ErrOAuthGrant
			}
			expectedResource := CanonicalMCPResourceURL(cfg.PublicURL)
			if code.Resource != expectedResource {
				return ErrOAuthGrant
			}
			if requestedResource != "" && !matchesCanonicalMCPResource(requestedResource, expectedResource) {
				return ErrOAuthTarget
			}
			// Unexchanged authorization codes remain bound to the browser session
			// that approved them.
			if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
				if errors.Is(err, authctx.ErrUnauthenticated) || errors.Is(err, ErrAdminRequired) {
					return ErrOAuthGrant
				}
				return err
			}
			userEnabled, err := q.GetUserMCPEnabled(ctx, code.UserID)
			if errors.Is(err, sql.ErrNoRows) {
				return ErrOAuthGrant
			}
			if err != nil {
				return err
			}
			if userEnabled == 0 {
				return ErrOAuthGrant
			}

			familyID, err := newInternalID("oaf")
			if err != nil {
				return err
			}
			connID, err := id.New(id.PrefixMCPConnection)
			if err != nil {
				return err
			}
			issueRefresh := clientAllowsRefreshGrant(client.GrantTypesJson)
			idle := now.Add(mcpRefreshIdleLifetime)
			absolute := now.Add(mcpRefreshMaxLifetime)
			if !issueRefresh {
				idle, absolute = now.Add(accessLifetime), now.Add(accessLifetime)
			}
			if err := q.InsertMCPOAuthFamily(ctx, sqlcgen.InsertMCPOAuthFamilyParams{
				ID:                familyID,
				ClientID:          clientID,
				UserID:            code.UserID,
				Resource:          expectedResource,
				IdleExpiresAt:     nullStr(db.FormatTime(idle)),
				AbsoluteExpiresAt: nullStr(db.FormatTime(absolute)),
				CreatedAt:         nowStr,
			}); err != nil {
				return err
			}
			displayName := strings.TrimSpace(code.DisplayName)
			if displayName == "" {
				displayName = strings.TrimSpace(client.ClientName)
			}
			if displayName == "" {
				displayName = clientID
			}
			permsJSON := strings.TrimSpace(code.PermissionsJson)
			if permsJSON == "" {
				permsJSON = "{}"
			}
			identitiesJSON := strings.TrimSpace(code.AllowedIdentityIdsJson)
			if identitiesJSON == "" {
				identitiesJSON = "[]"
			}
			if _, err := q.InsertMCPConnection(ctx, sqlcgen.InsertMCPConnectionParams{
				ID:                     connID,
				UserID:                 code.UserID,
				WorkspaceID:            code.WorkspaceID,
				OauthFamilyID:          familyID,
				ClientID:               clientID,
				DisplayName:            displayName,
				RedirectUri:            code.RedirectUri,
				PermissionsJson:        permsJSON,
				AllowedIdentityIdsJson: identitiesJSON,
				CreatedAt:              nowStr,
				UpdatedAt:              nowStr,
				MaxExpiresAt:           db.FormatTime(absolute),
			}); err != nil {
				return err
			}
			if err := q.TouchOAuthClient(ctx, sqlcgen.TouchOAuthClientParams{
				LastUsedAt: nullStr(nowStr),
				ID:         clientID,
			}); err != nil {
				return err
			}
			if err := insertAuditLog(ctx, q, nowStr, auditEntry{
				WorkspaceID: code.WorkspaceID,
				ActorType:   "user",
				ActorID:     code.UserID,
				Action:      AuditActionMCPConnectionCreated,
				TargetType:  "mcp_connection",
				TargetID:    connID,
				Metadata: map[string]any{
					"client_id":         clientID,
					"registration_type": client.RegistrationType,
				},
			}); err != nil {
				return err
			}
			tokens, err = mintOAuthTokens(ctx, q, now, familyID, ScopeMCP, db.FormatTime(idle), "", issueRefresh, false)
			if err != nil {
				return err
			}
			return q.MarkOAuthCodeUsed(ctx, sqlcgen.MarkOAuthCodeUsedParams{CodeHash: codeHash, FamilyID: nullStr(familyID)})

		default:
			return ErrOAuthGrant
		}
	})
	if err == nil && replayed {
		s.finishOAuthFamilyTeardown(revoked)
		s.notifyWorkspaceChanges(pushChanges)
		err = ErrOAuthGrant
	}
	return tokens, err
}

func validOAuthAttemptID(raw string) bool {
	if len(raw) == 0 || len(raw) > maxOAuthAttemptIDBytes {
		return false
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == ':') {
			return false
		}
	}
	return true
}

func retryGraceForClient(clientID string) time.Duration {
	if IsLongLivedDeviceClient(clientID) {
		return longLivedRefreshGrace
	}
	return refreshGrace
}

func mintOAuthTokens(ctx context.Context, q *sqlcgen.Queries, now time.Time, familyID, scopes, refreshExpiry, parentRefreshHash string, issueRefresh, includeFamilyID bool) (OAuthTokens, error) {
	accessExp := now.Add(accessLifetime)
	if refreshExpiry != "" {
		if capTime, err := parseTimestamp(refreshExpiry); err == nil && capTime.Before(accessExp) {
			accessExp = capTime
		}
	}
	expiresIn := int64(accessExp.Sub(now) / time.Second)
	if expiresIn < 0 {
		expiresIn = 0
	}
	out := OAuthTokens{TokenType: "Bearer", ExpiresIn: expiresIn, Scope: scopes}
	if includeFamilyID {
		out.FamilyID = familyID
	}
	parentHash := nullStr(parentRefreshHash)
	var err error
	out.AccessToken, err = generateOpaqueToken(32)
	if err != nil {
		return out, err
	}
	if err := q.InsertOAuthToken(ctx, sqlcgen.InsertOAuthTokenParams{
		TokenHash: hashOpaqueToken("oauth.access", out.AccessToken), FamilyID: familyID, Kind: "access", Scopes: scopes,
		ExpiresAt: db.FormatTime(accessExp), ParentRefreshHash: parentHash,
	}); err != nil || !issueRefresh {
		return out, err
	}

	out.RefreshToken, err = generateOpaqueToken(32)
	if err != nil {
		return out, err
	}
	err = q.InsertOAuthToken(ctx, sqlcgen.InsertOAuthTokenParams{
		TokenHash: hashOpaqueToken("oauth.refresh", out.RefreshToken), FamilyID: familyID,
		Kind: "refresh", ExpiresAt: refreshExpiry, Scopes: scopes, ParentRefreshHash: parentHash,
	})
	return out, err
}

func (s *Service) revokeReusedRefreshFamilyTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.GetOAuthCredentialRow, reusedHash, nowStr, clientIP string, pushChanges *[]wsync.Change) ([]RevokedOAuthFamily, error) {
	return teardownOAuthFamilyByIDTx(ctx, q, row.FamilyID, oauthTeardownParams{
		WorkspaceID:           row.WorkspaceID,
		ActorType:             "user",
		ActorID:               row.UserID,
		Reason:                OAuthTeardownReasonRefreshReused,
		ClientIP:              clientIP,
		NowStr:                nowStr,
		Clock:                 s.clock,
		PushChanges:           pushChanges,
		ExtraDriveRefreshHash: reusedHash,
		TxHook:                s.pushRelayTxHook(),
	})
}

func (s *Service) recoverMobileRetryTokensTx(ctx context.Context, q *sqlcgen.Queries, now time.Time, row sqlcgen.GetOAuthCredentialRow, refreshHash string, cached OAuthTokens) (OAuthTokens, bool, error) {
	if _, err := NormalizeOAuthScopesForClient(row.ClientID, "api", cached.Scope); err != nil {
		return OAuthTokens{}, false, err
	}
	if cached.RefreshToken != "" {
		succRefresh, err := q.GetOAuthTokenByHash(ctx, sqlcgen.GetOAuthTokenByHashParams{
			TokenHash: hashOpaqueToken("oauth.refresh", cached.RefreshToken),
			Kind:      "refresh",
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && (succRefresh.FamilyID != row.FamilyID || succRefresh.RotatedAt.Valid)) {
			return OAuthTokens{}, true, nil
		}
		if err != nil {
			return OAuthTokens{}, false, err
		}
	}

	oldAccessHash := hashOpaqueToken("oauth.access", cached.AccessToken)
	accRow, err := q.GetOAuthTokenByHash(ctx, sqlcgen.GetOAuthTokenByHashParams{
		TokenHash: oldAccessHash,
		Kind:      "access",
	})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return OAuthTokens{}, false, err
	}
	if err == nil && accRow.FamilyID == row.FamilyID {
		if exp, perr := parseTimestamp(accRow.ExpiresAt); perr == nil && now.Before(exp) {
			remaining := int64(exp.Sub(now) / time.Second)
			if remaining > 0 {
				cached.ExpiresIn = remaining
				return cached, false, nil
			}
		}
		if derr := q.DeleteOAuthTokenByHash(ctx, sqlcgen.DeleteOAuthTokenByHashParams{
			TokenHash: oldAccessHash,
			Kind:      "access",
		}); derr != nil {
			return OAuthTokens{}, false, derr
		}
	}

	accessExp := now.Add(accessLifetime)
	if row.IdleExpiresAt.Valid {
		if capTime, perr := parseTimestamp(row.IdleExpiresAt.String); perr == nil && capTime.Before(accessExp) {
			accessExp = capTime
		}
	}
	if row.AbsoluteExpiresAt.Valid {
		if capTime, perr := parseTimestamp(row.AbsoluteExpiresAt.String); perr == nil && capTime.Before(accessExp) {
			accessExp = capTime
		}
	}
	expiresIn := int64(accessExp.Sub(now) / time.Second)
	if expiresIn < 0 {
		expiresIn = 0
	}
	newAccess, err := generateOpaqueToken(32)
	if err != nil {
		return OAuthTokens{}, false, err
	}
	if err := q.InsertOAuthToken(ctx, sqlcgen.InsertOAuthTokenParams{
		TokenHash:         hashOpaqueToken("oauth.access", newAccess),
		FamilyID:          row.FamilyID,
		Kind:              "access",
		Scopes:            cached.Scope,
		ExpiresAt:         db.FormatTime(accessExp),
		ParentRefreshHash: nullStr(refreshHash),
	}); err != nil {
		return OAuthTokens{}, false, err
	}
	cached.AccessToken = newAccess
	cached.ExpiresIn = expiresIn

	plain, err := json.Marshal(cached)
	if err != nil {
		return OAuthTokens{}, false, err
	}
	envelope, err := s.crypto.EncryptForInstance(ctx, refreshHash, retryPurpose, plain)
	if err != nil {
		return OAuthTokens{}, false, err
	}
	if err := q.UpdateOAuthRetryEnvelope(ctx, sqlcgen.UpdateOAuthRetryEnvelopeParams{
		RetryEnvelope: nullStr(envelope),
		TokenHash:     refreshHash,
	}); err != nil {
		return OAuthTokens{}, false, err
	}
	return cached, false, nil
}

func (s *Service) RefreshOAuth(ctx context.Context, clientID, raw, requested, requestedResource, attemptID string, meta OAuthDeviceMetadata, clientIP string) (OAuthTokens, error) {
	var out OAuthTokens
	var reusedDetected bool
	var revoked []RevokedOAuthFamily
	var pushChanges []wsync.Change
	if !ValidOpaqueToken(raw) {
		return out, ErrOAuthGrant
	}
	cleanMeta := sanitizeOAuthDeviceMetadata(meta)
	hash := hashOpaqueToken("oauth.refresh", raw)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		row, err := q.GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{TokenHash: hash, Kind: "refresh"})
		if errors.Is(err, sql.ErrNoRows) {
			if clientID == ClientIDDrive {
				action, lerr := q.LookupOAuthDriveRevocationAction(ctx, sqlcgen.LookupOAuthDriveRevocationActionParams{
					Cutoff:          db.FormatTime(now.Add(-driveRevocationRetention)),
					TokenLookupHash: hashDriveRevocationLookup(hash),
				})
				if lerr == nil && (action == string(DriveRevocationActionWipe) || action == string(DriveRevocationActionLock)) {
					return &OAuthGrantRevokedError{Action: DriveRevocationAction(action)}
				}
				if lerr != nil && !errors.Is(lerr, sql.ErrNoRows) {
					return lerr
				}
			}
			return ErrOAuthGrant
		}
		if err != nil {
			return err
		}
		if row.ClientID != clientID {
			return ErrOAuthGrant
		}

		// Detect refresh-token replay outside the retry grace window (or on
		// long-lived device clients after first-use invalidation / attempt_id
		// mismatch) BEFORE scope or resource validation so an attacker replaying
		// a stolen token with a disallowed scope still trips reuse revocation.
		var rotatedAt time.Time
		if row.RotatedAt.Valid {
			rotatedAt, err = parseTimestamp(row.RotatedAt.String)
			if err != nil {
				return err
			}
			grace := retryGraceForClient(row.ClientID)
			reused := !now.Before(rotatedAt.Add(grace))
			if !reused && IsLongLivedDeviceClient(row.ClientID) {
				if !row.RetryEnvelope.Valid || !row.RetryAttemptID.Valid || attemptID == "" {
					reused = true
				} else {
					attemptHash := hashOpaqueToken("oauth.retry_attempt", attemptID)
					if subtle.ConstantTimeCompare([]byte(row.RetryAttemptID.String), []byte(attemptHash)) != 1 {
						reused = true
					}
				}
			}
			if reused {
				reusedDetected = true
				revoked, err = s.revokeReusedRefreshFamilyTx(ctx, q, row, hash, nowStr, clientIP, &pushChanges)
				return err
			}
		}

		cfg := s.cfgFn()
		var normRequested string
		var normGranted string
		var mcpConn sqlcgen.McpConnection
		var mcpClient sqlcgen.OauthClient

		switch row.Purpose {
		case "api":
			if strings.TrimSpace(requestedResource) != "" {
				return ErrOAuthTarget
			}
			normGranted, err = NormalizeOAuthScopesForClient(clientID, "api", row.Scopes)
			if err != nil {
				return err
			}
			if requested != "" {
				normRequested, err = NormalizeOAuthScopesForClient(clientID, "api", requested)
				if err != nil {
					return err
				}
			}
		case "mcp":
			policy, perr := loadMCPPolicyTx(ctx, q, cfg)
			if perr != nil {
				return perr
			}
			if !policy.enabled || row.McpEnabled == 0 || !isStrictlyMCPScopes(row.Scopes) {
				return ErrOAuthGrant
			}
			expectedResource := CanonicalMCPResourceURL(cfg.PublicURL)
			if row.Resource != expectedResource {
				return ErrOAuthGrant
			}
			if requestedResource != "" && !matchesCanonicalMCPResource(requestedResource, expectedResource) {
				return ErrOAuthTarget
			}
			if requested != "" {
				normRequested, err = NormalizeOAuthScopesForPurpose("mcp", requested)
				if err != nil {
					return err
				}
			}
			mcpClient, err = q.GetOAuthClient(ctx, clientID)
			if errors.Is(err, sql.ErrNoRows) {
				return ErrOAuthGrant
			}
			if err != nil {
				return err
			}
			if mcpClient.Purpose != "mcp" || !clientAllowsRefreshGrant(mcpClient.GrantTypesJson) {
				return ErrOAuthGrant
			}
			mcpConn, err = q.GetMCPConnectionByFamilyID(ctx, row.FamilyID)
			if errors.Is(err, sql.ErrNoRows) {
				return ErrOAuthGrant
			}
			if err != nil {
				return err
			}
			if mcpConn.UserID != row.UserID || mcpConn.WorkspaceID != row.WorkspaceID {
				return ErrOAuthGrant
			}
		default:
			return ErrOAuthGrant
		}

		expired := (row.IdleExpiresAt.Valid && row.IdleExpiresAt.String <= nowStr) ||
			(row.AbsoluteExpiresAt.Valid && row.AbsoluteExpiresAt.String <= nowStr)
		if row.Purpose == "mcp" && (!row.IdleExpiresAt.Valid || !row.AbsoluteExpiresAt.Valid || mcpConn.MaxExpiresAt <= nowStr) {
			expired = true
		}
		if row.Purpose == "api" && !IsLongLivedDeviceClient(row.ClientID) && (!row.IdleExpiresAt.Valid || !row.AbsoluteExpiresAt.Valid) {
			expired = true
		}

		if row.RotatedAt.Valid {
			if expired || !row.RetryEnvelope.Valid {
				return ErrOAuthGrant
			}
			plain, err := s.crypto.DecryptForInstance(ctx, hash, retryPurpose, row.RetryEnvelope.String)
			if err != nil {
				return err
			}
			if err := json.Unmarshal(plain, &out); err != nil {
				return err
			}
			if normRequested != "" && (!oauthScopeSubset(normRequested, out.Scope) || !oauthScopeSubset(out.Scope, normRequested)) {
				return ErrOAuthScope
			}
			if IsLongLivedDeviceClient(row.ClientID) {
				recovered, needsTeardown, err := s.recoverMobileRetryTokensTx(ctx, q, now, row, hash, out)
				if err != nil {
					return err
				}
				if needsTeardown {
					reusedDetected = true
					revoked, err = s.revokeReusedRefreshFamilyTx(ctx, q, row, hash, nowStr, clientIP, &pushChanges)
					return err
				}
				if err := q.TouchOAuthFamily(ctx, sqlcgen.TouchOAuthFamilyParams{
					ID:             row.FamilyID,
					IdleExpiresAt:  row.IdleExpiresAt,
					LastSeenAt:     nullStr(nowStr),
					LastClientIp:   clientIP,
					DeviceName:     cleanMeta.DeviceName,
					DevicePlatform: cleanMeta.DevicePlatform,
					AppVersion:     cleanMeta.AppVersion,
				}); err != nil {
					return err
				}
				out = recovered
				return nil
			}
			remaining := int64(rotatedAt.Add(accessLifetime).Sub(now) / time.Second)
			if remaining < 0 {
				remaining = 0
			}
			out.ExpiresIn = remaining
			return nil
		}

		if expired {
			return ErrOAuthGrant
		}
		if IsLongLivedDeviceClient(row.ClientID) && !validOAuthAttemptID(attemptID) {
			return ErrOAuthRequest
		}

		var (
			scopes        string
			refreshExpiry string
			nextIdle      sql.NullString
			issueRefresh  bool
		)

		if row.Purpose == "mcp" {
			scopes = ScopeMCP
			issueRefresh = clientAllowsRefreshGrant(mcpClient.GrantTypesJson)
			var idle string
			if issueRefresh {
				idle = db.FormatTime(now.Add(mcpRefreshIdleLifetime))
			} else {
				idle = db.FormatTime(now.Add(accessLifetime))
			}
			if row.AbsoluteExpiresAt.Valid && idle > row.AbsoluteExpiresAt.String {
				idle = row.AbsoluteExpiresAt.String
			}
			if mcpConn.MaxExpiresAt < idle {
				idle = mcpConn.MaxExpiresAt
			}
			refreshExpiry = idle
			nextIdle = nullStr(idle)
		} else {
			scopes = normGranted
			if normRequested != "" {
				if !oauthScopeSubset(normRequested, normGranted) {
					return ErrOAuthScope
				}
				scopes = normRequested
			}
			issueRefresh = hasOAuthScope(scopes, "offline_access")
			if IsLongLivedDeviceClient(row.ClientID) {
				if issueRefresh {
					refreshExpiry = longLivedRefreshNeverExpiresAt
				} else {
					accessExp := db.FormatTime(now.Add(accessLifetime))
					refreshExpiry = accessExp
					nextIdle = nullStr(accessExp)
				}
			} else {
				var idle string
				if issueRefresh {
					idle = db.FormatTime(now.Add(time.Duration(cfg.OAuthRefreshIdleDays) * 24 * time.Hour))
				} else {
					idle = db.FormatTime(now.Add(accessLifetime))
				}
				if row.AbsoluteExpiresAt.Valid && idle > row.AbsoluteExpiresAt.String {
					idle = row.AbsoluteExpiresAt.String
				}
				refreshExpiry = idle
				nextIdle = nullStr(idle)
			}
		}

		// First use of a successor refresh token atomically invalidates its
		// parent refresh token's retry envelope in the same write transaction.
		if row.ParentRefreshHash.Valid {
			if _, err := q.ClearOAuthRetryEnvelopeByHash(ctx, row.ParentRefreshHash.String); err != nil {
				return err
			}
		}

		parentHashForSuccessors := ""
		if IsLongLivedDeviceClient(row.ClientID) {
			parentHashForSuccessors = hash
		}

		out, err = mintOAuthTokens(ctx, q, now, row.FamilyID, scopes, refreshExpiry, parentHashForSuccessors, issueRefresh, row.Purpose == "api")
		if err != nil {
			return err
		}

		// Store the exact replacement pair encrypted so retries get the
		// same credentials. All credentials used for lookup stay hashed.
		plain, err := json.Marshal(out)
		if err != nil {
			return err
		}
		envelope, err := s.crypto.EncryptForInstance(ctx, hash, retryPurpose, plain)
		if err != nil {
			return err
		}
		var retryAttemptID sql.NullString
		if IsLongLivedDeviceClient(row.ClientID) {
			retryAttemptID = nullStr(hashOpaqueToken("oauth.retry_attempt", attemptID))
		}
		if err := q.RotateOAuthRefresh(ctx, sqlcgen.RotateOAuthRefreshParams{
			TokenHash:      hash,
			RotatedAt:      nullStr(nowStr),
			RetryEnvelope:  nullStr(envelope),
			RetryAttemptID: retryAttemptID,
		}); err != nil {
			return err
		}
		touchParams := sqlcgen.TouchOAuthFamilyParams{
			ID:            row.FamilyID,
			IdleExpiresAt: nextIdle,
			LastSeenAt:    nullStr(nowStr),
			LastClientIp:  clientIP,
		}
		if IsLongLivedDeviceClient(row.ClientID) {
			touchParams.DeviceName = cleanMeta.DeviceName
			touchParams.DevicePlatform = cleanMeta.DevicePlatform
			touchParams.AppVersion = cleanMeta.AppVersion
		}
		if err := q.TouchOAuthFamily(ctx, touchParams); err != nil {
			return err
		}
		if row.Purpose == "mcp" {
			if err := q.TouchOAuthClient(ctx, sqlcgen.TouchOAuthClientParams{LastUsedAt: nullStr(nowStr), ID: clientID}); err != nil {
				return err
			}
			if err := q.TouchMCPConnection(ctx, sqlcgen.TouchMCPConnectionParams{LastUsedAt: nullStr(nowStr), ID: mcpConn.ID}); err != nil {
				return err
			}
		}
		return nil
	})
	if err == nil && reusedDetected {
		s.finishOAuthFamilyTeardown(revoked)
		s.notifyWorkspaceChanges(pushChanges)
		if clientID == ClientIDDrive {
			err = &OAuthGrantRevokedError{Action: DriveRevocationActionLock}
		} else {
			err = ErrOAuthGrant
		}
	}
	return out, err
}

func oauthScopeSubset(requested, granted string) bool {
	for _, scope := range strings.Fields(requested) {
		if !hasOAuthScope(granted, scope) {
			return false
		}
	}
	return true
}

func (s *Service) consumeOAuthAccessParentRetry(ctx context.Context, accessHash string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{TokenHash: accessHash, Kind: "access"})
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return authctx.ErrUnauthenticated
			}
			return err
		}
		if row.Purpose != "api" || strings.TrimSpace(row.Resource) != "" || hasOAuthScope(row.Scopes, ScopeMCP) {
			return authctx.ErrUnauthenticated
		}
		expires, err := parseTimestamp(row.ExpiresAt)
		if err != nil || !s.clock.Now().Before(expires) {
			return authctx.ErrUnauthenticated
		}
		if !row.ParentRefreshHash.Valid {
			return nil
		}
		if _, err := q.ClearOAuthRetryEnvelopeByHash(ctx, row.ParentRefreshHash.String); err != nil {
			return err
		}
		return q.ClearOAuthTokenParentRefreshHash(ctx, accessHash)
	})
}

func (s *Service) authenticateOAuth(ctx context.Context, raw string) (*authctx.Principal, error) {
	if strings.HasPrefix(raw, MCPAccessTokenScheme) || !ValidOpaqueToken(raw) {
		return nil, authctx.ErrUnauthenticated
	}
	hash := hashOpaqueToken("oauth.access", raw)
	row, err := s.store.Queries().GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{TokenHash: hash, Kind: "access"})
	if err != nil || row.Purpose != "api" || strings.TrimSpace(row.Resource) != "" || hasOAuthScope(row.Scopes, ScopeMCP) {
		return nil, authctx.ErrUnauthenticated
	}
	if _, err := NormalizeOAuthScopesForClient(row.ClientID, "api", row.Scopes); err != nil {
		return nil, authctx.ErrUnauthenticated
	}
	expires, err := parseTimestamp(row.ExpiresAt)
	if err != nil || !s.clock.Now().Before(expires) {
		return nil, authctx.ErrUnauthenticated
	}
	if row.ParentRefreshHash.Valid {
		if err := s.consumeOAuthAccessParentRetry(ctx, hash); err != nil {
			return nil, err
		}
	}
	return &authctx.Principal{
		UserID: row.UserID, WorkspaceID: row.WorkspaceID, AuthKind: authctx.AuthKindOAuthBearer,
		TokenID: hash, OAuthFamilyID: row.FamilyID, OAuthClientID: row.ClientID, DeviceName: SanitizeOAuthDeviceName(row.DeviceName),
		ExpiresAt: &expires, Scopes: strings.Fields(row.Scopes),
		IsAdmin: row.IsAdmin != 0 && hasOAuthScope(row.Scopes, ScopeAdmin),
	}, nil
}

func (s *Service) RevokeOAuthToken(ctx context.Context, clientID, raw, clientIP string) error {
	var (
		revoked     []RevokedOAuthFamily
		pushChanges []wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		found, err := q.FindOAuthTokenFamily(ctx, sqlcgen.FindOAuthTokenFamilyParams{
			ClientID: clientID, AccessHash: hashOpaqueToken("oauth.access", raw),
			RefreshHash: hashOpaqueToken("oauth.refresh", raw),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		revoked, err = teardownOAuthFamilyByIDTx(ctx, q, found.ID, oauthTeardownParams{
			WorkspaceID: found.WorkspaceID,
			ActorType:   "user",
			ActorID:     found.UserID,
			Reason:      OAuthTeardownReasonRevoke,
			ClientIP:    clientIP,
			NowStr:      db.FormatTime(s.clock.Now()),
			Clock:       s.clock,
			PushChanges: &pushChanges,
			TxHook:      s.pushRelayTxHook(),
		})
		return err
	})
	if err == nil {
		s.finishOAuthFamilyTeardown(revoked)
		s.notifyWorkspaceChanges(pushChanges)
	}
	return err
}

func (s *Service) LogoutOAuth(ctx context.Context, p *authctx.Principal, clientIP string) error {
	var (
		revoked     []RevokedOAuthFamily
		pushChanges []wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		var err error
		revoked, err = teardownOAuthFamilyByIDTx(ctx, q, p.OAuthFamilyID, oauthTeardownParams{
			WorkspaceID: p.WorkspaceID,
			ActorType:   "user",
			ActorID:     p.UserID,
			Reason:      OAuthTeardownReasonLogout,
			ClientIP:    clientIP,
			NowStr:      db.FormatTime(s.clock.Now()),
			Clock:       s.clock,
			PushChanges: &pushChanges,
			TxHook:      s.pushRelayTxHook(),
		})
		return err
	})
	if err == nil {
		s.finishOAuthFamilyTeardown(revoked)
		s.notifyWorkspaceChanges(pushChanges)
	}
	return err
}

func (s *Service) disconnectCredential(id string, reason OAuthTeardownReason) {
	if s.onSessionRevoked != nil && id != "" {
		s.onSessionRevoked(id, reason)
	}
}

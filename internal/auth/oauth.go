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

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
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

	ScopeRead  = "workspace:read"
	ScopeWrite = "workspace:write"
	ScopeDAV   = "dav"
	ScopeAdmin = "admin"

	accessLifetime         = 15 * time.Minute
	codeLifetime           = 5 * time.Minute
	oauthApprovalLifetime  = 10 * time.Minute
	mcpRefreshIdleLifetime = 30 * 24 * time.Hour
	mcpRefreshMaxLifetime  = 90 * 24 * time.Hour
	refreshGrace           = 20 * time.Second
	retryPurpose           = "oauth.refresh_retry"
)

var (
	ErrOAuthClient   = errors.New("unknown OAuth client")
	ErrOAuthRedirect = errors.New("unregistered OAuth redirect URI")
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
	err = s.store.WriteQueries().InsertOAuthApproval(ctx, sqlcgen.InsertOAuthApprovalParams{
		ApprovalHash: hashOpaqueToken("oauth.approval", raw), ClientID: input.ClientID, SessionID: p.TokenID,
		RedirectUri: input.RedirectURI, Challenge: input.Challenge, Scopes: input.Scopes, State: input.State,
		ExpiresAt: db.FormatTime(s.clock.Now().Add(oauthApprovalLifetime)),
	})
	return raw, err
}

type OAuthApprovalResult struct {
	RedirectURI, State, Code string
}

func (s *Service) FinishOAuthApproval(ctx context.Context, p *authctx.Principal, raw string, approved bool) (OAuthApprovalResult, error) {
	var result OAuthApprovalResult
	if !ValidOpaqueToken(raw) || p == nil || p.AuthKind != authctx.AuthKindSession {
		return result, ErrOAuthGrant
	}
	approvalHash := hashOpaqueToken("oauth.approval", raw)
	var denialErr error
	err := s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		now := s.clock.Now()
		approval, err := q.GetOAuthApproval(ctx, sqlcgen.GetOAuthApprovalParams{
			ApprovalHash: approvalHash, SessionID: p.TokenID, Now: db.FormatTime(now),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrOAuthGrant
		}
		if err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx, `DELETE FROM oauth_approvals WHERE approval_hash = ? AND session_id = ?`, approvalHash, p.TokenID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return ErrOAuthGrant
		}
		result.RedirectURI, result.State = approval.RedirectUri, approval.State
		if !approved {
			return nil
		}
		if approval.Purpose == "mcp" {
			policy, err := loadMCPPolicyTx(ctx, q, s.cfgFn())
			if err != nil {
				return err
			}
			if !policy.enabled {
				denialErr = ErrMCPDisabled
				return nil
			}
			if err := s.AuthorizeMutation(ctx, q, p, false, true); err != nil {
				if errors.Is(err, ErrStepUpRequired) || errors.Is(err, ErrAdminRequired) || errors.Is(err, authctx.ErrUnauthenticated) {
					denialErr = err
					return nil
				}
				return err
			}
			userEnabled, err := q.GetUserMCPEnabled(ctx, p.UserID)
			if errors.Is(err, sql.ErrNoRows) {
				denialErr = authctx.ErrUnauthenticated
				return nil
			}
			if err != nil {
				return err
			}
			if userEnabled == 0 {
				denialErr = ErrMCPUserDisabled
				return nil
			}
			if policy.ceiling.IsAllZero() {
				denialErr = ErrMCPAdminCeilingEmpty
				return nil
			}
			if err := reverifyMCPApprovalPolicyTx(ctx, q, approval, policy); err != nil {
				if errors.Is(err, ErrOAuthClient) || errors.Is(err, ErrOAuthRedirect) {
					denialErr = ErrMCPDisabled
					return nil
				}
				return err
			}
			selectedPerms, perr := config.ParseMCPPermissions(approval.SelectedPermissionsJson)
			if perr != nil {
				selectedPerms = MCPPermissions{}
			}
			grantedPerms := selectedPerms.Intersect(policy.ceiling)
			// Refuse zero-permission connections for dynamically onboarded
			// CIMD/DCR clients submitted through the legacy HTML form so it
			// cannot persist clients or create empty connections.
			isDynamicMCP := strings.TrimSpace(approval.CimdMetadataJson) != ""
			if !isDynamicMCP {
				if row, cerr := q.GetOAuthClient(ctx, approval.ClientID); cerr == nil && row.RegistrationType != "builtin" {
					isDynamicMCP = true
				}
			}
			if isDynamicMCP && grantedPerms.IsAllZero() {
				denialErr = ErrMCPNoPermissionsSelected
				return nil
			}
			nowStr := db.FormatTime(now.UTC())
			if err := persistApprovedMCPClientTx(ctx, q, approval, nowStr); err != nil {
				if errors.Is(err, ErrOAuthClient) || errors.Is(err, ErrOAuthRedirect) {
					denialErr = ErrMCPDisabled
					return nil
				}
				return err
			}
			result.Code, err = generateOpaqueToken(32)
			if err != nil {
				return err
			}
			return q.InsertMCPOAuthCode(ctx, sqlcgen.InsertMCPOAuthCodeParams{
				CodeHash:               hashOpaqueToken("oauth.code", result.Code),
				ClientID:               approval.ClientID,
				SessionID:              p.TokenID,
				RedirectUri:            approval.RedirectUri,
				Challenge:              approval.Challenge,
				Scopes:                 ScopeMCP,
				Purpose:                "mcp",
				Resource:               approval.Resource,
				PermissionsJson:        config.MarshalMCPPermissions(grantedPerms),
				AllowedIdentityIdsJson: approval.AllowedIdentityIdsJson,
				DisplayName:            approval.DisplayName,
				ExpiresAt:              db.FormatTime(now.Add(codeLifetime)),
			})
		}

		admin := hasOAuthScope(approval.Scopes, ScopeAdmin)
		if err := s.AuthorizeMutation(ctx, q, p, admin, admin); err != nil {
			if errors.Is(err, ErrStepUpRequired) || errors.Is(err, ErrAdminRequired) || errors.Is(err, authctx.ErrUnauthenticated) {
				denialErr = err
				return nil
			}
			return err
		}
		result.Code, err = generateOpaqueToken(32)
		if err != nil {
			return err
		}
		return q.InsertOAuthCode(ctx, sqlcgen.InsertOAuthCodeParams{
			CodeHash: hashOpaqueToken("oauth.code", result.Code), ClientID: approval.ClientID, SessionID: p.TokenID,
			RedirectUri: approval.RedirectUri, Challenge: approval.Challenge, Scopes: approval.Scopes,
			ExpiresAt: db.FormatTime(now.Add(codeLifetime)),
		})
	})
	if err != nil {
		return result, err
	}
	return result, denialErr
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

func (s *Service) ExchangeOAuthCode(ctx context.Context, clientID, redirect, rawCode, verifier, requestedResource string) (OAuthTokens, error) {
	var tokens OAuthTokens
	if !ValidOpaqueToken(rawCode) || !validVerifier(verifier) {
		return tokens, ErrOAuthGrant
	}
	digest := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(digest[:])
	codeHash := hashOpaqueToken("oauth.code", rawCode)
	var revoked string
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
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
			revoked = code.FamilyID.String
			return q.DeleteOAuthFamily(ctx, revoked)
		}

		p := &authctx.Principal{UserID: code.UserID, WorkspaceID: code.WorkspaceID, TokenID: code.SessionID, AuthKind: authctx.AuthKindSession}
		cfg := s.cfgFn()

		switch code.Purpose {
		case "api":
			if strings.TrimSpace(requestedResource) != "" {
				return ErrOAuthTarget
			}
			if err := s.AuthorizeMutation(ctx, q, p, hasOAuthScope(code.Scopes, ScopeAdmin), false); err != nil {
				if errors.Is(err, authctx.ErrUnauthenticated) || errors.Is(err, ErrAdminRequired) {
					return ErrOAuthGrant
				}
				return err
			}
			familyID, err := newInternalID("oaf")
			if err != nil {
				return err
			}
			issueRefresh := hasOAuthScope(code.Scopes, "offline_access")
			idle := now.Add(time.Duration(cfg.OAuthRefreshIdleDays) * 24 * time.Hour)
			absolute := now.Add(time.Duration(cfg.OAuthRefreshMaxDays) * 24 * time.Hour)
			if !issueRefresh {
				idle, absolute = now.Add(accessLifetime), now.Add(accessLifetime)
			}
			if err := q.InsertOAuthFamily(ctx, sqlcgen.InsertOAuthFamilyParams{
				ID: familyID, ClientID: clientID, UserID: code.UserID, SessionID: nullStr(code.SessionID),
				IdleExpiresAt: db.FormatTime(idle), AbsoluteExpiresAt: db.FormatTime(absolute),
			}); err != nil {
				return err
			}
			tokens, err = mintOAuthTokens(ctx, q, now, familyID, code.Scopes, db.FormatTime(idle), issueRefresh)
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
				IdleExpiresAt:     db.FormatTime(idle),
				AbsoluteExpiresAt: db.FormatTime(absolute),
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
			tokens, err = mintOAuthTokens(ctx, q, now, familyID, ScopeMCP, db.FormatTime(idle), issueRefresh)
			if err != nil {
				return err
			}
			return q.MarkOAuthCodeUsed(ctx, sqlcgen.MarkOAuthCodeUsedParams{CodeHash: codeHash, FamilyID: nullStr(familyID)})

		default:
			return ErrOAuthGrant
		}
	})
	if err == nil && revoked != "" {
		s.disconnectCredential(revoked)
		err = ErrOAuthGrant
	}
	return tokens, err
}

func mintOAuthTokens(ctx context.Context, q *sqlcgen.Queries, now time.Time, familyID, scopes, refreshExpiry string, issueRefresh bool) (OAuthTokens, error) {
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
	var err error
	out.AccessToken, err = generateOpaqueToken(32)
	if err != nil {
		return out, err
	}
	if err := q.InsertOAuthToken(ctx, sqlcgen.InsertOAuthTokenParams{
		TokenHash: hashOpaqueToken("oauth.access", out.AccessToken), FamilyID: familyID, Kind: "access", Scopes: scopes,
		ExpiresAt: db.FormatTime(accessExp),
	}); err != nil || !issueRefresh {
		return out, err
	}

	out.RefreshToken, err = generateOpaqueToken(32)
	if err != nil {
		return out, err
	}
	err = q.InsertOAuthToken(ctx, sqlcgen.InsertOAuthTokenParams{
		TokenHash: hashOpaqueToken("oauth.refresh", out.RefreshToken), FamilyID: familyID,
		Kind: "refresh", ExpiresAt: refreshExpiry, Scopes: scopes,
	})
	return out, err
}

func (s *Service) RefreshOAuth(ctx context.Context, clientID, raw, requested, requestedResource string) (OAuthTokens, error) {
	var out OAuthTokens
	var revoked string
	if !ValidOpaqueToken(raw) {
		return out, ErrOAuthGrant
	}
	hash := hashOpaqueToken("oauth.refresh", raw)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		row, err := q.GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{TokenHash: hash, Kind: "refresh"})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrOAuthGrant
		}
		if err != nil {
			return err
		}
		if row.ClientID != clientID {
			return ErrOAuthGrant
		}

		cfg := s.cfgFn()
		var normRequested string
		var mcpConn sqlcgen.McpConnection
		var mcpClient sqlcgen.OauthClient

		switch row.Purpose {
		case "api":
			if strings.TrimSpace(requestedResource) != "" {
				return ErrOAuthTarget
			}
			if requested != "" {
				normRequested, err = NormalizeOAuthScopes(requested)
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

		expired := row.IdleExpiresAt <= nowStr || row.AbsoluteExpiresAt <= nowStr
		if row.Purpose == "mcp" && mcpConn.MaxExpiresAt <= nowStr {
			expired = true
		}

		if row.RotatedAt.Valid {
			rotatedAt, err := parseTimestamp(row.RotatedAt.String)
			if err != nil {
				return err
			}
			if now.Before(rotatedAt.Add(refreshGrace)) {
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
				remaining := int64(rotatedAt.Add(accessLifetime).Sub(now) / time.Second)
				if remaining < 0 {
					remaining = 0
				}
				out.ExpiresIn = remaining
				return nil
			}
			revoked = row.FamilyID
			if err := q.DeleteOAuthFamily(ctx, revoked); err != nil {
				return err
			}
			return insertAuditLog(ctx, q, nowStr, auditEntry{
				WorkspaceID: row.WorkspaceID, ActorType: "user", ActorID: row.UserID,
				Action: "auth.oauth_refresh_reused", TargetType: "oauth_family", TargetID: revoked,
			})
		}

		if expired {
			return ErrOAuthGrant
		}

		var scopes, idle string
		var issueRefresh bool

		if row.Purpose == "mcp" {
			scopes = ScopeMCP
			issueRefresh = clientAllowsRefreshGrant(mcpClient.GrantTypesJson)
			if issueRefresh {
				idle = db.FormatTime(now.Add(mcpRefreshIdleLifetime))
			} else {
				idle = db.FormatTime(now.Add(accessLifetime))
			}
			if idle > row.AbsoluteExpiresAt {
				idle = row.AbsoluteExpiresAt
			}
			if mcpConn.MaxExpiresAt < idle {
				idle = mcpConn.MaxExpiresAt
			}
		} else {
			scopes = row.Scopes
			if normRequested != "" {
				if !oauthScopeSubset(normRequested, row.Scopes) {
					return ErrOAuthScope
				}
				scopes = normRequested
			}
			issueRefresh = hasOAuthScope(scopes, "offline_access")
			if issueRefresh {
				idle = db.FormatTime(now.Add(time.Duration(cfg.OAuthRefreshIdleDays) * 24 * time.Hour))
			} else {
				idle = db.FormatTime(now.Add(accessLifetime))
			}
			if idle > row.AbsoluteExpiresAt {
				idle = row.AbsoluteExpiresAt
			}
		}

		out, err = mintOAuthTokens(ctx, q, now, row.FamilyID, scopes, idle, issueRefresh)
		if err != nil {
			return err
		}
		// Store the exact replacement pair encrypted so concurrent retries get
		// the same credentials. All credentials used for lookup stay hashed.
		plain, err := json.Marshal(out)
		if err != nil {
			return err
		}
		envelope, err := s.crypto.EncryptForInstance(ctx, hash, retryPurpose, plain)
		if err != nil {
			return err
		}
		if err := q.RotateOAuthRefresh(ctx, sqlcgen.RotateOAuthRefreshParams{
			TokenHash: hash, RotatedAt: nullStr(nowStr), RetryEnvelope: nullStr(envelope),
		}); err != nil {
			return err
		}
		if err := q.TouchOAuthFamily(ctx, sqlcgen.TouchOAuthFamilyParams{ID: row.FamilyID, IdleExpiresAt: idle}); err != nil {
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
	if err == nil && revoked != "" {
		s.disconnectCredential(revoked)
		err = ErrOAuthGrant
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

func (s *Service) authenticateOAuth(ctx context.Context, raw string) (*authctx.Principal, error) {
	if strings.HasPrefix(raw, MCPAccessTokenScheme) || !ValidOpaqueToken(raw) {
		return nil, authctx.ErrUnauthenticated
	}
	hash := hashOpaqueToken("oauth.access", raw)
	row, err := s.store.Queries().GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{TokenHash: hash, Kind: "access"})
	if err != nil || row.Purpose != "api" || strings.TrimSpace(row.Resource) != "" || hasOAuthScope(row.Scopes, ScopeMCP) {
		return nil, authctx.ErrUnauthenticated
	}
	expires, err := parseTimestamp(row.ExpiresAt)
	if err != nil || !s.clock.Now().Before(expires) {
		return nil, authctx.ErrUnauthenticated
	}
	return &authctx.Principal{
		UserID: row.UserID, WorkspaceID: row.WorkspaceID, AuthKind: authctx.AuthKindOAuthBearer,
		TokenID: hash, OAuthFamilyID: row.FamilyID, ExpiresAt: &expires, Scopes: strings.Fields(row.Scopes),
		IsAdmin: row.IsAdmin != 0 && hasOAuthScope(row.Scopes, ScopeAdmin),
	}, nil
}

func (s *Service) RevokeOAuthToken(ctx context.Context, clientID, raw string) error {
	var family string
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		family, err = q.FindOAuthTokenFamily(ctx, sqlcgen.FindOAuthTokenFamilyParams{
			ClientID: clientID, AccessHash: hashOpaqueToken("oauth.access", raw),
			RefreshHash: hashOpaqueToken("oauth.refresh", raw),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		return q.DeleteOAuthFamily(ctx, family)
	})
	if err == nil {
		s.disconnectCredential(family)
	}
	return err
}

func (s *Service) LogoutOAuth(ctx context.Context, p *authctx.Principal, clientIP string) error {
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		if err := q.DeleteOAuthFamily(ctx, p.OAuthFamilyID); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, db.FormatTime(s.clock.Now()), auditEntry{
			WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID, ClientIP: clientIP,
			Action: "auth.logout", TargetType: "oauth_family", TargetID: p.OAuthFamilyID,
		})
	})
	if err == nil {
		s.disconnectCredential(p.OAuthFamilyID)
	}
	return err
}

func (s *Service) disconnectCredential(id string) {
	if s.onSessionRevoked != nil && id != "" {
		s.onSessionRevoked(id)
	}
}

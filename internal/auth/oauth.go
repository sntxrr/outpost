package auth

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	OAuthAuthorizePath = "/api/v1/oauth/authorize"
	OAuthTokenPath     = "/api/v1/oauth/token"
	OAuthRevokePath    = "/api/v1/oauth/revoke"
	ScopeRead          = "workspace:read"
	ScopeWrite         = "workspace:write"
	ScopeDAV           = "dav"
	ScopeAdmin         = "admin"

	accessLifetime = 15 * time.Minute
	codeLifetime   = 5 * time.Minute
	refreshGrace   = 20 * time.Second
	retryPurpose   = "oauth.refresh_retry"
)

var (
	ErrOAuthClient   = errors.New("unknown OAuth client")
	ErrOAuthRedirect = errors.New("unregistered OAuth redirect URI")
	ErrOAuthScope    = errors.New("invalid OAuth scope")
	ErrOAuthGrant    = errors.New("invalid or expired OAuth grant")
)

type OAuthAuthorization struct {
	ClientID, RedirectURI, Challenge, Scopes, State string
}

type OAuthTokens struct {
	AccessToken  string `json:"access_token"`
	TokenType    string `json:"token_type"`
	ExpiresIn    int64  `json:"expires_in"`
	RefreshToken string `json:"refresh_token,omitempty"`
	Scope        string `json:"scope"`
}

func (s *Service) OAuthClientRegistered(ctx context.Context, clientID string) bool {
	_, err := s.store.Queries().GetOAuthClient(ctx, clientID)
	return err == nil
}

func (s *Service) CheckOAuthRedirect(ctx context.Context, clientID, redirect string) error {
	client, err := s.store.Queries().GetOAuthClient(ctx, clientID)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrOAuthClient
	}
	if err != nil {
		return err
	}
	if client.Loopback == 0 {
		if redirect == client.RedirectUri {
			return nil
		}
		return ErrOAuthRedirect
	}

	// RFC 8252 allows the native loopback listener to pick an ephemeral port.
	// Compare the rest with the registered URI exactly, including the path.
	target, err := url.Parse(redirect)
	if err != nil {
		return ErrOAuthRedirect
	}
	port, err := strconv.ParseUint(target.Port(), 10, 16)
	if err != nil || port == 0 {
		return ErrOAuthRedirect
	}
	if redirect != strings.Replace(client.RedirectUri, "127.0.0.1", "127.0.0.1:"+target.Port(), 1) {
		return ErrOAuthRedirect
	}
	return nil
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
	err = s.store.WriteQueries().InsertOAuthApproval(ctx, sqlcgen.InsertOAuthApprovalParams{
		ApprovalHash: hashOpaqueToken("oauth.approval", raw), ClientID: input.ClientID, SessionID: p.TokenID,
		RedirectUri: input.RedirectURI, Challenge: input.Challenge, Scopes: input.Scopes, State: input.State,
		ExpiresAt: db.FormatTime(s.clock.Now().Add(codeLifetime)),
	})
	return raw, err
}

type OAuthApprovalResult struct {
	RedirectURI, State, Code string
}

func (s *Service) FinishOAuthApproval(ctx context.Context, p *authctx.Principal, raw string, approved bool) (OAuthApprovalResult, error) {
	var result OAuthApprovalResult
	if !ValidOpaqueToken(raw) || p.AuthKind != authctx.AuthKindSession {
		return result, ErrOAuthGrant
	}
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		now := s.clock.Now()
		approval, err := q.TakeOAuthApproval(ctx, sqlcgen.TakeOAuthApprovalParams{
			ApprovalHash: hashOpaqueToken("oauth.approval", raw), SessionID: p.TokenID, Now: db.FormatTime(now),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrOAuthGrant
		}
		if err != nil {
			return err
		}
		result.RedirectURI, result.State = approval.RedirectUri, approval.State
		if !approved {
			return nil
		}
		admin := hasOAuthScope(approval.Scopes, ScopeAdmin)
		if err := s.AuthorizeMutation(ctx, q, p, admin, admin); err != nil {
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
	return result, err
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

func (s *Service) ExchangeOAuthCode(ctx context.Context, clientID, redirect, rawCode, verifier string) (OAuthTokens, error) {
	var tokens OAuthTokens
	if !ValidOpaqueToken(rawCode) || !validVerifier(verifier) {
		return tokens, ErrOAuthGrant
	}
	digest := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(digest[:])
	codeHash := hashOpaqueToken("oauth.code", rawCode)
	var revoked string
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		now := s.clock.Now()
		code, err := q.GetOAuthCode(ctx, codeHash)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrOAuthGrant
		}
		if err != nil {
			return err
		}
		if code.Purpose != "api" || code.ClientID != clientID || code.RedirectUri != redirect || code.ExpiresAt <= db.FormatTime(now) ||
			subtle.ConstantTimeCompare([]byte(code.Challenge), []byte(challenge)) != 1 {
			return ErrOAuthGrant
		}
		if code.FamilyID.Valid {
			revoked = code.FamilyID.String
			return q.DeleteOAuthFamily(ctx, revoked)
		}
		p := &authctx.Principal{UserID: code.UserID, WorkspaceID: code.WorkspaceID, TokenID: code.SessionID, AuthKind: authctx.AuthKindSession}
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
		cfg := s.cfgFn()
		idle := now.Add(time.Duration(cfg.OAuthRefreshIdleDays) * 24 * time.Hour)
		absolute := now.Add(time.Duration(cfg.OAuthRefreshMaxDays) * 24 * time.Hour)
		if !hasOAuthScope(code.Scopes, "offline_access") {
			idle, absolute = now.Add(accessLifetime), now.Add(accessLifetime)
		}
		if err := q.InsertOAuthFamily(ctx, sqlcgen.InsertOAuthFamilyParams{
			ID: familyID, ClientID: clientID, UserID: code.UserID, SessionID: nullStr(code.SessionID),
			IdleExpiresAt: db.FormatTime(idle), AbsoluteExpiresAt: db.FormatTime(absolute),
		}); err != nil {
			return err
		}
		tokens, err = mintOAuthTokens(ctx, q, now, familyID, code.Scopes, db.FormatTime(idle))
		if err != nil {
			return err
		}
		return q.MarkOAuthCodeUsed(ctx, sqlcgen.MarkOAuthCodeUsedParams{CodeHash: codeHash, FamilyID: nullStr(familyID)})
	})
	if err == nil && revoked != "" {
		s.disconnectCredential(revoked)
		err = ErrOAuthGrant
	}
	return tokens, err
}

func mintOAuthTokens(ctx context.Context, q *sqlcgen.Queries, now time.Time, familyID, scopes, refreshExpiry string) (OAuthTokens, error) {
	out := OAuthTokens{TokenType: "Bearer", ExpiresIn: int64(accessLifetime / time.Second), Scope: scopes}
	var err error
	out.AccessToken, err = generateOpaqueToken(32)
	if err != nil {
		return out, err
	}
	if err := q.InsertOAuthToken(ctx, sqlcgen.InsertOAuthTokenParams{
		TokenHash: hashOpaqueToken("oauth.access", out.AccessToken), FamilyID: familyID, Kind: "access", Scopes: scopes,
		ExpiresAt: db.FormatTime(now.Add(accessLifetime)),
	}); err != nil || !hasOAuthScope(scopes, "offline_access") {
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

func (s *Service) RefreshOAuth(ctx context.Context, clientID, raw, requested string) (OAuthTokens, error) {
	var out OAuthTokens
	var revoked string
	if !ValidOpaqueToken(raw) {
		return out, ErrOAuthGrant
	}
	if requested != "" {
		var err error
		requested, err = NormalizeOAuthScopes(requested)
		if err != nil {
			return out, err
		}
	}
	hash := hashOpaqueToken("oauth.refresh", raw)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		now := s.clock.Now()
		row, err := q.GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{TokenHash: hash, Kind: "refresh"})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrOAuthGrant
		}
		if err != nil {
			return err
		}
		if row.Purpose != "api" || row.ClientID != clientID {
			return ErrOAuthGrant
		}
		expired := row.IdleExpiresAt <= db.FormatTime(now) || row.AbsoluteExpiresAt <= db.FormatTime(now)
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
				if requested != "" && (!oauthScopeSubset(requested, out.Scope) || !oauthScopeSubset(out.Scope, requested)) {
					return ErrOAuthScope
				}
				out.ExpiresIn = int64(rotatedAt.Add(accessLifetime).Sub(now) / time.Second)
				return nil
			}
			revoked = row.FamilyID
			if err := q.DeleteOAuthFamily(ctx, revoked); err != nil {
				return err
			}
			return insertAuditLog(ctx, q, db.FormatTime(now), auditEntry{
				WorkspaceID: row.WorkspaceID, ActorType: "user", ActorID: row.UserID,
				Action: "auth.oauth_refresh_reused", TargetType: "oauth_family", TargetID: revoked,
			})
		}

		if expired {
			return ErrOAuthGrant
		}
		scopes := row.Scopes
		if requested != "" {
			if !oauthScopeSubset(requested, row.Scopes) {
				return ErrOAuthScope
			}
			scopes = requested
		}
		idle := db.FormatTime(now.Add(time.Duration(s.cfgFn().OAuthRefreshIdleDays) * 24 * time.Hour))
		if !hasOAuthScope(scopes, "offline_access") {
			idle = db.FormatTime(now.Add(accessLifetime))
		}
		if idle > row.AbsoluteExpiresAt {
			idle = row.AbsoluteExpiresAt
		}
		out, err = mintOAuthTokens(ctx, q, now, row.FamilyID, scopes, idle)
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
			TokenHash: hash, RotatedAt: nullStr(db.FormatTime(now)), RetryEnvelope: nullStr(envelope),
		}); err != nil {
			return err
		}
		return q.TouchOAuthFamily(ctx, sqlcgen.TouchOAuthFamilyParams{ID: row.FamilyID, IdleExpiresAt: idle})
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

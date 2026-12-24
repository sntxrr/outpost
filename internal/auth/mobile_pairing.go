package auth

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	// MobilePairingPayloadVersion is the version number embedded in the
	// Mobile Pairing QR payload contract.
	MobilePairingPayloadVersion = 1

	// MobilePairingLifetime is the single-use TTL for a Mobile Pairing code.
	MobilePairingLifetime = 2 * time.Minute

	// MobilePairingScopes are the standard scopes minted when a Mobile Pairing
	// code is redeemed for an outpost-mobile OAuth family.
	MobilePairingScopes = ScopeRead + " " + ScopeWrite + " offline_access"

	// DefaultMobilePairingExchangeIPLimit is the max pairing exchange attempts
	// per clientIP within DefaultMobilePairingExchangeWindow.
	DefaultMobilePairingExchangeIPLimit = 10
	// DefaultMobilePairingExchangeWindow is the sliding window for Mobile
	// Pairing exchange rate limiting.
	DefaultMobilePairingExchangeWindow = 15 * time.Minute

	// AuditActionMobilePairingCreated is written when a User creates a
	// single-use Mobile Pairing code under Step-up Re-authentication.
	AuditActionMobilePairingCreated = "auth.mobile_pairing_created"
	// AuditActionMobilePairingRedeemed is written when a Mobile Pairing code is
	// redeemed for an outpost-mobile OAuth token family.
	AuditActionMobilePairingRedeemed = "auth.mobile_pairing_redeemed"
)

// ErrInvalidMobilePairingCode is returned when a Mobile Pairing code is unknown,
// expired, already used, invalidated, or rejected due to cross-User mismatch.
var ErrInvalidMobilePairingCode = errors.New("invalid or expired mobile pairing code")

// MobilePairingCode is the versioned QR payload contract returned when a
// signed-in User generates a single-use Mobile Pairing code.
type MobilePairingCode struct {
	Version     int       `json:"version"`
	InstanceURL string    `json:"instance_url"`
	Code        string    `json:"code"`
	ExpiresAt   time.Time `json:"expires_at"`
}

// ExchangeMobilePairingInput carries the parameters for redeeming a single-use
// Mobile Pairing code at POST /api/v1/auth/mobile-pairing/exchange.
type ExchangeMobilePairingInput struct {
	Code           string
	DeviceName     string
	DevicePlatform string
	AppVersion     string
	ClientIP       string
	// CallerUserID, when non-empty, identifies an already-authenticated caller
	// presenting an active session cookie or OAuth Bearer token. If it differs
	// from the User who created the pairing code, redemption is rejected without
	// consuming the code.
	CallerUserID string
}

// CreateMobilePairingCode generates a single-use, 2-minute Mobile Pairing code
// bound to the caller's active browser session and current auth_generation.
// Any prior unused pairing code for the User is invalidated atomically in the
// same write transaction. Callers must present a step-up-verified browser
// session; OAuth Bearer tokens are rejected.
func (s *Service) CreateMobilePairingCode(ctx context.Context, p *authctx.Principal, clientIP string) (MobilePairingCode, error) {
	var out MobilePairingCode
	// Use the canonical configured OUTPOST_PUBLIC_URL (matching /api/v1/meta
	// and OAuth discovery); transport security is governed uniformly by
	// OUTPOST_HTTPS_ENFORCEMENT and verified by the mobile client on scan.
	var publicURL string
	if cfg := s.cfgFn(); cfg != nil {
		publicURL = strings.TrimRight(strings.TrimSpace(cfg.PublicURL), "/")
	}
	if publicURL == "" {
		return out, fmt.Errorf("%w: instance public URL is not configured", ErrValidation)
	}
	pairingID, err := newInternalID("mpc")
	if err != nil {
		return out, err
	}
	rawCode, err := generateOpaqueToken(32)
	if err != nil {
		return out, err
	}
	codeHash := hashOpaqueToken("mobile.pairing", rawCode)
	cleanIP := strings.TrimSpace(clientIP)

	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, true); err != nil {
			return err
		}
		userRow, err := q.GetUserWithWorkspaceByID(ctx, p.UserID)
		if errors.Is(err, sql.ErrNoRows) {
			return authctx.ErrUnauthenticated
		}
		if err != nil {
			return err
		}

		now := s.clock.Now().UTC().Truncate(time.Microsecond)
		nowStr := db.FormatTime(now)
		expiresAt := now.Add(MobilePairingLifetime)

		// Invalidate any prior unused pairing codes for this User.
		if err := q.DeleteUserMobilePairingCodes(ctx, p.UserID); err != nil {
			return err
		}
		if err := q.InsertMobilePairingCode(ctx, sqlcgen.InsertMobilePairingCodeParams{
			ID:             pairingID,
			UserID:         p.UserID,
			WorkspaceID:    p.WorkspaceID,
			SessionID:      p.TokenID,
			AuthGeneration: userRow.AuthGeneration,
			CodeHash:       codeHash,
			CreatedAt:      nowStr,
			ExpiresAt:      db.FormatTime(expiresAt),
		}); err != nil {
			return err
		}
		if err := insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: p.WorkspaceID,
			ActorType:   "user",
			ActorID:     p.UserID,
			Action:      AuditActionMobilePairingCreated,
			TargetType:  "mobile_pairing",
			TargetID:    pairingID,
			ClientIP:    cleanIP,
			Metadata: map[string]any{
				"pairing_id": pairingID,
				"session_id": p.TokenID,
			},
		}); err != nil {
			return err
		}
		out = MobilePairingCode{
			Version:     MobilePairingPayloadVersion,
			InstanceURL: publicURL,
			Code:        rawCode,
			ExpiresAt:   expiresAt,
		}
		return nil
	})
	return out, err
}

// ResolveOptionalCallerUserID inspects an incoming HTTP request read-only (with
// no session touch or OAuth retry-envelope side effects) and returns the active
// User ID if a valid session cookie or REST OAuth Bearer token was presented.
// Unauthenticated requests or invalid/expired credentials return "".
func (s *Service) ResolveOptionalCallerUserID(ctx context.Context, r *http.Request) string {
	if r == nil {
		return ""
	}
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	if values := r.Header.Values("Authorization"); len(values) == 1 {
		fields := strings.Fields(values[0])
		if len(fields) == 2 && strings.EqualFold(fields[0], "Bearer") && !strings.HasPrefix(fields[1], MCPAccessTokenScheme) {
			row, err := s.store.Queries().GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{
				TokenHash: hashOpaqueToken("oauth.access", fields[1]),
				Kind:      "access",
			})
			if err == nil && row.Purpose == "api" && strings.TrimSpace(row.Resource) == "" &&
				!hasOAuthScope(row.Scopes, ScopeMCP) && row.ExpiresAt > nowStr {
				return row.UserID
			}
		}
	}
	if rawToken, ok := s.sessionCookieToken(r); ok {
		row, err := s.store.Queries().GetActiveSessionWithUserByTokenHash(ctx, hashOpaqueToken("session", rawToken))
		if err == nil && row.UserStatus == "active" {
			idleExp, ierr := parseTimestamp(row.IdleExpiresAt)
			absExp, aerr := parseTimestamp(row.AbsoluteExpiresAt)
			if ierr == nil && aerr == nil && now.Before(idleExp) && now.Before(absExp) {
				return row.UserID
			}
		}
	}
	return ""
}

// ExchangeMobilePairingCode rate-limits per IP, transactionally consumes a
// single-use Mobile Pairing code, verifies the creator browser session and user
// auth_generation, mints standard outpost-mobile OAuth tokens with family_id,
// and writes a non-secret audit entry.
func (s *Service) ExchangeMobilePairingCode(ctx context.Context, in ExchangeMobilePairingInput) (OAuthTokens, error) {
	var tokens OAuthTokens
	cleanIP := strings.TrimSpace(in.ClientIP)
	if allowed, retryAfter := s.mobilePairingLimiter.Allow(cleanIP); !allowed {
		return tokens, &RateLimitedError{
			RetryAfter: retryAfter,
			Message:    "too many mobile pairing attempts; please try again later",
		}
	}
	rawCode := strings.TrimSpace(in.Code)
	if !ValidOpaqueToken(rawCode) {
		return tokens, ErrInvalidMobilePairingCode
	}
	codeHash := hashOpaqueToken("mobile.pairing", rawCode)
	cleanMeta := sanitizeOAuthDeviceMetadata(OAuthDeviceMetadata{
		DeviceName:     in.DeviceName,
		DevicePlatform: in.DevicePlatform,
		AppVersion:     in.AppVersion,
	})

	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)

		row, err := q.ConsumeMobilePairingCode(ctx, sqlcgen.ConsumeMobilePairingCodeParams{
			CodeHash: codeHash,
			Now:      nowStr,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrInvalidMobilePairingCode
		}
		if err != nil {
			return err
		}
		if in.CallerUserID != "" && in.CallerUserID != row.UserID {
			return ErrInvalidMobilePairingCode
		}

		// Creator browser session must remain active, unrevoked, and unexpired.
		if _, err := q.GetUsableSession(ctx, sqlcgen.GetUsableSessionParams{
			ID:          row.SessionID,
			UserID:      row.UserID,
			WorkspaceID: row.WorkspaceID,
			Now:         nowStr,
		}); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrInvalidMobilePairingCode
			}
			return err
		}

		// User must remain active in the same Workspace with unchanged
		// auth_generation (invalidates unused codes on both ticked and unticked
		// password changes, TOTP changes, recovery, and suspension).
		userRow, err := q.GetUserWithWorkspaceByID(ctx, row.UserID)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrInvalidMobilePairingCode
		}
		if err != nil {
			return err
		}
		if userRow.Status != "active" || userRow.WorkspaceID != row.WorkspaceID || userRow.AuthGeneration != row.AuthGeneration {
			return ErrInvalidMobilePairingCode
		}

		familyID, err := newInternalID("oaf")
		if err != nil {
			return err
		}
		if err := q.InsertOAuthFamily(ctx, sqlcgen.InsertOAuthFamilyParams{
			ID:                familyID,
			ClientID:          ClientIDMobile,
			UserID:            row.UserID,
			SessionID:         sql.NullString{},
			IdleExpiresAt:     sql.NullString{},
			AbsoluteExpiresAt: sql.NullString{},
			CreatedAt:         nowStr,
			DeviceName:        cleanMeta.DeviceName,
			DevicePlatform:    cleanMeta.DevicePlatform,
			AppVersion:        cleanMeta.AppVersion,
			LastSeenAt:        nullStr(nowStr),
			LastClientIp:      cleanIP,
		}); err != nil {
			return err
		}

		tokens, err = mintOAuthTokens(ctx, q, now, familyID, MobilePairingScopes, longLivedRefreshNeverExpiresAt, "", true, true)
		if err != nil {
			return err
		}

		meta := map[string]any{
			"pairing_id": row.ID,
			"family_id":  familyID,
			"client_id":  ClientIDMobile,
		}
		if cleanMeta.DevicePlatform != "" {
			meta["device_platform"] = cleanMeta.DevicePlatform
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: row.WorkspaceID,
			ActorType:   "user",
			ActorID:     row.UserID,
			Action:      AuditActionMobilePairingRedeemed,
			TargetType:  "oauth_family",
			TargetID:    familyID,
			ClientIP:    cleanIP,
			Metadata:    meta,
		})
	})
	return tokens, err
}

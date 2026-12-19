package auth

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// AuditActionOAuthFamilyRevoked is written whenever an OAuth token family is
// revoked outside direct OAuth Bearer logout ("auth.logout") and refresh-token
// reuse detection ("auth.oauth_refresh_reused").
const AuditActionOAuthFamilyRevoked = "auth.oauth_family_revoked"

// OAuthTeardownReason identifies why an OAuth token family was torn down.
// Values are non-secret machine codes written into audit metadata and passed
// to post-commit teardown hooks.
type OAuthTeardownReason string

const (
	OAuthTeardownReasonRevoke                  OAuthTeardownReason = "oauth_revoke"
	OAuthTeardownReasonLogout                  OAuthTeardownReason = "logout"
	OAuthTeardownReasonDeviceRevoked           OAuthTeardownReason = "device_revoked"
	OAuthTeardownReasonPasswordChanged         OAuthTeardownReason = "password_changed"
	OAuthTeardownReasonPasswordReset           OAuthTeardownReason = "password_reset"
	OAuthTeardownReasonTOTPReset               OAuthTeardownReason = "totp_reset"
	OAuthTeardownReasonBreakGlassPasswordReset OAuthTeardownReason = "break_glass_password_reset"
	OAuthTeardownReasonBreakGlassTOTPDisable   OAuthTeardownReason = "break_glass_totp_disable"
	OAuthTeardownReasonUserSuspended           OAuthTeardownReason = "user_suspended"
	OAuthTeardownReasonUserDeleted             OAuthTeardownReason = "user_deleted"
	OAuthTeardownReasonCodeReplayed            OAuthTeardownReason = "auth_code_replayed"
	OAuthTeardownReasonRefreshReused           OAuthTeardownReason = "refresh_token_reused"
	OAuthTeardownReasonSessionRevoked          OAuthTeardownReason = "session_revoked"
)

// RevokedOAuthFamily carries non-secret identifiers for one OAuth token family
// removed by unified teardown. It never holds raw tokens, pairing codes,
// user-entered device names, or Workspace content.
type RevokedOAuthFamily struct {
	FamilyID       string
	ClientID       string
	UserID         string
	WorkspaceID    string
	Purpose        string
	DevicePlatform string
	Reason         OAuthTeardownReason
}

// OAuthPushRelayHook is the Wave 2 Push Relay teardown seam invoked whenever
// non-MCP ("api") OAuth token families are revoked through unified teardown.
//
// OnOAuthFamiliesTeardownTx runs inside the revoking write transaction after
// family rows are deleted and audited, receiving only non-secret identifiers.
// OnOAuthFamilyRevoked runs post-commit outside the transaction.
type OAuthPushRelayHook interface {
	OnOAuthFamiliesTeardownTx(ctx context.Context, q *sqlcgen.Queries, revoked []RevokedOAuthFamily) error
	OnOAuthFamilyRevoked(revoked RevokedOAuthFamily)
}

type oauthPushRelayHolder struct {
	hook OAuthPushRelayHook
}

type oauthFamilyTeardownRow struct {
	ID             string
	ClientID       string
	UserID         string
	Purpose        string
	DevicePlatform string
}

type oauthTeardownParams struct {
	WorkspaceID string
	ActorType   string
	ActorID     string
	Reason      OAuthTeardownReason
	ClientIP    string
	NowStr      string
	TxHook      func(ctx context.Context, q *sqlcgen.Queries, revoked []RevokedOAuthFamily) error
}

func oauthTeardownAuditAction(reason OAuthTeardownReason) string {
	switch reason {
	case OAuthTeardownReasonLogout:
		action := "auth.logout"
		return action
	case OAuthTeardownReasonRefreshReused:
		action := "auth.oauth_refresh_reused"
		return action
	default:
		return AuditActionOAuthFamilyRevoked
	}
}

func teardownOAuthFamiliesTx(ctx context.Context, q *sqlcgen.Queries, rows []oauthFamilyTeardownRow, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	if len(rows) == 0 {
		return nil, nil
	}
	action := oauthTeardownAuditAction(params.Reason)
	revoked := make([]RevokedOAuthFamily, 0, len(rows))
	var apiRevoked []RevokedOAuthFamily
	for _, r := range rows {
		platform := SanitizeOAuthDevicePlatform(r.DevicePlatform)
		fam := RevokedOAuthFamily{
			FamilyID:       r.ID,
			ClientID:       r.ClientID,
			UserID:         r.UserID,
			WorkspaceID:    params.WorkspaceID,
			Purpose:        r.Purpose,
			DevicePlatform: platform,
			Reason:         params.Reason,
		}
		meta := map[string]any{
			"family_id": r.ID,
			"client_id": r.ClientID,
			"reason":    string(params.Reason),
		}
		if platform != "" {
			meta["device_platform"] = platform
		}
		if err := insertAuditLog(ctx, q, params.NowStr, auditEntry{
			WorkspaceID: params.WorkspaceID,
			ActorType:   params.ActorType,
			ActorID:     params.ActorID,
			Action:      action,
			TargetType:  "oauth_family",
			TargetID:    r.ID,
			ClientIP:    params.ClientIP,
			Metadata:    meta,
		}); err != nil {
			return nil, err
		}
		revoked = append(revoked, fam)
		if r.Purpose == "api" {
			apiRevoked = append(apiRevoked, fam)
		}
	}
	if params.TxHook != nil && len(apiRevoked) > 0 {
		if err := params.TxHook(ctx, q, apiRevoked); err != nil {
			return nil, err
		}
	}
	return revoked, nil
}

func teardownOAuthFamilyByIDTx(ctx context.Context, q *sqlcgen.Queries, familyID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	if familyID == "" {
		return nil, nil
	}
	row, err := q.DeleteOAuthFamilyReturning(ctx, familyID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return teardownOAuthFamiliesTx(ctx, q, []oauthFamilyTeardownRow{{
		ID:             row.ID,
		ClientID:       row.ClientID,
		UserID:         row.UserID,
		Purpose:        row.Purpose,
		DevicePlatform: row.DevicePlatform,
	}}, params)
}

func teardownUserAPIOAuthFamilyByIDTx(ctx context.Context, q *sqlcgen.Queries, userID, familyID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	row, err := q.DeleteUserAPIOAuthFamilyReturning(ctx, sqlcgen.DeleteUserAPIOAuthFamilyReturningParams{
		ID:     familyID,
		UserID: userID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return teardownOAuthFamiliesTx(ctx, q, []oauthFamilyTeardownRow{{
		ID:             row.ID,
		ClientID:       row.ClientID,
		UserID:         row.UserID,
		Purpose:        row.Purpose,
		DevicePlatform: row.DevicePlatform,
	}}, params)
}

func teardownSessionOAuthFamiliesTx(ctx context.Context, q *sqlcgen.Queries, userID, sessionID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	rows, err := q.DeleteOAuthFamiliesForSession(ctx, sqlcgen.DeleteOAuthFamiliesForSessionParams{
		SessionID: nullStr(sessionID),
		UserID:    userID,
	})
	if err != nil {
		return nil, err
	}
	converted := make([]oauthFamilyTeardownRow, 0, len(rows))
	for _, r := range rows {
		converted = append(converted, oauthFamilyTeardownRow{
			ID:             r.ID,
			ClientID:       r.ClientID,
			UserID:         r.UserID,
			Purpose:        r.Purpose,
			DevicePlatform: r.DevicePlatform,
		})
	}
	return teardownOAuthFamiliesTx(ctx, q, converted, params)
}

func teardownOtherAPIOAuthFamiliesForUserTx(ctx context.Context, q *sqlcgen.Queries, userID, keepSessionID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	rows, err := q.DeleteOtherOAuthFamiliesForUser(ctx, sqlcgen.DeleteOtherOAuthFamiliesForUserParams{
		UserID:    userID,
		SessionID: keepSessionID,
	})
	if err != nil {
		return nil, err
	}
	converted := make([]oauthFamilyTeardownRow, 0, len(rows))
	for _, r := range rows {
		converted = append(converted, oauthFamilyTeardownRow{
			ID:             r.ID,
			ClientID:       r.ClientID,
			UserID:         r.UserID,
			Purpose:        r.Purpose,
			DevicePlatform: r.DevicePlatform,
		})
	}
	return teardownOAuthFamiliesTx(ctx, q, converted, params)
}

func teardownAllAPIOAuthFamiliesForUserTx(ctx context.Context, q *sqlcgen.Queries, userID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	rows, err := q.DeleteAPIOAuthFamiliesForUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	converted := make([]oauthFamilyTeardownRow, 0, len(rows))
	for _, r := range rows {
		converted = append(converted, oauthFamilyTeardownRow{
			ID:             r.ID,
			ClientID:       r.ClientID,
			UserID:         r.UserID,
			Purpose:        r.Purpose,
			DevicePlatform: r.DevicePlatform,
		})
	}
	return teardownOAuthFamiliesTx(ctx, q, converted, params)
}

func (s *Service) pushRelayHook() OAuthPushRelayHook {
	if h := s.oauthPushRelay.Load(); h != nil {
		return h.hook
	}
	return nil
}

func (s *Service) pushRelayTxHook() func(ctx context.Context, q *sqlcgen.Queries, revoked []RevokedOAuthFamily) error {
	hook := s.pushRelayHook()
	if hook == nil {
		return nil
	}
	return hook.OnOAuthFamiliesTeardownTx
}

// SetOAuthPushRelayHook binds the Wave 2 Push Relay teardown seam after
// construction (mirroring SetAccountEmailQueue).
func (s *Service) SetOAuthPushRelayHook(h OAuthPushRelayHook) {
	if h == nil {
		s.oauthPushRelay.Store(nil)
		return
	}
	s.oauthPushRelay.Store(&oauthPushRelayHolder{hook: h})
}

func (s *Service) finishOAuthFamilyTeardown(revoked []RevokedOAuthFamily) {
	if len(revoked) == 0 {
		return
	}
	hook := s.pushRelayHook()
	for _, fam := range revoked {
		s.disconnectCredential(fam.FamilyID)
		if hook != nil && fam.Purpose == "api" {
			hook.OnOAuthFamilyRevoked(fam)
		}
	}
}

// RevokeOAuthFamily revokes a non-MCP ("api") OAuth token family belonging to
// userID through unified teardown (used by remote sign-out on
// DELETE /api/v1/me/devices/{id}). Unknown, MCP, or cross-User family IDs
// return ErrNotFound.
func (s *Service) RevokeOAuthFamily(ctx context.Context, userID, workspaceID, familyID, clientIP string) error {
	if !strings.HasPrefix(familyID, "oaf_") || len(familyID) <= len("oaf_") {
		return ErrNotFound
	}
	nowStr := db.FormatTime(s.clock.Now())
	var revoked []RevokedOAuthFamily
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var terr error
		revoked, terr = teardownUserAPIOAuthFamilyByIDTx(ctx, q, userID, familyID, oauthTeardownParams{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     userID,
			Reason:      OAuthTeardownReasonDeviceRevoked,
			ClientIP:    clientIP,
			NowStr:      nowStr,
			TxHook:      s.pushRelayTxHook(),
		})
		return terr
	})
	if err != nil {
		return err
	}
	s.finishOAuthFamilyTeardown(revoked)
	return nil
}

package auth

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Unified OAuth family teardown scope:
//   - Covers all credential-ending paths for mobile and non-MCP ("api") OAuth
//     families: POST /api/v1/oauth/revoke, POST /api/v1/auth/logout, remote
//     device sign-out (RevokeOAuthFamily), password change with
//     revoke_other_sessions=true, password/TOTP reset link redemption, offline
//     break-glass CLI recovery, Admin suspension, Admin User deletion (invoked
//     explicitly before q.DeleteAccount), auth-code replay, refresh-token reuse,
//     and browser session revocation cleanup.
//   - MCP opt-out (DisableUserMCP), individual MCP connection revocation, and
//     password change's separate revoke_mcp_connections toggle keep their own
//     MCP-specific teardown (DeleteUserMCPOAuthFamilies + MCP audit/disconnect).
//   - Daily expiry pruning (PruneExpiredAuthState -> DeleteExpiredOAuthFamilies)
//     silently removes expired desktop and MCP families (no audit or Push Relay
//     hook) and never touches outpost-mobile offline_access families because
//     mobile families store NULL idle/absolute expiry timestamps.

const (
	// AuditActionOAuthFamilyRevoked is written whenever an OAuth token family is
	// revoked outside direct OAuth Bearer logout ("auth.logout") and refresh-token
	// reuse detection ("auth.oauth_refresh_reused").
	AuditActionOAuthFamilyRevoked = "auth.oauth_family_revoked"
	auditActionOAuthLogout        = "auth.logout"
	auditActionOAuthRefreshReused = "auth.oauth_refresh_reused"
)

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
//
// OnOAuthFamilyRevoked runs post-commit synchronously on the revoking request
// goroutine outside the transaction; implementations MUST return quickly and
// never block on network I/O (e.g., wake or signal an asynchronous worker).
//
// Note: Offline break-glass CLI commands (ResetAdminPasswordOffline and
// DisableAdminTOTPOffline) execute directly against SQLite without a live
// auth.Service and therefore do NOT invoke runtime hooks. Wave 2 Push Relay
// device-registration tables should cascade-delete on oauth_families(id) (and/or
// reconcile against oauth_families on startup) so offline break-glass never
// leaves orphaned registrations behind.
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
	Clock       clock.Clock
	PushChanges *[]wsync.Change
	TxHook      func(ctx context.Context, q *sqlcgen.Queries, revoked []RevokedOAuthFamily) error
}

func oauthTeardownAuditAction(reason OAuthTeardownReason) string {
	switch reason {
	case OAuthTeardownReasonLogout:
		return auditActionOAuthLogout
	case OAuthTeardownReasonRefreshReused:
		return auditActionOAuthRefreshReused
	default:
		return AuditActionOAuthFamilyRevoked
	}
}

func mapTeardownRows[T any](rows []T, conv func(T) oauthFamilyTeardownRow) []oauthFamilyTeardownRow {
	if len(rows) == 0 {
		return nil
	}
	out := make([]oauthFamilyTeardownRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, conv(r))
	}
	return out
}

func isValidOAuthFamilyID(raw string) bool {
	if !strings.HasPrefix(raw, "oaf_") {
		return false
	}
	uuidStr := raw[len("oaf_"):]
	if len(uuidStr) != 36 {
		return false
	}
	u, err := uuid.Parse(uuidStr)
	return err == nil && u.String() == uuidStr && u.Version() == 7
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
	if err := deleteMobilePushDevicesForOAuthFamilyTx(ctx, q, params.Clock, familyID, params.PushChanges); err != nil {
		return nil, err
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
	if err := deleteMobilePushDevicesForUserAPIOAuthFamilyTx(ctx, q, params.Clock, userID, familyID, params.PushChanges); err != nil {
		return nil, err
	}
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

func teardownUserMobileOAuthFamilyByIDTx(ctx context.Context, q *sqlcgen.Queries, userID, familyID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	if err := deleteMobilePushDevicesForUserMobileOAuthFamilyTx(ctx, q, params.Clock, userID, familyID, params.PushChanges); err != nil {
		return nil, err
	}
	row, err := q.DeleteUserMobileOAuthFamilyReturning(ctx, sqlcgen.DeleteUserMobileOAuthFamilyReturningParams{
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
	if err := deleteMobilePushDevicesForSessionOAuthFamiliesTx(ctx, q, params.Clock, userID, sessionID, params.PushChanges); err != nil {
		return nil, err
	}
	rows, err := q.DeleteOAuthFamiliesForSession(ctx, sqlcgen.DeleteOAuthFamiliesForSessionParams{
		SessionID: nullStr(sessionID),
		UserID:    userID,
	})
	if err != nil {
		return nil, err
	}
	return teardownOAuthFamiliesTx(ctx, q, mapTeardownRows(rows, func(r sqlcgen.DeleteOAuthFamiliesForSessionRow) oauthFamilyTeardownRow {
		return oauthFamilyTeardownRow{
			ID:             r.ID,
			ClientID:       r.ClientID,
			UserID:         r.UserID,
			Purpose:        r.Purpose,
			DevicePlatform: r.DevicePlatform,
		}
	}), params)
}

func teardownOtherAPIOAuthFamiliesForUserTx(ctx context.Context, q *sqlcgen.Queries, userID, keepSessionID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	if err := deleteOtherMobilePushDevicesForUserTx(ctx, q, params.Clock, userID, keepSessionID, params.PushChanges); err != nil {
		return nil, err
	}
	rows, err := q.DeleteOtherOAuthFamiliesForUser(ctx, sqlcgen.DeleteOtherOAuthFamiliesForUserParams{
		UserID:    userID,
		SessionID: keepSessionID,
	})
	if err != nil {
		return nil, err
	}
	return teardownOAuthFamiliesTx(ctx, q, mapTeardownRows(rows, func(r sqlcgen.DeleteOtherOAuthFamiliesForUserRow) oauthFamilyTeardownRow {
		return oauthFamilyTeardownRow{
			ID:             r.ID,
			ClientID:       r.ClientID,
			UserID:         r.UserID,
			Purpose:        r.Purpose,
			DevicePlatform: r.DevicePlatform,
		}
	}), params)
}

func teardownAllAPIOAuthFamiliesForUserTx(ctx context.Context, q *sqlcgen.Queries, userID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	if err := deleteAllAPIMobilePushDevicesForUserTx(ctx, q, params.Clock, userID, params.PushChanges); err != nil {
		return nil, err
	}
	rows, err := q.DeleteAPIOAuthFamiliesForUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	return teardownOAuthFamiliesTx(ctx, q, mapTeardownRows(rows, func(r sqlcgen.DeleteAPIOAuthFamiliesForUserRow) oauthFamilyTeardownRow {
		return oauthFamilyTeardownRow{
			ID:             r.ID,
			ClientID:       r.ClientID,
			UserID:         r.UserID,
			Purpose:        r.Purpose,
			DevicePlatform: r.DevicePlatform,
		}
	}), params)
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

// RevokeOAuthFamily revokes any non-MCP ("api") OAuth token family belonging to
// userID through unified teardown. HTTP remote sign-out on
// DELETE /api/v1/me/devices/{id} routes through RevokeDevice, which scopes
// oaf_* IDs strictly to outpost-mobile families (matching GET /api/v1/me/devices).
// Unknown, malformed, MCP, or cross-User family IDs return ErrNotFound.
func (s *Service) RevokeOAuthFamily(ctx context.Context, userID, workspaceID, familyID, clientIP string) error {
	return s.revokeOAuthFamily(ctx, nil, false, userID, workspaceID, familyID, clientIP)
}

func (s *Service) revokeOAuthFamily(ctx context.Context, p *authctx.Principal, mobileOnly bool, userID, workspaceID, familyID, clientIP string) error {
	if !isValidOAuthFamilyID(familyID) {
		return ErrNotFound
	}
	nowStr := db.FormatTime(s.clock.Now())
	var (
		revoked     []RevokedOAuthFamily
		pushChanges []wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		if p != nil {
			if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
				return err
			}
		}
		params := oauthTeardownParams{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     userID,
			Reason:      OAuthTeardownReasonDeviceRevoked,
			ClientIP:    clientIP,
			NowStr:      nowStr,
			Clock:       s.clock,
			PushChanges: &pushChanges,
			TxHook:      s.pushRelayTxHook(),
		}
		var terr error
		if mobileOnly {
			revoked, terr = teardownUserMobileOAuthFamilyByIDTx(ctx, q, userID, familyID, params)
		} else {
			revoked, terr = teardownUserAPIOAuthFamilyByIDTx(ctx, q, userID, familyID, params)
		}
		return terr
	})
	if err != nil {
		return err
	}
	s.finishOAuthFamilyTeardown(revoked)
	s.notifyWorkspaceChanges(pushChanges)
	return nil
}

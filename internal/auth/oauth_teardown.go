package auth

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Unified OAuth family teardown scope:
//   - Covers all credential-ending paths for mobile, Drive, and non-MCP ("api")
//     OAuth families: POST /api/v1/oauth/revoke, POST /api/v1/auth/logout, remote
//     device sign-out (RevokeOAuthFamily / RevokeDevice), bulk sign-out of other
//     devices (SignOutOtherDevices), password change with
//     revoke_other_sessions=true, password/TOTP reset link redemption, offline
//     break-glass CLI recovery, Admin suspension, Admin User deletion (invoked
//     explicitly before q.DeleteAccount), auth-code replay, refresh-token reuse,
//     and browser session revocation cleanup.
//   - MCP opt-out (DisableUserMCP), individual MCP connection revocation, and
//     password change's separate revoke_mcp_connections toggle keep their own
//     MCP-specific teardown (DeleteUserMCPOAuthFamilies + MCP audit/disconnect).
//   - Daily expiry pruning (PruneExpiredAuthState -> DeleteExpiredOAuthFamilies)
//     silently removes expired desktop and MCP families (no audit or Push Relay
//     hook) and never touches long-lived device (outpost-mobile, outpost-drive)
//     offline_access families because they store NULL idle/absolute expiry
//     timestamps.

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
// to post-commit teardown hooks and SSE auth.revoked events.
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
	OAuthTeardownReasonBulkDevicesRevoked      OAuthTeardownReason = "bulk_devices_revoked"
)

// DriveRevocationAction specifies the client-side teardown disposition returned
// to revoked Outpost Drive clients (ADR-0039).
type DriveRevocationAction string

const (
	DriveRevocationActionWipe DriveRevocationAction = "wipe"
	DriveRevocationActionLock DriveRevocationAction = "lock"
)

// DriveRevocationPolicy defines how an OAuthTeardownReason maps to an Outpost
// Drive revocation notice and whether the device remains visible as "locked" in
// GET /api/v1/me/devices for up to 90 days.
type DriveRevocationPolicy struct {
	Action DriveRevocationAction
	Listed bool
}

// DriveRevocationPolicyForReason exhaustively maps every OAuthTeardownReason to
// its Outpost Drive revocation policy (ADR-0039). Returns ok=false for unknown
// reasons so unmapped teardown paths fail closed.
func DriveRevocationPolicyForReason(reason OAuthTeardownReason) (DriveRevocationPolicy, bool) {
	switch reason {
	case OAuthTeardownReasonDeviceRevoked,
		OAuthTeardownReasonUserSuspended,
		OAuthTeardownReasonUserDeleted:
		return DriveRevocationPolicy{Action: DriveRevocationActionWipe, Listed: false}, true

	case OAuthTeardownReasonPasswordChanged,
		OAuthTeardownReasonPasswordReset,
		OAuthTeardownReasonTOTPReset,
		OAuthTeardownReasonBreakGlassPasswordReset,
		OAuthTeardownReasonBreakGlassTOTPDisable,
		OAuthTeardownReasonRefreshReused,
		OAuthTeardownReasonCodeReplayed,
		OAuthTeardownReasonSessionRevoked,
		OAuthTeardownReasonBulkDevicesRevoked:
		return DriveRevocationPolicy{Action: DriveRevocationActionLock, Listed: true}, true

	case OAuthTeardownReasonRevoke,
		OAuthTeardownReasonLogout:
		// Self-initiated sign-out is handled interactively on the client before
		// revoking; keep unlisted so ordinary sign-outs never leave ghost rows.
		return DriveRevocationPolicy{Action: DriveRevocationActionLock, Listed: false}, true

	default:
		return DriveRevocationPolicy{}, false
	}
}

// OAuthGrantRevokedError wraps ErrOAuthGrant when an outpost-drive refresh
// grant fails against a dead refresh token with a recorded revocation action.
type OAuthGrantRevokedError struct {
	Action DriveRevocationAction
}

func (e *OAuthGrantRevokedError) Error() string {
	return fmt.Sprintf("%s (revocation_action=%s)", ErrOAuthGrant.Error(), e.Action)
}

func (e *OAuthGrantRevokedError) Unwrap() error {
	return ErrOAuthGrant
}

func hashDriveRevocationLookup(revokedRefreshTokenHash string) string {
	h := sha256.New()
	h.Write([]byte("oauth.drive_revocation"))
	h.Write([]byte(revokedRefreshTokenHash))
	return hex.EncodeToString(h.Sum(nil))
}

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
	DeviceName     string
	DevicePlatform string
	AppVersion     string
	LastSeenAt     sql.NullString
	CreatedAt      string
}

type oauthTeardownParams struct {
	WorkspaceID           string
	ActorType             string
	ActorID               string
	Reason                OAuthTeardownReason
	ClientIP              string
	NowStr                string
	Clock                 clock.Clock
	PushChanges           *[]wsync.Change
	ExtraDriveRefreshHash string
	TxHook                func(ctx context.Context, q *sqlcgen.Queries, revoked []RevokedOAuthFamily) error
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

func collectDriveRefreshHashesByFamily(ctx context.Context, q *sqlcgen.Queries, familyID string) (map[string][]string, error) {
	rows, err := q.ListDriveRefreshTokenHashesByFamily(ctx, familyID)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	out := make(map[string][]string, 1)
	for _, r := range rows {
		out[r.FamilyID] = append(out[r.FamilyID], r.TokenHash)
	}
	return out, nil
}

func collectDriveRefreshHashesByUser(ctx context.Context, q *sqlcgen.Queries, userID string) (map[string][]string, error) {
	rows, err := q.ListDriveRefreshTokenHashesByUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	out := make(map[string][]string)
	for _, r := range rows {
		out[r.FamilyID] = append(out[r.FamilyID], r.TokenHash)
	}
	return out, nil
}

func collectDriveRefreshHashesBySession(ctx context.Context, q *sqlcgen.Queries, userID, sessionID string) (map[string][]string, error) {
	if sessionID == "" {
		return nil, nil
	}
	rows, err := q.ListDriveRefreshTokenHashesBySession(ctx, sqlcgen.ListDriveRefreshTokenHashesBySessionParams{
		UserID:    userID,
		SessionID: nullStr(sessionID),
	})
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	out := make(map[string][]string)
	for _, r := range rows {
		out[r.FamilyID] = append(out[r.FamilyID], r.TokenHash)
	}
	return out, nil
}

func upgradeUserLockedDriveRevocationsToWipeTx(ctx context.Context, q *sqlcgen.Queries, userID string, now time.Time, nowStr string) error {
	cutoff := db.FormatTime(now.UTC().Add(-driveRevocationRetention))
	familyIDs, err := q.UpgradeAllUserLockedDriveRevocationsToWipe(ctx, sqlcgen.UpgradeAllUserLockedDriveRevocationsToWipeParams{
		Now:    nowStr,
		UserID: userID,
		Cutoff: cutoff,
	})
	if err != nil {
		return err
	}
	for _, fid := range familyIDs {
		if err := q.TouchDriveRevocationTokensByFamily(ctx, sqlcgen.TouchDriveRevocationTokensByFamilyParams{
			Now:      nowStr,
			FamilyID: fid,
		}); err != nil {
			return err
		}
	}
	return nil
}

func recordDriveRevocationTx(ctx context.Context, q *sqlcgen.Queries, r oauthFamilyTeardownRow, refreshHashes []string, params oauthTeardownParams) error {
	if r.ClientID != ClientIDDrive {
		return nil
	}
	policy, ok := DriveRevocationPolicyForReason(params.Reason)
	if !ok {
		return fmt.Errorf("auth: unmapped OAuthTeardownReason %q for Drive revocation", params.Reason)
	}
	if params.ExtraDriveRefreshHash != "" && !slices.Contains(refreshHashes, params.ExtraDriveRefreshHash) {
		refreshHashes = append(slices.Clone(refreshHashes), params.ExtraDriveRefreshHash)
	}
	if len(refreshHashes) == 0 {
		return nil
	}
	primaryLookup := hashDriveRevocationLookup(refreshHashes[0])
	listed := int64(0)
	var deviceName, appVersion string
	if policy.Listed {
		listed = 1
		deviceName = SanitizeOAuthDeviceName(r.DeviceName)
		appVersion = SanitizeOAuthAppVersion(r.AppVersion)
	}
	lastSeen := r.CreatedAt
	if r.LastSeenAt.Valid && r.LastSeenAt.String != "" {
		lastSeen = r.LastSeenAt.String
	}
	if lastSeen == "" {
		lastSeen = params.NowStr
	}
	if err := q.InsertOAuthDriveRevocation(ctx, sqlcgen.InsertOAuthDriveRevocationParams{
		FamilyID:        r.ID,
		UserID:          r.UserID,
		TokenLookupHash: primaryLookup,
		Action:          string(policy.Action),
		Listed:          listed,
		DeviceName:      deviceName,
		DevicePlatform:  SanitizeOAuthDevicePlatform(r.DevicePlatform),
		AppVersion:      appVersion,
		LastSeenAt:      lastSeen,
		CreatedAt:       params.NowStr,
	}); err != nil {
		return err
	}
	for _, tokenHash := range refreshHashes {
		if err := q.InsertOAuthDriveRevocationToken(ctx, sqlcgen.InsertOAuthDriveRevocationTokenParams{
			TokenLookupHash: hashDriveRevocationLookup(tokenHash),
			FamilyID:        r.ID,
			CreatedAt:       params.NowStr,
		}); err != nil {
			return err
		}
	}
	return nil
}

func teardownOAuthFamiliesTx(ctx context.Context, q *sqlcgen.Queries, rows []oauthFamilyTeardownRow, driveRefreshHashes map[string][]string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	if len(rows) == 0 {
		return nil, nil
	}
	action := oauthTeardownAuditAction(params.Reason)
	revoked := make([]RevokedOAuthFamily, 0, len(rows))
	var apiRevoked []RevokedOAuthFamily
	for _, r := range rows {
		if err := recordDriveRevocationTx(ctx, q, r, driveRefreshHashes[r.ID], params); err != nil {
			return nil, err
		}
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
	driveHashes, err := collectDriveRefreshHashesByFamily(ctx, q, familyID)
	if err != nil {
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
		DeviceName:     row.DeviceName,
		DevicePlatform: row.DevicePlatform,
		AppVersion:     row.AppVersion,
		LastSeenAt:     row.LastSeenAt,
		CreatedAt:      row.CreatedAt,
	}}, driveHashes, params)
}

func teardownUserAPIOAuthFamilyByIDTx(ctx context.Context, q *sqlcgen.Queries, userID, familyID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	if err := deleteMobilePushDevicesForUserAPIOAuthFamilyTx(ctx, q, params.Clock, userID, familyID, params.PushChanges); err != nil {
		return nil, err
	}
	driveHashes, err := collectDriveRefreshHashesByFamily(ctx, q, familyID)
	if err != nil {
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
		DeviceName:     row.DeviceName,
		DevicePlatform: row.DevicePlatform,
		AppVersion:     row.AppVersion,
		LastSeenAt:     row.LastSeenAt,
		CreatedAt:      row.CreatedAt,
	}}, driveHashes, params)
}

func teardownUserLongLivedOAuthFamilyByIDTx(ctx context.Context, q *sqlcgen.Queries, userID, familyID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	if err := deleteMobilePushDevicesForUserMobileOAuthFamilyTx(ctx, q, params.Clock, userID, familyID, params.PushChanges); err != nil {
		return nil, err
	}
	driveHashes, err := collectDriveRefreshHashesByFamily(ctx, q, familyID)
	if err != nil {
		return nil, err
	}
	row, err := q.DeleteUserLongLivedOAuthFamilyReturning(ctx, sqlcgen.DeleteUserLongLivedOAuthFamilyReturningParams{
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
		DeviceName:     row.DeviceName,
		DevicePlatform: row.DevicePlatform,
		AppVersion:     row.AppVersion,
		LastSeenAt:     row.LastSeenAt,
		CreatedAt:      row.CreatedAt,
	}}, driveHashes, params)
}

func teardownSessionOAuthFamiliesTx(ctx context.Context, q *sqlcgen.Queries, userID, sessionID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	if err := deleteMobilePushDevicesForSessionOAuthFamiliesTx(ctx, q, params.Clock, userID, sessionID, params.PushChanges); err != nil {
		return nil, err
	}
	driveHashes, err := collectDriveRefreshHashesBySession(ctx, q, userID, sessionID)
	if err != nil {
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
			DeviceName:     r.DeviceName,
			DevicePlatform: r.DevicePlatform,
			AppVersion:     r.AppVersion,
			LastSeenAt:     r.LastSeenAt,
			CreatedAt:      r.CreatedAt,
		}
	}), driveHashes, params)
}

func teardownOtherAPIOAuthFamiliesForUserTx(ctx context.Context, q *sqlcgen.Queries, userID, keepSessionID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	if err := deleteOtherMobilePushDevicesForUserTx(ctx, q, params.Clock, userID, keepSessionID, params.PushChanges); err != nil {
		return nil, err
	}
	driveHashes, err := collectDriveRefreshHashesByUser(ctx, q, userID)
	if err != nil {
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
			DeviceName:     r.DeviceName,
			DevicePlatform: r.DevicePlatform,
			AppVersion:     r.AppVersion,
			LastSeenAt:     r.LastSeenAt,
			CreatedAt:      r.CreatedAt,
		}
	}), driveHashes, params)
}

func teardownOtherAPIOAuthFamiliesExceptFamilyTx(ctx context.Context, q *sqlcgen.Queries, userID, keepFamilyID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	if err := deleteOtherMobilePushDevicesExceptFamilyTx(ctx, q, params.Clock, userID, keepFamilyID, params.PushChanges); err != nil {
		return nil, err
	}
	driveHashes, err := collectDriveRefreshHashesByUser(ctx, q, userID)
	if err != nil {
		return nil, err
	}
	rows, err := q.DeleteOtherAPIOAuthFamiliesExceptFamily(ctx, sqlcgen.DeleteOtherAPIOAuthFamiliesExceptFamilyParams{
		UserID:       userID,
		KeepFamilyID: keepFamilyID,
	})
	if err != nil {
		return nil, err
	}
	return teardownOAuthFamiliesTx(ctx, q, mapTeardownRows(rows, func(r sqlcgen.DeleteOtherAPIOAuthFamiliesExceptFamilyRow) oauthFamilyTeardownRow {
		return oauthFamilyTeardownRow{
			ID:             r.ID,
			ClientID:       r.ClientID,
			UserID:         r.UserID,
			Purpose:        r.Purpose,
			DeviceName:     r.DeviceName,
			DevicePlatform: r.DevicePlatform,
			AppVersion:     r.AppVersion,
			LastSeenAt:     r.LastSeenAt,
			CreatedAt:      r.CreatedAt,
		}
	}), driveHashes, params)
}

func teardownAllAPIOAuthFamiliesForUserTx(ctx context.Context, q *sqlcgen.Queries, userID string, params oauthTeardownParams) ([]RevokedOAuthFamily, error) {
	if err := deleteAllAPIMobilePushDevicesForUserTx(ctx, q, params.Clock, userID, params.PushChanges); err != nil {
		return nil, err
	}
	driveHashes, err := collectDriveRefreshHashesByUser(ctx, q, userID)
	if err != nil {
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
			DeviceName:     r.DeviceName,
			DevicePlatform: r.DevicePlatform,
			AppVersion:     r.AppVersion,
			LastSeenAt:     r.LastSeenAt,
			CreatedAt:      r.CreatedAt,
		}
	}), driveHashes, params)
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
		s.disconnectCredential(fam.FamilyID, fam.Reason)
		if hook != nil && fam.Purpose == "api" {
			hook.OnOAuthFamilyRevoked(fam)
		}
	}
}

// RevokeOAuthFamily revokes any non-MCP ("api") OAuth token family belonging to
// userID through unified teardown. HTTP remote sign-out on
// DELETE /api/v1/me/devices/{id} routes through RevokeDevice, which scopes
// oaf_* IDs strictly to long-lived device families (outpost-mobile and
// outpost-drive, matching GET /api/v1/me/devices). Unknown, malformed, MCP, or
// cross-User family IDs return ErrNotFound.
func (s *Service) RevokeOAuthFamily(ctx context.Context, userID, workspaceID, familyID, clientIP string) error {
	return s.revokeOAuthFamily(ctx, nil, false, userID, workspaceID, familyID, clientIP)
}

func (s *Service) revokeOAuthFamily(ctx context.Context, p *authctx.Principal, longLivedOnly bool, userID, workspaceID, familyID, clientIP string) error {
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
		if longLivedOnly {
			revoked, terr = teardownUserLongLivedOAuthFamilyByIDTx(ctx, q, userID, familyID, params)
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

package auth

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// AuditActionDriveDeviceWipeQueued is written when a User upgrades a
	// recently locked Outpost Drive device from lock to remote wipe.
	AuditActionDriveDeviceWipeQueued = "auth.drive_device_wipe_queued"
)

const (
	// DeviceKindBrowser identifies a server-side web browser session (ses_*).
	DeviceKindBrowser = "browser"
	// DeviceKindMobile identifies an outpost-mobile OAuth token family (oaf_*).
	DeviceKindMobile = "mobile"
	// DeviceKindDrive identifies an outpost-drive OAuth token family (oaf_*).
	DeviceKindDrive = "drive"

	// DeviceStatusActive identifies an active signed-in session or OAuth family.
	DeviceStatusActive = "active"
	// DeviceStatusLocked identifies a recently locked Outpost Drive device
	// pending re-sign-in or remote wipe.
	DeviceStatusLocked = "locked"
)

// Device represents an active browser session, mobile/Drive sign-in, or
// recently locked Outpost Drive device returned by GET /api/v1/me/devices.
type Device struct {
	ID                string     `json:"id"`
	Kind              string     `json:"kind"`
	Status            string     `json:"status,omitempty"`
	Name              string     `json:"name"`
	Platform          string     `json:"platform"`
	AppVersion        string     `json:"app_version,omitempty"`
	ClientIP          string     `json:"client_ip"`
	CreatedAt         time.Time  `json:"created_at"`
	LastSeenAt        time.Time  `json:"last_seen_at"`
	IdleExpiresAt     *time.Time `json:"idle_expires_at"`
	AbsoluteExpiresAt *time.Time `json:"absolute_expires_at"`
	IsCurrent         bool       `json:"is_current"`
}

type rawDeviceRow struct {
	ID                string
	Kind              string
	Status            string
	Name              string
	Platform          string
	AppVersion        string
	ClientIP          string
	CreatedAt         string
	LastSeenAt        string
	IdleExpiresAt     sql.NullString
	AbsoluteExpiresAt sql.NullString
}

// ListDevices returns keyset-paginated active browser sessions (ses_*),
// long-lived mobile and Outpost Drive OAuth families (oaf_*), and recently
// locked Outpost Drive devices (up to 90 days) belonging to p.UserID, ordered
// by (created_at DESC, id DESC), with IsCurrent set accurately for both browser
// cookie and OAuth Bearer callers.
func (s *Service) ListDevices(ctx context.Context, p *authctx.Principal, rawCursor string, limit int) (pagination.Page[Device], error) {
	if p == nil || p.UserID == "" {
		return pagination.Page[Device]{}, authctx.ErrUnauthenticated
	}
	normLimit, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return pagination.Page[Device]{}, err
	}
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	revCutoff := db.FormatTime(now.Add(-driveRevocationRetention))

	var rows []rawDeviceRow
	if strings.TrimSpace(rawCursor) == "" {
		firstRows, qerr := s.store.Queries().ListActiveDevicesFirstPage(ctx, sqlcgen.ListActiveDevicesFirstPageParams{
			UserID:           p.UserID,
			Now:              nowStr,
			RevocationCutoff: revCutoff,
			PageLimit:        int64(normLimit + 1),
		})
		if qerr != nil {
			return pagination.Page[Device]{}, qerr
		}
		rows = make([]rawDeviceRow, 0, len(firstRows))
		for _, r := range firstRows {
			rows = append(rows, rawDeviceRow{
				ID:                r.ID,
				Kind:              r.Kind,
				Status:            r.Status,
				Name:              r.Name,
				Platform:          r.Platform,
				AppVersion:        r.AppVersion,
				ClientIP:          r.ClientIp,
				CreatedAt:         r.CreatedAt,
				LastSeenAt:        r.LastSeenAt,
				IdleExpiresAt:     r.IdleExpiresAt,
				AbsoluteExpiresAt: r.AbsoluteExpiresAt,
			})
		}
	} else {
		cur, cerr := pagination.DecodeCursor(rawCursor)
		if cerr != nil {
			return pagination.Page[Device]{}, cerr
		}
		afterRows, qerr := s.store.Queries().ListActiveDevicesAfterCursor(ctx, sqlcgen.ListActiveDevicesAfterCursorParams{
			UserID:           p.UserID,
			Now:              nowStr,
			CursorCreatedAt:  cur.Timestamp,
			CursorID:         cur.ID,
			RevocationCutoff: revCutoff,
			PageLimit:        int64(normLimit + 1),
		})
		if qerr != nil {
			return pagination.Page[Device]{}, qerr
		}
		rows = make([]rawDeviceRow, 0, len(afterRows))
		for _, r := range afterRows {
			rows = append(rows, rawDeviceRow{
				ID:                r.ID,
				Kind:              r.Kind,
				Status:            r.Status,
				Name:              r.Name,
				Platform:          r.Platform,
				AppVersion:        r.AppVersion,
				ClientIP:          r.ClientIp,
				CreatedAt:         r.CreatedAt,
				LastSeenAt:        r.LastSeenAt,
				IdleExpiresAt:     r.IdleExpiresAt,
				AbsoluteExpiresAt: r.AbsoluteExpiresAt,
			})
		}
	}

	items := make([]Device, 0, len(rows))
	rawByID := make(map[string]string, len(rows))
	for _, r := range rows {
		items = append(items, deviceFromRow(r, p))
		rawByID[r.ID] = r.CreatedAt
	}

	return pagination.BuildPage(items, normLimit, func(d Device) pagination.Cursor {
		return pagination.Cursor{
			Timestamp: rawByID[d.ID],
			ID:        d.ID,
		}
	})
}

// RevokeDevice signs out one of the authenticated User's active devices by
// dispatching browser session IDs (ses_*) through RevokeSession and
// long-lived device OAuth family IDs (oaf_* for outpost-mobile / outpost-drive)
// through unified OAuth family teardown (device_revoked -> wipe for Drive).
// Unknown, malformed, desktop OAuth, MCP, locked, or cross-User device IDs
// return ErrNotFound.
func (s *Service) RevokeDevice(ctx context.Context, p *authctx.Principal, deviceID, clientIP string) error {
	if p == nil || p.UserID == "" || p.WorkspaceID == "" {
		return authctx.ErrUnauthenticated
	}
	switch {
	case id.IsValid(id.PrefixSession, deviceID):
		return s.revokeSession(ctx, p, p.UserID, p.WorkspaceID, deviceID, clientIP)
	case isValidOAuthFamilyID(deviceID):
		return s.revokeOAuthFamily(ctx, p, true, p.UserID, p.WorkspaceID, deviceID, clientIP)
	default:
		return ErrNotFound
	}
}

// SignOutOtherDevices revokes all non-current active browser sessions and
// non-MCP API OAuth families belonging to p.UserID with reason
// bulk_devices_revoked (mapping Outpost Drive devices to lock so unsent edits
// stay preserved on disk), leaving the caller's own session or OAuth family
// and MCP connections untouched.
func (s *Service) SignOutOtherDevices(ctx context.Context, p *authctx.Principal, clientIP string) error {
	if p == nil || p.UserID == "" || p.WorkspaceID == "" {
		return authctx.ErrUnauthenticated
	}
	var keepSessionID, keepFamilyID string
	switch p.AuthKind {
	case authctx.AuthKindSession:
		keepSessionID = p.TokenID
		if keepSessionID == "" {
			return authctx.ErrUnauthenticated
		}
	case authctx.AuthKindOAuthBearer:
		keepFamilyID = p.OAuthFamilyID
		if keepFamilyID == "" {
			return authctx.ErrUnauthenticated
		}
	default:
		return authctx.ErrUnauthenticated
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	var revokedSessionIDs []string
	var revokedFamilies []RevokedOAuthFamily
	var pushChanges []wsync.Change
	err := s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		ids, err := q.ListOtherActiveSessionIDsForUser(ctx, sqlcgen.ListOtherActiveSessionIDsForUserParams{
			UserID: p.UserID,
			ID:     keepSessionID,
		})
		if err != nil {
			return err
		}
		revokedSessionIDs = ids
		if len(ids) > 0 {
			if _, err := q.RevokeOtherSessionsForUser(ctx, sqlcgen.RevokeOtherSessionsForUserParams{
				RevokedAt: nullStr(nowStr),
				UserID:    p.UserID,
				ID:        keepSessionID,
			}); err != nil {
				return err
			}
			for _, sid := range ids {
				if err := deletePendingOAuthForSessionTx(ctx, tx, sid); err != nil {
					return err
				}
				if err := q.DeleteSessionMobilePairingCodes(ctx, sid); err != nil {
					return err
				}
				if err := insertAuditLog(ctx, q, nowStr, auditEntry{
					WorkspaceID: p.WorkspaceID,
					ActorType:   "user",
					ActorID:     p.UserID,
					Action:      "auth.session_revoked",
					TargetType:  "session",
					TargetID:    sid,
					ClientIP:    clientIP,
					Metadata:    map[string]any{"reason": string(OAuthTeardownReasonBulkDevicesRevoked)},
				}); err != nil {
					return err
				}
			}
		}
		if keepSessionID != "" {
			if err := deleteOtherPushSubscriptionsTx(ctx, q, s.clock, p.UserID, keepSessionID, &pushChanges); err != nil {
				return err
			}
		} else {
			if err := deletePushSubscriptionsForUserTx(ctx, q, s.clock, p.UserID, &pushChanges); err != nil {
				return err
			}
		}

		params := oauthTeardownParams{
			WorkspaceID: p.WorkspaceID,
			ActorType:   "user",
			ActorID:     p.UserID,
			Reason:      OAuthTeardownReasonBulkDevicesRevoked,
			ClientIP:    clientIP,
			NowStr:      nowStr,
			Clock:       s.clock,
			PushChanges: &pushChanges,
			TxHook:      s.pushRelayTxHook(),
		}
		if p.AuthKind == authctx.AuthKindSession {
			revokedFamilies, err = teardownOtherAPIOAuthFamiliesForUserTx(ctx, q, p.UserID, keepSessionID, params)
		} else {
			revokedFamilies, err = teardownOtherAPIOAuthFamiliesExceptFamilyTx(ctx, q, p.UserID, keepFamilyID, params)
		}
		return err
	})
	if err != nil {
		return err
	}
	for _, sid := range revokedSessionIDs {
		s.disconnectCredential(sid, OAuthTeardownReasonBulkDevicesRevoked)
	}
	s.finishOAuthFamilyTeardown(revokedFamilies)
	s.notifyWorkspaceChanges(pushChanges)
	return nil
}

// WipeLockedDriveDevice upgrades a recently locked Outpost Drive device
// belonging to p.UserID from action="lock" to action="wipe" and clears it from
// GET /api/v1/me/devices so the device performs a full terminal wipe on its
// next refresh attempt within the 90-day retention window. Unknown, malformed,
// active, already-wiped, expired, unlisted, or cross-User IDs return ErrNotFound.
func (s *Service) WipeLockedDriveDevice(ctx context.Context, p *authctx.Principal, deviceID, clientIP string) error {
	if p == nil || p.UserID == "" || p.WorkspaceID == "" {
		return authctx.ErrUnauthenticated
	}
	if !isValidOAuthFamilyID(deviceID) {
		return ErrNotFound
	}
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	cutoff := db.FormatTime(now.Add(-driveRevocationRetention))
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		row, err := q.UpgradeLockedDriveRevocationToWipe(ctx, sqlcgen.UpgradeLockedDriveRevocationToWipeParams{
			Now:      nowStr,
			FamilyID: deviceID,
			UserID:   p.UserID,
			Cutoff:   cutoff,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if err := q.TouchDriveRevocationTokensByFamily(ctx, sqlcgen.TouchDriveRevocationTokensByFamilyParams{
			Now:      nowStr,
			FamilyID: row.FamilyID,
		}); err != nil {
			return err
		}
		meta := map[string]any{
			"family_id": row.FamilyID,
			"client_id": ClientIDDrive,
			"action":    string(DriveRevocationActionWipe),
		}
		if platform := SanitizeOAuthDevicePlatform(row.DevicePlatform); platform != "" {
			meta["device_platform"] = platform
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: p.WorkspaceID,
			ActorType:   "user",
			ActorID:     p.UserID,
			Action:      AuditActionDriveDeviceWipeQueued,
			TargetType:  "oauth_family",
			TargetID:    row.FamilyID,
			ClientIP:    clientIP,
			Metadata:    meta,
		})
	})
}

func deviceFromRow(r rawDeviceRow, p *authctx.Principal) Device {
	createdAt, _ := parseTimestamp(r.CreatedAt)
	lastSeenAt, _ := parseTimestamp(r.LastSeenAt)

	var idleExp *time.Time
	if r.IdleExpiresAt.Valid && r.IdleExpiresAt.String != "" {
		if t, err := parseTimestamp(r.IdleExpiresAt.String); err == nil {
			idleExp = &t
		}
	}
	var absExp *time.Time
	if r.AbsoluteExpiresAt.Valid && r.AbsoluteExpiresAt.String != "" {
		if t, err := parseTimestamp(r.AbsoluteExpiresAt.String); err == nil {
			absExp = &t
		}
	}

	name := r.Name
	platform := r.Platform
	appVersion := r.AppVersion
	if r.Kind == DeviceKindMobile || r.Kind == DeviceKindDrive {
		name = SanitizeOAuthDeviceName(name)
		platform = SanitizeOAuthDevicePlatform(platform)
		appVersion = SanitizeOAuthAppVersion(appVersion)
	}

	status := r.Status
	if status == "" {
		status = DeviceStatusActive
	}

	var isCurrent bool
	if p != nil && status == DeviceStatusActive {
		switch p.AuthKind {
		case authctx.AuthKindSession:
			isCurrent = r.Kind == DeviceKindBrowser && p.TokenID != "" && r.ID == p.TokenID
		case authctx.AuthKindOAuthBearer:
			isCurrent = (r.Kind == DeviceKindMobile || r.Kind == DeviceKindDrive) && p.OAuthFamilyID != "" && r.ID == p.OAuthFamilyID
		}
	}

	return Device{
		ID:                r.ID,
		Kind:              r.Kind,
		Status:            status,
		Name:              name,
		Platform:          platform,
		AppVersion:        appVersion,
		ClientIP:          r.ClientIP,
		CreatedAt:         createdAt,
		LastSeenAt:        lastSeenAt,
		IdleExpiresAt:     idleExp,
		AbsoluteExpiresAt: absExp,
		IsCurrent:         isCurrent,
	}
}

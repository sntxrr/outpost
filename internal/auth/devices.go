package auth

import (
	"context"
	"database/sql"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	// DeviceKindBrowser identifies a server-side web browser session (ses_*).
	DeviceKindBrowser = "browser"
	// DeviceKindMobile identifies an outpost-mobile OAuth token family (oaf_*).
	DeviceKindMobile = "mobile"
)

// Device represents an active browser session or mobile sign-in returned by
// GET /api/v1/me/devices.
type Device struct {
	ID                string     `json:"id"`
	Kind              string     `json:"kind"`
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
	Name              string
	Platform          string
	AppVersion        string
	ClientIP          string
	CreatedAt         string
	LastSeenAt        string
	IdleExpiresAt     sql.NullString
	AbsoluteExpiresAt sql.NullString
}

// ListDevices returns keyset-paginated active browser sessions (ses_*) and
// outpost-mobile OAuth families (oaf_*) belonging to p.UserID, ordered by
// (created_at DESC, id DESC), with IsCurrent set accurately for both browser
// cookie and mobile Bearer callers.
func (s *Service) ListDevices(ctx context.Context, p *authctx.Principal, rawCursor string, limit int) (pagination.Page[Device], error) {
	if p == nil || p.UserID == "" {
		return pagination.Page[Device]{}, authctx.ErrUnauthenticated
	}
	normLimit, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return pagination.Page[Device]{}, err
	}
	nowStr := db.FormatTime(s.clock.Now())

	var rows []rawDeviceRow
	if strings.TrimSpace(rawCursor) == "" {
		firstRows, qerr := s.store.Queries().ListActiveDevicesFirstPage(ctx, sqlcgen.ListActiveDevicesFirstPageParams{
			UserID:    p.UserID,
			Now:       nowStr,
			PageLimit: int64(normLimit + 1),
		})
		if qerr != nil {
			return pagination.Page[Device]{}, qerr
		}
		rows = make([]rawDeviceRow, 0, len(firstRows))
		for _, r := range firstRows {
			rows = append(rows, rawDeviceRow{
				ID:                r.ID,
				Kind:              r.Kind,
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
			UserID:          p.UserID,
			Now:             nowStr,
			CursorCreatedAt: cur.Timestamp,
			CursorID:        cur.ID,
			PageLimit:       int64(normLimit + 1),
		})
		if qerr != nil {
			return pagination.Page[Device]{}, qerr
		}
		rows = make([]rawDeviceRow, 0, len(afterRows))
		for _, r := range afterRows {
			rows = append(rows, rawDeviceRow{
				ID:                r.ID,
				Kind:              r.Kind,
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
// outpost-mobile OAuth family IDs (oaf_*) through unified OAuth family
// teardown. Unknown, malformed, desktop OAuth, MCP, or cross-User device IDs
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
	if r.Kind == DeviceKindMobile {
		name = SanitizeOAuthDeviceName(name)
		platform = SanitizeOAuthDevicePlatform(platform)
		appVersion = SanitizeOAuthAppVersion(appVersion)
	}

	var isCurrent bool
	if p != nil {
		switch p.AuthKind {
		case authctx.AuthKindSession:
			isCurrent = r.Kind == DeviceKindBrowser && p.TokenID != "" && r.ID == p.TokenID
		case authctx.AuthKindOAuthBearer:
			isCurrent = r.Kind == DeviceKindMobile && p.OAuthFamilyID != "" && r.ID == p.OAuthFamilyID
		}
	}

	return Device{
		ID:                r.ID,
		Kind:              r.Kind,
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

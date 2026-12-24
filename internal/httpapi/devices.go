package httpapi

import (
	"context"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// DeviceResponse represents an active browser session (ses_*), mobile or
// Outpost Drive sign-in (oaf_*), or recently locked Outpost Drive device
// returned by GET /api/v1/me/devices.
type DeviceResponse struct {
	ID                string     `json:"id" doc:"Type-prefixed UUIDv7 device identifier (ses_... for browsers, oaf_... for mobile and Outpost Drive devices)."`
	Kind              string     `json:"kind" enum:"browser,mobile,drive" doc:"Device credential kind (browser session, mobile app sign-in, or Outpost Drive sign-in)."`
	Status            string     `json:"status,omitempty" enum:"active,locked" doc:"Device lifecycle status (active for signed-in devices, locked for recently locked Outpost Drive devices pending re-sign-in or remote wipe)."`
	Name              string     `json:"name" doc:"Human-readable device label (User-Agent for browsers, sanitized device_name for mobile and Outpost Drive devices)."`
	Platform          string     `json:"platform" doc:"Device platform identifier (e.g. ios, android, linux, macos, windows; empty for browser sessions)."`
	AppVersion        string     `json:"app_version,omitempty" doc:"Optional mobile or Outpost Drive application version string."`
	ClientIP          string     `json:"client_ip" doc:"Last observed trusted client IP (empty for locked Outpost Drive entries)."`
	CreatedAt         time.Time  `json:"created_at" doc:"Sign-in creation timestamp (or lock timestamp for locked Outpost Drive entries) in UTC RFC 3339."`
	LastSeenAt        time.Time  `json:"last_seen_at" doc:"Last observed activity timestamp (UTC RFC 3339)."`
	IdleExpiresAt     *time.Time `json:"idle_expires_at" doc:"Sliding idle expiration timestamp (UTC RFC 3339), or null for non-expiring mobile/Drive sign-ins and locked entries."`
	AbsoluteExpiresAt *time.Time `json:"absolute_expires_at" doc:"Absolute maximum expiration timestamp (UTC RFC 3339), or null for non-expiring mobile/Drive sign-ins and locked entries."`
	IsCurrent         bool       `json:"is_current" doc:"True when this device matches the caller's active browser session or long-lived OAuth token family."`
}

type listDevicesOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[DeviceResponse]
}

type revokeDeviceInput struct {
	ID string `path:"id" doc:"Type-prefixed device identifier (ses_... for a browser session or oaf_... for a mobile or Outpost Drive device)."`
}

type wipeLockedDriveDeviceInput struct {
	ID string `path:"id" doc:"Type-prefixed OAuth family identifier (oaf_...) of a recently locked Outpost Drive device."`
}

func registerDevicesRoutes(authedAPI huma.API, deps Dependencies) {
	resolveAuth := func(ctx context.Context) (*auth.Service, error) {
		if deps.Auth != nil {
			if svc := deps.Auth(); svc != nil {
				return svc, nil
			}
		}
		p := NewProblem(http.StatusServiceUnavailable, "service_unavailable", "authentication service unavailable")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return nil, p
	}

	huma.Register(authedAPI, huma.Operation{
		OperationID: "listMyDevices",
		Method:      http.MethodGet,
		Path:        "/api/v1/me/devices",
		Summary:     "List active browser, mobile, and Outpost Drive devices (plus recently locked Drive devices) for the authenticated User",
		Description: "Returns opaque keyset-paginated active browser sessions (ses_...), mobile and Outpost Drive sign-ins (oaf_...), and recently locked Outpost Drive devices (up to 90 days) ordered by creation time descending, marking the caller's current device.",
		Tags:        []string{"Security"},
		Security:    authenticatedSecurity,
	}, func(ctx context.Context, input *cursorPageInput) (*listDevicesOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListDevices(ctx, principal, input.Cursor, input.Limit)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		items := make([]DeviceResponse, 0, len(page.Items))
		for _, d := range page.Items {
			items = append(items, toDeviceResponse(d))
		}
		return &listDevicesOutput{
			CacheControl: "no-store",
			Body: pagination.Page[DeviceResponse]{
				Items:      items,
				NextCursor: page.NextCursor,
				HasMore:    page.HasMore,
			},
		}, nil
	})

	huma.Register(authedAPI, huma.Operation{
		OperationID:   "signOutOtherDevices",
		Method:        http.MethodPost,
		Path:          "/api/v1/me/devices/sign-out-others",
		DefaultStatus: http.StatusNoContent,
		Summary:       "Sign out all other devices for the authenticated User (locking Outpost Drive computers)",
		Description:   "Revokes every active browser session and non-MCP API OAuth family except the caller's own credential with reason bulk_devices_revoked. Outpost Drive computers transition to locked (preserving unsent edits until re-sign-in or explicit Remote wipe) while other browsers and mobile devices sign out immediately.",
		Tags:          []string{"Security"},
		Security:      authenticatedSecurity,
	}, func(ctx context.Context, _ *struct{}) (*struct{}, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		ci := ClientInfoFromContext(ctx)
		if err := svc.SignOutOtherDevices(ctx, principal, ci.IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})

	huma.Register(authedAPI, huma.Operation{
		OperationID:   "revokeMyDevice",
		Method:        http.MethodDelete,
		Path:          "/api/v1/me/devices/{id}",
		DefaultStatus: http.StatusNoContent,
		Summary:       "Sign out one of the authenticated User's active devices",
		Description:   "Revokes the specified browser session (ses_...) or mobile/Outpost Drive OAuth token family (oaf_...) through unified teardown (triggering terminal remote wipe for Outpost Drive), writes a security audit entry, and disconnects its live SSE streams. Unknown, MCP, locked, or cross-User device IDs return 404.",
		Tags:          []string{"Security"},
		Security:      authenticatedSecurity,
	}, func(ctx context.Context, input *revokeDeviceInput) (*struct{}, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		ci := ClientInfoFromContext(ctx)
		if err := svc.RevokeDevice(ctx, principal, input.ID, ci.IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})

	huma.Register(authedAPI, huma.Operation{
		OperationID:   "wipeLockedDriveDevice",
		Method:        http.MethodPost,
		Path:          "/api/v1/me/devices/{id}/wipe",
		DefaultStatus: http.StatusNoContent,
		Summary:       "Upgrade a recently locked Outpost Drive device to remote wipe",
		Description:   "Upgrades a recently locked Outpost Drive device (status: locked, within the 90-day revocation window) from lock to wipe and clears it from Signed-in devices so it executes a full terminal wipe on reconnect. Unknown, active, already-wiped, expired, or cross-User device IDs return 404.",
		Tags:          []string{"Security"},
		Security:      authenticatedSecurity,
	}, func(ctx context.Context, input *wipeLockedDriveDeviceInput) (*struct{}, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		ci := ClientInfoFromContext(ctx)
		if err := svc.WipeLockedDriveDevice(ctx, principal, input.ID, ci.IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})
}

func toDeviceResponse(d auth.Device) DeviceResponse {
	return DeviceResponse{
		ID:                d.ID,
		Kind:              d.Kind,
		Status:            d.Status,
		Name:              d.Name,
		Platform:          d.Platform,
		AppVersion:        d.AppVersion,
		ClientIP:          d.ClientIP,
		CreatedAt:         d.CreatedAt,
		LastSeenAt:        d.LastSeenAt,
		IdleExpiresAt:     d.IdleExpiresAt,
		AbsoluteExpiresAt: d.AbsoluteExpiresAt,
		IsCurrent:         d.IsCurrent,
	}
}

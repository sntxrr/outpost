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

// DeviceResponse represents an active signed-in browser session (ses_*) or
// mobile app sign-in (oaf_*) returned by GET /api/v1/me/devices.
type DeviceResponse struct {
	ID                string     `json:"id" doc:"Type-prefixed UUIDv7 device identifier (ses_... for browsers, oaf_... for mobile devices)."`
	Kind              string     `json:"kind" enum:"browser,mobile" doc:"Device credential kind (browser session or mobile app sign-in)."`
	Name              string     `json:"name" doc:"Human-readable device label (User-Agent for browsers, sanitized device_name for mobile devices)."`
	Platform          string     `json:"platform" doc:"Device platform identifier (e.g. ios, android; empty for browser sessions)."`
	AppVersion        string     `json:"app_version,omitempty" doc:"Optional mobile application version string."`
	ClientIP          string     `json:"client_ip" doc:"Last observed trusted client IP."`
	CreatedAt         time.Time  `json:"created_at" doc:"Sign-in creation timestamp (UTC RFC 3339)."`
	LastSeenAt        time.Time  `json:"last_seen_at" doc:"Last observed activity timestamp (UTC RFC 3339)."`
	IdleExpiresAt     *time.Time `json:"idle_expires_at" doc:"Sliding idle expiration timestamp (UTC RFC 3339), or null for non-expiring mobile sign-ins."`
	AbsoluteExpiresAt *time.Time `json:"absolute_expires_at" doc:"Absolute maximum expiration timestamp (UTC RFC 3339), or null for non-expiring mobile sign-ins."`
	IsCurrent         bool       `json:"is_current" doc:"True when this device matches the caller's active browser session or mobile OAuth token family."`
}

type listDevicesOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[DeviceResponse]
}

type revokeDeviceInput struct {
	ID string `path:"id" doc:"Type-prefixed device identifier (ses_... for a browser session or oaf_... for a mobile device)."`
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
		Summary:     "List active browser and mobile devices for the authenticated User",
		Description: "Returns opaque keyset-paginated active browser sessions (ses_...) and mobile app sign-ins (oaf_...) ordered by creation time descending, marking the caller's current device.",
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
		OperationID:   "revokeMyDevice",
		Method:        http.MethodDelete,
		Path:          "/api/v1/me/devices/{id}",
		DefaultStatus: http.StatusNoContent,
		Summary:       "Sign out one of the authenticated User's active devices",
		Description:   "Revokes the specified browser session (ses_...) or mobile OAuth token family (oaf_...) through unified teardown, writes a security audit entry, and disconnects its live SSE streams. Unknown, MCP, or cross-User device IDs return 404.",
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
}

func toDeviceResponse(d auth.Device) DeviceResponse {
	return DeviceResponse{
		ID:                d.ID,
		Kind:              d.Kind,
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

package httpapi

import (
	"cmp"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

const (
	adminMobilePushPath       = "/api/v1/admin/mobile-push"
	adminMobilePushEnrollPath = "/api/v1/admin/mobile-push/enroll"
	mobilePushDevicesPath     = "/api/v1/push/mobile/devices"
	pushDevicesPath           = "/api/v1/push/devices"
)

type adminMobilePushOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         mobilepush.AdminStatus
}

type enrollAdminMobilePushInput struct {
	Body struct {
		ContactEmail *string `json:"contact_email,omitempty" maxLength:"254" doc:"Optional contact email shared with the Push Relay operator for outage or policy notices (no verification loop). Omit or leave blank to share no email."`
	}
}

type registerMobilePushDeviceInput struct {
	Timezone string `header:"X-Outpost-Timezone" hidden:"true"`
	Body     struct {
		Platform               string `json:"platform" enum:"ios,android" doc:"Mobile platform (ios or android)."`
		DeviceToken            string `json:"device_token" minLength:"1" maxLength:"512" doc:"Raw APNs hex device token (iOS) or FCM registration token (Android)."`
		AppID                  string `json:"app_id" minLength:"1" maxLength:"255" doc:"iOS bundle identifier or Android application ID."`
		APNsEnvironment        string `json:"apns_environment,omitempty" enum:"production,development" doc:"APNs environment for iOS devices (production or development); omit for Android."`
		DeviceLabel            string `json:"device_label,omitempty" maxLength:"128" doc:"Optional human-readable device label shown in User Settings."`
		DevicePublicKeyAlg     string `json:"device_public_key_alg" enum:"ES256" doc:"Device signing key algorithm (ES256)."`
		DevicePublicKey        string `json:"device_public_key" minLength:"1" maxLength:"512" doc:"Base64url-encoded ECDSA P-256 public key (65-byte uncompressed SEC1 or PKIX DER)."`
		KeyCounter             uint64 `json:"key_counter" minimum:"1" doc:"Strictly increasing monotonic counter persisted alongside the device keypair."`
		DeviceSignature        string `json:"device_signature" minLength:"1" maxLength:"512" doc:"Base64url-encoded ECDSA P-256 signature over the canonical registration payload."`
		OSNotificationsEnabled *bool  `json:"os_notifications_enabled,omitempty" doc:"Whether OS-level notifications are enabled for Outpost on this device (defaults to true)."`
		Timezone               string `json:"timezone,omitempty" maxLength:"128" doc:"Optional IANA timezone name for Calendar and Task reminder scheduling."`
	}
}

type registerMobilePushDeviceOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         mobilepush.RegisterDeviceResult
}

type verifyMobilePushDeviceInput struct {
	ID   string `path:"id" doc:"Type-prefixed mobile push device identifier (mpd_...)."`
	Body struct {
		ChallengeNonce     string `json:"challenge_nonce" minLength:"16" maxLength:"128" doc:"Opaque challenge nonce delivered via the silent Push Relay ownership challenge."`
		DevicePublicKeyAlg string `json:"device_public_key_alg" enum:"ES256" doc:"Device signing key algorithm (ES256)."`
		DevicePublicKey    string `json:"device_public_key" minLength:"1" maxLength:"512" doc:"Base64url-encoded ECDSA P-256 public key matching the registered device."`
		DeviceSignature    string `json:"device_signature" minLength:"1" maxLength:"512" doc:"Base64url-encoded ECDSA P-256 signature over the canonical Instance-bound challenge payload."`
	}
}

type mobilePushDeviceOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         mobilepush.Device
}

type patchMobilePushDeviceInput struct {
	ID   string `path:"id" doc:"Type-prefixed mobile push device identifier (mpd_...)."`
	Body struct {
		Enabled                *bool   `json:"enabled,omitempty" doc:"Per-device mobile push delivery toggle."`
		OSNotificationsEnabled *bool   `json:"os_notifications_enabled,omitempty" doc:"Whether OS-level notifications are enabled on this device."`
		DeviceLabel            *string `json:"device_label,omitempty" maxLength:"128" doc:"Human-readable device label shown in User Settings."`
		Timezone               *string `json:"timezone,omitempty" maxLength:"128" doc:"IANA timezone name for Calendar and Task reminder scheduling."`
	}
}

type deleteMobilePushDeviceInput struct {
	ID string `path:"id" doc:"Type-prefixed mobile push device identifier (mpd_...)."`
}

// PushDevice is one unified notification device entry returned by
// GET /api/v1/push/devices, covering browser Web Push subscriptions and
// registered iOS/Android mobile push devices.
type PushDevice struct {
	ID                     string     `json:"id"`
	Kind                   string     `json:"kind" enum:"browser,ios,android" doc:"Device transport kind: browser, ios, or android."`
	DeviceLabel            string     `json:"device_label"`
	EndpointHost           string     `json:"endpoint_host,omitempty" doc:"Browser push service host for browser entries."`
	EndpointHash           string     `json:"endpoint_hash,omitempty" doc:"SHA-256 hex digest of the browser push endpoint URL for matching the current browser across session re-sign-in."`
	Current                bool       `json:"current" doc:"True when this entry belongs to the caller's current browser session or mobile OAuth family."`
	Enabled                bool       `json:"enabled" doc:"Whether notifications are enabled for this device (always true for browser sign-ups)."`
	RegistrationState      string     `json:"registration_state,omitempty" enum:"pending,active,needs_reregister" doc:"Mobile push relay ownership registration state (omitted for browsers)."`
	OSNotificationsEnabled *bool      `json:"os_notifications_enabled,omitempty" doc:"Whether OS-level notifications are turned on for this mobile device (omitted for browsers)."`
	Timezone               string     `json:"timezone,omitempty" doc:"Last reported IANA timezone for this mobile device."`
	CreatedAt              time.Time  `json:"created_at"`
	LastSeenAt             *time.Time `json:"last_seen_at,omitempty"`
	LastPushAt             *time.Time `json:"last_push_at,omitempty"`
}

// PushDevicesResponse is returned by GET /api/v1/push/devices.
type PushDevicesResponse struct {
	Items             []PushDevice `json:"items" nullable:"false"`
	WebPushEnabled    bool         `json:"web_push_enabled"`
	MobilePushEnabled bool         `json:"mobile_push_enabled"`
	MobilePushRevoked bool         `json:"mobile_push_revoked"`
}

type listPushDevicesOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         PushDevicesResponse
}

func mobilePushService(ctx context.Context, deps Dependencies) (*mobilepush.Service, *authctx.Principal, error) {
	p, err := requirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	if deps.MobilePush == nil || deps.MobilePush() == nil {
		return nil, nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "mobile push service unavailable")
	}
	return deps.MobilePush(), p, nil
}

func registerMobilePushDevices(api huma.API, deps Dependencies) {
	registerOp := accountOperation(
		"registerMobilePushDevice",
		http.MethodPost,
		mobilePushDevicesPath,
		"Register or refresh a mobile device for zero-content push notifications",
		pushTag,
	)
	registerOp.DefaultStatus = http.StatusCreated
	registerOp.Security = bearerSecurity
	registerOp.Description = "Requires an outpost-mobile OAuth Bearer token. Encrypts the push token under the User's DEK, replaces any stale row with the same token hash on this Instance, and proxies a signed POST /v1/devices/register request to the Push Relay."
	registerOp.Errors = []int{http.StatusForbidden, http.StatusConflict, http.StatusGone, http.StatusUnprocessableEntity, http.StatusTooManyRequests, http.StatusBadGateway, http.StatusServiceUnavailable}
	huma.Register(api, registerOp, func(ctx context.Context, in *registerMobilePushDeviceInput) (*registerMobilePushDeviceOutput, error) {
		svc, p, err := mobilePushService(ctx, deps)
		if err != nil {
			return nil, err
		}
		tz := in.Body.Timezone
		if tz == "" {
			tz = in.Timezone
		}
		res, err := svc.RegisterDevice(ctx, p, mobilepush.RegisterDeviceInput{
			Platform:               in.Body.Platform,
			DeviceToken:            in.Body.DeviceToken,
			AppID:                  in.Body.AppID,
			APNsEnvironment:        in.Body.APNsEnvironment,
			DeviceLabel:            in.Body.DeviceLabel,
			DevicePublicKeyAlg:     in.Body.DevicePublicKeyAlg,
			DevicePublicKey:        in.Body.DevicePublicKey,
			KeyCounter:             in.Body.KeyCounter,
			DeviceSignature:        in.Body.DeviceSignature,
			OSNotificationsEnabled: in.Body.OSNotificationsEnabled,
			Timezone:               tz,
		})
		if err != nil {
			return nil, mapMobilePushError(ctx, deps.Logger, err)
		}
		return &registerMobilePushDeviceOutput{
			CacheControl: "private, no-store",
			Body:         res,
		}, nil
	})

	verifyOp := accountOperation(
		"verifyMobilePushDevice",
		http.MethodPost,
		mobilePushDevicesPath+"/{id}/verify",
		"Verify a mobile device's Push Relay ownership challenge",
		pushTag,
	)
	verifyOp.Security = bearerSecurity
	verifyOp.Description = "Requires the owning mobile OAuth Bearer token. Forwards the device-signed Instance-bound ownership challenge to the Push Relay and transitions registration_state to active."
	verifyOp.Errors = []int{http.StatusForbidden, http.StatusNotFound, http.StatusConflict, http.StatusUnprocessableEntity, http.StatusBadGateway, http.StatusServiceUnavailable}
	huma.Register(api, verifyOp, func(ctx context.Context, in *verifyMobilePushDeviceInput) (*mobilePushDeviceOutput, error) {
		svc, p, err := mobilePushService(ctx, deps)
		if err != nil {
			return nil, err
		}
		dev, err := svc.VerifyDevice(ctx, p, in.ID, mobilepush.VerifyDeviceInput{
			ChallengeNonce:     in.Body.ChallengeNonce,
			DevicePublicKeyAlg: in.Body.DevicePublicKeyAlg,
			DevicePublicKey:    in.Body.DevicePublicKey,
			DeviceSignature:    in.Body.DeviceSignature,
		})
		if err != nil {
			return nil, mapMobilePushError(ctx, deps.Logger, err)
		}
		return &mobilePushDeviceOutput{
			CacheControl: "private, no-store",
			Body:         dev,
		}, nil
	})

	patchOp := accountOperation(
		"updateMobilePushDevice",
		http.MethodPatch,
		mobilePushDevicesPath+"/{id}",
		"Update a registered mobile push device's settings",
		pushTag,
	)
	patchOp.Description = "Updates enabled, os_notifications_enabled, device_label, and timezone for a mobile push device in the authenticated Workspace and touches last_seen_at."
	patchOp.Errors = []int{http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(api, patchOp, func(ctx context.Context, in *patchMobilePushDeviceInput) (*mobilePushDeviceOutput, error) {
		svc, p, err := mobilePushService(ctx, deps)
		if err != nil {
			return nil, err
		}
		dev, err := svc.PatchDevice(ctx, p, in.ID, mobilepush.PatchDeviceInput{
			Enabled:                in.Body.Enabled,
			OSNotificationsEnabled: in.Body.OSNotificationsEnabled,
			DeviceLabel:            in.Body.DeviceLabel,
			Timezone:               in.Body.Timezone,
		})
		if err != nil {
			return nil, mapMobilePushError(ctx, deps.Logger, err)
		}
		return &mobilePushDeviceOutput{
			CacheControl: "private, no-store",
			Body:         dev,
		}, nil
	})

	deleteOp := accountOperation(
		"deleteMobilePushDevice",
		http.MethodDelete,
		mobilePushDevicesPath+"/{id}",
		"Remove a mobile push device registration",
		pushTag,
	)
	deleteOp.DefaultStatus = http.StatusNoContent
	deleteOp.Description = "Removes a mobile push device from the authenticated Workspace and queues a signed Push Relay unregister via the SQLite delete-trigger outbox."
	deleteOp.Errors = []int{http.StatusNotFound, http.StatusServiceUnavailable}
	huma.Register(api, deleteOp, func(ctx context.Context, in *deleteMobilePushDeviceInput) (*struct{}, error) {
		svc, p, err := mobilePushService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteDevice(ctx, p, in.ID); err != nil {
			return nil, mapMobilePushError(ctx, deps.Logger, err)
		}
		return nil, nil
	})

	listOp := accountOperation(
		"listPushDevices",
		http.MethodGet,
		pushDevicesPath,
		"List all browsers and mobile devices signed up for push notifications",
		pushTag,
	)
	listOp.Description = "Unified notification device list returning browser Web Push sign-ups (kind: browser) and registered mobile devices (kind: ios or android) for the authenticated Workspace alongside summary push-status booleans."
	listOp.Errors = []int{http.StatusServiceUnavailable}
	huma.Register(api, listOp, func(ctx context.Context, _ *struct{}) (*listPushDevicesOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}

		var webPushSvc *webpush.Service
		if deps.WebPush != nil {
			webPushSvc = deps.WebPush()
		}
		var mobilePushSvc *mobilepush.Service
		if deps.MobilePush != nil {
			mobilePushSvc = deps.MobilePush()
		}
		if webPushSvc == nil && mobilePushSvc == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "push service unavailable")
		}

		items := make([]PushDevice, 0)
		var (
			webPushEnabled    bool
			mobilePushEnabled bool
			mobilePushRevoked bool
		)

		if webPushSvc != nil {
			webPushEnabled = webPushSvc.Enabled()
			sessionID := ""
			if p.AuthKind == authctx.AuthKindSession {
				sessionID = p.TokenID
			}
			subs, serr := webPushSvc.ListSubscriptions(ctx, p.WorkspaceID, sessionID)
			if serr != nil {
				return nil, mapWebPushError(ctx, deps, serr)
			}
			for _, sub := range subs {
				items = append(items, PushDevice{
					ID:           sub.ID,
					Kind:         "browser",
					DeviceLabel:  sub.DeviceLabel,
					EndpointHost: sub.EndpointHost,
					EndpointHash: sub.EndpointHash,
					Current:      sub.Current,
					Enabled:      true,
					CreatedAt:    sub.CreatedAt,
					LastSeenAt:   sub.LastUsedAt,
					LastPushAt:   sub.LastUsedAt,
				})
			}
		}

		if mobilePushSvc != nil {
			st, stErr := mobilePushSvc.Status(ctx)
			if stErr != nil {
				return nil, mapMobilePushError(ctx, deps.Logger, stErr)
			}
			mobilePushEnabled = st.Status == mobilepush.StatusEnabled
			mobilePushRevoked = st.Status == mobilepush.StatusRevoked

			familyID := ""
			if p.AuthKind == authctx.AuthKindOAuthBearer {
				familyID = p.OAuthFamilyID
			}
			devs, derr := mobilePushSvc.ListDevices(ctx, p.WorkspaceID, familyID)
			if derr != nil {
				return nil, mapMobilePushError(ctx, deps.Logger, derr)
			}
			for _, dev := range devs {
				osEnabled := dev.OSNotificationsEnabled
				items = append(items, PushDevice{
					ID:                     dev.ID,
					Kind:                   dev.Platform,
					DeviceLabel:            dev.DeviceLabel,
					Current:                dev.Current,
					Enabled:                dev.Enabled,
					RegistrationState:      dev.RegistrationState,
					OSNotificationsEnabled: &osEnabled,
					Timezone:               dev.Timezone,
					CreatedAt:              dev.CreatedAt,
					LastSeenAt:             dev.LastSeenAt,
					LastPushAt:             dev.LastPushAt,
				})
			}
		}

		sortUnifiedPushDevices(items)

		return &listPushDevicesOutput{
			CacheControl: "private, no-store",
			Body: PushDevicesResponse{
				Items:             items,
				WebPushEnabled:    webPushEnabled,
				MobilePushEnabled: mobilePushEnabled,
				MobilePushRevoked: mobilePushRevoked,
			},
		}, nil
	})
}

func sortUnifiedPushDevices(items []PushDevice) {
	activityTime := func(d PushDevice) time.Time {
		if d.LastPushAt != nil {
			return d.LastPushAt.UTC()
		}
		if d.LastSeenAt != nil {
			return d.LastSeenAt.UTC()
		}
		return d.CreatedAt.UTC()
	}
	slices.SortFunc(items, func(a, b PushDevice) int {
		if a.Current != b.Current {
			if a.Current {
				return -1
			}
			return 1
		}
		at := activityTime(a)
		bt := activityTime(b)
		if !at.Equal(bt) {
			if at.After(bt) {
				return -1
			}
			return 1
		}
		if !a.CreatedAt.Equal(b.CreatedAt) {
			if a.CreatedAt.After(b.CreatedAt) {
				return -1
			}
			return 1
		}
		return cmp.Compare(a.ID, b.ID)
	})
}

func registerAdminMobilePush(adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
	getOp := accountOperation(
		"getAdminMobilePush",
		http.MethodGet,
		adminMobilePushPath,
		"Get mobile push enrollment status, config locks, revocation state, and operator notices",
		adminTag,
	)
	getOp.Errors = []int{http.StatusServiceUnavailable}
	huma.Register(adminAPI, getOp, func(ctx context.Context, _ *struct{}) (*adminMobilePushOutput, error) {
		svc, _, err := mobilePushService(ctx, deps)
		if err != nil {
			return nil, err
		}
		st, err := svc.Status(ctx)
		if err != nil {
			return nil, mapMobilePushError(ctx, deps.Logger, err)
		}
		return &adminMobilePushOutput{
			CacheControl: "no-store",
			Body:         st,
		}, nil
	})

	enrollOp := accountOperation(
		"enrollAdminMobilePush",
		http.MethodPost,
		adminMobilePushEnrollPath,
		"Enroll Instance with the Push Relay and enable mobile push",
		adminTag,
	)
	enrollOp.Description = "Requires recent Step-up Re-authentication. Signs an enrollment request with the Instance's encrypted Ed25519 key, stores the opaque relay Instance ID, enables mobile_push.enabled, and records admin.mobile_push_enabled in the audit log."
	enrollOp.Errors = []int{http.StatusConflict, http.StatusUnprocessableEntity, http.StatusBadGateway, http.StatusServiceUnavailable}
	huma.Register(adminStepUpAPI, enrollOp, func(ctx context.Context, in *enrollAdminMobilePushInput) (*adminMobilePushOutput, error) {
		svc, p, err := mobilePushService(ctx, deps)
		if err != nil {
			return nil, err
		}
		st, err := svc.Enroll(ctx, p, in.Body.ContactEmail, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapMobilePushError(ctx, deps.Logger, err)
		}
		return &adminMobilePushOutput{
			CacheControl: "no-store",
			Body:         st,
		}, nil
	})
}

func mapMobilePushError(ctx context.Context, logger *slog.Logger, err error) error {
	reqID := logging.RequestIDFromContext(ctx)
	var p *Problem
	switch {
	case errors.Is(err, config.ErrSettingLocked):
		p = NewProblem(http.StatusConflict, "managed_by_config", err.Error())
	case errors.Is(err, mobilepush.ErrDisabled):
		p = NewProblem(http.StatusForbidden, "mobile_push_disabled", "Mobile push notifications are turned off or unavailable on this Instance.")
	case errors.Is(err, mobilepush.ErrMobileOAuthRequired):
		p = NewProblem(http.StatusForbidden, "mobile_oauth_required", "This operation requires an Outpost mobile OAuth Bearer token.")
	case errors.Is(err, mobilepush.ErrChallengeInvalid):
		p = NewProblem(http.StatusForbidden, "challenge_invalid", "The device ownership challenge is invalid or expired.")
	case errors.Is(err, mobilepush.ErrNotFound):
		p = NewProblem(http.StatusNotFound, "not_found", "mobile push device not found")
	case errors.Is(err, mobilepush.ErrInstanceRevoked):
		p = NewProblem(http.StatusConflict, "instance_revoked", err.Error())
	case errors.Is(err, mobilepush.ErrStaleKeyCounter):
		p = NewProblem(http.StatusConflict, "stale_key_counter", "Device key_counter must strictly increase.")
	case errors.Is(err, mobilepush.ErrReregisterRequired):
		p = NewProblem(http.StatusConflict, "needs_reregister", "Instance re-enrolled with the Push Relay; re-register this device.")
	case errors.Is(err, mobilepush.ErrDeviceUnregistered):
		p = NewProblem(http.StatusGone, "device_unregistered", "The push service rejected this device token as unregistered.")
	case errors.Is(err, mobilepush.ErrEnrollmentRequired):
		p = NewProblem(http.StatusUnprocessableEntity, "enrollment_required", err.Error())
	case errors.Is(err, mobilepush.ErrValidation):
		p = NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, mobilepush.ErrRelayRateLimited):
		p = NewProblem(http.StatusTooManyRequests, "rate_limited", "Push Relay rate limit exceeded; retry later.")
	case errors.Is(err, mobilepush.ErrRelayUnavailable):
		p = NewProblem(http.StatusBadGateway, "relay_unavailable", "Could not reach the Push Relay. Check your network connection or relay configuration and try again.")
	default:
		return mapAuthError(ctx, logger, err)
	}
	p.RequestID = reqID
	return p
}

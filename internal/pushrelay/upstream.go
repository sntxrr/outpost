package pushrelay

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"net/url"
	"os"

	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

// UpstreamError represents a non-2xx upstream push service response without
// exposing any raw device token or user content.
type UpstreamError struct {
	Service    string // "apns" | "fcm" | "oauth"
	StatusCode int
	Reason     string
}

func (e *UpstreamError) Error() string {
	if e.Reason != "" {
		return fmt.Sprintf("pushrelay: %s upstream error (status %d: %s)", e.Service, e.StatusCode, e.Reason)
	}
	return fmt.Sprintf("pushrelay: %s upstream error (status %d)", e.Service, e.StatusCode)
}

// LoadRootCAsFromFile parses a PEM-encoded CA certificate bundle into an
// x509.CertPool for TLS verification of custom or local test upstream endpoints.
func LoadRootCAsFromFile(path string) (*x509.CertPool, error) {
	pemBytes, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read CA file: %w", err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(pemBytes) {
		return nil, errors.New("no valid PEM certificates found in CA file")
	}
	return pool, nil
}

func resolveTTLSeconds(msg UpstreamMessage) int {
	if msg.TTLSeconds != nil && *msg.TTLSeconds > 0 {
		return *msg.TTLSeconds
	}
	switch msg.EventType {
	case wire.EventTypeCalendarReminder, wire.EventTypeTaskReminder:
		return wire.DefaultReminderTTLSeconds
	default:
		return wire.DefaultMailTTLSeconds
	}
}

// sanitizeTransportError strips request URLs (which carry raw APNs device tokens
// in the path) before surfacing an HTTP client error.
func sanitizeTransportError(service string, err error) error {
	var urlErr *url.Error
	if errors.As(err, &urlErr) && urlErr.Err != nil {
		return fmt.Errorf("pushrelay: %s request failed: %w", service, urlErr.Err)
	}
	return fmt.Errorf("pushrelay: %s request failed", service)
}

var (
	// ErrDeviceUnregistered is returned by an UpstreamSender when APNs (410
	// Unregistered / 400 BadDeviceToken) or FCM (404 UNREGISTERED) permanently
	// rejects a device token. The relay immediately deletes the binding and
	// returns 410 device_unregistered to the Instance.
	ErrDeviceUnregistered = errors.New("pushrelay: upstream device unregistered")

	// ErrAppIDNotAllowed is returned when app_id is not in the configured
	// allowlist of iOS bundle IDs or Android package IDs.
	ErrAppIDNotAllowed = errors.New("pushrelay: app_id not allowed")

	// ErrUpstreamNotConfigured is returned when no UpstreamSender is configured
	// for the target platform.
	ErrUpstreamNotConfigured = errors.New("pushrelay: upstream sender not configured for platform")
)

// UpstreamMessage is the zero-content push payload dispatched to APNs or FCM.
// It never carries notification text, sender/subject/body, or user identity.
type UpstreamMessage struct {
	Op              string // "notify" | "sweep" | "dismiss" | "challenge"
	Platform        string // "ios" | "android"
	DeviceToken     string // raw token in memory only; never persisted or logged
	AppID           string
	APNsEnvironment string // "production" | "development" (iOS only)

	// notify / dismiss fields
	EventType  string
	Reference  string
	CollapseID string
	Badge      *int
	TTLSeconds *int

	// challenge fields (op == "challenge" only)
	ChallengeNonce string
	InstanceIDHash string
}

// UpstreamSender delivers zero-content push messages to an upstream push
// service (APNs HTTP/2, FCM HTTP v1, or an in-process test double).
type UpstreamSender interface {
	Send(ctx context.Context, msg UpstreamMessage) error
}

type platformRouter struct {
	ios     UpstreamSender
	android UpstreamSender
}

// NewPlatformRouter returns an UpstreamSender that routes iOS messages to ios
// and Android messages to android.
func NewPlatformRouter(ios, android UpstreamSender) UpstreamSender {
	return &platformRouter{ios: ios, android: android}
}

func (r *platformRouter) Send(ctx context.Context, msg UpstreamMessage) error {
	switch msg.Platform {
	case wire.PlatformIOS:
		if r.ios == nil {
			return fmt.Errorf("%w: %s", ErrUpstreamNotConfigured, wire.PlatformIOS)
		}
		return r.ios.Send(ctx, msg)
	case wire.PlatformAndroid:
		if r.android == nil {
			return fmt.Errorf("%w: %s", ErrUpstreamNotConfigured, wire.PlatformAndroid)
		}
		return r.android.Send(ctx, msg)
	default:
		return fmt.Errorf("%w: %s", ErrUpstreamNotConfigured, msg.Platform)
	}
}

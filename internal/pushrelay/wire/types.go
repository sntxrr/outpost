package wire

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"strings"
)

const (
	// Request signing headers sent by enrolled Outpost Instances.
	HeaderTimestamp = "X-Outpost-Relay-Timestamp"
	HeaderNonce     = "X-Outpost-Relay-Nonce"
	HeaderSignature = "X-Outpost-Relay-Signature"
	HeaderInstance  = "X-Outpost-Relay-Instance"

	// Supported mobile platforms.
	PlatformIOS     = "ios"
	PlatformAndroid = "android"

	// Supported APNs environments for iOS devices.
	APNsEnvProduction  = "production"
	APNsEnvDevelopment = "development"

	// Supported device public-key signature algorithm.
	DeviceKeyAlgES256 = "ES256"

	// Push operations.
	OpNotify    = "notify"
	OpSweep     = "sweep"
	OpDismiss   = "dismiss"
	OpChallenge = "challenge" // internal upstream-only op; rejected on /v1/push/send

	// Supported zero-content event types for op="notify".
	EventTypeMail             = "mail"
	EventTypeMailFollowUp     = "mail_followup"
	EventTypeCalendarReminder = "calendar_reminder"
	EventTypeTaskReminder     = "task_reminder"

	// Device registration states returned by /v1/devices/register and /v1/devices/verify.
	DeviceStatusActive           = "active"
	DeviceStatusPendingChallenge = "pending_challenge"

	// Machine-readable error codes returned by the Push Relay.
	ErrCodeBadRequest          = "bad_request"
	ErrCodeUnauthorized        = "unauthorized"
	ErrCodeInstanceRevoked     = "instance_revoked"
	ErrCodeInstanceNotFound    = "instance_not_found"
	ErrCodeDeviceRebound       = "device_rebound"
	ErrCodeDeviceUnregistered  = "device_unregistered"
	ErrCodeDeviceNotRegistered = "device_not_registered"
	ErrCodeStaleKeyCounter     = "stale_key_counter"
	ErrCodeChallengeInvalid    = "challenge_invalid"
	ErrCodeRateLimited         = "rate_limited"
	ErrCodeUpstreamError       = "upstream_error"
	ErrCodeInternalError       = "internal_error"

	// Bounds enforced on all /v1/ requests and responses.
	MaxRequestBodyBytes = 16 * 1024
	MaxNotices          = 5
	MaxNoticeTextLen    = 500
	MaxContactEmailLen  = 254
	MaxVersionLen       = 64
	MaxDeviceTokenLen   = 512
	MaxAppIDLen         = 255
	// MaxTTLSeconds is the relay's upper safety ceiling for caller-supplied
	// ttl_seconds. Outpost Instances set event-specific defaults (24h for mail
	// and follow-up reminders; 1h for calendar and task reminders).
	MaxTTLSeconds             = 7 * 24 * 3600 // 7 days
	DefaultMailTTLSeconds     = 24 * 3600     // 24 hours
	DefaultReminderTTLSeconds = 3600          // 1 hour
)

// ErrorResponse is the canonical JSON error body returned by the Push Relay.
type ErrorResponse struct {
	Error   string `json:"error"`
	Message string `json:"message,omitempty"`
}

// EnrollRequest is the strict payload for POST /v1/instances/enroll.
type EnrollRequest struct {
	PublicKeyEd25519  string `json:"public_key_ed25519"`
	OutpostVersion    string `json:"outpost_version"`
	AdminContactEmail string `json:"admin_contact_email,omitempty"`
}

// Validate checks EnrollRequest fields strictly.
func (r *EnrollRequest) Validate() error {
	if _, err := DecodeEd25519PublicKey(r.PublicKeyEd25519); err != nil {
		return fmt.Errorf("public_key_ed25519: %w", err)
	}
	if err := validateVersion(r.OutpostVersion); err != nil {
		return fmt.Errorf("outpost_version: %w", err)
	}
	if r.AdminContactEmail != "" {
		if err := validateContactEmail(r.AdminContactEmail); err != nil {
			return fmt.Errorf("admin_contact_email: %w", err)
		}
	}
	return nil
}

// EnrollResponse is returned by POST /v1/instances/enroll.
type EnrollResponse struct {
	RelayInstanceID string `json:"relay_instance_id"`
}

// HeartbeatRequest is the strict payload for POST /v1/instances/heartbeat.
type HeartbeatRequest struct {
	RelayInstanceID string `json:"relay_instance_id"`
	OutpostVersion  string `json:"outpost_version"`
}

// Validate checks HeartbeatRequest fields strictly.
func (r *HeartbeatRequest) Validate() error {
	if err := validateRelayInstanceID(r.RelayInstanceID); err != nil {
		return err
	}
	if err := validateVersion(r.OutpostVersion); err != nil {
		return fmt.Errorf("outpost_version: %w", err)
	}
	return nil
}

// OperatorNotice is a capped plain-text notice returned on weekly heartbeat.
type OperatorNotice struct {
	ID          string `json:"id"`
	Text        string `json:"text"`
	PublishedAt string `json:"published_at"`
}

// HeartbeatResponse is returned by POST /v1/instances/heartbeat.
type HeartbeatResponse struct {
	OK      bool             `json:"ok"`
	Notices []OperatorNotice `json:"notices"`
}

// RegisterDeviceRequest is the strict payload for POST /v1/devices/register.
type RegisterDeviceRequest struct {
	RelayInstanceID    string `json:"relay_instance_id"`
	Platform           string `json:"platform"`
	DeviceToken        string `json:"device_token"`
	AppID              string `json:"app_id"`
	APNsEnvironment    string `json:"apns_environment,omitempty"`
	DevicePublicKeyAlg string `json:"device_public_key_alg"`
	DevicePublicKey    string `json:"device_public_key"`
	KeyCounter         uint64 `json:"key_counter"`
	DeviceSignature    string `json:"device_signature"`
}

// Validate checks RegisterDeviceRequest fields strictly.
func (r *RegisterDeviceRequest) Validate() error {
	if err := validateRelayInstanceID(r.RelayInstanceID); err != nil {
		return err
	}
	if err := validatePlatform(r.Platform); err != nil {
		return err
	}
	if err := validateDeviceToken(r.DeviceToken); err != nil {
		return err
	}
	if err := validateAppID(r.AppID); err != nil {
		return err
	}
	if err := validateAPNsEnv(r.Platform, r.APNsEnvironment); err != nil {
		return err
	}
	if r.DevicePublicKeyAlg != DeviceKeyAlgES256 {
		return fmt.Errorf("device_public_key_alg must be %q", DeviceKeyAlgES256)
	}
	if _, err := ParseES256PublicKey(r.DevicePublicKey); err != nil {
		return fmt.Errorf("device_public_key: %w", err)
	}
	if r.KeyCounter == 0 || r.KeyCounter > math.MaxInt64 {
		return errors.New("key_counter must be between 1 and 9223372036854775807")
	}
	if strings.TrimSpace(r.DeviceSignature) == "" {
		return errors.New("device_signature is required")
	}
	return nil
}

// RegisterDeviceResponse is returned by POST /v1/devices/register.
type RegisterDeviceResponse struct {
	Status         string `json:"status"`
	InstanceIDHash string `json:"instance_id_hash"`
}

// VerifyDeviceRequest is the strict payload for POST /v1/devices/verify.
type VerifyDeviceRequest struct {
	RelayInstanceID    string `json:"relay_instance_id"`
	Platform           string `json:"platform"`
	DeviceToken        string `json:"device_token"`
	DevicePublicKeyAlg string `json:"device_public_key_alg"`
	DevicePublicKey    string `json:"device_public_key"`
	ChallengeNonce     string `json:"challenge_nonce"`
	DeviceSignature    string `json:"device_signature"`
}

// Validate checks VerifyDeviceRequest fields strictly.
func (r *VerifyDeviceRequest) Validate() error {
	if err := validateRelayInstanceID(r.RelayInstanceID); err != nil {
		return err
	}
	if err := validatePlatform(r.Platform); err != nil {
		return err
	}
	if err := validateDeviceToken(r.DeviceToken); err != nil {
		return err
	}
	if r.DevicePublicKeyAlg != DeviceKeyAlgES256 {
		return fmt.Errorf("device_public_key_alg must be %q", DeviceKeyAlgES256)
	}
	if _, err := ParseES256PublicKey(r.DevicePublicKey); err != nil {
		return fmt.Errorf("device_public_key: %w", err)
	}
	if err := validateNonceString(r.ChallengeNonce); err != nil {
		return fmt.Errorf("challenge_nonce: %w", err)
	}
	if strings.TrimSpace(r.DeviceSignature) == "" {
		return errors.New("device_signature is required")
	}
	return nil
}

// VerifyDeviceResponse is returned by POST /v1/devices/verify.
type VerifyDeviceResponse struct {
	Status string `json:"status"`
}

// UnregisterDeviceRequest is the strict payload for POST /v1/devices/unregister.
type UnregisterDeviceRequest struct {
	RelayInstanceID string `json:"relay_instance_id"`
	Platform        string `json:"platform"`
	TokenHash       string `json:"token_hash"`
}

// Validate checks UnregisterDeviceRequest fields strictly.
func (r *UnregisterDeviceRequest) Validate() error {
	if err := validateRelayInstanceID(r.RelayInstanceID); err != nil {
		return err
	}
	if err := validatePlatform(r.Platform); err != nil {
		return err
	}
	if !IsValidSHA256Hex(r.TokenHash) {
		return errors.New("token_hash must be 64-char lowercase hex sha256")
	}
	return nil
}

// UnregisterDeviceResponse is returned by POST /v1/devices/unregister.
type UnregisterDeviceResponse struct {
	OK bool `json:"ok"`
}

// SendPushRequest is the strict zero-content allowlist payload for POST /v1/push/send.
type SendPushRequest struct {
	RelayInstanceID string `json:"relay_instance_id"`
	Op              string `json:"op"`
	Platform        string `json:"platform"`
	DeviceToken     string `json:"device_token"`
	AppID           string `json:"app_id"`
	APNsEnvironment string `json:"apns_environment,omitempty"`
	EventType       string `json:"event_type,omitempty"`
	Reference       string `json:"reference,omitempty"`
	CollapseID      string `json:"collapse_id,omitempty"`
	Badge           *int   `json:"badge,omitempty"`
	TTLSeconds      *int   `json:"ttl_seconds,omitempty"`
}

// Validate enforces the strict zero-content per-op schema for POST /v1/push/send.
func (r *SendPushRequest) Validate() error {
	if err := validateRelayInstanceID(r.RelayInstanceID); err != nil {
		return err
	}
	if err := validatePlatform(r.Platform); err != nil {
		return err
	}
	if err := validateDeviceToken(r.DeviceToken); err != nil {
		return err
	}
	if err := validateAppID(r.AppID); err != nil {
		return err
	}
	if err := validateAPNsEnv(r.Platform, r.APNsEnvironment); err != nil {
		return err
	}

	switch r.Op {
	case OpNotify:
		if !IsValidEventType(r.EventType) {
			return fmt.Errorf("invalid event_type %q", r.EventType)
		}
		if err := ValidateReference(r.Reference); err != nil {
			return fmt.Errorf("reference: %w", err)
		}
		if err := ValidateCollapseID(r.CollapseID); err != nil {
			return fmt.Errorf("collapse_id: %w", err)
		}
		if r.Badge != nil {
			if r.Platform != PlatformIOS {
				return errors.New("badge is only permitted for ios")
			}
			if *r.Badge < 0 {
				return errors.New("badge must be non-negative")
			}
		}
		if r.TTLSeconds != nil {
			if *r.TTLSeconds <= 0 || *r.TTLSeconds > MaxTTLSeconds {
				return fmt.Errorf("ttl_seconds must be in 1..%d", MaxTTLSeconds)
			}
		}
		return nil

	case OpSweep:
		if r.EventType != "" {
			return errors.New("event_type is forbidden on sweep")
		}
		if r.Reference != "" {
			return errors.New("reference is forbidden on sweep")
		}
		if r.CollapseID != "" {
			return errors.New("collapse_id is forbidden on sweep")
		}
		if r.Badge != nil {
			return errors.New("badge is forbidden on sweep")
		}
		if r.TTLSeconds != nil {
			return errors.New("ttl_seconds is forbidden on sweep")
		}
		return nil

	case OpDismiss:
		if r.Platform != PlatformAndroid {
			return errors.New("dismiss is only permitted for android")
		}
		if err := ValidateCollapseID(r.CollapseID); err != nil {
			return fmt.Errorf("collapse_id: %w", err)
		}
		if r.EventType != "" {
			return errors.New("event_type is forbidden on dismiss")
		}
		if r.Reference != "" {
			return errors.New("reference is forbidden on dismiss")
		}
		if r.Badge != nil {
			return errors.New("badge is forbidden on dismiss")
		}
		if r.TTLSeconds != nil {
			return errors.New("ttl_seconds is forbidden on dismiss")
		}
		return nil

	default:
		return fmt.Errorf("unsupported op %q", r.Op)
	}
}

// SendPushResponse is returned by POST /v1/push/send.
type SendPushResponse struct {
	OK bool `json:"ok"`
}

// IsValidEventType reports whether eventType is one of the 4 canonical Outpost
// notification event types.
func IsValidEventType(eventType string) bool {
	switch eventType {
	case EventTypeMail, EventTypeMailFollowUp, EventTypeCalendarReminder, EventTypeTaskReminder:
		return true
	default:
		return false
	}
}

// NormalizeAPNsEnv returns the effective APNs environment for a platform:
// "production" when iOS leaves it empty, and "" for Android.
func NormalizeAPNsEnv(platform, env string) string {
	if platform != PlatformIOS {
		return ""
	}
	if env == "" {
		return APNsEnvProduction
	}
	return env
}

// DecodeStrictJSON reads at most maxBytes from r and decodes a single JSON
// object into dst with DisallowUnknownFields and trailing-token rejection.
func DecodeStrictJSON(r io.Reader, maxBytes int64, dst any) error {
	if maxBytes <= 0 {
		maxBytes = MaxRequestBodyBytes
	}
	limited := io.LimitReader(r, maxBytes+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		return fmt.Errorf("read request body: %w", err)
	}
	if int64(len(raw)) > maxBytes {
		return fmt.Errorf("request body exceeds %d bytes", maxBytes)
	}
	return DecodeStrictJSONBytes(raw, dst)
}

// DecodeStrictJSONBytes decodes a single JSON object from raw with exact
// lowercase snake_case key matching, duplicate-key rejection,
// DisallowUnknownFields, and trailing-token rejection.
func DecodeStrictJSONBytes(raw []byte, dst any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return errors.New("empty JSON body")
	}
	if err := validateStrictJSONKeys(trimmed); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	// Reject any trailing tokens after the first JSON value.
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return errors.New("unexpected trailing data after JSON object")
	}
	return nil
}

// validateStrictJSONKeys walks the JSON token stream to reject duplicate keys
// and non-canonical (mixed/upper-case) key names that encoding/json would
// otherwise silently accept via case-insensitive matching or last-key-wins.
func validateStrictJSONKeys(raw []byte) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return errors.New("expected JSON object")
	}
	if err := scanStrictObject(dec); err != nil {
		return err
	}
	if _, err := dec.Token(); err != io.EOF {
		return errors.New("unexpected trailing data after JSON object")
	}
	return nil
}

func scanStrictObject(dec *json.Decoder) error {
	seen := make(map[string]struct{})
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return err
		}
		key, ok := keyTok.(string)
		if !ok {
			return errors.New("expected string object key")
		}
		if !isCanonicalSnakeKey(key) {
			return fmt.Errorf("non-canonical JSON key %q", key)
		}
		if _, dup := seen[key]; dup {
			return fmt.Errorf("duplicate JSON key %q", key)
		}
		seen[key] = struct{}{}

		if err := scanStrictValue(dec); err != nil {
			return err
		}
	}
	endTok, err := dec.Token()
	if err != nil {
		return err
	}
	if delim, ok := endTok.(json.Delim); !ok || delim != '}' {
		return errors.New("expected end of JSON object")
	}
	return nil
}

func scanStrictValue(dec *json.Decoder) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := tok.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		return scanStrictObject(dec)
	case '[':
		for dec.More() {
			if err := scanStrictValue(dec); err != nil {
				return err
			}
		}
		endTok, err := dec.Token()
		if err != nil {
			return err
		}
		if endDelim, ok := endTok.(json.Delim); !ok || endDelim != ']' {
			return errors.New("expected end of JSON array")
		}
		return nil
	default:
		return fmt.Errorf("unexpected JSON delimiter %q", delim)
	}
}

func isCanonicalSnakeKey(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_') {
			return false
		}
	}
	return true
}

func validateRelayInstanceID(id string) error {
	if id == "" || len(id) > 128 || !isPrintableNoSpaceASCII(id) {
		return errors.New("invalid relay_instance_id")
	}
	return nil
}

func validatePlatform(platform string) error {
	switch platform {
	case PlatformIOS, PlatformAndroid:
		return nil
	default:
		return fmt.Errorf("unsupported platform %q", platform)
	}
}

func validateAPNsEnv(platform, env string) error {
	if platform == PlatformAndroid {
		if env != "" {
			return errors.New("apns_environment is only permitted for ios")
		}
		return nil
	}
	if env == "" || env == APNsEnvProduction || env == APNsEnvDevelopment {
		return nil
	}
	return fmt.Errorf("invalid apns_environment %q", env)
}

func validateDeviceToken(tok string) error {
	if tok == "" || len(tok) > MaxDeviceTokenLen || !isPrintableNoSpaceASCII(tok) {
		return errors.New("invalid device_token")
	}
	return nil
}

func validateAppID(appID string) error {
	if appID == "" || len(appID) > MaxAppIDLen {
		return errors.New("invalid app_id")
	}
	for i := 0; i < len(appID); i++ {
		c := appID[i]
		if !((c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '.' || c == '-' || c == '_') {
			return errors.New("invalid app_id characters")
		}
	}
	return nil
}

func validateVersion(v string) error {
	if v == "" || len(v) > MaxVersionLen || !isPrintableNoSpaceASCII(v) {
		return errors.New("must be non-empty printable ASCII without spaces")
	}
	return nil
}

func validateContactEmail(email string) error {
	if len(email) > MaxContactEmailLen || !isPrintableNoSpaceASCII(email) {
		return errors.New("invalid email format or length")
	}
	local, domain, ok := strings.Cut(email, "@")
	if !ok || local == "" || domain == "" || strings.Contains(domain, "@") || !strings.Contains(domain, ".") {
		return errors.New("invalid email address")
	}
	return nil
}

func validateNonceString(s string) error {
	if len(s) < 16 || len(s) > 128 || !isPrintableNoSpaceASCII(s) {
		return errors.New("must be 16..128 printable ASCII chars without whitespace")
	}
	return nil
}

// ValidateHeaderNonce validates an X-Outpost-Relay-Nonce header value.
func ValidateHeaderNonce(s string) error {
	return validateNonceString(s)
}

func isPrintableNoSpaceASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c <= 0x20 || c >= 0x7f {
			return false
		}
	}
	return true
}

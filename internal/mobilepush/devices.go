package mobilepush

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	mobilePushTokenCryptoPurpose = "mobile_push_device_token"
	maxDeviceLabelRunes          = 128
	maxTimezoneLen               = 128
	touchLastSeenDebounce        = time.Minute
)

// Device is the public metadata representation of a registered mobile push device.
// It never exposes raw push tokens, token hashes, or OAuth family credentials.
type Device struct {
	ID                     string     `json:"id"`
	Platform               string     `json:"platform" enum:"ios,android"`
	AppID                  string     `json:"app_id"`
	APNsEnvironment        string     `json:"apns_environment,omitempty" enum:"production,development"`
	DeviceLabel            string     `json:"device_label"`
	RegistrationState      string     `json:"registration_state" enum:"pending,active,needs_reregister"`
	Enabled                bool       `json:"enabled"`
	OSNotificationsEnabled bool       `json:"os_notifications_enabled"`
	Timezone               string     `json:"timezone,omitempty"`
	Current                bool       `json:"current"`
	CreatedAt              time.Time  `json:"created_at"`
	LastSeenAt             *time.Time `json:"last_seen_at,omitempty"`
	LastPushAt             *time.Time `json:"last_push_at,omitempty"`
}

// RegisterDeviceInput carries the mobile client's device push token, hardware
// ECDSA P-256 public key, monotonic counter, and canonical registration signature.
type RegisterDeviceInput struct {
	Platform               string
	DeviceToken            string
	AppID                  string
	APNsEnvironment        string
	DeviceLabel            string
	DevicePublicKeyAlg     string
	DevicePublicKey        string
	KeyCounter             uint64
	DeviceSignature        string
	OSNotificationsEnabled *bool
	Timezone               string
}

// RegisterDeviceResult is returned by POST /api/v1/push/mobile/devices.
type RegisterDeviceResult struct {
	Device              Device `json:"device"`
	ChallengePending    bool   `json:"challenge_pending"`
	RelayInstanceIDHash string `json:"relay_instance_id_hash"`
}

// VerifyDeviceInput carries the signed Instance-bound ownership challenge
// response sent to POST /api/v1/push/mobile/devices/{id}/verify.
type VerifyDeviceInput struct {
	ChallengeNonce     string
	DevicePublicKeyAlg string
	DevicePublicKey    string
	DeviceSignature    string
}

// PatchDeviceInput updates per-device settings on PATCH /api/v1/push/mobile/devices/{id}.
type PatchDeviceInput struct {
	Enabled                *bool
	OSNotificationsEnabled *bool
	DeviceLabel            *string
	Timezone               *string
}

// RegisterDevice registers or refreshes the calling outpost-mobile OAuth
// family's push token with the Push Relay, encrypts the token with the User's
// existing DEK, replaces any stale row sharing the same token_hash (including
// a prior User's row on the same phone), and returns the saved device record
// alongside challenge_pending and relay_instance_id_hash.
func (s *Service) RegisterDevice(ctx context.Context, p *authctx.Principal, in RegisterDeviceInput) (RegisterDeviceResult, error) {
	if p == nil {
		return RegisterDeviceResult{}, authctx.ErrUnauthenticated
	}
	if p.AuthKind != authctx.AuthKindOAuthBearer || p.OAuthFamilyID == "" {
		return RegisterDeviceResult{}, ErrMobileOAuthRequired
	}

	family, err := s.store.Queries().GetOAuthFamilyForMobilePush(ctx, sqlcgen.GetOAuthFamilyForMobilePushParams{
		ID:     p.OAuthFamilyID,
		UserID: p.UserID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return RegisterDeviceResult{}, ErrMobileOAuthRequired
	}
	if err != nil {
		return RegisterDeviceResult{}, fmt.Errorf("mobilepush: lookup oauth family: %w", err)
	}
	if family.Purpose != "api" || family.ClientID != auth.ClientIDMobile {
		return RegisterDeviceResult{}, ErrMobileOAuthRequired
	}

	if !s.Enabled() {
		return RegisterDeviceResult{}, ErrDisabled
	}
	privKey, relayInstanceID, err := s.SigningKeyAndInstanceID(ctx)
	if err != nil {
		if errors.Is(err, ErrEnrollmentRequired) || errors.Is(err, ErrInstanceRevoked) {
			return RegisterDeviceResult{}, ErrDisabled
		}
		return RegisterDeviceResult{}, err
	}
	defer clear(privKey)

	platform := strings.ToLower(strings.TrimSpace(in.Platform))
	deviceToken := strings.TrimSpace(in.DeviceToken)
	appID := strings.TrimSpace(in.AppID)
	apnsEnv := strings.ToLower(strings.TrimSpace(in.APNsEnvironment))
	keyAlg := strings.TrimSpace(in.DevicePublicKeyAlg)
	pubKeyRaw := strings.TrimSpace(in.DevicePublicKey)
	sig := strings.TrimSpace(in.DeviceSignature)

	wireReq := wire.RegisterDeviceRequest{
		RelayInstanceID:    relayInstanceID,
		Platform:           platform,
		DeviceToken:        deviceToken,
		AppID:              appID,
		APNsEnvironment:    apnsEnv,
		DevicePublicKeyAlg: keyAlg,
		DevicePublicKey:    pubKeyRaw,
		KeyCounter:         in.KeyCounter,
		DeviceSignature:    sig,
	}
	if err := wireReq.Validate(); err != nil {
		return RegisterDeviceResult{}, fmt.Errorf("%w: %v", ErrValidation, err)
	}
	canonicalPub, err := wire.CanonicalES256PublicKey(pubKeyRaw)
	if err != nil {
		return RegisterDeviceResult{}, fmt.Errorf("%w: device_public_key: %v", ErrValidation, err)
	}
	wireReq.DevicePublicKey = canonicalPub
	normalizedAPNsEnv := wire.NormalizeAPNsEnv(platform, apnsEnv)
	wireReq.APNsEnvironment = normalizedAPNsEnv

	tz, err := normalizeOptionalTimezone(in.Timezone)
	if err != nil {
		return RegisterDeviceResult{}, fmt.Errorf("%w: %v", ErrValidation, err)
	}
	label := resolveDeviceLabel(in.DeviceLabel, family.DeviceName, platform)

	// Serialize relay registration + SQLite commit against the unregister outbox
	// drainer so an in-flight unregister for the same token_hash (e.g. User A
	// signing out right before User B signs in on the same phone) can never race
	// past User B's relay registration and drop User B's active relay binding.
	s.deviceRelayMu.Lock()
	defer s.deviceRelayMu.Unlock()

	relayResp, err := s.relay.RegisterDevice(ctx, privKey, wireReq)
	if err != nil {
		if IsInstanceRevoked(err) {
			s.handleRelayRevoked(ctx, err)
			return RegisterDeviceResult{}, ErrDisabled
		}
		if IsInstanceNotFound(err) {
			newID, reErr := s.HandleInstanceNotFound(ctx, relayInstanceID)
			if reErr != nil {
				if errors.Is(reErr, ErrInstanceRevoked) || errors.Is(reErr, ErrEnrollmentRequired) {
					return RegisterDeviceResult{}, ErrDisabled
				}
				return RegisterDeviceResult{}, fmt.Errorf("%w: %w", ErrRelayUnavailable, reErr)
			}
			if newID == "" {
				return RegisterDeviceResult{}, ErrDisabled
			}
			relayInstanceID = newID
			wireReq.RelayInstanceID = newID
			relayResp, err = s.relay.RegisterDevice(ctx, privKey, wireReq)
			if err != nil {
				if IsInstanceRevoked(err) {
					s.handleRelayRevoked(ctx, err)
					return RegisterDeviceResult{}, ErrDisabled
				}
				return RegisterDeviceResult{}, mapDeviceRelayError(err)
			}
		} else {
			return RegisterDeviceResult{}, mapDeviceRelayError(err)
		}
	}

	regState := RegistrationStateActive
	challengePending := false
	if relayResp.Status == wire.DeviceStatusPendingChallenge {
		regState = RegistrationStatePending
		challengePending = true
	}
	instanceIDHash := strings.TrimSpace(relayResp.InstanceIDHash)
	if instanceIDHash == "" {
		instanceIDHash = wire.SHA256Hex(relayInstanceID)
	}

	tokenHash := wire.SHA256Hex(deviceToken)

	// Determine target device ID and pre-encrypt with the User's existing DEK
	// outside WriteTx (never opening a nested WriteTx or recreating a shredded DEK).
	preID := ""
	if existing, gerr := s.store.Queries().GetMobilePushDeviceByFamily(ctx, sqlcgen.GetMobilePushDeviceByFamilyParams{
		WorkspaceID:   p.WorkspaceID,
		OauthFamilyID: p.OAuthFamilyID,
	}); gerr == nil {
		preID = existing.ID
	} else if !errors.Is(gerr, sql.ErrNoRows) {
		return RegisterDeviceResult{}, fmt.Errorf("mobilepush: lookup mobile device: %w", gerr)
	} else {
		newID, ierr := id.New(id.PrefixMobilePushDevice)
		if ierr != nil {
			return RegisterDeviceResult{}, ierr
		}
		preID = newID
	}

	tokenBytes := []byte(deviceToken)
	defer clear(tokenBytes)
	tokenCipher, err := s.crypto.EncryptWithExistingUserDEK(ctx, p.UserID, preID, mobilePushTokenCryptoPurpose, tokenBytes)
	if err != nil {
		return RegisterDeviceResult{}, fmt.Errorf("mobilepush: encrypt device token: %w", err)
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	var (
		saved        sqlcgen.MobilePushDevice
		tokenRotated bool
		changes      []wsync.Change
	)
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changes = changes[:0]
		tokenRotated = false
		if s.authorize != nil {
			if err := s.authorize(ctx, q, p, false, false); err != nil {
				return err
			}
		}
		fam, ferr := q.GetOAuthFamilyForMobilePush(ctx, sqlcgen.GetOAuthFamilyForMobilePushParams{
			ID:     p.OAuthFamilyID,
			UserID: p.UserID,
		})
		if errors.Is(ferr, sql.ErrNoRows) || (ferr == nil && (fam.Purpose != "api" || fam.ClientID != auth.ClientIDMobile)) {
			return ErrMobileOAuthRequired
		}
		if ferr != nil {
			return ferr
		}

		existingByFamily, gerr := q.GetMobilePushDeviceByFamily(ctx, sqlcgen.GetMobilePushDeviceByFamilyParams{
			WorkspaceID:   p.WorkspaceID,
			OauthFamilyID: p.OAuthFamilyID,
		})
		hasExisting := gerr == nil
		if gerr != nil && !errors.Is(gerr, sql.ErrNoRows) {
			return gerr
		}

		// Replace any stale row holding the same token_hash (for example, a
		// prior User on the same phone or a prior OAuth family on this Instance).
		if stale, serr := q.GetMobilePushDeviceByTokenHash(ctx, tokenHash); serr == nil {
			if !hasExisting || stale.ID != existingByFamily.ID {
				deletedStale, derr := q.DeleteMobilePushDeviceByTokenHash(ctx, tokenHash)
				if derr != nil {
					return derr
				}
				for _, del := range deletedStale {
					ch, cerr := s.appendPushDeviceChangeTx(ctx, q, del.WorkspaceID, del.ID, wsync.OpDelete)
					if cerr != nil {
						return cerr
					}
					changes = append(changes, ch)
				}
			}
		} else if !errors.Is(serr, sql.ErrNoRows) {
			return serr
		}

		if hasExisting {
			ct := tokenCipher
			if existingByFamily.ID != preID {
				var rerr error
				ct, rerr = s.crypto.EncryptWithUserDEKTx(ctx, q, p.UserID, existingByFamily.ID, mobilePushTokenCryptoPurpose, tokenBytes)
				if rerr != nil {
					return fmt.Errorf("mobilepush: encrypt device token: %w", rerr)
				}
			}
			osEnabled := existingByFamily.OsNotificationsEnabled
			if in.OSNotificationsEnabled != nil {
				osEnabled = boolToInt64(*in.OSNotificationsEnabled)
			}
			if existingByFamily.TokenHash != tokenHash || existingByFamily.Platform != platform {
				tokenRotated = true
			}
			var uerr error
			saved, uerr = q.UpdateMobilePushDeviceRegistration(ctx, sqlcgen.UpdateMobilePushDeviceRegistrationParams{
				Platform:               platform,
				AppID:                  appID,
				ApnsEnvironment:        normalizedAPNsEnv,
				DeviceLabel:            label,
				TokenCipher:            ct,
				TokenHash:              tokenHash,
				DevicePublicKeyAlg:     keyAlg,
				DevicePublicKey:        canonicalPub,
				KeyCounter:             int64(in.KeyCounter),
				RegistrationState:      regState,
				OsNotificationsEnabled: osEnabled,
				Timezone:               tz,
				LastSeenAt:             sql.NullString{String: nowStr, Valid: true},
				WorkspaceID:            p.WorkspaceID,
				ID:                     existingByFamily.ID,
			})
			if uerr != nil {
				return uerr
			}
		} else {
			osEnabled := int64(1)
			if in.OSNotificationsEnabled != nil {
				osEnabled = boolToInt64(*in.OSNotificationsEnabled)
			}
			var ierr error
			saved, ierr = q.InsertMobilePushDevice(ctx, sqlcgen.InsertMobilePushDeviceParams{
				ID:                     preID,
				UserID:                 p.UserID,
				WorkspaceID:            p.WorkspaceID,
				OauthFamilyID:          p.OAuthFamilyID,
				Platform:               platform,
				AppID:                  appID,
				ApnsEnvironment:        normalizedAPNsEnv,
				DeviceLabel:            label,
				TokenCipher:            tokenCipher,
				TokenHash:              tokenHash,
				DevicePublicKeyAlg:     keyAlg,
				DevicePublicKey:        canonicalPub,
				KeyCounter:             int64(in.KeyCounter),
				RegistrationState:      regState,
				Enabled:                1,
				OsNotificationsEnabled: osEnabled,
				Timezone:               tz,
				CreatedAt:              nowStr,
				LastSeenAt:             sql.NullString{String: nowStr, Valid: true},
			})
			if ierr != nil {
				return ierr
			}
		}

		// Clear any queued unregister for the newly registered (platform, token_hash)
		// (for example, inserted by the AFTER DELETE trigger when replacing a prior User's row).
		if _, derr := q.DeleteMobilePushUnregisterOutboxByToken(ctx, sqlcgen.DeleteMobilePushUnregisterOutboxByTokenParams{
			Platform:  platform,
			TokenHash: tokenHash,
		}); derr != nil {
			return derr
		}
		ch, cerr := s.appendPushDeviceChangeTx(ctx, q, saved.WorkspaceID, saved.ID, wsync.OpUpsert)
		if cerr != nil {
			return cerr
		}
		changes = append(changes, ch)
		return nil
	}); err != nil {
		return RegisterDeviceResult{}, err
	}

	s.notifyWorkspaceChanges(changes)
	if tokenRotated {
		s.WakeUnregisterOutbox(ctx)
	}

	return RegisterDeviceResult{
		Device:              deviceFromRow(saved, p.OAuthFamilyID),
		ChallengePending:    challengePending,
		RelayInstanceIDHash: instanceIDHash,
	}, nil
}

// VerifyDevice forwards the mobile device's signed Instance-bound ownership
// challenge to Push Relay POST /v1/devices/verify and transitions the device's
// registration_state to active. Strictly scoped to the caller's Workspace and
// matching oauth_family_id.
func (s *Service) VerifyDevice(ctx context.Context, p *authctx.Principal, deviceID string, in VerifyDeviceInput) (Device, error) {
	if p == nil {
		return Device{}, authctx.ErrUnauthenticated
	}
	if p.AuthKind != authctx.AuthKindOAuthBearer || p.OAuthFamilyID == "" {
		return Device{}, ErrMobileOAuthRequired
	}
	if !id.IsValid(id.PrefixMobilePushDevice, deviceID) {
		return Device{}, ErrNotFound
	}

	row, err := s.store.Queries().GetMobilePushDevice(ctx, sqlcgen.GetMobilePushDeviceParams{
		WorkspaceID: p.WorkspaceID,
		ID:          deviceID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return Device{}, ErrNotFound
	}
	if err != nil {
		return Device{}, fmt.Errorf("mobilepush: load device for verify: %w", err)
	}
	if row.OauthFamilyID != p.OAuthFamilyID {
		return Device{}, ErrNotFound
	}
	if !s.Enabled() {
		return Device{}, ErrDisabled
	}

	privKey, relayInstanceID, err := s.SigningKeyAndInstanceID(ctx)
	if err != nil {
		if errors.Is(err, ErrEnrollmentRequired) || errors.Is(err, ErrInstanceRevoked) {
			return Device{}, ErrDisabled
		}
		return Device{}, err
	}
	defer clear(privKey)

	keyAlg := strings.TrimSpace(in.DevicePublicKeyAlg)
	pubKeyRaw := strings.TrimSpace(in.DevicePublicKey)
	nonce := strings.TrimSpace(in.ChallengeNonce)
	sig := strings.TrimSpace(in.DeviceSignature)

	canonicalPub, err := wire.CanonicalES256PublicKey(pubKeyRaw)
	if err != nil {
		return Device{}, fmt.Errorf("%w: device_public_key: %v", ErrValidation, err)
	}

	plainToken, err := s.crypto.DecryptForUser(ctx, row.UserID, row.ID, mobilePushTokenCryptoPurpose, row.TokenCipher)
	if err != nil {
		if errors.Is(err, crypto.ErrDEKNotFound) {
			return Device{}, ErrNotFound
		}
		return Device{}, fmt.Errorf("mobilepush: decrypt device token: %w", err)
	}
	defer clear(plainToken)

	wireReq := wire.VerifyDeviceRequest{
		RelayInstanceID:    relayInstanceID,
		Platform:           row.Platform,
		DeviceToken:        string(plainToken),
		DevicePublicKeyAlg: keyAlg,
		DevicePublicKey:    canonicalPub,
		ChallengeNonce:     nonce,
		DeviceSignature:    sig,
	}
	if err := wireReq.Validate(); err != nil {
		return Device{}, fmt.Errorf("%w: %v", ErrValidation, err)
	}

	if _, err := s.relay.VerifyDevice(ctx, privKey, wireReq); err != nil {
		if IsInstanceRevoked(err) {
			s.handleRelayRevoked(ctx, err)
			return Device{}, ErrDisabled
		}
		if IsInstanceNotFound(err) {
			if _, reErr := s.HandleInstanceNotFound(ctx, relayInstanceID); reErr != nil {
				if errors.Is(reErr, ErrInstanceRevoked) {
					return Device{}, ErrDisabled
				}
			}
			return Device{}, ErrReregisterRequired
		}
		return Device{}, mapDeviceRelayError(err)
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	var (
		saved  sqlcgen.MobilePushDevice
		change wsync.Change
	)
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if s.authorize != nil {
			if err := s.authorize(ctx, q, p, false, false); err != nil {
				return err
			}
		}
		var uerr error
		saved, uerr = q.ActivateMobilePushDevice(ctx, sqlcgen.ActivateMobilePushDeviceParams{
			DevicePublicKeyAlg: keyAlg,
			DevicePublicKey:    canonicalPub,
			LastSeenAt:         sql.NullString{String: nowStr, Valid: true},
			WorkspaceID:        p.WorkspaceID,
			ID:                 deviceID,
			OauthFamilyID:      p.OAuthFamilyID,
			TokenHash:          row.TokenHash,
		})
		if errors.Is(uerr, sql.ErrNoRows) {
			// Distinguish a concurrent token rotation (device still exists with a
			// newer pending token_hash) from a deleted device.
			if cur, gerr := q.GetMobilePushDevice(ctx, sqlcgen.GetMobilePushDeviceParams{
				WorkspaceID: p.WorkspaceID,
				ID:          deviceID,
			}); gerr == nil && cur.OauthFamilyID == p.OAuthFamilyID {
				return ErrReregisterRequired
			}
			return ErrNotFound
		}
		if uerr != nil {
			return uerr
		}
		var cerr error
		change, cerr = s.appendPushDeviceChangeTx(ctx, q, saved.WorkspaceID, saved.ID, wsync.OpUpsert)
		return cerr
	}); err != nil {
		return Device{}, err
	}

	s.notifyWorkspaceChanges([]wsync.Change{change})
	return deviceFromRow(saved, p.OAuthFamilyID), nil
}

// PatchDevice updates per-device mobile push preferences (enabled,
// os_notifications_enabled, device_label, timezone) and touches last_seen_at.
// Allowed for both browser sessions and OAuth Bearer tokens within the caller's
// Workspace.
func (s *Service) PatchDevice(ctx context.Context, p *authctx.Principal, deviceID string, in PatchDeviceInput) (Device, error) {
	if p == nil {
		return Device{}, authctx.ErrUnauthenticated
	}
	if !id.IsValid(id.PrefixMobilePushDevice, deviceID) {
		return Device{}, ErrNotFound
	}

	var validatedLabel *string
	if in.DeviceLabel != nil {
		trimmed := strings.TrimSpace(*in.DeviceLabel)
		if trimmed == "" {
			return Device{}, fmt.Errorf("%w: device_label must not be empty", ErrValidation)
		}
		if len([]rune(trimmed)) > maxDeviceLabelRunes {
			return Device{}, fmt.Errorf("%w: device_label must be at most %d characters", ErrValidation, maxDeviceLabelRunes)
		}
		validatedLabel = &trimmed
	}

	var validatedTZ *string
	if in.Timezone != nil {
		tz, err := normalizeOptionalTimezone(*in.Timezone)
		if err != nil {
			return Device{}, fmt.Errorf("%w: %v", ErrValidation, err)
		}
		validatedTZ = &tz
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	var (
		saved   sqlcgen.MobilePushDevice
		changed bool
		change  wsync.Change
	)
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changed = false
		if s.authorize != nil {
			if err := s.authorize(ctx, q, p, false, false); err != nil {
				return err
			}
		}
		existing, gerr := q.GetMobilePushDevice(ctx, sqlcgen.GetMobilePushDeviceParams{
			WorkspaceID: p.WorkspaceID,
			ID:          deviceID,
		})
		if errors.Is(gerr, sql.ErrNoRows) {
			return ErrNotFound
		}
		if gerr != nil {
			return gerr
		}

		enabled := existing.Enabled
		if in.Enabled != nil {
			enabled = boolToInt64(*in.Enabled)
		}
		osEnabled := existing.OsNotificationsEnabled
		if in.OSNotificationsEnabled != nil {
			osEnabled = boolToInt64(*in.OSNotificationsEnabled)
		}
		label := existing.DeviceLabel
		if validatedLabel != nil {
			label = *validatedLabel
		}
		tz := existing.Timezone
		if validatedTZ != nil {
			tz = *validatedTZ
		}

		visibleChanged := enabled != existing.Enabled ||
			osEnabled != existing.OsNotificationsEnabled ||
			label != existing.DeviceLabel ||
			tz != existing.Timezone

		var uerr error
		saved, uerr = q.UpdateMobilePushDeviceSettings(ctx, sqlcgen.UpdateMobilePushDeviceSettingsParams{
			Enabled:                enabled,
			OsNotificationsEnabled: osEnabled,
			DeviceLabel:            label,
			Timezone:               tz,
			LastSeenAt:             sql.NullString{String: nowStr, Valid: true},
			WorkspaceID:            p.WorkspaceID,
			ID:                     deviceID,
		})
		if uerr != nil || !visibleChanged {
			return uerr
		}
		var cerr error
		change, cerr = s.appendPushDeviceChangeTx(ctx, q, saved.WorkspaceID, saved.ID, wsync.OpUpsert)
		if cerr != nil {
			return cerr
		}
		changed = true
		return nil
	}); err != nil {
		return Device{}, err
	}

	if changed {
		s.notifyWorkspaceChanges([]wsync.Change{change})
	}
	currentFamilyID := ""
	if p.AuthKind == authctx.AuthKindOAuthBearer {
		currentFamilyID = p.OAuthFamilyID
	}
	return deviceFromRow(saved, currentFamilyID), nil
}

// DeleteDevice removes a mobile push device owned by the caller's Workspace.
// The SQLite AFTER DELETE trigger automatically queues a relay unregister row
// in mobile_push_unregister_outbox, and post-commit WakeUnregisterOutbox wakes
// the PoolIO drainer.
func (s *Service) DeleteDevice(ctx context.Context, p *authctx.Principal, deviceID string) error {
	if p == nil {
		return authctx.ErrUnauthenticated
	}
	if !id.IsValid(id.PrefixMobilePushDevice, deviceID) {
		return ErrNotFound
	}

	var (
		deleted int64
		change  wsync.Change
	)
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		deleted = 0
		if s.authorize != nil {
			if err := s.authorize(ctx, q, p, false, false); err != nil {
				return err
			}
		}
		var derr error
		deleted, derr = q.DeleteMobilePushDevice(ctx, sqlcgen.DeleteMobilePushDeviceParams{
			WorkspaceID: p.WorkspaceID,
			ID:          deviceID,
		})
		if derr != nil || deleted == 0 {
			return derr
		}
		var cerr error
		change, cerr = s.appendPushDeviceChangeTx(ctx, q, p.WorkspaceID, deviceID, wsync.OpDelete)
		return cerr
	}); err != nil {
		return err
	}
	if deleted == 0 {
		return ErrNotFound
	}
	s.notifyWorkspaceChanges([]wsync.Change{change})
	s.WakeUnregisterOutbox(ctx)
	return nil
}

// ListDevices returns all registered mobile push devices for workspaceID,
// marking the device belonging to currentOAuthFamilyID as current.
func (s *Service) ListDevices(ctx context.Context, workspaceID, currentOAuthFamilyID string) ([]Device, error) {
	rows, err := s.store.Queries().ListMobilePushDevicesByWorkspace(ctx, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("mobilepush: list devices: %w", err)
	}
	out := make([]Device, 0, len(rows))
	for _, row := range rows {
		out = append(out, deviceFromRow(row, currentOAuthFamilyID))
	}
	return out, nil
}

// TouchLastSeenByFamily stamps last_seen_at on the mobile_push_devices row
// belonging to (workspaceID, oauthFamilyID) when it has not been updated within
// the last minute. Called whenever a mobile OAuth Bearer token hydrates
// GET /api/v1/push/notifications/{id} or sweeps
// POST /api/v1/push/notifications/status so lock-screen-only readers stay
// active past the 90-day inactivity prune window without contending SQLite on
// rapid burst hydrations.
func (s *Service) TouchLastSeenByFamily(ctx context.Context, workspaceID, oauthFamilyID string) error {
	if workspaceID == "" || oauthFamilyID == "" {
		return nil
	}
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	staleBefore := db.FormatTime(now.Add(-touchLastSeenDebounce))
	_, err := s.store.WriteQueries().TouchMobilePushDeviceLastSeenByFamily(ctx, sqlcgen.TouchMobilePushDeviceLastSeenByFamilyParams{
		LastSeenAt:     sql.NullString{String: nowStr, Valid: true},
		WorkspaceID:    workspaceID,
		OauthFamilyID:  oauthFamilyID,
		MinStaleBefore: sql.NullString{String: staleBefore, Valid: true},
	})
	if err != nil {
		return fmt.Errorf("mobilepush: touch last_seen_at: %w", err)
	}
	return nil
}

// DeviceTimezoneByFamily returns the stored IANA timezone for a mobile device
// belonging to (workspaceID, oauthFamilyID), or empty string if none is stored.
func (s *Service) DeviceTimezoneByFamily(ctx context.Context, workspaceID, oauthFamilyID string) string {
	if workspaceID == "" || oauthFamilyID == "" {
		return ""
	}
	row, err := s.store.Queries().GetMobilePushDeviceByFamily(ctx, sqlcgen.GetMobilePushDeviceByFamilyParams{
		WorkspaceID:   workspaceID,
		OauthFamilyID: oauthFamilyID,
	})
	if err != nil {
		return ""
	}
	return strings.TrimSpace(row.Timezone)
}

// MarkAllDevicesNeedsReregister marks all registered mobile push devices as
// needs_reregister (for example, after the Instance auto-re-enrolls on 404).
func (s *Service) MarkAllDevicesNeedsReregister(ctx context.Context) (int64, error) {
	var (
		updated int64
		changes []wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changes = changes[:0]
		updated = 0
		rows, uerr := q.MarkAllMobilePushDevicesNeedsReregister(ctx)
		if uerr != nil {
			return uerr
		}
		for _, row := range rows {
			ch, cerr := s.appendPushDeviceChangeTx(ctx, q, row.WorkspaceID, row.ID, wsync.OpUpsert)
			if cerr != nil {
				return cerr
			}
			changes = append(changes, ch)
		}
		updated = int64(len(rows))
		return nil
	})
	if err != nil {
		return 0, err
	}
	s.notifyWorkspaceChanges(changes)
	return updated, nil
}

// PruneInactivePushDevices removes browser push subscriptions and mobile push
// devices with no activity within the last 90 days. The SQLite AFTER DELETE
// trigger automatically enqueues relay unregister rows for pruned mobile
// devices, and this method wakes the PoolIO outbox drainer when any are pruned.
func (s *Service) PruneInactivePushDevices(ctx context.Context) (prunedBrowsers, prunedMobile int64, err error) {
	cutoff := sql.NullString{String: db.FormatTime(s.clock.Now().UTC().Add(-InactivePushDeviceRetention)), Valid: true}
	var changes []wsync.Change
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changes = changes[:0]
		prunedBrowsers = 0
		prunedMobile = 0
		browserRows, berr := q.PruneInactivePushSubscriptions(ctx, cutoff)
		if berr != nil {
			return fmt.Errorf("mobilepush: prune inactive push_subscriptions: %w", berr)
		}
		for _, row := range browserRows {
			ch, cerr := s.appendPushDeviceChangeTx(ctx, q, row.WorkspaceID, row.ID, wsync.OpDelete)
			if cerr != nil {
				return fmt.Errorf("mobilepush: record pruned push_subscription sync change: %w", cerr)
			}
			changes = append(changes, ch)
		}
		mobileRows, merr := q.PruneInactiveMobilePushDevices(ctx, cutoff)
		if merr != nil {
			return fmt.Errorf("mobilepush: prune inactive mobile_push_devices: %w", merr)
		}
		for _, row := range mobileRows {
			ch, cerr := s.appendPushDeviceChangeTx(ctx, q, row.WorkspaceID, row.ID, wsync.OpDelete)
			if cerr != nil {
				return fmt.Errorf("mobilepush: record pruned mobile_push_device sync change: %w", cerr)
			}
			changes = append(changes, ch)
		}
		prunedBrowsers = int64(len(browserRows))
		prunedMobile = int64(len(mobileRows))
		return nil
	})
	if err != nil {
		return 0, 0, err
	}
	s.notifyWorkspaceChanges(changes)
	if prunedMobile > 0 {
		s.WakeUnregisterOutbox(ctx)
	}
	return prunedBrowsers, prunedMobile, nil
}

func (s *Service) handleRelayRevoked(ctx context.Context, err error) {
	var rerr *RelayError
	reason := defaultRevokedReason
	if errors.As(err, &rerr) && rerr.Message != "" {
		reason = rerr.Message
	}
	s.opMu.Lock()
	defer s.opMu.Unlock()
	if merr := s.markRevokedLocked(ctx, reason); merr != nil {
		s.logger.ErrorContext(ctx, "failed to persist Push Relay revocation", "error", merr)
	}
}

func mapDeviceRelayError(err error) error {
	switch {
	case IsStaleKeyCounter(err):
		return ErrStaleKeyCounter
	case IsChallengeInvalid(err):
		return ErrChallengeInvalid
	case IsDeviceUnregistered(err):
		return ErrDeviceUnregistered
	case IsRateLimited(err):
		return ErrRelayRateLimited
	case IsBadRequest(err):
		var rerr *RelayError
		if errors.As(err, &rerr) && rerr.Message != "" {
			return fmt.Errorf("%w: %s", ErrValidation, rerr.Message)
		}
		return ErrValidation
	default:
		return fmt.Errorf("%w: %w", ErrRelayUnavailable, err)
	}
}

func deviceFromRow(row sqlcgen.MobilePushDevice, currentOAuthFamilyID string) Device {
	createdAt, _ := time.Parse(time.RFC3339Nano, row.CreatedAt)
	out := Device{
		ID:                     row.ID,
		Platform:               row.Platform,
		AppID:                  row.AppID,
		APNsEnvironment:        row.ApnsEnvironment,
		DeviceLabel:            row.DeviceLabel,
		RegistrationState:      row.RegistrationState,
		Enabled:                row.Enabled != 0,
		OSNotificationsEnabled: row.OsNotificationsEnabled != 0,
		Timezone:               row.Timezone,
		Current:                currentOAuthFamilyID != "" && row.OauthFamilyID == currentOAuthFamilyID,
		CreatedAt:              createdAt.UTC(),
	}
	if row.LastSeenAt.Valid && row.LastSeenAt.String != "" {
		if ts, err := time.Parse(time.RFC3339Nano, row.LastSeenAt.String); err == nil {
			utc := ts.UTC()
			out.LastSeenAt = &utc
		}
	}
	if row.LastPushAt.Valid && row.LastPushAt.String != "" {
		if ts, err := time.Parse(time.RFC3339Nano, row.LastPushAt.String); err == nil {
			utc := ts.UTC()
			out.LastPushAt = &utc
		}
	}
	return out
}

func resolveDeviceLabel(requested, oauthFamilyName, platform string) string {
	for _, candidate := range []string{requested, oauthFamilyName} {
		trimmed := strings.TrimSpace(candidate)
		if trimmed != "" {
			runes := []rune(trimmed)
			if len(runes) > maxDeviceLabelRunes {
				trimmed = strings.TrimSpace(string(runes[:maxDeviceLabelRunes]))
			}
			if trimmed != "" {
				return trimmed
			}
		}
	}
	if platform == wire.PlatformIOS {
		return "iOS device"
	}
	return "Android device"
}

func normalizeOptionalTimezone(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if len(trimmed) > maxTimezoneLen || strings.EqualFold(trimmed, "local") {
		return "", errors.New("timezone must be a valid IANA timezone name")
	}
	if _, err := time.LoadLocation(trimmed); err != nil {
		return "", fmt.Errorf("invalid timezone %q", trimmed)
	}
	return trimmed, nil
}

func boolToInt64(v bool) int64 {
	if v {
		return 1
	}
	return 0
}

package mobilepush

import (
	"context"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

const (
	outboxDrainDedupeKey = "mobilepush:drain_unregister_outbox"
	outboxDrainBatchSize = 100
)

var _ auth.OAuthPushRelayHook = (*Service)(nil)

// OnOAuthFamiliesTeardownTx implements auth.OAuthPushRelayHook.
// mobile_push_devices has ON DELETE CASCADE on oauth_families(id) and an
// AFTER DELETE SQLite trigger that atomically inserts unregister rows into
// mobile_push_unregister_outbox inside the revoking transaction, closing any
// race between cascade deletion and relay unregistration.
func (s *Service) OnOAuthFamiliesTeardownTx(_ context.Context, _ *sqlcgen.Queries, _ []auth.RevokedOAuthFamily) error {
	return nil
}

// OnOAuthFamilyRevoked implements auth.OAuthPushRelayHook. It wakes the PoolIO
// unregister outbox drainer post-commit without performing any network I/O on
// the revoking goroutine.
func (s *Service) OnOAuthFamilyRevoked(_ auth.RevokedOAuthFamily) {
	s.WakeUnregisterOutbox(context.Background())
}

// WakeUnregisterOutbox enqueues a deduplicated PoolIO job to drain any pending
// rows in mobile_push_unregister_outbox. Safe to call after device deletion,
// OAuth family revocation, 90-day pruning, or on Instance startup (to drain
// rows queued by offline break-glass CLI recovery).
func (s *Service) WakeUnregisterOutbox(ctx context.Context) {
	if s == nil || s.jobs == nil {
		return
	}
	count, err := s.store.Queries().CountMobilePushUnregisterOutbox(ctx)
	if err != nil {
		s.logger.WarnContext(ctx, "failed to check mobile push unregister outbox count", "error", err)
		return
	}
	if count == 0 {
		return
	}
	s.drainPending.Store(true)
	if _, err := s.jobs.Enqueue(ctx, jobs.EnqueueInput{
		Pool:        jobs.PoolIO,
		Kind:        JobKindDrainUnregisterOutbox,
		DedupeKey:   outboxDrainDedupeKey,
		MaxAttempts: outboxDrainMaxAttempts,
	}); err != nil {
		s.logger.WarnContext(ctx, "failed to enqueue mobile push unregister outbox drainer", "error", err)
	}
}

// DrainUnregisterOutbox drains pending mobile_push_unregister_outbox rows by
// sending signed POST /v1/devices/unregister requests to the Push Relay.
// Pauses cleanly with zero relay traffic when mobile push is disabled,
// unenrolled, or revoked, and skips calling the relay if a replacement device
// row currently holds the same (platform, token_hash) on this Instance.
func (s *Service) DrainUnregisterOutbox(ctx context.Context) error {
	if !s.Enabled() {
		return nil
	}
	count, err := s.store.Queries().CountMobilePushUnregisterOutbox(ctx)
	if err != nil {
		return fmt.Errorf("mobilepush: count unregister outbox: %w", err)
	}
	if count == 0 {
		s.drainPending.Store(false)
		return nil
	}
	st, err := s.loadState(ctx)
	if err != nil {
		return err
	}
	if st.RevokedAt != nil || st.RelayInstanceID == "" {
		return nil
	}
	privKey, ok, err := s.loadSigningKey(ctx, s.store.Queries())
	if err != nil {
		return err
	}
	if !ok {
		return nil
	}
	defer clear(privKey)

	relayInstanceID := st.RelayInstanceID
	for {
		rows, err := s.store.Queries().ListMobilePushUnregisterOutbox(ctx, outboxDrainBatchSize)
		if err != nil {
			return fmt.Errorf("mobilepush: list unregister outbox: %w", err)
		}
		if len(rows) == 0 {
			if s.drainPending.Swap(false) {
				continue
			}
			return nil
		}

		for _, row := range rows {
			// If mobile push was disabled or revoked concurrently mid-batch, stop immediately.
			if !s.Enabled() {
				return nil
			}
			nextID, stop, err := s.drainOutboxRow(ctx, privKey, relayInstanceID, row)
			if err != nil {
				return err
			}
			if nextID != "" {
				relayInstanceID = nextID
			}
			if stop {
				return nil
			}
		}
	}
}

func (s *Service) drainOutboxRow(
	ctx context.Context,
	privKey []byte,
	relayInstanceID string,
	row sqlcgen.MobilePushUnregisterOutbox,
) (nextRelayInstanceID string, stop bool, err error) {
	// Serialize existence check + relay unregister against RegisterDevice so an
	// in-flight registration for the same token_hash cannot be unregistered right
	// after it registers on the relay.
	s.deviceRelayMu.Lock()
	defer s.deviceRelayMu.Unlock()

	if !s.Enabled() {
		return "", true, nil
	}

	present, err := s.store.Queries().HasMobilePushDeviceWithPlatformTokenHash(ctx, sqlcgen.HasMobilePushDeviceWithPlatformTokenHashParams{
		Platform:  row.Platform,
		TokenHash: row.TokenHash,
	})
	if err != nil {
		return "", false, fmt.Errorf("mobilepush: check active device for outbox row %d: %w", row.ID, err)
	}
	if present {
		if _, err := s.store.WriteQueries().DeleteMobilePushUnregisterOutboxByID(ctx, row.ID); err != nil {
			return "", false, fmt.Errorf("mobilepush: delete superseded outbox row %d: %w", row.ID, err)
		}
		return "", false, nil
	}

	_, uerr := s.relay.UnregisterDevice(ctx, privKey, wire.UnregisterDeviceRequest{
		RelayInstanceID: relayInstanceID,
		Platform:        row.Platform,
		TokenHash:       row.TokenHash,
	})
	if uerr != nil {
		if IsInstanceRevoked(uerr) {
			s.handleRelayRevoked(ctx, uerr)
			return "", true, nil
		}
		if IsInstanceNotFound(uerr) {
			// Instance and all its relay bindings were already pruned by the relay.
			newID, reErr := s.HandleInstanceNotFound(ctx, relayInstanceID)
			if reErr != nil && !errors.Is(reErr, ErrInstanceRevoked) && !errors.Is(reErr, ErrEnrollmentRequired) {
				s.logger.WarnContext(ctx, "auto-re-enroll after 404 during unregister drain failed", "error", reErr)
			}
			if _, derr := s.store.WriteQueries().DeleteMobilePushUnregisterOutboxByID(ctx, row.ID); derr != nil {
				return "", false, fmt.Errorf("mobilepush: delete outbox row %d after 404: %w", row.ID, derr)
			}
			if newID == "" {
				return "", true, nil
			}
			return newID, false, nil
		}
		if !IsRetryableRelayError(uerr) {
			// Permanent 4xx error (e.g. 400/401/403/409/410): drop row so it never
			// blocks subsequent outbox entries behind head-of-line retries.
			s.logger.WarnContext(ctx, "dropping mobile push unregister outbox row after permanent relay rejection",
				"outbox_id", row.ID,
				"error", uerr,
			)
			if _, derr := s.store.WriteQueries().DeleteMobilePushUnregisterOutboxByID(ctx, row.ID); derr != nil {
				return "", false, fmt.Errorf("mobilepush: delete rejected outbox row %d: %w", row.ID, derr)
			}
			return "", false, nil
		}
		// Retryable network, 429, or 5xx error: return to PoolIO for exponential backoff.
		return "", false, uerr
	}

	if _, err := s.store.WriteQueries().DeleteMobilePushUnregisterOutboxByID(ctx, row.ID); err != nil {
		return "", false, fmt.Errorf("mobilepush: delete drained outbox row %d: %w", row.ID, err)
	}
	return "", false, nil
}

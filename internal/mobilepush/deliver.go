package mobilepush

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

const (
	// IOSSweepCooldown is the minimum interval between silent iOS "sweep" pushes
	// per device. Resolutions arriving inside this cooldown coalesce into one
	// deduped trailing-edge sweep at last_sweep_push_at + IOSSweepCooldown.
	IOSSweepCooldown = 20 * time.Minute
)

type deliverJobPayload struct {
	DeviceID   string `json:"device_id"`
	Op         string `json:"op"`
	EventType  string `json:"event_type,omitempty"`
	Reference  string `json:"reference,omitempty"`
	CollapseID string `json:"collapse_id,omitempty"`
}

func (p deliverJobPayload) validate() error {
	if !id.IsValid(id.PrefixMobilePushDevice, p.DeviceID) {
		return errors.New("mobilepush: invalid device_id")
	}
	switch p.Op {
	case wire.OpNotify:
		if !wire.IsValidEventType(p.EventType) {
			return fmt.Errorf("mobilepush: invalid event_type %q", p.EventType)
		}
		if err := wire.ValidateReference(p.Reference); err != nil {
			return fmt.Errorf("mobilepush: invalid reference: %w", err)
		}
		if err := wire.ValidateCollapseID(p.CollapseID); err != nil {
			return fmt.Errorf("mobilepush: invalid collapse_id: %w", err)
		}
		return nil
	case wire.OpDismiss:
		if p.EventType != "" || p.Reference != "" {
			return errors.New("mobilepush: dismiss job forbids event_type and reference")
		}
		if err := wire.ValidateCollapseID(p.CollapseID); err != nil {
			return fmt.Errorf("mobilepush: invalid collapse_id: %w", err)
		}
		return nil
	case wire.OpSweep:
		if p.EventType != "" || p.Reference != "" || p.CollapseID != "" {
			return errors.New("mobilepush: sweep job forbids event_type, reference, and collapse_id")
		}
		return nil
	default:
		return fmt.Errorf("mobilepush: unsupported deliver op %q", p.Op)
	}
}

// ListWorkspacesWithActiveDevices returns all Workspace IDs that have at least
// one eligible (active user, active registration, enabled, OS notifications on)
// mobile push device.
func (s *Service) ListWorkspacesWithActiveDevices(ctx context.Context) ([]string, error) {
	return s.store.Queries().ListWorkspacesWithActiveMobilePushDevices(ctx)
}

// ListActiveDevicesTx returns all eligible mobile push devices for workspaceID
// inside an existing query handle or transaction, ordered newest-first.
func (s *Service) ListActiveDevicesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) ([]sqlcgen.MobilePushDevice, error) {
	if q == nil {
		q = s.store.Queries()
	}
	return q.ListActiveMobilePushDevicesByWorkspace(ctx, workspaceID)
}

// FilterNewDeviceIDsTx returns the subset of deviceIDs that do not already have
// an active queued/running mobilepush.deliver job for dedupeKey.
func (s *Service) FilterNewDeviceIDsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	deviceIDs []string,
	dedupeKey string,
) ([]string, error) {
	if dedupeKey == "" || len(deviceIDs) == 0 {
		return deviceIDs, nil
	}
	eligible := make([]string, 0, len(deviceIDs))
	for _, devID := range deviceIDs {
		jobDedupe := "mobilepush:" + devID + ":" + dedupeKey
		_, derr := q.GetActiveJobByDedupeKey(ctx, sqlcgen.GetActiveJobByDedupeKeyParams{
			Column1:   workspaceID,
			DedupeKey: sql.NullString{String: jobDedupe, Valid: true},
		})
		if derr == nil {
			continue
		}
		if !errors.Is(derr, sql.ErrNoRows) {
			return nil, fmt.Errorf("mobilepush: check active deliver dedupe key: %w", derr)
		}
		eligible = append(eligible, devID)
	}
	return eligible, nil
}

// EnqueueNotificationForDeviceIDsTx enqueues zero-content op="notify"
// mobilepush.deliver jobs (PoolIO, MaxAttempts: 5) for each device ID inside an
// active WriteTx.
func (s *Service) EnqueueNotificationForDeviceIDsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	deviceIDs []string,
	ref webpush.NotificationRef,
	dedupeKey string,
) (int, error) {
	if !s.Enabled() || s.jobs == nil || len(deviceIDs) == 0 {
		return 0, nil
	}
	active, err := s.isActiveTx(ctx, q)
	if err != nil {
		return 0, err
	}
	if !active {
		return 0, nil
	}
	if err := ref.Payload().Validate(); err != nil {
		return 0, err
	}

	enqueued := 0
	for _, devID := range deviceIDs {
		payload := deliverJobPayload{
			DeviceID:   devID,
			Op:         wire.OpNotify,
			EventType:  ref.EventType,
			Reference:  ref.Reference,
			CollapseID: ref.CollapseID,
		}
		if err := payload.validate(); err != nil {
			return enqueued, err
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			return enqueued, fmt.Errorf("mobilepush: marshal deliver job payload: %w", err)
		}
		var jobDedupe string
		if dedupeKey != "" {
			jobDedupe = "mobilepush:" + devID + ":" + dedupeKey
		}
		if _, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
			WorkspaceID: workspaceID,
			Pool:        jobs.PoolIO,
			Kind:        JobKindDeliver,
			DedupeKey:   jobDedupe,
			Payload:     raw,
			MaxAttempts: deliverMaxAttempts,
		}); err != nil {
			return enqueued, fmt.Errorf("mobilepush: enqueue deliver job: %w", err)
		}
		enqueued++
	}
	return enqueued, nil
}

func (s *Service) isActiveTx(ctx context.Context, q *sqlcgen.Queries) (bool, error) {
	if !s.Enabled() {
		return false, nil
	}
	st, err := loadStateTx(ctx, q)
	if err != nil {
		return false, err
	}
	if st.RelayInstanceID == "" || st.RevokedAt != nil {
		return false, nil
	}
	return s.hasSigningKeyTx(ctx, q)
}

func (s *Service) runDeliverJob(ctx context.Context, rc jobs.RunContext) error {
	if !s.Enabled() {
		return nil
	}
	var payload deliverJobPayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil {
		return jobs.Permanent(fmt.Errorf("mobilepush: decode deliver job payload: %w", err))
	}
	if err := payload.validate(); err != nil {
		return jobs.Permanent(err)
	}

	privKey, relayInstanceID, err := s.SigningKeyAndInstanceID(ctx)
	if err != nil {
		if errors.Is(err, ErrEnrollmentRequired) || errors.Is(err, ErrInstanceRevoked) {
			return nil
		}
		return err
	}
	defer clear(privKey)

	device, err := s.store.Queries().GetActiveMobilePushDevice(ctx, sqlcgen.GetActiveMobilePushDeviceParams{
		WorkspaceID: rc.Job.WorkspaceID,
		ID:          payload.DeviceID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("mobilepush: load active device: %w", err)
	}

	if payload.Op == wire.OpDismiss && device.Platform != wire.PlatformAndroid {
		return nil
	}

	if device.Platform == wire.PlatformIOS && payload.Op == wire.OpSweep {
		if lastSweep, ok := parseNullTime(device.LastSweepPushAt); ok {
			nextAllowed := lastSweep.Add(IOSSweepCooldown)
			now := s.clock.Now().UTC()
			if now.Before(nextAllowed) {
				return jobs.Defer(nextAllowed.Sub(now), nil)
			}
		}
	}

	var (
		badge  *int
		ttlPtr *int
	)
	if payload.Op == wire.OpNotify {
		badgeMode, today := s.resolveWorkspacePrefsForDevice(ctx, device)
		var alreadyResolved bool
		if err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			refRow, rerr := q.GetPushNotificationRef(ctx, sqlcgen.GetPushNotificationRefParams{
				WorkspaceID: device.WorkspaceID,
				Reference:   payload.Reference,
			})
			if errors.Is(rerr, sql.ErrNoRows) {
				alreadyResolved = true
				return nil
			}
			if rerr != nil {
				return fmt.Errorf("mobilepush: load push notification ref: %w", rerr)
			}
			resolved, ierr := webpush.IsRefResolved(ctx, q, refRow, today)
			if ierr != nil {
				return fmt.Errorf("mobilepush: pre-send resolution check: %w", ierr)
			}
			if resolved {
				alreadyResolved = true
				return nil
			}
			if device.Platform == wire.PlatformIOS && badgeMode == "count" {
				count, berr := webpush.ComputeWorkspaceBadgeCount(ctx, q, device.WorkspaceID, badgeMode, today)
				if berr != nil {
					return fmt.Errorf("mobilepush: compute workspace badge count: %w", berr)
				}
				badge = &count
			}
			return nil
		}); err != nil {
			return err
		}
		if alreadyResolved {
			return nil
		}
		ttl := ttlForEventType(payload.EventType)
		ttlPtr = &ttl
	}

	plainToken, err := s.crypto.DecryptForUser(ctx, device.UserID, device.ID, mobilePushTokenCryptoPurpose, device.TokenCipher)
	if err != nil {
		if errors.Is(err, crypto.ErrDEKNotFound) {
			_ = s.deleteDeviceAfterRelayGone(ctx, device)
			return nil
		}
		return jobs.Permanent(fmt.Errorf("mobilepush: decrypt device token: %w", err))
	}
	defer clear(plainToken)

	req := wire.SendPushRequest{
		RelayInstanceID: relayInstanceID,
		Op:              payload.Op,
		Platform:        device.Platform,
		DeviceToken:     string(plainToken),
		AppID:           device.AppID,
		APNsEnvironment: wire.NormalizeAPNsEnv(device.Platform, device.ApnsEnvironment),
		EventType:       payload.EventType,
		Reference:       payload.Reference,
		CollapseID:      payload.CollapseID,
		Badge:           badge,
		TTLSeconds:      ttlPtr,
	}

	_, sendErr := s.relay.SendPush(ctx, privKey, req)
	if sendErr == nil {
		nowStr := db.FormatTime(s.clock.Now().UTC())
		switch {
		case payload.Op == wire.OpNotify:
			if uerr := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return q.TouchMobilePushDeviceLastPush(ctx, sqlcgen.TouchMobilePushDeviceLastPushParams{
					LastPushAt:  sql.NullString{String: nowStr, Valid: true},
					WorkspaceID: device.WorkspaceID,
					ID:          device.ID,
				})
			}); uerr != nil {
				s.logger.WarnContext(ctx, "failed to update mobile push device timestamp after 2xx send",
					"device_id", device.ID,
					"op", payload.Op,
					"error", uerr,
				)
			}
		case device.Platform == wire.PlatformIOS && payload.Op == wire.OpSweep:
			if uerr := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return q.TouchMobilePushDeviceLastSweepPush(ctx, sqlcgen.TouchMobilePushDeviceLastSweepPushParams{
					LastSweepPushAt: sql.NullString{String: nowStr, Valid: true},
					WorkspaceID:     device.WorkspaceID,
					ID:              device.ID,
				})
			}); uerr != nil {
				s.logger.WarnContext(ctx, "failed to update mobile push device timestamp after 2xx send",
					"device_id", device.ID,
					"op", payload.Op,
					"error", uerr,
				)
			}
		}
		return nil
	}

	return s.handleDeliverSendError(ctx, device, relayInstanceID, payload.Op, sendErr)
}

func (s *Service) handleDeliverSendError(
	ctx context.Context,
	device sqlcgen.MobilePushDevice,
	relayInstanceID string,
	op string,
	sendErr error,
) error {
	switch {
	case IsDeviceUnregistered(sendErr), IsDeviceRebound(sendErr):
		if derr := s.deleteDeviceAfterRelayGone(ctx, device); derr != nil {
			s.logger.WarnContext(ctx, "failed to delete stale mobile push device after relay 410",
				"device_id", device.ID,
				"op", op,
				"error", derr,
			)
		} else {
			s.logger.InfoContext(ctx, "removed mobile push device after relay 410",
				"device_id", device.ID,
				"platform", device.Platform,
				"error", sendErr,
			)
		}
		return nil

	case IsDeviceNotRegistered(sendErr):
		var (
			changed bool
			change  wsync.Change
		)
		if merr := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			changed = false
			updated, err := q.MarkMobilePushDeviceNeedsReregister(ctx, sqlcgen.MarkMobilePushDeviceNeedsReregisterParams{
				WorkspaceID: device.WorkspaceID,
				ID:          device.ID,
				TokenHash:   device.TokenHash,
			})
			if err != nil || updated == 0 {
				return err
			}
			change, err = s.appendPushDeviceChangeTx(ctx, q, device.WorkspaceID, device.ID, wsync.OpUpsert)
			if err != nil {
				return err
			}
			changed = true
			return nil
		}); merr != nil {
			s.logger.WarnContext(ctx, "failed to mark mobile push device needs_reregister after relay 410",
				"device_id", device.ID,
				"error", merr,
			)
		} else {
			if changed {
				s.notifyWorkspaceChanges([]wsync.Change{change})
			}
			s.logger.InfoContext(ctx, "marked mobile push device needs_reregister after relay 410 device_not_registered",
				"device_id", device.ID,
				"platform", device.Platform,
			)
		}
		return nil

	case IsInstanceRevoked(sendErr):
		s.handleRelayRevoked(ctx, sendErr)
		return nil

	case IsInstanceNotFound(sendErr):
		_, reErr := s.HandleInstanceNotFound(ctx, relayInstanceID)
		if reErr != nil && !errors.Is(reErr, ErrInstanceRevoked) && !errors.Is(reErr, ErrEnrollmentRequired) {
			return fmt.Errorf("mobilepush: auto-re-enroll after 404 during %s: %w", op, reErr)
		}
		return nil

	case IsRetryableRelayError(sendErr):
		var rerr *RelayError
		if errors.As(sendErr, &rerr) && rerr.RetryAfter > 0 {
			return jobs.RetryAfter(rerr.RetryAfter, sendErr)
		}
		return sendErr

	default:
		return jobs.Permanent(sendErr)
	}
}

// deleteDeviceAfterRelayGone removes the mobile_push_devices row when its
// stored token_hash still matches device.TokenHash and clears the trigger-
// inserted mobile_push_unregister_outbox entry in the same WriteTx so the
// Instance does not send a redundant unregister call for a binding the relay
// already deleted or rebound.
func (s *Service) deleteDeviceAfterRelayGone(ctx context.Context, device sqlcgen.MobilePushDevice) error {
	var (
		changed bool
		change  wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changed = false
		deleted, err := q.DeleteMobilePushDeviceIfTokenHashMatches(ctx, sqlcgen.DeleteMobilePushDeviceIfTokenHashMatchesParams{
			WorkspaceID: device.WorkspaceID,
			ID:          device.ID,
			TokenHash:   device.TokenHash,
		})
		if err != nil {
			return err
		}
		if deleted > 0 {
			if _, err := q.DeleteMobilePushUnregisterOutboxByToken(ctx, sqlcgen.DeleteMobilePushUnregisterOutboxByTokenParams{
				Platform:  device.Platform,
				TokenHash: device.TokenHash,
			}); err != nil {
				return err
			}
			change, err = s.appendPushDeviceChangeTx(ctx, q, device.WorkspaceID, device.ID, wsync.OpDelete)
			if err != nil {
				return err
			}
			changed = true
		}
		return nil
	})
	if err != nil {
		return err
	}
	if changed {
		s.notifyWorkspaceChanges([]wsync.Change{change})
	}
	return nil
}

func (s *Service) resolveWorkspacePrefsForDevice(ctx context.Context, device sqlcgen.MobilePushDevice) (badgeMode, today string) {
	badgeMode = "dot"
	tz := ""
	if s.workspacePrefsFn != nil {
		prefs, err := s.workspacePrefsFn(ctx, device.WorkspaceID)
		if err != nil {
			s.logger.WarnContext(ctx, "failed to load Workspace preferences for mobile push delivery; using defaults",
				"workspace_id", device.WorkspaceID,
				"device_id", device.ID,
				"error", err,
			)
		} else {
			if prefs.BadgeMode != "" {
				badgeMode = prefs.BadgeMode
			}
			tz = strings.TrimSpace(prefs.Timezone)
		}
	}
	if tz == "" {
		tz = s.fallbackTimezone(ctx, device.WorkspaceID)
	}
	if tz == "" {
		tz = strings.TrimSpace(device.Timezone)
	}
	loc := calendar.ResolveReminderZone(tz)
	today = s.clock.Now().UTC().In(loc).Format("2006-01-02")
	return badgeMode, today
}

func ttlForEventType(eventType string) int {
	switch eventType {
	case wire.EventTypeCalendarReminder, wire.EventTypeTaskReminder:
		return wire.DefaultReminderTTLSeconds
	default:
		return wire.DefaultMailTTLSeconds
	}
}

func parseNullTime(ns sql.NullString) (time.Time, bool) {
	if !ns.Valid || strings.TrimSpace(ns.String) == "" {
		return time.Time{}, false
	}
	ts, err := time.Parse(time.RFC3339Nano, ns.String)
	if err != nil {
		return time.Time{}, false
	}
	return ts.UTC(), true
}

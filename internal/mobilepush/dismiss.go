package mobilepush

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

const (
	// AndroidDismissBurstThreshold is the maximum number of resolved items in a
	// single dismissal event that enqueue individual Android NORMAL op="dismiss"
	// pushes. Bursts strictly above this threshold (>10) coalesce into a single
	// Android NORMAL op="sweep" push.
	AndroidDismissBurstThreshold = 10
)

// EnqueueDismissalsTx enqueues cross-device dismissal pushes inside an active
// WriteTx for every eligible (active user, active registration, enabled, OS
// notifications on) mobile device in workspaceID:
//
//   - Android devices: immediate NORMAL op="dismiss" per collapse_id, or one
//     coalesced NORMAL op="sweep" when len(collapseIDs) > 10.
//   - iOS devices: ID-free op="sweep" (apns-expiration: 0) rate-limited to once
//     per 20 minutes per device, scheduling one deduped trailing-edge sweep at
//     last_sweep_push_at + 20m when resolutions arrive inside the cooldown window.
func (s *Service) EnqueueDismissalsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	collapseIDs []string,
	resolvedAt time.Time,
) (int, error) {
	if !s.Enabled() || s.jobs == nil || workspaceID == "" || len(collapseIDs) == 0 {
		return 0, nil
	}
	active, err := s.isActiveTx(ctx, q)
	if err != nil {
		return 0, err
	}
	if !active {
		return 0, nil
	}

	validCIDs := make([]string, 0, len(collapseIDs))
	seen := make(map[string]struct{}, len(collapseIDs))
	for _, cid := range collapseIDs {
		if err := wire.ValidateCollapseID(cid); err != nil {
			continue
		}
		if _, dup := seen[cid]; dup {
			continue
		}
		seen[cid] = struct{}{}
		validCIDs = append(validCIDs, cid)
	}
	if len(validCIDs) == 0 {
		return 0, nil
	}

	devices, err := q.ListActiveMobilePushDevicesByWorkspace(ctx, workspaceID)
	if err != nil {
		return 0, fmt.Errorf("mobilepush: list active devices for dismissal: %w", err)
	}
	if len(devices) == 0 {
		return 0, nil
	}

	now := resolvedAt.UTC()
	if resolvedAt.IsZero() {
		now = s.clock.Now().UTC()
	}

	total := 0
	for _, dev := range devices {
		switch dev.Platform {
		case wire.PlatformAndroid:
			n, err := s.enqueueAndroidDismissalTx(ctx, q, workspaceID, dev.ID, validCIDs, now)
			total += n
			if err != nil {
				return total, err
			}
		case wire.PlatformIOS:
			n, err := s.enqueueIOSSweepTx(ctx, q, workspaceID, dev, now)
			total += n
			if err != nil {
				return total, err
			}
		}
	}
	return total, nil
}

func (s *Service) enqueueAndroidDismissalTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	deviceID string,
	collapseIDs []string,
	now time.Time,
) (int, error) {
	if len(collapseIDs) > AndroidDismissBurstThreshold {
		return s.enqueueAndroidSweepTx(ctx, q, workspaceID, deviceID, now)
	}
	enqueued := 0
	for _, cid := range collapseIDs {
		dedupeKey := "mobilepush:dismiss:" + deviceID + ":" + cid
		added, err := s.enqueueDeliverIfAbsentTx(ctx, q, workspaceID, dedupeKey, now, deliverJobPayload{
			DeviceID:   deviceID,
			Op:         wire.OpDismiss,
			CollapseID: cid,
		})
		if err != nil {
			return enqueued, err
		}
		if added {
			enqueued++
		}
	}
	return enqueued, nil
}

func (s *Service) enqueueAndroidSweepTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	deviceID string,
	now time.Time,
) (int, error) {
	primaryKey := "mobilepush:sweep:android:" + deviceID
	status, exists, err := activeJobStatusByDedupeKeyTx(ctx, q, workspaceID, primaryKey)
	if err != nil {
		return 0, err
	}
	if exists && status == string(jobs.StatusQueued) {
		return 0, nil
	}
	dedupeKey := primaryKey
	if exists && status == string(jobs.StatusRunning) {
		dedupeKey = "mobilepush:sweep:android:next:" + deviceID
	}
	added, err := s.enqueueDeliverIfAbsentTx(ctx, q, workspaceID, dedupeKey, now, deliverJobPayload{
		DeviceID: deviceID,
		Op:       wire.OpSweep,
	})
	if err != nil {
		return 0, err
	}
	if added {
		return 1, nil
	}
	return 0, nil
}

func (s *Service) enqueueIOSSweepTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	device sqlcgen.MobilePushDevice,
	now time.Time,
) (int, error) {
	nowKey := "mobilepush:sweep:ios:now:" + device.ID
	trailingKey := "mobilepush:sweep:ios:trailing:" + device.ID

	if lastSweep, ok := parseNullTime(device.LastSweepPushAt); ok {
		flushAt := lastSweep.Add(IOSSweepCooldown)
		if now.Before(flushAt) {
			added, err := s.enqueueDeliverIfAbsentTx(ctx, q, workspaceID, trailingKey, flushAt, deliverJobPayload{
				DeviceID: device.ID,
				Op:       wire.OpSweep,
			})
			if err != nil {
				return 0, err
			}
			if added {
				return 1, nil
			}
			return 0, nil
		}
	}

	// Outside cooldown (or no prior sweep yet). Check whether an immediate or
	// trailing-edge sweep is already queued or running so we never double-send
	// nor miss a resolution that committed while a sweep was mid-flight.
	nowStatus, nowExists, err := activeJobStatusByDedupeKeyTx(ctx, q, workspaceID, nowKey)
	if err != nil {
		return 0, err
	}
	trailingStatus, trailingExists, err := activeJobStatusByDedupeKeyTx(ctx, q, workspaceID, trailingKey)
	if err != nil {
		return 0, err
	}
	if (nowExists && nowStatus == string(jobs.StatusQueued)) ||
		(trailingExists && trailingStatus == string(jobs.StatusQueued)) {
		return 0, nil
	}
	if (nowExists && nowStatus == string(jobs.StatusRunning)) ||
		(trailingExists && trailingStatus == string(jobs.StatusRunning)) {
		added, err := s.enqueueDeliverIfAbsentTx(ctx, q, workspaceID, trailingKey, now.Add(IOSSweepCooldown), deliverJobPayload{
			DeviceID: device.ID,
			Op:       wire.OpSweep,
		})
		if err != nil {
			return 0, err
		}
		if added {
			return 1, nil
		}
		return 0, nil
	}

	added, err := s.enqueueDeliverIfAbsentTx(ctx, q, workspaceID, nowKey, now, deliverJobPayload{
		DeviceID: device.ID,
		Op:       wire.OpSweep,
	})
	if err != nil {
		return 0, err
	}
	if added {
		return 1, nil
	}
	return 0, nil
}

func activeJobStatusByDedupeKeyTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	dedupeKey string,
) (status string, exists bool, err error) {
	row, err := q.GetActiveJobByDedupeKey(ctx, sqlcgen.GetActiveJobByDedupeKeyParams{
		Column1:   workspaceID,
		DedupeKey: sql.NullString{String: dedupeKey, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("mobilepush: check active dismissal job %q: %w", dedupeKey, err)
	}
	return row.Status, true, nil
}

func (s *Service) enqueueDeliverIfAbsentTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	dedupeKey string,
	runAt time.Time,
	payload deliverJobPayload,
) (bool, error) {
	if err := payload.validate(); err != nil {
		return false, err
	}
	if dedupeKey != "" {
		_, exists, err := activeJobStatusByDedupeKeyTx(ctx, q, workspaceID, dedupeKey)
		if err != nil {
			return false, err
		}
		if exists {
			return false, nil
		}
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return false, fmt.Errorf("mobilepush: marshal dismissal deliver payload: %w", err)
	}
	if _, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Pool:        jobs.PoolIO,
		Kind:        JobKindDeliver,
		DedupeKey:   dedupeKey,
		Payload:     raw,
		MaxAttempts: deliverMaxAttempts,
		RunAt:       runAt.UTC(),
	}); err != nil {
		return false, fmt.Errorf("mobilepush: enqueue dismissal deliver job: %w", err)
	}
	return true, nil
}

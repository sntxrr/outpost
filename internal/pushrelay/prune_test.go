package pushrelay_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

func seedActiveDevice(t *testing.T, st *pushrelay.Store, instID, platform, rawToken string) string {
	t.Helper()
	ctx := context.Background()
	tokHash := wire.SHA256Hex(rawToken)
	devKey := mustNewES256Pub(t)
	res, err := st.BeginDeviceRegistration(ctx, pushrelay.DeviceRegistrationParams{
		RelayInstanceID:    instID,
		Platform:           platform,
		TokenHash:          tokHash,
		AppID:              "com.tumbleweedlabs.outpost",
		APNsEnvironment:    wire.NormalizeAPNsEnv(platform, ""),
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    devKey,
		KeyCounter:         1,
		ChallengeTTL:       15 * time.Minute,
	})
	if err != nil {
		t.Fatalf("BeginDeviceRegistration(%s) error = %v", rawToken, err)
	}
	if err := st.VerifyDeviceChallenge(ctx, instID, platform, tokHash, wire.DeviceKeyAlgES256, devKey, res.ChallengeNonce); err != nil {
		t.Fatalf("VerifyDeviceChallenge(%s) error = %v", rawToken, err)
	}
	return tokHash
}

func TestPrunerLoopDeterministicExpiryAndTombstonePreservation(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC))
	st := openTestStore(t, fc)

	// 1. Active Instance with two devices (one stays active, one goes idle >90d).
	activeInst, err := st.EnrollInstance(ctx, mustNewEd25519Pub(t), "1.0.5", "")
	if err != nil {
		t.Fatalf("EnrollInstance(active) error = %v", err)
	}
	idleDevHash := seedActiveDevice(t, st, activeInst.RelayInstanceID, wire.PlatformIOS, "idle-ios-token")
	freshDevHash := seedActiveDevice(t, st, activeInst.RelayInstanceID, wire.PlatformAndroid, "fresh-android-token")

	// 2. Quiet Instance with a device binding (both must be pruned after 30d).
	quietInst, err := st.EnrollInstance(ctx, mustNewEd25519Pub(t), "1.0.4", "")
	if err != nil {
		t.Fatalf("EnrollInstance(quiet) error = %v", err)
	}
	quietDevHash := seedActiveDevice(t, st, quietInst.RelayInstanceID, wire.PlatformIOS, "quiet-ios-token")

	// 3. Revoked Instance (tombstone must be preserved past 30d).
	revokedInst, err := st.EnrollInstance(ctx, mustNewEd25519Pub(t), "1.0.4", "")
	if err != nil {
		t.Fatalf("EnrollInstance(revoked) error = %v", err)
	}
	if err := st.RevokeInstance(ctx, revokedInst.RelayInstanceID, "abuse"); err != nil {
		t.Fatalf("RevokeInstance() error = %v", err)
	}

	runs := make(chan pushrelay.PruneResult, 16)
	pruner, err := pushrelay.NewPruner(pushrelay.PrunerConfig{
		Store:          st,
		Clock:          fc,
		Interval:       24 * time.Hour,
		DeviceMaxAge:   pushrelay.DefaultDeviceMaxAge,
		InstanceMaxAge: pushrelay.DefaultInstanceMaxAge,
		OnRun: func(res pushrelay.PruneResult, err error) {
			if err != nil {
				t.Errorf("unexpected prune error: %v", err)
				return
			}
			runs <- res
		},
	})
	if err != nil {
		t.Fatalf("NewPruner() error = %v", err)
	}

	stop := pruner.Start(ctx)
	defer stop()

	// Advance 20 days and keep activeInst alive with a heartbeat.
	fc.Advance(20 * 24 * time.Hour)
	res := <-runs
	if res.InstancesPruned != 0 || res.DevicesPruned != 0 {
		t.Fatalf("20d prune unexpectedly removed items: %+v", res)
	}
	if err := st.UpdateHeartbeat(ctx, activeInst.RelayInstanceID, "1.0.5"); err != nil {
		t.Fatalf("UpdateHeartbeat(20d) error = %v", err)
	}

	// Advance 11 more days (total 31d): quietInst is >30d quiet and must be pruned along with its device.
	fc.Advance(11 * 24 * time.Hour)
	res = <-runs
	if res.InstancesPruned != 1 {
		t.Fatalf("31d InstancesPruned = %d, want 1", res.InstancesPruned)
	}
	if _, err := st.GetInstance(ctx, quietInst.RelayInstanceID); !errors.Is(err, pushrelay.ErrInstanceNotFound) {
		t.Fatalf("quietInst should be pruned after 30d, got err = %v", err)
	}
	// Quiet Instance's device binding must also have cascaded away.
	quietState, _, err := st.LookupDeviceForSend(ctx, quietInst.RelayInstanceID, wire.PlatformIOS, quietDevHash)
	if err != nil || quietState != pushrelay.SendTargetNotRegistered {
		t.Fatalf("quietInst device should be gone after instance prune, got state=%v err=%v", quietState, err)
	}
	// Revoked Instance tombstone must survive past 30d.
	revokedGot, err := st.GetInstance(ctx, revokedInst.RelayInstanceID)
	if err != nil || !revokedGot.IsRevoked() {
		t.Fatalf("revokedInst tombstone must survive 30d prune, got %+v err=%v", revokedGot, err)
	}
	// Unrevoking an Instance that stayed revoked past 30d refreshes last_seen_at
	// so the next prune pass does not immediately delete it.
	if err := st.UnrevokeInstance(ctx, revokedInst.RelayInstanceID); err != nil {
		t.Fatalf("UnrevokeInstance() error = %v", err)
	}
	fc.Advance(24 * time.Hour) // day 32
	_ = <-runs
	if _, err := st.GetInstance(ctx, revokedInst.RelayInstanceID); err != nil {
		t.Fatalf("unrevoked instance should survive immediate prune pass, got err = %v", err)
	}
	// Re-revoke so the remainder of the test only tracks activeInst's 90d device expiry.
	if err := st.RevokeInstance(ctx, revokedInst.RelayInstanceID, "re-revoked"); err != nil {
		t.Fatalf("re-RevokeInstance() error = %v", err)
	}

	// Keep activeInst heartbeating every 20 days (starting at day 31) and touch
	// freshDevHash at day 51; leave idleDevHash untouched until >90d.
	if err := st.UpdateHeartbeat(ctx, activeInst.RelayInstanceID, "1.0.5"); err != nil {
		t.Fatalf("UpdateHeartbeat(31d) error = %v", err)
	}
	fc.Advance(20 * 24 * time.Hour) // day 51
	_ = <-runs
	if err := st.UpdateHeartbeat(ctx, activeInst.RelayInstanceID, "1.0.5"); err != nil {
		t.Fatalf("UpdateHeartbeat(51d) error = %v", err)
	}
	if err := st.TouchDeviceActivity(ctx, activeInst.RelayInstanceID, freshDevHash); err != nil {
		t.Fatalf("TouchDeviceActivity(51d) error = %v", err)
	}

	fc.Advance(20 * 24 * time.Hour) // day 71
	_ = <-runs
	if err := st.UpdateHeartbeat(ctx, activeInst.RelayInstanceID, "1.0.5"); err != nil {
		t.Fatalf("UpdateHeartbeat(71d) error = %v", err)
	}

	// At day 71, idleDevHash is still <90d and must remain active.
	idleState, _, err := st.LookupDeviceForSend(ctx, activeInst.RelayInstanceID, wire.PlatformIOS, idleDevHash)
	if err != nil || idleState != pushrelay.SendTargetActive {
		t.Fatalf("idleDevHash at 71d = %v (err=%v), want Active", idleState, err)
	}

	// Advance 20 more days (day 91): idleDevHash (>90d) is pruned, freshDevHash (40d) stays active.
	fc.Advance(20 * 24 * time.Hour)
	res = <-runs
	if res.DevicesPruned != 1 {
		t.Fatalf("91d DevicesPruned = %d, want 1", res.DevicesPruned)
	}
	idleState, _, err = st.LookupDeviceForSend(ctx, activeInst.RelayInstanceID, wire.PlatformIOS, idleDevHash)
	if err != nil || idleState != pushrelay.SendTargetNotRegistered {
		t.Fatalf("idleDevHash at 91d = %v (err=%v), want NotRegistered", idleState, err)
	}
	freshState, _, err := st.LookupDeviceForSend(ctx, activeInst.RelayInstanceID, wire.PlatformAndroid, freshDevHash)
	if err != nil || freshState != pushrelay.SendTargetActive {
		t.Fatalf("freshDevHash at 91d = %v (err=%v), want Active", freshState, err)
	}

	// Stopping pruner cleanly deregisters its FakeClock ticker.
	stop()
	if active := fc.ActiveTimers(); active != 0 {
		t.Fatalf("ActiveTimers after stop = %d, want 0", active)
	}
}

func TestNewPrunerRequiresStore(t *testing.T) {
	t.Parallel()
	if _, err := pushrelay.NewPruner(pushrelay.PrunerConfig{}); err == nil {
		t.Fatal("expected error when Store is nil")
	}
}

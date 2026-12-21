package pushrelay_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

func openTestStore(t *testing.T, clk clock.Clock) *pushrelay.Store {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "push-relay.db")
	st, err := pushrelay.OpenStore(context.Background(), pushrelay.StoreOptions{
		DBPath: dbPath,
		Clock:  clk,
	})
	if err != nil {
		t.Fatalf("OpenStore() error = %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func mustNewEd25519Pub(t *testing.T) string {
	t.Helper()
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey() error = %v", err)
	}
	return wire.EncodeEd25519PublicKey(pub)
}

func mustNewES256Pub(t *testing.T) string {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("ecdsa.GenerateKey() error = %v", err)
	}
	enc, err := wire.EncodeES256PublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatalf("EncodeES256PublicKey() error = %v", err)
	}
	return enc
}

func TestStoreInstanceLifecycleAndNotices(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))
	st := openTestStore(t, fc)

	inst, err := st.EnrollInstance(ctx, mustNewEd25519Pub(t), "1.0.4", "admin@example.com")
	if err != nil {
		t.Fatalf("EnrollInstance() error = %v", err)
	}
	if !strings.HasPrefix(inst.RelayInstanceID, wire.PrefixRelayInstance) {
		t.Fatalf("unexpected relay_instance_id = %q", inst.RelayInstanceID)
	}

	// Publish 7 notices; heartbeat must cap to 5 most recent and count runes (not bytes) for <=500 chars.
	if err := st.PublishNotice(ctx, "too-long", strings.Repeat("x", wire.MaxNoticeTextLen+1)); err == nil {
		t.Fatal("expected PublishNotice >500 chars to fail")
	}
	// 500 multi-byte runes (each 4 bytes -> 2000 bytes) must be accepted.
	if err := st.PublishNotice(ctx, "utf8-ok", strings.Repeat("🚀", wire.MaxNoticeTextLen)); err != nil {
		t.Fatalf("expected 500-rune UTF-8 notice to succeed, got %v", err)
	}
	_ = st.RetireNotice(ctx, "utf8-ok")
	for i := 1; i <= 7; i++ {
		fc.Advance(time.Minute)
		id := "ntc_" + string(rune('0'+i))
		if err := st.PublishNotice(ctx, id, "Notice "+string(rune('0'+i))); err != nil {
			t.Fatalf("PublishNotice(%s) error = %v", id, err)
		}
	}

	fc.Advance(time.Hour)
	if err := st.UpdateHeartbeat(ctx, inst.RelayInstanceID, "1.0.5"); err != nil {
		t.Fatalf("UpdateHeartbeat() error = %v", err)
	}
	got, err := st.GetInstance(ctx, inst.RelayInstanceID)
	if err != nil {
		t.Fatalf("GetInstance() error = %v", err)
	}
	if got.OutpostVersion != "1.0.5" {
		t.Fatalf("OutpostVersion = %q, want 1.0.5", got.OutpostVersion)
	}
	if !got.LastSeenAt.Equal(fc.Now()) {
		t.Fatalf("LastSeenAt = %v, want %v", got.LastSeenAt, fc.Now())
	}

	notices, err := st.ListActiveNotices(ctx)
	if err != nil {
		t.Fatalf("ListActiveNotices() error = %v", err)
	}
	if len(notices) != wire.MaxNotices {
		t.Fatalf("len(notices) = %d, want %d", len(notices), wire.MaxNotices)
	}
	if notices[0].ID != "ntc_7" || notices[4].ID != "ntc_3" {
		t.Fatalf("unexpected notice order: %+v", notices)
	}

	// Revoke & unrevoke. Also confirm revoked key cannot re-enroll and survives 30-day pruning.
	if err := st.RevokeInstance(ctx, inst.RelayInstanceID, "abuse"); err != nil {
		t.Fatalf("RevokeInstance() error = %v", err)
	}
	got, err = st.GetInstance(ctx, inst.RelayInstanceID)
	if err != nil {
		t.Fatalf("GetInstance() error = %v", err)
	}
	if !got.IsRevoked() || got.RevokedReason != "abuse" {
		t.Fatalf("expected revoked instance, got %+v", got)
	}
	if _, err := st.EnrollInstance(ctx, got.PublicKeyEd25519, "1.0.5", ""); !errors.Is(err, pushrelay.ErrInstanceRevoked) {
		t.Fatalf("re-enroll with revoked key err = %v, want ErrInstanceRevoked", err)
	}
	fc.Advance(40 * 24 * time.Hour)
	if _, err := st.Prune(ctx, 90*24*time.Hour, 30*24*time.Hour); err != nil {
		t.Fatalf("Prune() error = %v", err)
	}
	if _, err := st.GetInstance(ctx, inst.RelayInstanceID); err != nil {
		t.Fatalf("revoked instance should survive 30-day inactivity prune, got err = %v", err)
	}

	if err := st.UnrevokeInstance(ctx, inst.RelayInstanceID); err != nil {
		t.Fatalf("UnrevokeInstance() error = %v", err)
	}
	got, err = st.GetInstance(ctx, inst.RelayInstanceID)
	if err != nil {
		t.Fatalf("GetInstance() error = %v", err)
	}
	if got.IsRevoked() {
		t.Fatalf("expected unrevoked instance, got %+v", got)
	}
}

func TestStoreDeviceRegistrationChallengesTakeoverAndRebound(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))
	st := openTestStore(t, fc)

	instA, err := st.EnrollInstance(ctx, mustNewEd25519Pub(t), "1.0.4", "")
	if err != nil {
		t.Fatalf("EnrollInstance(A) error = %v", err)
	}
	instB, err := st.EnrollInstance(ctx, mustNewEd25519Pub(t), "1.0.4", "")
	if err != nil {
		t.Fatalf("EnrollInstance(B) error = %v", err)
	}
	instC, err := st.EnrollInstance(ctx, mustNewEd25519Pub(t), "1.0.4", "")
	if err != nil {
		t.Fatalf("EnrollInstance(C) error = %v", err)
	}

	tokenHash := wire.SHA256Hex("raw-device-token-secret")
	keyA := mustNewES256Pub(t)
	keyB := mustNewES256Pub(t)

	// Initial register on Instance A requires challenge.
	regRes, err := st.BeginDeviceRegistration(ctx, pushrelay.DeviceRegistrationParams{
		RelayInstanceID:    instA.RelayInstanceID,
		Platform:           wire.PlatformIOS,
		TokenHash:          tokenHash,
		AppID:              "com.tumbleweedlabs.outpost",
		APNsEnvironment:    wire.APNsEnvProduction,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    keyA,
		KeyCounter:         1,
		ChallengeTTL:       15 * time.Minute,
	})
	if err != nil {
		t.Fatalf("BeginDeviceRegistration(A) error = %v", err)
	}
	if regRes.Status != wire.DeviceStatusPendingChallenge || regRes.ChallengeNonce == "" {
		t.Fatalf("expected pending_challenge with nonce, got %+v", regRes)
	}

	// Before verify, send lookup for A says not_registered.
	state, _, err := st.LookupDeviceForSend(ctx, instA.RelayInstanceID, wire.PlatformIOS, tokenHash)
	if err != nil {
		t.Fatalf("LookupDeviceForSend() error = %v", err)
	}
	if state != pushrelay.SendTargetNotRegistered {
		t.Fatalf("state before verify = %v, want NotRegistered", state)
	}

	// Wrong instance cannot verify A's challenge.
	if err := st.VerifyDeviceChallenge(ctx, instB.RelayInstanceID, wire.PlatformIOS, tokenHash, wire.DeviceKeyAlgES256, keyA, regRes.ChallengeNonce); !errors.Is(err, pushrelay.ErrChallengeInvalid) {
		t.Fatalf("VerifyDeviceChallenge(wrong instance) err = %v, want ErrChallengeInvalid", err)
	}

	// Instance A verifies cleanly.
	if err := st.VerifyDeviceChallenge(ctx, instA.RelayInstanceID, wire.PlatformIOS, tokenHash, wire.DeviceKeyAlgES256, keyA, regRes.ChallengeNonce); err != nil {
		t.Fatalf("VerifyDeviceChallenge(A) error = %v", err)
	}

	// Same Instance + same key + non-increasing counter rejected.
	_, err = st.BeginDeviceRegistration(ctx, pushrelay.DeviceRegistrationParams{
		RelayInstanceID:    instA.RelayInstanceID,
		Platform:           wire.PlatformIOS,
		TokenHash:          tokenHash,
		AppID:              "com.tumbleweedlabs.outpost",
		APNsEnvironment:    wire.APNsEnvProduction,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    keyA,
		KeyCounter:         1,
		ChallengeTTL:       15 * time.Minute,
	})
	if !errors.Is(err, pushrelay.ErrStaleKeyCounter) {
		t.Fatalf("stale key_counter err = %v, want ErrStaleKeyCounter", err)
	}

	// Same Instance + same key + higher counter stays active without challenge.
	regRes2, err := st.BeginDeviceRegistration(ctx, pushrelay.DeviceRegistrationParams{
		RelayInstanceID:    instA.RelayInstanceID,
		Platform:           wire.PlatformIOS,
		TokenHash:          tokenHash,
		AppID:              "com.tumbleweedlabs.outpost",
		APNsEnvironment:    wire.APNsEnvProduction,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    keyA,
		KeyCounter:         2,
		ChallengeTTL:       15 * time.Minute,
	})
	if err != nil {
		t.Fatalf("re-register same key error = %v", err)
	}
	if regRes2.Status != wire.DeviceStatusActive || regRes2.ChallengeNonce != "" {
		t.Fatalf("expected direct active status, got %+v", regRes2)
	}

	// Cross-instance takeover by B triggers challenge while keeping A active until B verifies.
	takeoverRes, err := st.BeginDeviceRegistration(ctx, pushrelay.DeviceRegistrationParams{
		RelayInstanceID:    instB.RelayInstanceID,
		Platform:           wire.PlatformIOS,
		TokenHash:          tokenHash,
		AppID:              "com.tumbleweedlabs.outpost",
		APNsEnvironment:    wire.APNsEnvProduction,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    keyB,
		KeyCounter:         1,
		ChallengeTTL:       15 * time.Minute,
	})
	if err != nil {
		t.Fatalf("takeover register(B) error = %v", err)
	}
	if !takeoverRes.IsTakeover || takeoverRes.Status != wire.DeviceStatusPendingChallenge {
		t.Fatalf("expected pending takeover, got %+v", takeoverRes)
	}

	// While B's challenge is pending, A is still active.
	state, _, err = st.LookupDeviceForSend(ctx, instA.RelayInstanceID, wire.PlatformIOS, tokenHash)
	if err != nil || state != pushrelay.SendTargetActive {
		t.Fatalf("expected A still active during pending takeover, got state=%v err=%v", state, err)
	}

	// B verifies -> B becomes active, A becomes rebound, C stays not_registered.
	if err := st.VerifyDeviceChallenge(ctx, instB.RelayInstanceID, wire.PlatformIOS, tokenHash, wire.DeviceKeyAlgES256, keyB, takeoverRes.ChallengeNonce); err != nil {
		t.Fatalf("VerifyDeviceChallenge(B) error = %v", err)
	}

	stateA, _, err := st.LookupDeviceForSend(ctx, instA.RelayInstanceID, wire.PlatformIOS, tokenHash)
	if err != nil || stateA != pushrelay.SendTargetRebound {
		t.Fatalf("A state after takeover = %v (err=%v), want Rebound", stateA, err)
	}
	stateB, _, err := st.LookupDeviceForSend(ctx, instB.RelayInstanceID, wire.PlatformIOS, tokenHash)
	if err != nil || stateB != pushrelay.SendTargetActive {
		t.Fatalf("B state after takeover = %v (err=%v), want Active", stateB, err)
	}
	stateC, _, err := st.LookupDeviceForSend(ctx, instC.RelayInstanceID, wire.PlatformIOS, tokenHash)
	if err != nil || stateC != pushrelay.SendTargetNotRegistered {
		t.Fatalf("C state = %v (err=%v), want NotRegistered", stateC, err)
	}

	// Unregister by wrong instance does not remove B's binding.
	if err := st.UnregisterDevice(ctx, instC.RelayInstanceID, wire.PlatformIOS, tokenHash); err != nil {
		t.Fatalf("UnregisterDevice(C) error = %v", err)
	}
	stateB, _, err = st.LookupDeviceForSend(ctx, instB.RelayInstanceID, wire.PlatformIOS, tokenHash)
	if err != nil || stateB != pushrelay.SendTargetActive {
		t.Fatalf("B should remain active after C unregister, got state=%v err=%v", stateB, err)
	}

	// Unregister by B removes B's binding.
	if err := st.UnregisterDevice(ctx, instB.RelayInstanceID, wire.PlatformIOS, tokenHash); err != nil {
		t.Fatalf("UnregisterDevice(B) error = %v", err)
	}
	stateB, _, err = st.LookupDeviceForSend(ctx, instB.RelayInstanceID, wire.PlatformIOS, tokenHash)
	if err != nil || stateB != pushrelay.SendTargetNotRegistered {
		t.Fatalf("B should be NotRegistered after unregister, got state=%v err=%v", stateB, err)
	}
}

func TestStoreTakeoverLimitsAndPruning(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))
	st := openTestStore(t, fc)

	instA, _ := st.EnrollInstance(ctx, mustNewEd25519Pub(t), "1.0.4", "")
	instB, _ := st.EnrollInstance(ctx, mustNewEd25519Pub(t), "1.0.4", "")

	// Seed 12 active tokens on instA so instB can attempt takeovers across hours.
	tokens := make([]string, 12)
	for i := range tokens {
		tokens[i] = wire.SHA256Hex("tok-" + string(rune('a'+i)))
		k := mustNewES256Pub(t)
		res, err := st.BeginDeviceRegistration(ctx, pushrelay.DeviceRegistrationParams{
			RelayInstanceID:    instA.RelayInstanceID,
			Platform:           wire.PlatformAndroid,
			TokenHash:          tokens[i],
			AppID:              "com.tumbleweedlabs.outpost",
			DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
			DevicePublicKey:    k,
			KeyCounter:         1,
			ChallengeTTL:       15 * time.Minute,
		})
		if err != nil {
			t.Fatalf("seed register %d error = %v", i, err)
		}
		if err := st.VerifyDeviceChallenge(ctx, instA.RelayInstanceID, wire.PlatformAndroid, tokens[i], wire.DeviceKeyAlgES256, k, res.ChallengeNonce); err != nil {
			t.Fatalf("seed verify %d error = %v", i, err)
		}
	}

	attemptTakeover := func(idx int) (pushrelay.DeviceRegistrationResult, error) {
		return st.BeginDeviceRegistration(ctx, pushrelay.DeviceRegistrationParams{
			RelayInstanceID:    instB.RelayInstanceID,
			Platform:           wire.PlatformAndroid,
			TokenHash:          tokens[idx],
			AppID:              "com.tumbleweedlabs.outpost",
			DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
			DevicePublicKey:    mustNewES256Pub(t),
			KeyCounter:         1,
			ChallengeTTL:       15 * time.Minute,
		})
	}

	// 3 takeovers in hour 0 succeed; 4th is rate-limited (3/hr).
	for i := 0; i < 3; i++ {
		res, err := attemptTakeover(i)
		if err != nil {
			t.Fatalf("takeover %d error = %v", i, err)
		}
		if res.TakeoverCount24h != i+1 {
			t.Fatalf("TakeoverCount24h = %d, want %d", res.TakeoverCount24h, i+1)
		}
	}
	var rlErr *pushrelay.RateLimitError
	if _, err := attemptTakeover(3); !errors.As(err, &rlErr) || rlErr.RetryAfter <= 0 {
		t.Fatalf("4th takeover in 1h err = %v, want RateLimitError with RetryAfter > 0", err)
	}

	// Advance 61 minutes: next 3 succeed; 6th total in 24h reports TakeoverCount24h == 6 (>5 spike threshold).
	fc.Advance(61 * time.Minute)
	for i := 3; i < 6; i++ {
		res, err := attemptTakeover(i)
		if err != nil {
			t.Fatalf("takeover %d error = %v", i, err)
		}
		if i == 5 && res.TakeoverCount24h != 6 {
			t.Fatalf("6th takeover count24h = %d, want 6", res.TakeoverCount24h)
		}
	}

	// Advance 61 minutes: 7, 8, 9 succeed.
	fc.Advance(61 * time.Minute)
	for i := 6; i < 9; i++ {
		if _, err := attemptTakeover(i); err != nil {
			t.Fatalf("takeover %d error = %v", i, err)
		}
	}

	// Advance 61 minutes: 10th succeeds; 11th hits 10/day limit.
	fc.Advance(61 * time.Minute)
	if _, err := attemptTakeover(9); err != nil {
		t.Fatalf("10th takeover error = %v", err)
	}
	if _, err := attemptTakeover(10); !errors.As(err, &rlErr) || rlErr.RetryAfter <= 0 {
		t.Fatalf("11th takeover in 24h err = %v, want RateLimitError", err)
	}

	// Pruning: keep instA alive via heartbeat while instB goes quiet >30d.
	fc.Advance(20 * 24 * time.Hour)
	if err := st.UpdateHeartbeat(ctx, instA.RelayInstanceID, "1.0.4"); err != nil {
		t.Fatalf("heartbeat A error = %v", err)
	}
	fc.Advance(15 * 24 * time.Hour) // instB is now 35d quiet; instA is 15d since heartbeat.

	pruned, err := st.Prune(ctx, 90*24*time.Hour, 30*24*time.Hour)
	if err != nil {
		t.Fatalf("Prune() error = %v", err)
	}
	if pruned.InstancesPruned != 1 {
		t.Fatalf("InstancesPruned = %d, want 1", pruned.InstancesPruned)
	}
	if _, err := st.GetInstance(ctx, instB.RelayInstanceID); !errors.Is(err, pushrelay.ErrInstanceNotFound) {
		t.Fatalf("instB should be pruned, err = %v", err)
	}
	if _, err := st.GetInstance(ctx, instA.RelayInstanceID); err != nil {
		t.Fatalf("instA should still exist, err = %v", err)
	}

	// Advance another 80 days (devices >90d inactive) while heartbeating instA every 20 days.
	for range 4 {
		fc.Advance(20 * 24 * time.Hour)
		if err := st.UpdateHeartbeat(ctx, instA.RelayInstanceID, "1.0.4"); err != nil {
			t.Fatalf("heartbeat A error = %v", err)
		}
	}
	pruned2, err := st.Prune(ctx, 90*24*time.Hour, 30*24*time.Hour)
	if err != nil {
		t.Fatalf("Prune(2) error = %v", err)
	}
	if pruned2.DevicesPruned != 12 {
		t.Fatalf("DevicesPruned = %d, want 12", pruned2.DevicesPruned)
	}
}

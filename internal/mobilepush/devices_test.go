package mobilepush_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"database/sql"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

type captureUpstreamSender struct {
	mu       sync.Mutex
	messages []pushrelay.UpstreamMessage
}

func (c *captureUpstreamSender) Send(_ context.Context, msg pushrelay.UpstreamMessage) error {
	c.mu.Lock()
	c.messages = append(c.messages, msg)
	c.mu.Unlock()
	return nil
}

func (c *captureUpstreamSender) lastChallenge() (pushrelay.UpstreamMessage, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := len(c.messages) - 1; i >= 0; i-- {
		if c.messages[i].Op == wire.OpChallenge {
			return c.messages[i], true
		}
	}
	return pushrelay.UpstreamMessage{}, false
}

type deviceHarness struct {
	svc        *mobilepush.Service
	store      *db.Store
	crypto     *crypto.Service
	clock      *clock.FakeClock
	cfg        atomic.Pointer[config.Config]
	relayStore *pushrelay.Store
	relayReqs  *atomic.Int64
	upstream   *captureUpstreamSender
}

func newDeviceHarness(t *testing.T) *deviceHarness {
	t.Helper()
	clk := clock.NewFake(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))
	relayStore, err := pushrelay.OpenStore(t.Context(), pushrelay.StoreOptions{
		DBPath: filepath.Join(t.TempDir(), "relay.db"),
		Clock:  clk,
	})
	if err != nil {
		t.Fatalf("pushrelay.OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = relayStore.Close() })

	upstream := &captureUpstreamSender{}
	relaySrv := pushrelay.NewServer(pushrelay.ServerConfig{
		Store:  relayStore,
		Clock:  clk,
		Sender: upstream,
	})
	var reqCount atomic.Int64
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqCount.Add(1)
		relaySrv.ServeHTTP(w, r)
	}))
	t.Cleanup(tlsSrv.Close)

	caPath := filepath.Join(t.TempDir(), "relay-ca.pem")
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tlsSrv.Certificate().Raw})
	if err := os.WriteFile(caPath, pemBytes, 0o600); err != nil {
		t.Fatalf("write relay CA file: %v", err)
	}

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     tlsSrv.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": caPath,
		},
	})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}

	store := dbtest.Open(t, db.OpenOptions{Clock: clk})
	ring, err := crypto.GenerateMasterKey("k1")
	if err != nil {
		t.Fatalf("GenerateMasterKey: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(t.Context()); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}

	h := &deviceHarness{
		store:      store,
		crypto:     cryptoSvc,
		clock:      clk,
		relayStore: relayStore,
		relayReqs:  &reqCount,
		upstream:   upstream,
	}
	h.cfg.Store(cfg)

	svc, err := mobilepush.NewService(mobilepush.Options{
		Store:  store,
		Crypto: cryptoSvc,
		Config: func() *config.Config { return h.cfg.Load() },
		ApplyConfig: func(next *config.Config) {
			h.cfg.Store(next)
		},
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error {
			return nil
		},
		Clock:          clk,
		OutpostVersion: "1.2.3-test",
	})
	if err != nil {
		t.Fatalf("mobilepush.NewService: %v", err)
	}
	t.Cleanup(svc.Close)
	h.svc = svc
	return h
}

type seededMobileUser struct {
	userID      string
	workspaceID string
	familyID    string
	principal   *authctx.Principal
}

func (h *deviceHarness) seedMobileUser(t *testing.T, email, username, clientID, deviceName string) seededMobileUser {
	t.Helper()
	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + strings.TrimPrefix(userID, "usr_")
	u, err := uuid.NewV7()
	if err != nil {
		t.Fatalf("uuid.NewV7: %v", err)
	}
	familyID := "oaf_" + u.String()
	nowStr := db.FormatTime(h.clock.Now().UTC())

	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID:           userID,
			Email:        email,
			Username:     username,
			DisplayName:  username,
			PasswordHash: sql.NullString{String: "hash", Valid: true},
			IsAdmin:      0,
			Status:       "active",
			StorageSlug:  username,
			CreatedAt:    nowStr,
			UpdatedAt:    nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID:        wsID,
			UserID:    userID,
			CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		if err := h.crypto.EnsureUserDEKTx(ctx, q, userID); err != nil {
			return err
		}
		return q.InsertOAuthFamily(ctx, sqlcgen.InsertOAuthFamilyParams{
			ID:             familyID,
			ClientID:       clientID,
			UserID:         userID,
			CreatedAt:      nowStr,
			DeviceName:     deviceName,
			DevicePlatform: "ios",
			AppVersion:     "1.0.0",
		})
	}); err != nil {
		t.Fatalf("seedMobileUser(%s): %v", username, err)
	}

	return seededMobileUser{
		userID:      userID,
		workspaceID: wsID,
		familyID:    familyID,
		principal: &authctx.Principal{
			UserID:        userID,
			WorkspaceID:   wsID,
			AuthKind:      authctx.AuthKindOAuthBearer,
			OAuthFamilyID: familyID,
			Scopes:        []string{auth.ScopeRead, auth.ScopeWrite},
		},
	}
}

func (h *deviceHarness) enroll(t *testing.T) string {
	t.Helper()
	st, err := h.svc.Enroll(t.Context(), adminPrincipal(), nil, "127.0.0.1")
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if st.RelayInstanceID == nil || *st.RelayInstanceID == "" {
		t.Fatalf("Enroll returned empty RelayInstanceID: %+v", st)
	}
	return *st.RelayInstanceID
}

func newTestDeviceKey(t *testing.T) (*ecdsa.PrivateKey, string) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("ecdsa.GenerateKey: %v", err)
	}
	pub, err := wire.EncodeES256PublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatalf("EncodeES256PublicKey: %v", err)
	}
	return priv, pub
}

func signedRegisterInput(t *testing.T, priv *ecdsa.PrivateKey, pub, platform, token, appID, apnsEnv, label string, counter uint64) mobilepush.RegisterDeviceInput {
	t.Helper()
	payload := wire.DeviceRegisterSigningPayload(platform, wire.SHA256Hex(token), appID, counter)
	sig, err := wire.SignES256(priv, payload)
	if err != nil {
		t.Fatalf("SignES256(register): %v", err)
	}
	return mobilepush.RegisterDeviceInput{
		Platform:           platform,
		DeviceToken:        token,
		AppID:              appID,
		APNsEnvironment:    apnsEnv,
		DeviceLabel:        label,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    pub,
		KeyCounter:         counter,
		DeviceSignature:    sig,
		Timezone:           "America/Los_Angeles",
	}
}

func signedVerifyInput(t *testing.T, priv *ecdsa.PrivateKey, pub, nonce, token, instanceIDHash string) mobilepush.VerifyDeviceInput {
	t.Helper()
	payload := wire.DeviceChallengeSigningPayload(nonce, wire.SHA256Hex(token), instanceIDHash)
	sig, err := wire.SignES256(priv, payload)
	if err != nil {
		t.Fatalf("SignES256(challenge): %v", err)
	}
	return mobilepush.VerifyDeviceInput{
		ChallengeNonce:     nonce,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    pub,
		DeviceSignature:    sig,
	}
}

func TestMobilePushDeviceRegisterVerifyPatchDeleteAndOutbox(t *testing.T) {
	t.Parallel()
	h := newDeviceHarness(t)
	alice := h.seedMobileUser(t, "alice@example.test", "alice", auth.ClientIDMobile, "Alice iPhone")
	priv, pub := newTestDeviceKey(t)
	const rawToken = "apns-secret-token-alice-01"
	const appID = "com.tumbleweedlabs.outpost"

	// Disabled / unenrolled Instance returns ErrDisabled without contacting relay.
	if _, err := h.svc.RegisterDevice(t.Context(), alice.principal, signedRegisterInput(
		t, priv, pub, wire.PlatformIOS, rawToken, appID, wire.APNsEnvProduction, "", 1,
	)); !errors.Is(err, mobilepush.ErrDisabled) {
		t.Fatalf("RegisterDevice while disabled err = %v, want ErrDisabled", err)
	}
	if got := h.relayReqs.Load(); got != 0 {
		t.Fatalf("relay requests while disabled = %d, want 0", got)
	}

	relayInstID := h.enroll(t)

	// Session auth and non-mobile OAuth clients are rejected with ErrMobileOAuthRequired.
	sessionPrincipal := &authctx.Principal{UserID: alice.userID, WorkspaceID: alice.workspaceID, AuthKind: authctx.AuthKindSession, TokenID: "ses_1"}
	if _, err := h.svc.RegisterDevice(t.Context(), sessionPrincipal, signedRegisterInput(
		t, priv, pub, wire.PlatformIOS, rawToken, appID, wire.APNsEnvProduction, "", 1,
	)); !errors.Is(err, mobilepush.ErrMobileOAuthRequired) {
		t.Fatalf("RegisterDevice with session err = %v, want ErrMobileOAuthRequired", err)
	}

	// Register device -> pending challenge with exact relay_instance_id_hash.
	regRes, err := h.svc.RegisterDevice(t.Context(), alice.principal, signedRegisterInput(
		t, priv, pub, wire.PlatformIOS, rawToken, appID, wire.APNsEnvProduction, "", 1,
	))
	if err != nil {
		t.Fatalf("RegisterDevice: %v", err)
	}
	if !id.IsValid(id.PrefixMobilePushDevice, regRes.Device.ID) {
		t.Fatalf("device ID = %q, want valid mpd_ UUIDv7", regRes.Device.ID)
	}
	if !regRes.ChallengePending || regRes.Device.RegistrationState != mobilepush.RegistrationStatePending {
		t.Fatalf("register result = %+v, want pending challenge", regRes)
	}
	if regRes.RelayInstanceIDHash != wire.SHA256Hex(relayInstID) {
		t.Fatalf("relay_instance_id_hash = %q, want %q", regRes.RelayInstanceIDHash, wire.SHA256Hex(relayInstID))
	}
	if regRes.Device.DeviceLabel != "Alice iPhone" || !regRes.Device.Current || !regRes.Device.Enabled || !regRes.Device.OSNotificationsEnabled {
		t.Fatalf("unexpected registered device defaults: %+v", regRes.Device)
	}

	// Verify raw token is encrypted at rest (never stored in plaintext).
	var tokenCipher, tokenHash string
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT token_cipher, token_hash FROM mobile_push_devices WHERE id = ?`, regRes.Device.ID,
	).Scan(&tokenCipher, &tokenHash); err != nil {
		t.Fatalf("read stored mobile_push_devices: %v", err)
	}
	if strings.Contains(tokenCipher, rawToken) {
		t.Fatal("token_cipher contains plaintext device token")
	}
	if tokenHash != wire.SHA256Hex(rawToken) {
		t.Fatalf("token_hash = %q, want %q", tokenHash, wire.SHA256Hex(rawToken))
	}

	chalMsg, ok := h.upstream.lastChallenge()
	if !ok || chalMsg.ChallengeNonce == "" || chalMsg.InstanceIDHash != regRes.RelayInstanceIDHash {
		t.Fatalf("captured challenge = (%+v, ok=%v), want valid challenge", chalMsg, ok)
	}

	// Verify device transitions pending -> active.
	verified, err := h.svc.VerifyDevice(t.Context(), alice.principal, regRes.Device.ID, signedVerifyInput(
		t, priv, pub, chalMsg.ChallengeNonce, rawToken, chalMsg.InstanceIDHash,
	))
	if err != nil {
		t.Fatalf("VerifyDevice: %v", err)
	}
	if verified.RegistrationState != mobilepush.RegistrationStateActive || !verified.Current {
		t.Fatalf("verified device = %+v, want active + current", verified)
	}

	// Patch device updates enabled, os_notifications_enabled, device_label, timezone, and touches last_seen_at.
	h.clock.Advance(5 * time.Minute)
	enabledFalse := false
	osFalse := false
	newLabel := "Alice iPhone 16 Pro"
	newTZ := "Europe/London"
	patched, err := h.svc.PatchDevice(t.Context(), sessionPrincipal, regRes.Device.ID, mobilepush.PatchDeviceInput{
		Enabled:                &enabledFalse,
		OSNotificationsEnabled: &osFalse,
		DeviceLabel:            &newLabel,
		Timezone:               &newTZ,
	})
	if err != nil {
		t.Fatalf("PatchDevice: %v", err)
	}
	if patched.Enabled || patched.OSNotificationsEnabled || patched.DeviceLabel != newLabel || patched.Timezone != newTZ {
		t.Fatalf("patched device = %+v", patched)
	}
	if patched.LastSeenAt == nil || !patched.LastSeenAt.Equal(h.clock.Now().UTC()) {
		t.Fatalf("patched LastSeenAt = %v, want %v", patched.LastSeenAt, h.clock.Now().UTC())
	}

	// Delete device -> AFTER DELETE trigger inserts outbox row -> DrainUnregisterOutbox unregisters on relay.
	if err := h.svc.DeleteDevice(t.Context(), sessionPrincipal, regRes.Device.ID); err != nil {
		t.Fatalf("DeleteDevice: %v", err)
	}
	outboxCount, err := h.store.Queries().CountMobilePushUnregisterOutbox(t.Context())
	if err != nil {
		t.Fatalf("CountMobilePushUnregisterOutbox: %v", err)
	}
	if outboxCount != 1 {
		t.Fatalf("outbox count after DeleteDevice = %d, want 1", outboxCount)
	}
	if err := h.svc.DrainUnregisterOutbox(t.Context()); err != nil {
		t.Fatalf("DrainUnregisterOutbox: %v", err)
	}
	outboxCount, err = h.store.Queries().CountMobilePushUnregisterOutbox(t.Context())
	if err != nil {
		t.Fatalf("CountMobilePushUnregisterOutbox after drain: %v", err)
	}
	if outboxCount != 0 {
		t.Fatalf("outbox count after DrainUnregisterOutbox = %d, want 0", outboxCount)
	}
	state, _, err := h.relayStore.LookupDeviceForSend(t.Context(), relayInstID, wire.PlatformIOS, wire.SHA256Hex(rawToken))
	if err != nil {
		t.Fatalf("relay LookupDeviceForSend: %v", err)
	}
	if state != pushrelay.SendTargetNotRegistered {
		t.Fatalf("relay binding state after unregister drain = %v, want SendTargetNotRegistered", state)
	}
}

func TestMobilePushSameInstanceUserAToUserBTokenReplacement(t *testing.T) {
	t.Parallel()
	h := newDeviceHarness(t)
	relayInstID := h.enroll(t)

	alice := h.seedMobileUser(t, "alice@example.test", "alice", auth.ClientIDMobile, "Shared Phone (Alice)")
	bob := h.seedMobileUser(t, "bob@example.test", "bob", auth.ClientIDMobile, "Shared Phone (Bob)")

	privA, pubA := newTestDeviceKey(t)
	privB, pubB := newTestDeviceKey(t)
	const sharedToken = "fcm-shared-device-token-001"
	const appID = "com.tumbleweedlabs.outpost"

	// User A registers and verifies the shared device token.
	regA, err := h.svc.RegisterDevice(t.Context(), alice.principal, signedRegisterInput(
		t, privA, pubA, wire.PlatformAndroid, sharedToken, appID, "", "Alice Pixel", 1,
	))
	if err != nil {
		t.Fatalf("RegisterDevice(Alice): %v", err)
	}
	chalA, ok := h.upstream.lastChallenge()
	if !ok {
		t.Fatal("missing challenge for Alice")
	}
	if _, err := h.svc.VerifyDevice(t.Context(), alice.principal, regA.Device.ID, signedVerifyInput(
		t, privA, pubA, chalA.ChallengeNonce, sharedToken, chalA.InstanceIDHash,
	)); err != nil {
		t.Fatalf("VerifyDevice(Alice): %v", err)
	}

	// User B signs in on the SAME phone and registers the SAME token_hash.
	regB, err := h.svc.RegisterDevice(t.Context(), bob.principal, signedRegisterInput(
		t, privB, pubB, wire.PlatformAndroid, sharedToken, appID, "", "Bob Pixel", 1,
	))
	if err != nil {
		t.Fatalf("RegisterDevice(Bob): %v", err)
	}
	chalB, ok := h.upstream.lastChallenge()
	if !ok {
		t.Fatal("missing challenge for Bob")
	}
	if _, err := h.svc.VerifyDevice(t.Context(), bob.principal, regB.Device.ID, signedVerifyInput(
		t, privB, pubB, chalB.ChallengeNonce, sharedToken, chalB.InstanceIDHash,
	)); err != nil {
		t.Fatalf("VerifyDevice(Bob): %v", err)
	}

	// Alice's stale row MUST be deleted; Bob's row owns the token_hash.
	aliceDevices, err := h.svc.ListDevices(t.Context(), alice.workspaceID, alice.familyID)
	if err != nil {
		t.Fatalf("ListDevices(Alice): %v", err)
	}
	if len(aliceDevices) != 0 {
		t.Fatalf("Alice still has %d devices after User B replaced token_hash, want 0", len(aliceDevices))
	}
	bobDevices, err := h.svc.ListDevices(t.Context(), bob.workspaceID, bob.familyID)
	if err != nil {
		t.Fatalf("ListDevices(Bob): %v", err)
	}
	if len(bobDevices) != 1 || bobDevices[0].ID != regB.Device.ID || bobDevices[0].RegistrationState != mobilepush.RegistrationStateActive {
		t.Fatalf("Bob devices = %+v, want 1 active device %s", bobDevices, regB.Device.ID)
	}

	// Outbox MUST NOT unregister Bob's newly bound token on the relay!
	outboxCount, err := h.store.Queries().CountMobilePushUnregisterOutbox(t.Context())
	if err != nil {
		t.Fatalf("CountMobilePushUnregisterOutbox: %v", err)
	}
	if outboxCount != 0 {
		t.Fatalf("outbox count after User A -> User B replacement = %d, want 0", outboxCount)
	}
	if err := h.svc.DrainUnregisterOutbox(t.Context()); err != nil {
		t.Fatalf("DrainUnregisterOutbox: %v", err)
	}
	state, _, err := h.relayStore.LookupDeviceForSend(t.Context(), relayInstID, wire.PlatformAndroid, wire.SHA256Hex(sharedToken))
	if err != nil {
		t.Fatalf("relay LookupDeviceForSend: %v", err)
	}
	if state != pushrelay.SendTargetActive {
		t.Fatalf("relay binding state after User B replacement = %v, want SendTargetActive", state)
	}
}

func TestMobilePushReenrollMarksNeedsReregisterAnd90DayPrune(t *testing.T) {
	t.Parallel()
	h := newDeviceHarness(t)
	firstRelayID := h.enroll(t)

	alice := h.seedMobileUser(t, "alice@example.test", "alice", auth.ClientIDMobile, "Alice Phone")
	bob := h.seedMobileUser(t, "bob@example.test", "bob", auth.ClientIDMobile, "Bob Phone")
	privA, pubA := newTestDeviceKey(t)
	privB, pubB := newTestDeviceKey(t)

	regA, err := h.svc.RegisterDevice(t.Context(), alice.principal, signedRegisterInput(
		t, privA, pubA, wire.PlatformIOS, "tok-alice-prune", "com.tumbleweedlabs.outpost", wire.APNsEnvProduction, "Alice Phone", 1,
	))
	if err != nil {
		t.Fatalf("RegisterDevice(Alice): %v", err)
	}
	chalA, _ := h.upstream.lastChallenge()
	if _, err := h.svc.VerifyDevice(t.Context(), alice.principal, regA.Device.ID, signedVerifyInput(
		t, privA, pubA, chalA.ChallengeNonce, "tok-alice-prune", chalA.InstanceIDHash,
	)); err != nil {
		t.Fatalf("VerifyDevice(Alice): %v", err)
	}

	regB, err := h.svc.RegisterDevice(t.Context(), bob.principal, signedRegisterInput(
		t, privB, pubB, wire.PlatformAndroid, "tok-bob-prune", "com.tumbleweedlabs.outpost", "", "Bob Phone", 1,
	))
	if err != nil {
		t.Fatalf("RegisterDevice(Bob): %v", err)
	}
	chalB, _ := h.upstream.lastChallenge()
	if _, err := h.svc.VerifyDevice(t.Context(), bob.principal, regB.Device.ID, signedVerifyInput(
		t, privB, pubB, chalB.ChallengeNonce, "tok-bob-prune", chalB.InstanceIDHash,
	)); err != nil {
		t.Fatalf("VerifyDevice(Bob): %v", err)
	}

	// Seed one stale browser subscription and one fresh browser subscription.
	createdOld := db.FormatTime(h.clock.Now().UTC())
	staleSubID := id.MustNew(id.PrefixPushSub)
	freshSubID := id.MustNew(id.PrefixPushSub)
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertPushSubscription(ctx, sqlcgen.InsertPushSubscriptionParams{
			ID: staleSubID, UserID: alice.userID, WorkspaceID: alice.workspaceID,
			SessionID: "ses_old", Endpoint: "https://fcm.googleapis.com/fcm/send/old",
			KeysCipher: "cipher", DeviceLabel: "Old Browser", CreatedAt: createdOld, Timezone: "UTC",
		}); err != nil {
			return err
		}
		_, err := q.InsertPushSubscription(ctx, sqlcgen.InsertPushSubscriptionParams{
			ID: freshSubID, UserID: bob.userID, WorkspaceID: bob.workspaceID,
			SessionID: "ses_fresh", Endpoint: "https://fcm.googleapis.com/fcm/send/fresh",
			KeysCipher: "cipher", DeviceLabel: "Fresh Browser", CreatedAt: createdOld, Timezone: "UTC",
		})
		return err
	}); err != nil {
		t.Fatalf("seed browser subscriptions: %v", err)
	}

	// 1. Simulate 31-day relay inactivity prune -> heartbeat observes 404 -> auto-re-enroll marks all mobile devices needs_reregister.
	h.clock.Advance(31 * 24 * time.Hour)
	if _, err := h.relayStore.Prune(t.Context(), 90*24*time.Hour, 30*24*time.Hour); err != nil {
		t.Fatalf("relayStore.Prune: %v", err)
	}
	if err := h.svc.RunHeartbeat(t.Context()); err != nil {
		t.Fatalf("RunHeartbeat(404): %v", err)
	}
	st, err := h.svc.Status(t.Context())
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if st.RelayInstanceID == nil || *st.RelayInstanceID == firstRelayID {
		t.Fatalf("expected new relay_instance_id after 404 re-enroll, got %+v", st)
	}
	aliceList, err := h.svc.ListDevices(t.Context(), alice.workspaceID, alice.familyID)
	if err != nil || len(aliceList) != 1 || aliceList[0].RegistrationState != mobilepush.RegistrationStateNeedsReregister {
		t.Fatalf("Alice devices after 404 re-enroll = (%+v, %v), want needs_reregister", aliceList, err)
	}

	// 2. Keep Bob's mobile device and Bob's browser subscription active at day 50; leave Alice untouched past day 90.
	h.clock.Advance(19 * 24 * time.Hour) // total +50 days
	if err := h.svc.TouchLastSeenByFamily(t.Context(), bob.workspaceID, bob.familyID); err != nil {
		t.Fatalf("TouchLastSeenByFamily(Bob): %v", err)
	}
	if err := h.store.WriteQueries().TouchPushSubscriptionLastUsed(t.Context(), sqlcgen.TouchPushSubscriptionLastUsedParams{
		LastUsedAt:  sql.NullString{String: db.FormatTime(h.clock.Now().UTC()), Valid: true},
		WorkspaceID: bob.workspaceID,
		ID:          freshSubID,
	}); err != nil {
		t.Fatalf("TouchPushSubscriptionLastUsed: %v", err)
	}

	h.clock.Advance(41 * 24 * time.Hour) // total +91 days from Alice, +41 days from Bob
	prunedBrowsers, prunedMobile, err := h.svc.PruneInactivePushDevices(t.Context())
	if err != nil {
		t.Fatalf("PruneInactivePushDevices: %v", err)
	}
	if prunedBrowsers != 1 || prunedMobile != 1 {
		t.Fatalf("PruneInactivePushDevices = (browsers=%d, mobile=%d), want (1, 1)", prunedBrowsers, prunedMobile)
	}

	// Alice's mobile device & browser subscription are pruned; Bob's remain; outbox has Alice's token_hash queued by SQLite trigger.
	if devs, err := h.svc.ListDevices(t.Context(), alice.workspaceID, alice.familyID); err != nil || len(devs) != 0 {
		t.Fatalf("Alice mobile devices after 90d prune = (%+v, %v), want 0", devs, err)
	}
	if devs, err := h.svc.ListDevices(t.Context(), bob.workspaceID, bob.familyID); err != nil || len(devs) != 1 {
		t.Fatalf("Bob mobile devices after 90d prune = (%+v, %v), want 1", devs, err)
	}
	outboxRows, err := h.store.Queries().ListMobilePushUnregisterOutbox(t.Context(), 10)
	if err != nil {
		t.Fatalf("ListMobilePushUnregisterOutbox: %v", err)
	}
	if len(outboxRows) != 1 || outboxRows[0].Platform != wire.PlatformIOS || outboxRows[0].TokenHash != wire.SHA256Hex("tok-alice-prune") {
		t.Fatalf("outbox rows after 90d prune = %+v, want 1 row for tok-alice-prune", outboxRows)
	}
}

func TestMobilePushOutboxDropsPermanent4xxAndDrainsSubsequentRows(t *testing.T) {
	t.Parallel()
	clk := clock.NewFake(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))

	// Fake relay: enroll succeeds, first unregister returns 410 (non-retryable 4xx),
	// second unregister succeeds 200 OK.
	var unregCalls atomic.Int32
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/instances/enroll":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"relay_instance_id":"rli_123456789012345678901234"}`))
		case "/v1/devices/unregister":
			if unregCalls.Add(1) == 1 {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusGone)
				_, _ = w.Write([]byte(`{"error":"device_unregistered","message":"gone"}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(tlsSrv.Close)

	caPath := filepath.Join(t.TempDir(), "relay-ca.pem")
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tlsSrv.Certificate().Raw})
	if err := os.WriteFile(caPath, pemBytes, 0o600); err != nil {
		t.Fatalf("write CA: %v", err)
	}
	cfg, err := config.Resolve(config.Input{Env: map[string]string{
		"OUTPOST_MOBILE_PUSH_RELAY_URL":     tlsSrv.URL,
		"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": caPath,
	}})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	store := dbtest.Open(t, db.OpenOptions{Clock: clk})
	ring, err := crypto.GenerateMasterKey("k1")
	if err != nil {
		t.Fatalf("GenerateMasterKey: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(t.Context()); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}
	var cfgPtr atomic.Pointer[config.Config]
	cfgPtr.Store(cfg)
	svc, err := mobilepush.NewService(mobilepush.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Config:            func() *config.Config { return cfgPtr.Load() },
		ApplyConfig:       func(next *config.Config) { cfgPtr.Store(next) },
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil },
		Clock:             clk,
		OutpostVersion:    "1.2.3-test",
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(svc.Close)

	if _, err := svc.Enroll(t.Context(), adminPrincipal(), nil, "127.0.0.1"); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	// Insert two outbox rows directly; the first triggers permanent 410 and must be dropped so the second drains cleanly.
	nowStr := db.FormatTime(clk.Now().UTC())
	if _, err := store.Writer().ExecContext(t.Context(),
		`INSERT INTO mobile_push_unregister_outbox (platform, token_hash, created_at) VALUES (?, ?, ?), (?, ?, ?)`,
		wire.PlatformIOS, wire.SHA256Hex("poison-tok-1"), nowStr,
		wire.PlatformAndroid, wire.SHA256Hex("healthy-tok-2"), nowStr,
	); err != nil {
		t.Fatalf("insert outbox rows: %v", err)
	}

	if err := svc.DrainUnregisterOutbox(t.Context()); err != nil {
		t.Fatalf("DrainUnregisterOutbox: %v", err)
	}
	if got := unregCalls.Load(); got != 2 {
		t.Fatalf("unregister relay calls = %d, want 2 (poisoned row dropped, second row drained)", got)
	}
	remaining, err := store.Queries().CountMobilePushUnregisterOutbox(t.Context())
	if err != nil {
		t.Fatalf("CountMobilePushUnregisterOutbox: %v", err)
	}
	if remaining != 0 {
		t.Fatalf("remaining outbox rows = %d, want 0", remaining)
	}
}

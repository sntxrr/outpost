package app_test

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	mobilePushDevicesPath = "/api/v1/push/mobile/devices"
	pushDevicesPath       = "/api/v1/push/devices"
)

func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mobilePushDevicesPath + "/{id}/verify"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				aliceMob := pairMobileDeviceHTTP(t, f.ti, f.aliceCookie, "Alice Verify iPhone", "ios", "1.0.0", "")
				bobMob := pairMobileDeviceHTTP(t, f.ti, f.bobCookie, "Bob Verify Pixel", "android", "1.0.0", "")
				adminMob := pairMobileDeviceHTTP(t, f.ti, f.adminCookie, "Admin Verify iPhone", "ios", "1.0.0", "")

				priv, pub := newAppDeviceKey(t)
				devID := seedMobilePushDeviceRow(t, f.ti, f.alice.ID, f.alice.WorkspaceID, aliceMob.FamilyID, wire.PlatformIOS, "tok-iso-verify-"+t.Name(), "Alice Verify iPhone", pub, mobilepush.RegistrationStatePending)
				nonce := "nonce-isolation-verify-0123456789"
				sig, err := wire.SignES256(priv, wire.DeviceChallengeSigningPayload(nonce, wire.SHA256Hex("tok-iso-verify-"+t.Name()), wire.SHA256Hex("rli_iso")))
				if err != nil {
					t.Fatalf("SignES256: %v", err)
				}
				return isolationTarget{
					id: devID,
					payload: map[string]any{
						"challenge_nonce":       nonce,
						"device_public_key_alg": wire.DeviceKeyAlgES256,
						"device_public_key":     pub,
						"device_signature":      sig,
					},
					actorHeaders: map[*http.Cookie]map[string]string{
						f.aliceCookie: {"Authorization": "Bearer " + aliceMob.AccessToken},
						f.bobCookie:   {"Authorization": "Bearer " + bobMob.AccessToken},
						f.adminCookie: {"Authorization": "Bearer " + adminMob.AccessToken},
					},
					assertUnchanged: func(t *testing.T) {
						row, err := f.ti.DB.Queries().GetMobilePushDevice(t.Context(), sqlcgen.GetMobilePushDeviceParams{
							WorkspaceID: f.alice.WorkspaceID,
							ID:          devID,
						})
						if err != nil {
							t.Fatalf("GetMobilePushDevice: %v", err)
						}
						if row.RegistrationState != mobilepush.RegistrationStatePending {
							t.Fatalf("cross-Workspace verify mutated Alice's device state to %q", row.RegistrationState)
						}
					},
				}
			},
			// Shard fixture has mobile push disabled; Bob/Admin still get strict 404
			// while Alice's owning Bearer reaches the disabled check (403).
			// Full enrolled 200 OK + cross-Workspace/cross-family isolation is also
			// tested in TestMobilePushDeviceVerifyIsolationHTTP.
			allowed: http.StatusForbidden,
		},
		{http.MethodPatch, mobilePushDevicesPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				aliceMob := pairMobileDeviceHTTP(t, f.ti, f.aliceCookie, "Alice Patch iPhone", "ios", "1.0.0", "")
				_, pub := newAppDeviceKey(t)
				devID := seedMobilePushDeviceRow(t, f.ti, f.alice.ID, f.alice.WorkspaceID, aliceMob.FamilyID, wire.PlatformIOS, "tok-iso-patch-"+t.Name(), "Alice Patch iPhone", pub, mobilepush.RegistrationStateActive)
				return isolationTarget{
					id: devID,
					payload: map[string]any{
						"enabled":      false,
						"device_label": "Alice Renamed iPhone",
					},
					assertUnchanged: func(t *testing.T) {
						row, err := f.ti.DB.Queries().GetMobilePushDevice(t.Context(), sqlcgen.GetMobilePushDeviceParams{
							WorkspaceID: f.alice.WorkspaceID,
							ID:          devID,
						})
						if err != nil {
							t.Fatalf("GetMobilePushDevice: %v", err)
						}
						if row.Enabled != 1 || row.DeviceLabel != "Alice Patch iPhone" {
							t.Fatalf("cross-Workspace PATCH mutated Alice's device: %+v", row)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, mobilePushDevicesPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				aliceMob := pairMobileDeviceHTTP(t, f.ti, f.aliceCookie, "Alice Delete Pixel", "android", "1.0.0", "")
				_, pub := newAppDeviceKey(t)
				devID := seedMobilePushDeviceRow(t, f.ti, f.alice.ID, f.alice.WorkspaceID, aliceMob.FamilyID, wire.PlatformAndroid, "tok-iso-delete-"+t.Name(), "Alice Delete Pixel", pub, mobilepush.RegistrationStateActive)
				return isolationTarget{
					id: devID,
					assertUnchanged: func(t *testing.T) {
						if _, err := f.ti.DB.Queries().GetMobilePushDevice(t.Context(), sqlcgen.GetMobilePushDeviceParams{
							WorkspaceID: f.alice.WorkspaceID,
							ID:          devID,
						}); err != nil {
							t.Fatalf("cross-Workspace DELETE removed Alice's device %s: %v", devID, err)
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
	})
}

func newAppDeviceKey(t *testing.T) (*ecdsa.PrivateKey, string) {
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

func seedMobilePushDeviceRow(
	t *testing.T,
	ti *testutil.TestInstance,
	userID, workspaceID, familyID, platform, rawToken, label, pubKey, regState string,
) string {
	t.Helper()
	devID := id.MustNew(id.PrefixMobilePushDevice)
	cipher, err := ti.Instance.Crypto().EncryptWithExistingUserDEK(t.Context(), userID, devID, "mobile_push_device_token", []byte(rawToken))
	if err != nil {
		t.Fatalf("EncryptWithExistingUserDEK: %v", err)
	}
	apnsEnv := ""
	if platform == wire.PlatformIOS {
		apnsEnv = wire.APNsEnvProduction
	}
	nowStr := db.FormatTime(ti.Clock.Now().UTC())
	if err := ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.InsertMobilePushDevice(ctx, sqlcgen.InsertMobilePushDeviceParams{
			ID:                     devID,
			UserID:                 userID,
			WorkspaceID:            workspaceID,
			OauthFamilyID:          familyID,
			Platform:               platform,
			AppID:                  "com.tumbleweedlabs.outpost",
			ApnsEnvironment:        apnsEnv,
			DeviceLabel:            label,
			TokenCipher:            cipher,
			TokenHash:              wire.SHA256Hex(rawToken),
			DevicePublicKeyAlg:     wire.DeviceKeyAlgES256,
			DevicePublicKey:        pubKey,
			KeyCounter:             1,
			RegistrationState:      regState,
			Enabled:                1,
			OsNotificationsEnabled: 1,
			Timezone:               "UTC",
			CreatedAt:              nowStr,
			LastSeenAt:             sql.NullString{String: nowStr, Valid: true},
		})
		return err
	}); err != nil {
		t.Fatalf("seedMobilePushDeviceRow: %v", err)
	}
	return devID
}

func registerMobileDeviceHTTP(
	t *testing.T,
	ti *testutil.TestInstance,
	accessToken string,
	priv *ecdsa.PrivateKey,
	pub, platform, rawToken, appID, apnsEnv, label string,
	counter uint64,
) mobilepush.RegisterDeviceResult {
	t.Helper()
	sig, err := wire.SignES256(priv, wire.DeviceRegisterSigningPayload(platform, wire.SHA256Hex(rawToken), appID, counter))
	if err != nil {
		t.Fatalf("SignES256(register): %v", err)
	}
	payload := map[string]any{
		"platform":              platform,
		"device_token":          rawToken,
		"app_id":                appID,
		"device_label":          label,
		"device_public_key_alg": wire.DeviceKeyAlgES256,
		"device_public_key":     pub,
		"key_counter":           counter,
		"device_signature":      sig,
		"timezone":              "America/Los_Angeles",
	}
	if apnsEnv != "" {
		payload["apns_environment"] = apnsEnv
	}
	resp, body := doJSONReq(t, ti, http.MethodPost, mobilePushDevicesPath, payload, nil, map[string]string{
		"Authorization": "Bearer " + accessToken,
	})
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	var out mobilepush.RegisterDeviceResult
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode RegisterDeviceResult: %v (%s)", err, body)
	}
	return out
}

func verifyMobileDeviceHTTP(
	t *testing.T,
	ti *testutil.TestInstance,
	accessToken string,
	deviceID string,
	priv *ecdsa.PrivateKey,
	pub, nonce, rawToken, instanceIDHash string,
) mobilepush.Device {
	t.Helper()
	sig, err := wire.SignES256(priv, wire.DeviceChallengeSigningPayload(nonce, wire.SHA256Hex(rawToken), instanceIDHash))
	if err != nil {
		t.Fatalf("SignES256(challenge): %v", err)
	}
	resp, body := doJSONReq(t, ti, http.MethodPost, mobilePushDevicesPath+"/"+deviceID+"/verify", map[string]any{
		"challenge_nonce":       nonce,
		"device_public_key_alg": wire.DeviceKeyAlgES256,
		"device_public_key":     pub,
		"device_signature":      sig,
	}, nil, map[string]string{
		"Authorization": "Bearer " + accessToken,
	})
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var out mobilepush.Device
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode verify Device: %v (%s)", err, body)
	}
	return out
}

func TestMobilePushDeviceVerifyIsolationHTTP(t *testing.T) {
	t.Parallel()
	startTime := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	relayClock := clock.NewFake(startTime)
	relay := newAppLoopbackPushRelay(t, relayClock)

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     relay.server.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": relay.caFile,
		}),
	)
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	aliceMob1 := pairMobileDeviceHTTP(t, f.ti, f.aliceCookie, "Alice Phone 1", "ios", "1.0.0", "")
	aliceMob2 := pairMobileDeviceHTTP(t, f.ti, f.aliceCookie, "Alice Phone 2", "ios", "1.0.0", "")
	bobMob := pairMobileDeviceHTTP(t, f.ti, f.bobCookie, "Bob Pixel", "android", "1.0.0", "")
	adminMob := pairMobileDeviceHTTP(t, f.ti, f.adminCookie, "Admin iPhone", "ios", "1.0.0", "")

	priv, pub := newAppDeviceKey(t)
	const rawToken = "apns-verify-iso-token-01"
	reg := registerMobileDeviceHTTP(t, f.ti, aliceMob1.AccessToken, priv, pub, wire.PlatformIOS, rawToken, "com.tumbleweedlabs.outpost", wire.APNsEnvProduction, "Alice Phone 1", 1)
	chal, ok := relay.upstream.lastChallenge()
	if !ok {
		t.Fatal("relay did not emit ownership challenge")
	}
	sig, err := wire.SignES256(priv, wire.DeviceChallengeSigningPayload(chal.ChallengeNonce, wire.SHA256Hex(rawToken), chal.InstanceIDHash))
	if err != nil {
		t.Fatalf("SignES256: %v", err)
	}
	verifyBody := map[string]any{
		"challenge_nonce":       chal.ChallengeNonce,
		"device_public_key_alg": wire.DeviceKeyAlgES256,
		"device_public_key":     pub,
		"device_signature":      sig,
	}
	verifyPath := mobilePushDevicesPath + "/" + reg.Device.ID + "/verify"

	// 1. Unauthenticated -> 401.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, verifyPath, verifyBody, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// 2. Bob mobile OAuth Bearer, Admin mobile OAuth Bearer, and Alice's second mobile OAuth family -> 404 not_found.
	for name, tok := range map[string]string{
		"bob":            bobMob.AccessToken,
		"admin":          adminMob.AccessToken,
		"alice_family_2": aliceMob2.AccessToken,
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, verifyPath, verifyBody, nil, map[string]string{
			"Authorization": "Bearer " + tok,
		})
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		_ = name
	}

	// 3. Alice web session cookie -> 403 mobile_oauth_required.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, verifyPath, verifyBody, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "mobile_oauth_required")

	// 4. Owning mobile OAuth Bearer succeeds and activates the device.
	verified := verifyMobileDeviceHTTP(t, f.ti, aliceMob1.AccessToken, reg.Device.ID, priv, pub, chal.ChallengeNonce, rawToken, chal.InstanceIDHash)
	if verified.RegistrationState != mobilepush.RegistrationStateActive {
		t.Fatalf("verified state = %q, want active", verified.RegistrationState)
	}
}

func TestPushDevicesIsolationHTTP(t *testing.T) {
	t.Parallel()
	startTime := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	relayClock := clock.NewFake(startTime)
	relay := newAppLoopbackPushRelay(t, relayClock)

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     relay.server.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": relay.caFile,
		}),
	)

	// Unauthenticated GET /api/v1/push/devices -> 401.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, pushDevicesPath, nil, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// Before enrollment: web_push_enabled=true, mobile_push_enabled=false, mobile_push_revoked=false.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushDevicesPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	initial := decodeIsolation[httpapi.PushDevicesResponse](t, body)
	if !initial.WebPushEnabled || initial.MobilePushEnabled || initial.MobilePushRevoked || len(initial.Items) != 0 {
		t.Fatalf("initial GET /api/v1/push/devices = %+v", initial)
	}

	// Enroll mobile push.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var enrolledStatus mobilepush.AdminStatus
	if err := json.Unmarshal(body, &enrolledStatus); err != nil {
		t.Fatalf("decode enroll status: %v", err)
	}

	// Alice signs up a browser + an iOS device; Bob signs up a browser + an Android device.
	aliceSub, _, _ := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-unified", "Alice Chrome")
	bobSub, _, _ := createTestPushSubscriptionHTTP(t, f.ti, f.bobCookie, "https://fcm.googleapis.com/fcm/send/bob-unified", "Bob Firefox")

	aliceMob := pairMobileDeviceHTTP(t, f.ti, f.aliceCookie, "Alice iPhone", "ios", "1.0.0", "")
	bobMob := pairMobileDeviceHTTP(t, f.ti, f.bobCookie, "Bob Pixel", "android", "1.0.0", "")

	privA, pubA := newAppDeviceKey(t)
	regA := registerMobileDeviceHTTP(t, f.ti, aliceMob.AccessToken, privA, pubA, wire.PlatformIOS, "apns-alice-unified", "com.tumbleweedlabs.outpost", wire.APNsEnvProduction, "Alice iPhone", 1)
	chalA, _ := relay.upstream.lastChallenge()
	verifyMobileDeviceHTTP(t, f.ti, aliceMob.AccessToken, regA.Device.ID, privA, pubA, chalA.ChallengeNonce, "apns-alice-unified", chalA.InstanceIDHash)

	privB, pubB := newAppDeviceKey(t)
	regB := registerMobileDeviceHTTP(t, f.ti, bobMob.AccessToken, privB, pubB, wire.PlatformAndroid, "fcm-bob-unified", "com.tumbleweedlabs.outpost", "", "Bob Pixel", 1)
	chalB, _ := relay.upstream.lastChallenge()
	verifyMobileDeviceHTTP(t, f.ti, bobMob.AccessToken, regB.Device.ID, privB, pubB, chalB.ChallengeNonce, "fcm-bob-unified", chalB.InstanceIDHash)

	// 1. Alice via browser session: sees Alice's browser (current=true, pinned first) + Alice's iOS device (current=false); zero Bob items.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushDevicesPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceBrowserView := decodeIsolation[httpapi.PushDevicesResponse](t, body)
	if !aliceBrowserView.WebPushEnabled || !aliceBrowserView.MobilePushEnabled || aliceBrowserView.MobilePushRevoked {
		t.Fatalf("aliceBrowserView booleans = %+v", aliceBrowserView)
	}
	if len(aliceBrowserView.Items) != 2 {
		t.Fatalf("aliceBrowserView items = %+v, want 2", aliceBrowserView.Items)
	}
	if aliceBrowserView.Items[0].ID != aliceSub.ID || aliceBrowserView.Items[0].Kind != "browser" || !aliceBrowserView.Items[0].Current || !aliceBrowserView.Items[0].Enabled {
		t.Fatalf("aliceBrowserView.Items[0] = %+v, want Alice browser current=true", aliceBrowserView.Items[0])
	}
	if aliceBrowserView.Items[1].ID != regA.Device.ID || aliceBrowserView.Items[1].Kind != "ios" || aliceBrowserView.Items[1].Current || aliceBrowserView.Items[1].RegistrationState != mobilepush.RegistrationStateActive || aliceBrowserView.Items[1].OSNotificationsEnabled == nil || !*aliceBrowserView.Items[1].OSNotificationsEnabled {
		t.Fatalf("aliceBrowserView.Items[1] = %+v, want Alice active iOS current=false", aliceBrowserView.Items[1])
	}

	// 2. Alice via mobile OAuth Bearer: Alice's iOS device is current=true (pinned first), browser is current=false.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushDevicesPath, nil, nil, map[string]string{
		"Authorization": "Bearer " + aliceMob.AccessToken,
	})
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceMobileView := decodeIsolation[httpapi.PushDevicesResponse](t, body)
	if len(aliceMobileView.Items) != 2 || aliceMobileView.Items[0].ID != regA.Device.ID || !aliceMobileView.Items[0].Current || aliceMobileView.Items[1].ID != aliceSub.ID || aliceMobileView.Items[1].Current {
		t.Fatalf("aliceMobileView items = %+v", aliceMobileView.Items)
	}

	// 3. Bob via mobile OAuth Bearer: sees ONLY Bob's Android (current=true) + Bob's browser; zero Alice devices.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushDevicesPath, nil, nil, map[string]string{
		"Authorization": "Bearer " + bobMob.AccessToken,
	})
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobView := decodeIsolation[httpapi.PushDevicesResponse](t, body)
	if len(bobView.Items) != 2 || bobView.Items[0].ID != regB.Device.ID || bobView.Items[0].Kind != "android" || !bobView.Items[0].Current || bobView.Items[1].ID != bobSub.ID {
		t.Fatalf("bobView items = %+v", bobView.Items)
	}

	// 4. Admin sees ZERO Alice or Bob devices.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushDevicesPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	adminView := decodeIsolation[httpapi.PushDevicesResponse](t, body)
	if len(adminView.Items) != 0 {
		t.Fatalf("adminView leaked %d devices from other Workspaces: %+v", len(adminView.Items), adminView.Items)
	}

	// 5. Legacy GET /api/v1/push/subscriptions stays unchanged (browsers only).
	subs := listPushSubscriptionsHTTP(t, f.ti, f.aliceCookie)
	if len(subs) != 1 || subs[0].ID != aliceSub.ID {
		t.Fatalf("GET /api/v1/push/subscriptions = %+v, want only Alice browser %s", subs, aliceSub.ID)
	}

	// 6. Revoking Instance flips mobile_push_enabled=false, mobile_push_revoked=true.
	if err := relay.store.RevokeInstance(t.Context(), *enrolledStatus.RelayInstanceID, "test revoke"); err != nil {
		t.Fatalf("RevokeInstance: %v", err)
	}
	if err := f.ti.Instance.MobilePush().RunHeartbeat(t.Context()); err != nil {
		t.Fatalf("RunHeartbeat: %v", err)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushDevicesPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	revokedView := decodeIsolation[httpapi.PushDevicesResponse](t, body)
	if revokedView.MobilePushEnabled || !revokedView.MobilePushRevoked {
		t.Fatalf("after revocation: mobile_push_enabled=%v mobile_push_revoked=%v, want false/true", revokedView.MobilePushEnabled, revokedView.MobilePushRevoked)
	}
}

func readNextPushDeviceSSEEvent(t *testing.T, br *bufio.Reader) sse.ItemChangedEvent {
	t.Helper()
	for {
		raw, err := readAdminSSEEvent(br)
		if err != nil {
			t.Fatalf("read SSE event: %v", err)
		}
		if raw.Event != sse.EventItemChanged {
			continue
		}
		var ev sse.ItemChangedEvent
		if err := json.Unmarshal([]byte(raw.Data), &ev); err != nil {
			t.Fatalf("decode item.changed %q: %v", raw.Data, err)
		}
		if ev.Pillar == "settings" && ev.ResourceType == "push_device" {
			return ev
		}
	}
}

func TestMobilePushDeviceSSEWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	startTime := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	relayClock := clock.NewFake(startTime)
	relay := newAppLoopbackPushRelay(t, relayClock)

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     relay.server.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": relay.caFile,
		}),
	)

	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	aliceMob := pairMobileDeviceHTTP(t, f.ti, f.aliceCookie, "Alice SSE iPhone", "ios", "1.0.0", "")
	bobMob := pairMobileDeviceHTTP(t, f.ti, f.bobCookie, "Bob SSE Pixel", "android", "1.0.0", "")

	sseCtx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	aliceResp, aliceReader := openSSEWithCookie(t, f.ti, sseCtx, "/api/v1/events?pillars=settings", f.aliceCookie)
	defer aliceResp.Body.Close()
	bobResp, bobReader := openSSEWithCookie(t, f.ti, sseCtx, "/api/v1/events?pillars=settings", f.bobCookie)
	defer bobResp.Body.Close()

	// 1. Alice registers, verifies, and patches her mobile device -> Alice receives 3 push_device upserts.
	privA, pubA := newAppDeviceKey(t)
	regA := registerMobileDeviceHTTP(t, f.ti, aliceMob.AccessToken, privA, pubA, wire.PlatformIOS, "apns-sse-alice-1", "com.tumbleweedlabs.outpost", wire.APNsEnvProduction, "Alice SSE iPhone", 1)
	ev := readNextPushDeviceSSEEvent(t, aliceReader)
	if ev.ResourceID != regA.Device.ID || ev.Op != "upsert" {
		t.Fatalf("alice register SSE = %+v, want id=%s op=upsert", ev, regA.Device.ID)
	}

	chalA, _ := relay.upstream.lastChallenge()
	verifyMobileDeviceHTTP(t, f.ti, aliceMob.AccessToken, regA.Device.ID, privA, pubA, chalA.ChallengeNonce, "apns-sse-alice-1", chalA.InstanceIDHash)
	ev = readNextPushDeviceSSEEvent(t, aliceReader)
	if ev.ResourceID != regA.Device.ID || ev.Op != "upsert" {
		t.Fatalf("alice verify SSE = %+v, want id=%s op=upsert", ev, regA.Device.ID)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mobilePushDevicesPath+"/"+regA.Device.ID, map[string]any{"enabled": false}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	ev = readNextPushDeviceSSEEvent(t, aliceReader)
	if ev.ResourceID != regA.Device.ID || ev.Op != "upsert" {
		t.Fatalf("alice patch SSE = %+v, want id=%s op=upsert", ev, regA.Device.ID)
	}

	// 2. Bob registers his own device -> FIRST event on Bob's stream MUST be Bob's own device (proving zero Alice events leaked).
	privB, pubB := newAppDeviceKey(t)
	regB := registerMobileDeviceHTTP(t, f.ti, bobMob.AccessToken, privB, pubB, wire.PlatformAndroid, "fcm-sse-bob-1", "com.tumbleweedlabs.outpost", "", "Bob SSE Pixel", 1)
	evB := readNextPushDeviceSSEEvent(t, bobReader)
	if evB.ResourceID != regB.Device.ID || evB.Op != "upsert" {
		t.Fatalf("bob first SSE = %+v, want strictly bob's id=%s op=upsert (zero Alice leakage)", evB, regB.Device.ID)
	}

	// 3. Bulk MarkAllDevicesNeedsReregister -> Alice gets ONLY Alice's device, Bob gets ONLY Bob's device.
	if n, err := f.ti.Instance.MobilePush().MarkAllDevicesNeedsReregister(t.Context()); err != nil || n != 2 {
		t.Fatalf("MarkAllDevicesNeedsReregister = (%d, %v), want (2, nil)", n, err)
	}
	ev = readNextPushDeviceSSEEvent(t, aliceReader)
	if ev.ResourceID != regA.Device.ID || ev.Op != "upsert" {
		t.Fatalf("alice bulk reregister SSE = %+v, want id=%s op=upsert", ev, regA.Device.ID)
	}
	evB = readNextPushDeviceSSEEvent(t, bobReader)
	if evB.ResourceID != regB.Device.ID || evB.Op != "upsert" {
		t.Fatalf("bob bulk reregister SSE = %+v, want id=%s op=upsert", evB, regB.Device.ID)
	}

	// 4. Alice deletes her mobile device -> Alice receives delete; Bob's next event on his own mobile logout is strictly Bob's device.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, mobilePushDevicesPath+"/"+regA.Device.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	ev = readNextPushDeviceSSEEvent(t, aliceReader)
	if ev.ResourceID != regA.Device.ID || ev.Op != "delete" {
		t.Fatalf("alice delete SSE = %+v, want id=%s op=delete", ev, regA.Device.ID)
	}

	// Bob signs out of mobile OAuth -> Bob's open browser SSE stream receives Bob's mobile device delete (and zero Alice events).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/logout", nil, nil, map[string]string{
		"Authorization": "Bearer " + bobMob.AccessToken,
	})
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	evB = readNextPushDeviceSSEEvent(t, bobReader)
	if evB.ResourceID != regB.Device.ID || evB.Op != "delete" {
		t.Fatalf("bob mobile logout SSE = %+v, want id=%s op=delete", evB, regB.Device.ID)
	}
}

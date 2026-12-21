package pushrelay_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

type fakeUpstreamSender struct {
	mu       sync.Mutex
	messages []pushrelay.UpstreamMessage
	nextErr  error
	sendFn   func(msg pushrelay.UpstreamMessage) error
}

func (f *fakeUpstreamSender) Send(_ context.Context, msg pushrelay.UpstreamMessage) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.messages = append(f.messages, msg)
	if f.sendFn != nil {
		return f.sendFn(msg)
	}
	return f.nextErr
}

func (f *fakeUpstreamSender) last() pushrelay.UpstreamMessage {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.messages[len(f.messages)-1]
}

func (f *fakeUpstreamSender) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.messages)
}

type logCaptureHandler struct {
	mu      sync.Mutex
	entries []string
}

func (h *logCaptureHandler) Enabled(context.Context, slog.Level) bool { return true }
func (h *logCaptureHandler) Handle(_ context.Context, r slog.Record) error {
	var b strings.Builder
	b.WriteString(r.Message)
	r.Attrs(func(a slog.Attr) bool {
		b.WriteByte(' ')
		b.WriteString(a.Key)
		b.WriteByte('=')
		b.WriteString(a.Value.String())
		return true
	})
	h.mu.Lock()
	h.entries = append(h.entries, b.String())
	h.mu.Unlock()
	return nil
}
func (h *logCaptureHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *logCaptureHandler) WithGroup(string) slog.Handler      { return h }

func (h *logCaptureHandler) allText() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return strings.Join(h.entries, "\n")
}

type testRelayClient struct {
	t          *testing.T
	handler    http.Handler
	clock      *clock.FakeClock
	priv       ed25519.PrivateKey
	pub        ed25519.PublicKey
	instanceID string
	remoteAddr string
	nonceSeq   int
}

func newTestRelayClient(t *testing.T, handler http.Handler, fc *clock.FakeClock, remoteAddr string) *testRelayClient {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey() error = %v", err)
	}
	return &testRelayClient{
		t:          t,
		handler:    handler,
		clock:      fc,
		priv:       priv,
		pub:        pub,
		remoteAddr: remoteAddr,
	}
}

func (c *testRelayClient) nextNonce() string {
	c.nonceSeq++
	return fmt.Sprintf("test-nonce-%08d-%s", c.nonceSeq, wire.SHA256Hex(c.remoteAddr)[:8])
}

func (c *testRelayClient) postRaw(path string, rawBody []byte, ts time.Time, nonce string, instanceHeader string) *httptest.ResponseRecorder {
	c.t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(rawBody))
	req.RemoteAddr = c.remoteAddr
	req.Header.Set("Content-Type", "application/json")
	tsStr := strconv.FormatInt(ts.Unix(), 10)
	req.Header.Set(wire.HeaderTimestamp, tsStr)
	req.Header.Set(wire.HeaderNonce, nonce)
	req.Header.Set(wire.HeaderSignature, wire.SignRequest(c.priv, http.MethodPost, path, tsStr, nonce, rawBody))
	if instanceHeader != "" {
		req.Header.Set(wire.HeaderInstance, instanceHeader)
	}
	rec := httptest.NewRecorder()
	c.handler.ServeHTTP(rec, req)
	return rec
}

func (c *testRelayClient) postJSON(path string, payload any) *httptest.ResponseRecorder {
	c.t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		c.t.Fatalf("json.Marshal() error = %v", err)
	}
	instHeader := c.instanceID
	if path == "/v1/instances/enroll" {
		instHeader = ""
	}
	return c.postRaw(path, raw, c.clock.Now(), c.nextNonce(), instHeader)
}

func (c *testRelayClient) mustEnroll(version, email string) string {
	c.t.Helper()
	rec := c.postJSON("/v1/instances/enroll", wire.EnrollRequest{
		PublicKeyEd25519:  wire.EncodeEd25519PublicKey(c.pub),
		OutpostVersion:    version,
		AdminContactEmail: email,
	})
	if rec.Code != http.StatusCreated {
		c.t.Fatalf("enroll status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var resp wire.EnrollResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		c.t.Fatalf("decode enroll response: %v", err)
	}
	c.instanceID = resp.RelayInstanceID
	return resp.RelayInstanceID
}

type testMobileDevice struct {
	t        *testing.T
	platform string
	token    string
	appID    string
	apnsEnv  string
	priv     *ecdsa.PrivateKey
	pubEnc   string
	counter  uint64
}

func newTestMobileDevice(t *testing.T, platform, token, appID string) *testMobileDevice {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("ecdsa.GenerateKey() error = %v", err)
	}
	pubEnc, err := wire.EncodeES256PublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatalf("EncodeES256PublicKey() error = %v", err)
	}
	apnsEnv := ""
	if platform == wire.PlatformIOS {
		apnsEnv = wire.APNsEnvProduction
	}
	return &testMobileDevice{
		t:        t,
		platform: platform,
		token:    token,
		appID:    appID,
		apnsEnv:  apnsEnv,
		priv:     priv,
		pubEnc:   pubEnc,
	}
}

func (d *testMobileDevice) registerReq(instanceID string) wire.RegisterDeviceRequest {
	d.t.Helper()
	d.counter++
	payload := wire.DeviceRegisterSigningPayload(d.platform, wire.SHA256Hex(d.token), d.appID, d.counter)
	sig, err := wire.SignES256(d.priv, payload)
	if err != nil {
		d.t.Fatalf("SignES256(register) error = %v", err)
	}
	return wire.RegisterDeviceRequest{
		RelayInstanceID:    instanceID,
		Platform:           d.platform,
		DeviceToken:        d.token,
		AppID:              d.appID,
		APNsEnvironment:    d.apnsEnv,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    d.pubEnc,
		KeyCounter:         d.counter,
		DeviceSignature:    sig,
	}
}

func (d *testMobileDevice) verifyReq(instanceID, challengeNonce string) wire.VerifyDeviceRequest {
	d.t.Helper()
	payload := wire.DeviceChallengeSigningPayload(challengeNonce, wire.SHA256Hex(d.token), wire.SHA256Hex(instanceID))
	sig, err := wire.SignES256(d.priv, payload)
	if err != nil {
		d.t.Fatalf("SignES256(challenge) error = %v", err)
	}
	return wire.VerifyDeviceRequest{
		RelayInstanceID:    instanceID,
		Platform:           d.platform,
		DeviceToken:        d.token,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    d.pubEnc,
		ChallengeNonce:     challengeNonce,
		DeviceSignature:    sig,
	}
}

func assertRetryAfterPositive(t *testing.T, rec *httptest.ResponseRecorder) int {
	t.Helper()
	raw := rec.Header().Get("Retry-After")
	secs, err := strconv.Atoi(raw)
	if err != nil || secs < 1 {
		t.Fatalf("Retry-After = %q, want positive integer >= 1", raw)
	}
	return secs
}
func decodeErrorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var er wire.ErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &er); err != nil {
		t.Fatalf("decode error response (status=%d body=%q): %v", rec.Code, rec.Body.String(), err)
	}
	return er.Error
}

func TestServerEndToEndAuthSchemaChallengeTakeoverRateLimitsAndPrivacy(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 12, 1, 14, 0, 0, 0, time.UTC))
	dbPath := filepath.Join(t.TempDir(), "relay.db")
	st, err := pushrelay.OpenStore(ctx, pushrelay.StoreOptions{DBPath: dbPath, Clock: fc})
	if err != nil {
		t.Fatalf("OpenStore() error = %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	sender := &fakeUpstreamSender{}
	logCap := &logCaptureHandler{}
	var spikeMu sync.Mutex
	var spikes []pushrelay.TakeoverSpikeEvent

	srv := pushrelay.NewServer(pushrelay.ServerConfig{
		Store:  st,
		Clock:  fc,
		Sender: sender,
		Logger: slog.New(logCap),
		EnrollRateLimit: pushrelay.EnrollRateLimitConfig{
			PerIPLimit:     3,
			PerSubnetLimit: 10,
			Window:         time.Hour,
		},
		PushRateLimit: pushrelay.PushRateLimitConfig{
			DevicePerMinute:   30,
			DevicePerDay:      500,
			InstancePerMinute: 40,
			InstancePerDay:    500,
		},
		OnTakeoverSpike: func(ev pushrelay.TakeoverSpikeEvent) {
			spikeMu.Lock()
			spikes = append(spikes, ev)
			spikeMu.Unlock()
		},
	})

	// 1. Enroll proof-of-possession: bad signature rejected 401; unknown JSON field rejected 400.
	clientA := newTestRelayClient(t, srv, fc, "203.0.113.42:5555")
	badEnrollBody, _ := json.Marshal(map[string]any{
		"public_key_ed25519": wire.EncodeEd25519PublicKey(clientA.pub),
		"outpost_version":    "1.0.4",
		"extra_content":      "forbidden",
	})
	rec := clientA.postRaw("/v1/instances/enroll", badEnrollBody, fc.Now(), clientA.nextNonce(), "")
	if rec.Code != http.StatusBadRequest || decodeErrorCode(t, rec) != wire.ErrCodeBadRequest {
		t.Fatalf("unknown field on enroll: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Valid enroll with IP 203.0.113.42 and secret email.
	const secretEmail = "admin@secret.example"
	instA := clientA.mustEnroll("1.0.4", secretEmail)

	// Enroll IP rate limit: 3/hr per IP (badEnrollBody = 1, clientA = 2, clientA2 = 3; clientA3 is 4th -> 429).
	clientA2 := newTestRelayClient(t, srv, fc, "203.0.113.42:5556")
	clientA2.mustEnroll("1.0.4", "")
	clientA3 := newTestRelayClient(t, srv, fc, "203.0.113.42:5557")
	rec = clientA3.postJSON("/v1/instances/enroll", wire.EnrollRequest{
		PublicKeyEd25519: wire.EncodeEd25519PublicKey(clientA3.pub),
		OutpostVersion:   "1.0.4",
	})
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on enroll IP limit, got %d headers=%v", rec.Code, rec.Header())
	}
	assertRetryAfterPositive(t, rec)

	// Enroll Instance B from a distinct IP.
	clientB := newTestRelayClient(t, srv, fc, "198.51.100.7:4444")
	instB := clientB.mustEnroll("1.0.4", "")

	// 2. Heartbeat returns capped notices (<=5), and rejects replayed nonce & timestamp skew.
	for i := 1; i <= 6; i++ {
		fc.Advance(time.Second)
		_ = st.PublishNotice(ctx, fmt.Sprintf("n%d", i), fmt.Sprintf("Plain notice %d", i))
	}
	hbRaw, _ := json.Marshal(wire.HeartbeatRequest{RelayInstanceID: instA, OutpostVersion: "1.0.5"})
	replayNonce := clientA.nextNonce()
	rec = clientA.postRaw("/v1/instances/heartbeat", hbRaw, fc.Now(), replayNonce, instA)
	if rec.Code != http.StatusOK {
		t.Fatalf("heartbeat status=%d body=%s", rec.Code, rec.Body.String())
	}
	var hbResp wire.HeartbeatResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &hbResp); err != nil || !hbResp.OK || len(hbResp.Notices) != 5 {
		t.Fatalf("unexpected heartbeat response: %+v err=%v", hbResp, err)
	}
	// Replay same nonce -> 401.
	rec = clientA.postRaw("/v1/instances/heartbeat", hbRaw, fc.Now(), replayNonce, instA)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("replayed heartbeat status=%d, want 401", rec.Code)
	}
	// Skew >5m -> 401.
	rec = clientA.postRaw("/v1/instances/heartbeat", hbRaw, fc.Now().Add(6*time.Minute), clientA.nextNonce(), instA)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("skewed heartbeat status=%d, want 401", rec.Code)
	}
	// Unknown instance -> 404 instance_not_found.
	rec = clientA.postRaw("/v1/instances/heartbeat", hbRaw, fc.Now(), clientA.nextNonce(), "rli_missing_instance_000000")
	if rec.Code != http.StatusNotFound || decodeErrorCode(t, rec) != wire.ErrCodeInstanceNotFound {
		t.Fatalf("unknown instance status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 3. Device registration + silent Instance-bound challenge + verify.
	const rawSecretToken = "super-secret-raw-device-token-xyz-9999"
	devIOS := newTestMobileDevice(t, wire.PlatformIOS, rawSecretToken, "com.tumbleweedlabs.outpost")

	rec = clientA.postJSON("/v1/devices/register", devIOS.registerReq(instA))
	if rec.Code != http.StatusOK {
		t.Fatalf("register status=%d body=%s", rec.Code, rec.Body.String())
	}
	var regResp wire.RegisterDeviceResponse
	_ = json.Unmarshal(rec.Body.Bytes(), &regResp)
	if regResp.Status != wire.DeviceStatusPendingChallenge || regResp.InstanceIDHash != wire.SHA256Hex(instA) {
		t.Fatalf("unexpected register response: %+v", regResp)
	}
	chalMsg := sender.last()
	if chalMsg.Op != wire.OpChallenge || chalMsg.InstanceIDHash != wire.SHA256Hex(instA) || chalMsg.ChallengeNonce == "" {
		t.Fatalf("unexpected challenge upstream message: %+v", chalMsg)
	}

	// Sending before verification -> 410 device_not_registered.
	rec = clientA.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: instA,
		Op:              wire.OpSweep,
		Platform:        wire.PlatformIOS,
		DeviceToken:     rawSecretToken,
		AppID:           devIOS.appID,
	})
	if rec.Code != http.StatusGone || decodeErrorCode(t, rec) != wire.ErrCodeDeviceNotRegistered {
		t.Fatalf("send before verify status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Instance B trying to verify Instance A's challenge -> 403 challenge_invalid.
	rec = clientB.postJSON("/v1/devices/verify", devIOS.verifyReq(instB, chalMsg.ChallengeNonce))
	if rec.Code != http.StatusForbidden || decodeErrorCode(t, rec) != wire.ErrCodeChallengeInvalid {
		t.Fatalf("cross-instance verify status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Instance A verifies cleanly -> 200 active.
	rec = clientA.postJSON("/v1/devices/verify", devIOS.verifyReq(instA, chalMsg.ChallengeNonce))
	if rec.Code != http.StatusOK {
		t.Fatalf("verify(A) status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Send: unknown JSON field -> 400; legacy item ID -> 400; valid notify & sweep -> 200.
	badSendRaw := []byte(fmt.Sprintf(`{"relay_instance_id":%q,"op":"notify","platform":"ios","device_token":%q,"app_id":%q,"event_type":"mail","reference":%q,"collapse_id":%q,"body":"hello"}`,
		instA, rawSecretToken, devIOS.appID, wire.MustNewReference(), wire.MustNewCollapseID()))
	rec = clientA.postRaw("/v1/push/send", badSendRaw, fc.Now(), clientA.nextNonce(), instA)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown field on send status=%d, want 400", rec.Code)
	}

	rec = clientA.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: instA,
		Op:              wire.OpNotify,
		Platform:        wire.PlatformIOS,
		DeviceToken:     rawSecretToken,
		AppID:           devIOS.appID,
		EventType:       wire.EventTypeMail,
		Reference:       "msg_0195a000-0000-7000-8000-000000000001",
		CollapseID:      wire.MustNewCollapseID(),
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("legacy item ID on send status=%d, want 400", rec.Code)
	}

	badge := 4
	ttl := 3600
	ref := wire.MustNewReference()
	cid := wire.MustNewCollapseID()
	rec = clientA.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: instA,
		Op:              wire.OpNotify,
		Platform:        wire.PlatformIOS,
		DeviceToken:     rawSecretToken,
		AppID:           devIOS.appID,
		EventType:       wire.EventTypeMail,
		Reference:       ref,
		CollapseID:      cid,
		Badge:           &badge,
		TTLSeconds:      &ttl,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("valid notify status=%d body=%s", rec.Code, rec.Body.String())
	}
	sentMsg := sender.last()
	if sentMsg.Op != wire.OpNotify || sentMsg.Reference != ref || sentMsg.CollapseID != cid || sentMsg.Badge == nil || *sentMsg.Badge != 4 {
		t.Fatalf("unexpected upstream notify msg: %+v", sentMsg)
	}

	// 5. Cross-Instance takeover: B takes over token; A's next send gets 410 device_rebound!
	devIOSOnB := newTestMobileDevice(t, wire.PlatformIOS, rawSecretToken, devIOS.appID)
	rec = clientB.postJSON("/v1/devices/register", devIOSOnB.registerReq(instB))
	if rec.Code != http.StatusOK {
		t.Fatalf("takeover register(B) status=%d body=%s", rec.Code, rec.Body.String())
	}
	chalB := sender.last()
	rec = clientB.postJSON("/v1/devices/verify", devIOSOnB.verifyReq(instB, chalB.ChallengeNonce))
	if rec.Code != http.StatusOK {
		t.Fatalf("takeover verify(B) status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Old Instance A receives 410 device_rebound.
	rec = clientA.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: instA,
		Op:              wire.OpSweep,
		Platform:        wire.PlatformIOS,
		DeviceToken:     rawSecretToken,
		AppID:           devIOS.appID,
	})
	if rec.Code != http.StatusGone || decodeErrorCode(t, rec) != wire.ErrCodeDeviceRebound {
		t.Fatalf("old instance A send after takeover status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 6. Upstream ErrDeviceUnregistered deletes binding immediately and returns 410 device_unregistered.
	sender.sendFn = func(pushrelay.UpstreamMessage) error { return pushrelay.ErrDeviceUnregistered }
	rec = clientB.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: instB,
		Op:              wire.OpSweep,
		Platform:        wire.PlatformIOS,
		DeviceToken:     rawSecretToken,
		AppID:           devIOS.appID,
	})
	if rec.Code != http.StatusGone || decodeErrorCode(t, rec) != wire.ErrCodeDeviceUnregistered {
		t.Fatalf("dead token send status=%d body=%s", rec.Code, rec.Body.String())
	}
	sender.sendFn = nil
	// Next send from B sees 410 device_not_registered because binding was immediately deleted.
	rec = clientB.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: instB,
		Op:              wire.OpSweep,
		Platform:        wire.PlatformIOS,
		DeviceToken:     rawSecretToken,
		AppID:           devIOS.appID,
	})
	if rec.Code != http.StatusGone || decodeErrorCode(t, rec) != wire.ErrCodeDeviceNotRegistered {
		t.Fatalf("send after dead-token deletion status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 7. Takeover spike signal (>5 takeovers in 24h) + 3/hr rate limit via HTTP.
	for i := 0; i < 6; i++ {
		tok := fmt.Sprintf("android-spike-token-%d", i)
		dA := newTestMobileDevice(t, wire.PlatformAndroid, tok, "com.tumbleweedlabs.outpost")
		r := clientA.postJSON("/v1/devices/register", dA.registerReq(instA))
		if r.Code != http.StatusOK {
			t.Fatalf("seed register %d status=%d", i, r.Code)
		}
		r = clientA.postJSON("/v1/devices/verify", dA.verifyReq(instA, sender.last().ChallengeNonce))
		if r.Code != http.StatusOK {
			t.Fatalf("seed verify %d status=%d", i, r.Code)
		}
		if i == 2 {
			// Wait 61m before 4th takeover (remember B already did 1 takeover above, so at i=2 B has 3 total in hour 0!).
			fc.Advance(61 * time.Minute)
		}
		dB := newTestMobileDevice(t, wire.PlatformAndroid, tok, "com.tumbleweedlabs.outpost")
		r = clientB.postJSON("/v1/devices/register", dB.registerReq(instB))
		if r.Code != http.StatusOK {
			t.Fatalf("takeover %d status=%d body=%s", i, r.Code, r.Body.String())
		}
		if i == 4 {
			fc.Advance(61 * time.Minute)
		}
	}
	spikeMu.Lock()
	gotSpikes := len(spikes)
	spikeMu.Unlock()
	if gotSpikes == 0 {
		t.Fatal("expected OnTakeoverSpike hook to fire once >5 takeovers occurred in 24h")
	}

	// 8. Android dismiss + per-device 30/min rate limit with Retry-After + revocation 403.
	// Advance 2m so challenge sends from earlier steps do not share the per-minute bucket.
	fc.Advance(2 * time.Minute)
	devAndroid := newTestMobileDevice(t, wire.PlatformAndroid, "android-rate-tok", "com.tumbleweedlabs.outpost")
	rec = clientA.postJSON("/v1/devices/register", devAndroid.registerReq(instA))
	if rec.Code != http.StatusOK {
		t.Fatalf("android register status=%d", rec.Code)
	}
	rec = clientA.postJSON("/v1/devices/verify", devAndroid.verifyReq(instA, sender.last().ChallengeNonce))
	if rec.Code != http.StatusOK {
		t.Fatalf("android verify status=%d", rec.Code)
	}
	// Advance 61s after the register challenge push so the full 30/min device send burst is measured cleanly.
	fc.Advance(61 * time.Second)
	for i := 0; i < 30; i++ {
		rec = clientA.postJSON("/v1/push/send", wire.SendPushRequest{
			RelayInstanceID: instA,
			Op:              wire.OpDismiss,
			Platform:        wire.PlatformAndroid,
			DeviceToken:     devAndroid.token,
			AppID:           devAndroid.appID,
			CollapseID:      wire.MustNewCollapseID(),
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("android dismiss %d status=%d body=%s", i, rec.Code, rec.Body.String())
		}
	}
	// 31st in same minute -> 429 with positive numeric Retry-After.
	rec = clientA.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: instA,
		Op:              wire.OpDismiss,
		Platform:        wire.PlatformAndroid,
		DeviceToken:     devAndroid.token,
		AppID:           devAndroid.appID,
		CollapseID:      wire.MustNewCollapseID(),
	})
	if rec.Code != http.StatusTooManyRequests || decodeErrorCode(t, rec) != wire.ErrCodeRateLimited {
		t.Fatalf("31st send status=%d headers=%v body=%s", rec.Code, rec.Header(), rec.Body.String())
	}
	assertRetryAfterPositive(t, rec)

	// Unregister succeeds.
	rec = clientA.postJSON("/v1/devices/unregister", wire.UnregisterDeviceRequest{
		RelayInstanceID: instA,
		Platform:        wire.PlatformAndroid,
		TokenHash:       wire.SHA256Hex(devAndroid.token),
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("unregister status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Revoke instA -> heartbeat and send both return 403 instance_revoked.
	if err := st.RevokeInstance(ctx, instA, "policy"); err != nil {
		t.Fatalf("RevokeInstance() error = %v", err)
	}
	rec = clientA.postJSON("/v1/instances/heartbeat", wire.HeartbeatRequest{RelayInstanceID: instA, OutpostVersion: "1.0.5"})
	if rec.Code != http.StatusForbidden || decodeErrorCode(t, rec) != wire.ErrCodeInstanceRevoked {
		t.Fatalf("revoked heartbeat status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = clientA.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: instA,
		Op:              wire.OpSweep,
		Platform:        wire.PlatformAndroid,
		DeviceToken:     devAndroid.token,
		AppID:           devAndroid.appID,
	})
	if rec.Code != http.StatusForbidden || decodeErrorCode(t, rec) != wire.ErrCodeInstanceRevoked {
		t.Fatalf("revoked send status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 9. Privacy audit: zero raw tokens, zero client IPs, zero contact emails in logs;
	// zero raw tokens or client IPs anywhere in the SQLite database.
	logs := logCap.allText()
	for _, forbidden := range []string{rawSecretToken, "203.0.113.42", "198.51.100.7", secretEmail, "android-rate-tok"} {
		if strings.Contains(logs, forbidden) {
			t.Fatalf("forbidden secret %q leaked into relay logs:\n%s", forbidden, logs)
		}
	}

	assertSQLiteContainsNone(t, dbPath, []string{rawSecretToken, "203.0.113.42", "198.51.100.7", "android-rate-tok"})
}

func assertSQLiteContainsNone(t *testing.T, dbPath string, forbidden []string) {
	t.Helper()
	rawDB, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath)+"?_pragma=query_only(ON)")
	if err != nil {
		t.Fatalf("open sqlite for privacy audit: %v", err)
	}
	defer func() { _ = rawDB.Close() }()

	tables, err := rawDB.Query(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
	if err != nil {
		t.Fatalf("list sqlite tables: %v", err)
	}
	var tableNames []string
	for tables.Next() {
		var name string
		if err := tables.Scan(&name); err != nil {
			t.Fatalf("scan table name: %v", err)
		}
		tableNames = append(tableNames, name)
	}
	_ = tables.Close()

	for _, tbl := range tableNames {
		rows, err := rawDB.Query("SELECT * FROM " + tbl)
		if err != nil {
			t.Fatalf("query %s: %v", tbl, err)
		}
		cols, _ := rows.Columns()
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		for rows.Next() {
			if err := rows.Scan(ptrs...); err != nil {
				t.Fatalf("scan %s: %v", tbl, err)
			}
			for i, v := range vals {
				var s string
				switch x := v.(type) {
				case []byte:
					s = string(x)
				case string:
					s = x
				default:
					s = fmt.Sprint(x)
				}
				for _, f := range forbidden {
					if strings.Contains(s, f) {
						t.Fatalf("forbidden value %q found in SQLite table %s column %s", f, tbl, cols[i])
					}
				}
			}
		}
		_ = rows.Close()
	}
}

func TestPlatformRouterDispatchesByPlatform(t *testing.T) {
	t.Parallel()

	iosSender := &fakeUpstreamSender{}
	androidSender := &fakeUpstreamSender{}
	router := pushrelay.NewPlatformRouter(iosSender, androidSender)

	if err := router.Send(context.Background(), pushrelay.UpstreamMessage{Platform: wire.PlatformIOS, Op: wire.OpSweep}); err != nil {
		t.Fatalf("Send(ios) error = %v", err)
	}
	if err := router.Send(context.Background(), pushrelay.UpstreamMessage{Platform: wire.PlatformAndroid, Op: wire.OpSweep}); err != nil {
		t.Fatalf("Send(android) error = %v", err)
	}
	if iosSender.count() != 1 || androidSender.count() != 1 {
		t.Fatalf("counts ios=%d android=%d, want 1 and 1", iosSender.count(), androidSender.count())
	}

	nilRouter := pushrelay.NewPlatformRouter(nil, nil)
	if err := nilRouter.Send(context.Background(), pushrelay.UpstreamMessage{Platform: wire.PlatformIOS}); !errors.Is(err, pushrelay.ErrUpstreamNotConfigured) {
		t.Fatalf("unconfigured platform err = %v, want ErrUpstreamNotConfigured", err)
	}
}

func TestServerEdgeCasesAndAllEndpointStrictJSON(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 12, 2, 8, 0, 0, 0, time.UTC))
	st := openTestStore(t, fc)
	sender := &fakeUpstreamSender{}

	srv := pushrelay.NewServer(pushrelay.ServerConfig{
		Store:        st,
		Clock:        fc,
		Sender:       sender,
		ChallengeTTL: 10 * time.Minute,
		AllowedAppIDs: map[string][]string{
			wire.PlatformIOS:     {"com.tumbleweedlabs.outpost"},
			wire.PlatformAndroid: {"com.tumbleweedlabs.outpost"},
		},
		PushRateLimit: pushrelay.PushRateLimitConfig{
			DevicePerMinute:   30,
			DevicePerDay:      500,
			InstancePerMinute: 2,
			InstancePerDay:    100,
		},
	})

	// Non-POST returns 405 with Allow: POST.
	getReq := httptest.NewRequest(http.MethodGet, "/v1/instances/heartbeat", nil)
	getRec := httptest.NewRecorder()
	srv.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusMethodNotAllowed || getRec.Header().Get("Allow") != http.MethodPost {
		t.Fatalf("GET /v1/instances/heartbeat status=%d allow=%q", getRec.Code, getRec.Header().Get("Allow"))
	}

	// Proof-of-possession failure on enroll (signed by wrong private key).
	c := newTestRelayClient(t, srv, fc, "198.51.100.20:1000")
	otherPub, _, _ := ed25519.GenerateKey(rand.Reader)
	rec := c.postJSON("/v1/instances/enroll", wire.EnrollRequest{
		PublicKeyEd25519: wire.EncodeEd25519PublicKey(otherPub),
		OutpostVersion:   "1.0.4",
	})
	if rec.Code != http.StatusUnauthorized || decodeErrorCode(t, rec) != wire.ErrCodeUnauthorized {
		t.Fatalf("enroll wrong PoP key status=%d body=%s", rec.Code, rec.Body.String())
	}

	instID := c.mustEnroll("1.0.4", "")

	// Unknown JSON fields rejected with 400 across all post-enrollment endpoints.
	for _, ep := range []string{
		"/v1/instances/heartbeat",
		"/v1/devices/register",
		"/v1/devices/verify",
		"/v1/devices/unregister",
		"/v1/push/send",
	} {
		raw := []byte(fmt.Sprintf(`{"relay_instance_id":%q,"unknown_field":"nope"}`, instID))
		r := c.postRaw(ep, raw, fc.Now(), c.nextNonce(), instID)
		if r.Code != http.StatusBadRequest || decodeErrorCode(t, r) != wire.ErrCodeBadRequest {
			t.Fatalf("%s unknown field status=%d body=%s", ep, r.Code, r.Body.String())
		}
	}

	// Disallowed app_id rejected 400.
	badAppDev := newTestMobileDevice(t, wire.PlatformIOS, "tok-bad-app", "com.evil.otherapp")
	rec = c.postJSON("/v1/devices/register", badAppDev.registerReq(instID))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("disallowed app_id status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Invalid device_signature on register rejected 400.
	dev := newTestMobileDevice(t, wire.PlatformIOS, "tok-edge-1", "com.tumbleweedlabs.outpost")
	badSigReq := dev.registerReq(instID)
	badSigReq.DeviceSignature = "invalid-sig-not-valid"
	rec = c.postJSON("/v1/devices/register", badSigReq)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("bad device_signature status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Transient upstream failure on challenge returns 502 and cancels challenge.
	sender.sendFn = func(pushrelay.UpstreamMessage) error { return errors.New("apns temporary timeout") }
	rec = c.postJSON("/v1/devices/register", dev.registerReq(instID))
	if rec.Code != http.StatusBadGateway || decodeErrorCode(t, rec) != wire.ErrCodeUpstreamError {
		t.Fatalf("transient challenge error status=%d body=%s", rec.Code, rec.Body.String())
	}
	sender.sendFn = nil

	// Successful register + expired challenge rejected 403.
	rec = c.postJSON("/v1/devices/register", dev.registerReq(instID))
	if rec.Code != http.StatusOK {
		t.Fatalf("register status=%d body=%s", rec.Code, rec.Body.String())
	}
	expiredNonce := sender.last().ChallengeNonce
	fc.Advance(11 * time.Minute)
	rec = c.postJSON("/v1/devices/verify", dev.verifyReq(instID, expiredNonce))
	if rec.Code != http.StatusForbidden || decodeErrorCode(t, rec) != wire.ErrCodeChallengeInvalid {
		t.Fatalf("expired challenge status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Fresh register + verify succeeds, then stale key_counter returns 409.
	rec = c.postJSON("/v1/devices/register", dev.registerReq(instID))
	if rec.Code != http.StatusOK {
		t.Fatalf("fresh register status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = c.postJSON("/v1/devices/verify", dev.verifyReq(instID, sender.last().ChallengeNonce))
	if rec.Code != http.StatusOK {
		t.Fatalf("verify status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Re-send exact same counter -> 409 stale_key_counter.
	stalePayload := wire.DeviceRegisterSigningPayload(dev.platform, wire.SHA256Hex(dev.token), dev.appID, dev.counter)
	staleSig, _ := wire.SignES256(dev.priv, stalePayload)
	rec = c.postJSON("/v1/devices/register", wire.RegisterDeviceRequest{
		RelayInstanceID:    instID,
		Platform:           dev.platform,
		DeviceToken:        dev.token,
		AppID:              dev.appID,
		APNsEnvironment:    dev.apnsEnv,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    dev.pubEnc,
		KeyCounter:         dev.counter,
		DeviceSignature:    staleSig,
	})
	if rec.Code != http.StatusConflict || decodeErrorCode(t, rec) != wire.ErrCodeStaleKeyCounter {
		t.Fatalf("stale key_counter status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Same-Instance key rotation requires challenge and does NOT create rebound tombstone.
	rotatedDev := newTestMobileDevice(t, wire.PlatformIOS, dev.token, dev.appID)
	rec = c.postJSON("/v1/devices/register", rotatedDev.registerReq(instID))
	if rec.Code != http.StatusOK {
		t.Fatalf("key rotation register status=%d body=%s", rec.Code, rec.Body.String())
	}
	var rotResp wire.RegisterDeviceResponse
	_ = json.Unmarshal(rec.Body.Bytes(), &rotResp)
	if rotResp.Status != wire.DeviceStatusPendingChallenge {
		t.Fatalf("key rotation status = %q, want pending_challenge", rotResp.Status)
	}
	rec = c.postJSON("/v1/devices/verify", rotatedDev.verifyReq(instID, sender.last().ChallengeNonce))
	if rec.Code != http.StatusOK {
		t.Fatalf("key rotation verify status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Per-Instance rate limit (2/min across distinct devices) returns 429 + positive Retry-After.
	fc.Advance(61 * time.Second)
	dev2 := newTestMobileDevice(t, wire.PlatformIOS, "tok-edge-2", "com.tumbleweedlabs.outpost")
	rec = c.postJSON("/v1/devices/register", dev2.registerReq(instID))
	if rec.Code != http.StatusOK {
		t.Fatalf("dev2 register status=%d", rec.Code)
	}
	rec = c.postJSON("/v1/devices/verify", dev2.verifyReq(instID, sender.last().ChallengeNonce))
	if rec.Code != http.StatusOK {
		t.Fatalf("dev2 verify status=%d", rec.Code)
	}

	// Advance 61s after dev2's challenge push so the full 2/min send window is fresh.
	fc.Advance(61 * time.Second)
	for i, tok := range []string{dev.token, dev2.token} {
		r := c.postJSON("/v1/push/send", wire.SendPushRequest{
			RelayInstanceID: instID,
			Op:              wire.OpSweep,
			Platform:        wire.PlatformIOS,
			DeviceToken:     tok,
			AppID:           dev.appID,
		})
		if r.Code != http.StatusOK {
			t.Fatalf("instance limit send %d status=%d body=%s", i, r.Code, r.Body.String())
		}
	}
	rec = c.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: instID,
		Op:              wire.OpSweep,
		Platform:        wire.PlatformIOS,
		DeviceToken:     dev.token,
		AppID:           dev.appID,
	})
	if rec.Code != http.StatusTooManyRequests || decodeErrorCode(t, rec) != wire.ErrCodeRateLimited {
		t.Fatalf("3rd send exceeding per-instance limit status=%d headers=%v body=%s", rec.Code, rec.Header(), rec.Body.String())
	}
	assertRetryAfterPositive(t, rec)

	// Counters recorded accurately.
	counters, err := st.GetInstanceCounters(ctx, instID)
	if err != nil {
		t.Fatalf("GetInstanceCounters() error = %v", err)
	}
	if counters.PushesSent != 2 || counters.PushesRateLimited != 1 {
		t.Fatalf("counters = %+v, want PushesSent=2 PushesRateLimited=1", counters)
	}
}

func TestServerCriticSecurityRegressions(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC))
	st := openTestStore(t, fc)
	sender := &fakeUpstreamSender{}

	srv := pushrelay.NewServer(pushrelay.ServerConfig{
		Store:             st,
		Clock:             fc,
		Sender:            sender,
		TrustProxyHeaders: true,
		TrustedProxyHops:  1,
		EnrollRateLimit: pushrelay.EnrollRateLimitConfig{
			PerIPLimit:     2,
			PerSubnetLimit: 10,
			Window:         time.Hour,
		},
		PushRateLimit: pushrelay.PushRateLimitConfig{
			DevicePerMinute:   2,
			DevicePerDay:      500,
			InstancePerMinute: 100,
			InstancePerDay:    1000,
		},
	})

	// M3: Spoofing leftmost X-Forwarded-For must NOT bypass enroll IP rate limit.
	for i := 0; i < 3; i++ {
		cl := newTestRelayClient(t, srv, fc, "10.0.0.1:1234")
		raw, _ := json.Marshal(wire.EnrollRequest{
			PublicKeyEd25519: wire.EncodeEd25519PublicKey(cl.pub),
			OutpostVersion:   "1.0.4",
		})
		req := httptest.NewRequest(http.MethodPost, "/v1/instances/enroll", bytes.NewReader(raw))
		req.RemoteAddr = "10.0.0.1:1234"
		// Attacker varies leftmost XFF entry, trusted proxy appends true client IP on the right.
		req.Header.Set("X-Forwarded-For", fmt.Sprintf("192.0.2.%d, 203.0.113.77", i+1))
		tsStr := strconv.FormatInt(fc.Now().Unix(), 10)
		nonce := cl.nextNonce()
		req.Header.Set(wire.HeaderTimestamp, tsStr)
		req.Header.Set(wire.HeaderNonce, nonce)
		req.Header.Set(wire.HeaderSignature, wire.SignRequest(cl.priv, http.MethodPost, "/v1/instances/enroll", tsStr, nonce, raw))
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		if i < 2 && rec.Code != http.StatusCreated {
			t.Fatalf("enroll %d status=%d body=%s", i, rec.Code, rec.Body.String())
		}
		if i == 2 {
			if rec.Code != http.StatusTooManyRequests {
				t.Fatalf("3rd spoofed-XFF enroll status=%d, want 429", rec.Code)
			}
			assertRetryAfterPositive(t, rec)
		}
	}

	cA := newTestRelayClient(t, srv, fc, "198.51.100.10:1000")
	instA := cA.mustEnroll("1.0.4", "")
	cB := newTestRelayClient(t, srv, fc, "198.51.100.11:1000")
	instB := cB.mustEnroll("1.0.4", "")

	// M1: Instance B owns an active iOS production device. Instance A registering the
	// same token with wrong apns_environment ("development") receives ErrDeviceUnregistered
	// from APNs -> must return 410 to A WITHOUT deleting B's verified binding!
	const sharedTok = "ios-prod-token-protected"
	devB := newTestMobileDevice(t, wire.PlatformIOS, sharedTok, "com.tumbleweedlabs.outpost")
	rec := cB.postJSON("/v1/devices/register", devB.registerReq(instB))
	if rec.Code != http.StatusOK {
		t.Fatalf("B register status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = cB.postJSON("/v1/devices/verify", devB.verifyReq(instB, sender.last().ChallengeNonce))
	if rec.Code != http.StatusOK {
		t.Fatalf("B verify status=%d body=%s", rec.Code, rec.Body.String())
	}

	fc.Advance(2 * time.Minute)
	sender.sendFn = func(msg pushrelay.UpstreamMessage) error {
		if msg.APNsEnvironment == wire.APNsEnvDevelopment {
			return pushrelay.ErrDeviceUnregistered
		}
		return nil
	}
	devA := newTestMobileDevice(t, wire.PlatformIOS, sharedTok, "com.tumbleweedlabs.outpost")
	devA.apnsEnv = wire.APNsEnvDevelopment
	rec = cA.postJSON("/v1/devices/register", devA.registerReq(instA))
	if rec.Code != http.StatusGone || decodeErrorCode(t, rec) != wire.ErrCodeDeviceUnregistered {
		t.Fatalf("A wrong-env register status=%d body=%s", rec.Code, rec.Body.String())
	}
	sender.sendFn = nil

	// Instance B's active device MUST still work!
	fc.Advance(2 * time.Minute)
	rec = cB.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: instB,
		Op:              wire.OpSweep,
		Platform:        wire.PlatformIOS,
		DeviceToken:     sharedTok,
		AppID:           devB.appID,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("B send after A failed challenge status=%d body=%s, want 200", rec.Code, rec.Body.String())
	}

	// M2: Unbound token challenge pushes are rate-limited (DevicePerMinute=2 -> 3rd gets 429 + Retry-After).
	fc.Advance(2 * time.Minute)
	spamDev := newTestMobileDevice(t, wire.PlatformAndroid, "spam-target-token", "com.tumbleweedlabs.outpost")
	for i := 0; i < 3; i++ {
		r := cA.postJSON("/v1/devices/register", spamDev.registerReq(instA))
		if i < 2 && r.Code != http.StatusOK {
			t.Fatalf("challenge %d status=%d body=%s", i, r.Code, r.Body.String())
		}
		if i == 2 {
			if r.Code != http.StatusTooManyRequests || decodeErrorCode(t, r) != wire.ErrCodeRateLimited {
				t.Fatalf("3rd challenge spam status=%d body=%s, want 429", r.Code, r.Body.String())
			}
			assertRetryAfterPositive(t, r)
		}
	}

	// L5: Failed takeover challenge push must NOT consume the 3/hr takeover budget.
	fc.Advance(2 * time.Minute)
	sender.sendFn = func(pushrelay.UpstreamMessage) error { return errors.New("upstream 503") }
	for i := 0; i < 4; i++ {
		tok := fmt.Sprintf("outage-tok-%d", i)
		dOwner := newTestMobileDevice(t, wire.PlatformAndroid, tok, "com.tumbleweedlabs.outpost")
		sender.sendFn = nil
		r := cB.postJSON("/v1/devices/register", dOwner.registerReq(instB))
		if r.Code != http.StatusOK {
			t.Fatalf("owner seed %d status=%d", i, r.Code)
		}
		r = cB.postJSON("/v1/devices/verify", dOwner.verifyReq(instB, sender.last().ChallengeNonce))
		if r.Code != http.StatusOK {
			t.Fatalf("owner verify %d status=%d", i, r.Code)
		}
		fc.Advance(2 * time.Minute)
		sender.sendFn = func(pushrelay.UpstreamMessage) error { return errors.New("upstream 503") }
		dTake := newTestMobileDevice(t, wire.PlatformAndroid, tok, "com.tumbleweedlabs.outpost")
		r = cA.postJSON("/v1/devices/register", dTake.registerReq(instA))
		if r.Code != http.StatusBadGateway {
			t.Fatalf("failed takeover %d status=%d, want 502 (should not hit 429)", i, r.Code)
		}
	}
	sender.sendFn = nil

	// L8: HTTP takeover 429 + Retry-After on 4th successful takeover in 1 hour.
	for i := 0; i < 4; i++ {
		tok := fmt.Sprintf("takeover-http-%d", i)
		dOwner := newTestMobileDevice(t, wire.PlatformAndroid, tok, "com.tumbleweedlabs.outpost")
		r := cB.postJSON("/v1/devices/register", dOwner.registerReq(instB))
		if r.Code != http.StatusOK {
			t.Fatalf("seed %d status=%d", i, r.Code)
		}
		r = cB.postJSON("/v1/devices/verify", dOwner.verifyReq(instB, sender.last().ChallengeNonce))
		if r.Code != http.StatusOK {
			t.Fatalf("verify %d status=%d", i, r.Code)
		}
		fc.Advance(2 * time.Minute)
		dTake := newTestMobileDevice(t, wire.PlatformAndroid, tok, "com.tumbleweedlabs.outpost")
		r = cA.postJSON("/v1/devices/register", dTake.registerReq(instA))
		if i < 3 && r.Code != http.StatusOK {
			t.Fatalf("takeover %d status=%d body=%s", i, r.Code, r.Body.String())
		}
		if i == 3 {
			if r.Code != http.StatusTooManyRequests || decodeErrorCode(t, r) != wire.ErrCodeRateLimited {
				t.Fatalf("4th HTTP takeover status=%d body=%s, want 429", r.Code, r.Body.String())
			}
			assertRetryAfterPositive(t, r)
		}
	}

	// L8: Mismatched body vs header relay_instance_id rejected 400 across all post-enroll endpoints.
	mismatchCalls := []struct {
		path string
		body any
	}{
		{"/v1/instances/heartbeat", wire.HeartbeatRequest{RelayInstanceID: instB, OutpostVersion: "1.0.4"}},
		{"/v1/devices/register", devB.registerReq(instB)},
		{"/v1/devices/verify", devB.verifyReq(instB, "nonce-1234567890abcdef")},
		{"/v1/devices/unregister", wire.UnregisterDeviceRequest{RelayInstanceID: instB, Platform: wire.PlatformIOS, TokenHash: wire.SHA256Hex(sharedTok)}},
		{"/v1/push/send", wire.SendPushRequest{RelayInstanceID: instB, Op: wire.OpSweep, Platform: wire.PlatformIOS, DeviceToken: sharedTok, AppID: devB.appID}},
	}
	for _, mc := range mismatchCalls {
		raw, _ := json.Marshal(mc.body)
		r := cA.postRaw(mc.path, raw, fc.Now(), cA.nextNonce(), instA)
		if r.Code != http.StatusBadRequest || decodeErrorCode(t, r) != wire.ErrCodeBadRequest {
			t.Fatalf("%s header/body mismatch status=%d body=%s", mc.path, r.Code, r.Body.String())
		}
	}

	// L8: Send with mismatched app_id or apns_environment rejected 400.
	fc.Advance(2 * time.Minute)
	r := cB.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: instB,
		Op:              wire.OpSweep,
		Platform:        wire.PlatformIOS,
		DeviceToken:     sharedTok,
		AppID:           "com.different.app",
	})
	if r.Code != http.StatusBadRequest {
		t.Fatalf("mismatched app_id send status=%d body=%s", r.Code, r.Body.String())
	}
	r = cB.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: instB,
		Op:              wire.OpSweep,
		Platform:        wire.PlatformIOS,
		DeviceToken:     sharedTok,
		AppID:           devB.appID,
		APNsEnvironment: wire.APNsEnvDevelopment,
	})
	if r.Code != http.StatusBadRequest {
		t.Fatalf("mismatched apns_environment send status=%d body=%s", r.Code, r.Body.String())
	}

	// L4 & L8: Revoked instance gets 403 instance_revoked on register, verify, unregister, AND re-enroll with same key.
	if err := st.RevokeInstance(ctx, instA, "revoked"); err != nil {
		t.Fatalf("RevokeInstance(A) error = %v", err)
	}
	for _, ep := range []struct {
		path string
		body any
	}{
		{"/v1/devices/register", devA.registerReq(instA)},
		{"/v1/devices/verify", devA.verifyReq(instA, "nonce-1234567890abcdef")},
		{"/v1/devices/unregister", wire.UnregisterDeviceRequest{RelayInstanceID: instA, Platform: wire.PlatformIOS, TokenHash: wire.SHA256Hex(sharedTok)}},
	} {
		rec = cA.postJSON(ep.path, ep.body)
		if rec.Code != http.StatusForbidden || decodeErrorCode(t, rec) != wire.ErrCodeInstanceRevoked {
			t.Fatalf("revoked %s status=%d body=%s", ep.path, rec.Code, rec.Body.String())
		}
	}
	rec = cA.postJSON("/v1/instances/enroll", wire.EnrollRequest{
		PublicKeyEd25519: wire.EncodeEd25519PublicKey(cA.pub),
		OutpostVersion:   "1.0.4",
	})
	if rec.Code != http.StatusForbidden || decodeErrorCode(t, rec) != wire.ErrCodeInstanceRevoked {
		t.Fatalf("re-enroll revoked key status=%d body=%s", rec.Code, rec.Body.String())
	}
}

package pushrelay_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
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

type capturedAPNsReq struct {
	Proto   string
	Method  string
	Path    string
	Headers http.Header
	Body    map[string]any
	RawBody string
}

func generateTestAPNsP8(t *testing.T) (*ecdsa.PrivateKey, []byte) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate P-256 key: %v", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatalf("marshal PKCS8: %v", err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
	return priv, pemBytes
}

func startFakeAPNsH2Server(t *testing.T, handler func(w http.ResponseWriter, r *http.Request, cap capturedAPNsReq)) (*httptest.Server, *[]capturedAPNsReq, *sync.Mutex) {
	t.Helper()
	var (
		mu       sync.Mutex
		captured []capturedAPNsReq
	)
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		raw := make([]byte, 0)
		if r.Body != nil {
			dec := json.NewDecoder(r.Body)
			dec.UseNumber()
			_ = dec.Decode(&body)
			raw, _ = json.Marshal(body)
		}
		req := capturedAPNsReq{
			Proto:   r.Proto,
			Method:  r.Method,
			Path:    r.URL.Path,
			Headers: r.Header.Clone(),
			Body:    body,
			RawBody: string(raw),
		}
		mu.Lock()
		captured = append(captured, req)
		mu.Unlock()

		if handler != nil {
			handler(w, r, req)
			return
		}
		w.Header().Set("apns-id", "test-apns-id")
		w.WriteHeader(http.StatusOK)
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv, &captured, &mu
}

func verifyAPNsES256JWT(t *testing.T, authHeader string, pub *ecdsa.PublicKey, wantKeyID, wantTeamID string) (int64, string) {
	t.Helper()
	if !strings.HasPrefix(authHeader, "bearer ") {
		t.Fatalf("authorization header = %q, want bearer prefix", authHeader)
	}
	tok := strings.TrimPrefix(authHeader, "bearer ")
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		t.Fatalf("JWT parts = %d, want 3", len(parts))
	}

	hdrBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		t.Fatalf("decode JWT header: %v", err)
	}
	var hdr struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	if err := json.Unmarshal(hdrBytes, &hdr); err != nil {
		t.Fatalf("unmarshal JWT header: %v", err)
	}
	if hdr.Alg != "ES256" || hdr.Kid != wantKeyID {
		t.Fatalf("JWT header = %+v, want alg=ES256 kid=%s", hdr, wantKeyID)
	}

	claimsBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatalf("decode JWT claims: %v", err)
	}
	var claims struct {
		Iss string `json:"iss"`
		Iat int64  `json:"iat"`
	}
	if err := json.Unmarshal(claimsBytes, &claims); err != nil {
		t.Fatalf("unmarshal JWT claims: %v", err)
	}
	if claims.Iss != wantTeamID {
		t.Fatalf("JWT iss = %q, want %q", claims.Iss, wantTeamID)
	}

	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatalf("decode JWT sig: %v", err)
	}
	if len(sigBytes) != 64 {
		t.Fatalf("ES256 raw signature len = %d, want 64", len(sigBytes))
	}
	r := new(big.Int).SetBytes(sigBytes[:32])
	s := new(big.Int).SetBytes(sigBytes[32:])
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if !ecdsa.Verify(pub, digest[:], r, s) {
		t.Fatalf("ES256 JWT signature verification failed")
	}
	return claims.Iat, tok
}

func TestAPNsClientConfigValidation(t *testing.T) {
	t.Parallel()
	_, p8 := generateTestAPNsP8(t)

	cases := []struct {
		name string
		cfg  pushrelay.APNsConfig
	}{
		{"missing key", pushrelay.APNsConfig{TeamID: "TEAM123456", KeyID: "KEY1234567", AllowedBundleIDs: []string{"com.tumbleweedlabs.outpost"}}},
		{"bad key pem", pushrelay.APNsConfig{KeyPEM: []byte("not pem"), TeamID: "TEAM123456", KeyID: "KEY1234567", AllowedBundleIDs: []string{"com.tumbleweedlabs.outpost"}}},
		{"missing team id", pushrelay.APNsConfig{KeyPEM: p8, KeyID: "KEY1234567", AllowedBundleIDs: []string{"com.tumbleweedlabs.outpost"}}},
		{"missing key id", pushrelay.APNsConfig{KeyPEM: p8, TeamID: "TEAM123456", AllowedBundleIDs: []string{"com.tumbleweedlabs.outpost"}}},
		{"missing allowed bundle ids", pushrelay.APNsConfig{KeyPEM: p8, TeamID: "TEAM123456", KeyID: "KEY1234567"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := pushrelay.NewAPNsClient(tc.cfg); err == nil {
				t.Fatalf("NewAPNsClient(%s) unexpectedly succeeded", tc.name)
			}
		})
	}
}

func TestAPNsClientNotifySweepChallengeAndJWTRotation(t *testing.T) {
	t.Parallel()

	priv, p8 := generateTestAPNsP8(t)
	fc := clock.NewFake(time.Date(2026, 12, 20, 15, 0, 0, 0, time.UTC))

	prodSrv, prodReqs, prodMu := startFakeAPNsH2Server(t, nil)
	devSrv, devReqs, devMu := startFakeAPNsH2Server(t, nil)

	pool := x509.NewCertPool()
	pool.AddCert(prodSrv.Certificate())
	pool.AddCert(devSrv.Certificate())

	client, err := pushrelay.NewAPNsClient(pushrelay.APNsConfig{
		KeyPEM:           p8,
		TeamID:           "TEAM123456",
		KeyID:            "KEY1234567",
		AllowedBundleIDs: []string{"com.tumbleweedlabs.outpost", "com.tumbleweedlabs.outpost.dev"},
		ProductionURL:    prodSrv.URL,
		DevelopmentURL:   devSrv.URL,
		RootCAs:          pool,
		Clock:            fc,
	})
	if err != nil {
		t.Fatalf("NewAPNsClient: %v", err)
	}

	// 1. Disallowed app_id must fail closed before network call.
	err = client.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpNotify,
		Platform:    wire.PlatformIOS,
		DeviceToken: "deadbeef01",
		AppID:       "com.evil.app",
		EventType:   wire.EventTypeMail,
		Reference:   wire.MustNewReference(),
		CollapseID:  wire.MustNewCollapseID(),
	})
	if !errors.Is(err, pushrelay.ErrAppIDNotAllowed) {
		t.Fatalf("disallowed app_id err = %v, want ErrAppIDNotAllowed", err)
	}
	prodMu.Lock()
	if len(*prodReqs) != 0 {
		t.Fatalf("disallowed app_id should not send upstream request")
	}
	prodMu.Unlock()

	// 2. Notify across all 4 event types with explicit TTL and optional badge.
	expectedFallbacks := map[string]struct {
		title      string
		defaultTTL int
	}{
		wire.EventTypeMail:             {"New mail", wire.DefaultMailTTLSeconds},
		wire.EventTypeMailFollowUp:     {"Follow-up reminder", wire.DefaultMailTTLSeconds},
		wire.EventTypeCalendarReminder: {"Calendar reminder", wire.DefaultReminderTTLSeconds},
		wire.EventTypeTaskReminder:     {"Task reminder", wire.DefaultReminderTTLSeconds},
	}

	var firstJWT string
	for _, et := range []string{
		wire.EventTypeMail,
		wire.EventTypeMailFollowUp,
		wire.EventTypeCalendarReminder,
		wire.EventTypeTaskReminder,
	} {
		ref := wire.MustNewReference()
		cid := wire.MustNewCollapseID()
		var badge *int
		var ttl *int
		if et == wire.EventTypeMail {
			b := 7
			badge = &b
			v := 1800
			ttl = &v
		}
		if err := client.Send(t.Context(), pushrelay.UpstreamMessage{
			Op:              wire.OpNotify,
			Platform:        wire.PlatformIOS,
			DeviceToken:     "tok-" + et,
			AppID:           "com.tumbleweedlabs.outpost",
			APNsEnvironment: wire.APNsEnvProduction,
			EventType:       et,
			Reference:       ref,
			CollapseID:      cid,
			Badge:           badge,
			TTLSeconds:      ttl,
		}); err != nil {
			t.Fatalf("notify %s: %v", et, err)
		}

		prodMu.Lock()
		got := (*prodReqs)[len(*prodReqs)-1]
		prodMu.Unlock()

		if got.Proto != "HTTP/2.0" {
			t.Fatalf("APNs proto = %q, want HTTP/2.0", got.Proto)
		}
		if got.Path != "/3/device/tok-"+et {
			t.Fatalf("APNs path = %q", got.Path)
		}
		iat, jwtStr := verifyAPNsES256JWT(t, got.Headers.Get("Authorization"), &priv.PublicKey, "KEY1234567", "TEAM123456")
		if iat != fc.Now().Unix() {
			t.Fatalf("JWT iat = %d, want %d", iat, fc.Now().Unix())
		}
		if firstJWT == "" {
			firstJWT = jwtStr
		} else if jwtStr != firstJWT {
			t.Fatalf("JWT should be cached and reused across requests within refresh window")
		}

		if got.Headers.Get("apns-topic") != "com.tumbleweedlabs.outpost" {
			t.Fatalf("apns-topic = %q", got.Headers.Get("apns-topic"))
		}
		if got.Headers.Get("apns-push-type") != "alert" {
			t.Fatalf("apns-push-type = %q, want alert", got.Headers.Get("apns-push-type"))
		}
		if got.Headers.Get("apns-priority") != "10" {
			t.Fatalf("apns-priority = %q, want 10", got.Headers.Get("apns-priority"))
		}
		if got.Headers.Get("apns-collapse-id") != cid {
			t.Fatalf("apns-collapse-id = %q, want %q", got.Headers.Get("apns-collapse-id"), cid)
		}
		wantTTL := expectedFallbacks[et].defaultTTL
		if ttl != nil {
			wantTTL = *ttl
		}
		wantExp := strconv.FormatInt(fc.Now().Unix()+int64(wantTTL), 10)
		if got.Headers.Get("apns-expiration") != wantExp {
			t.Fatalf("apns-expiration = %q, want %q", got.Headers.Get("apns-expiration"), wantExp)
		}

		aps, ok := got.Body["aps"].(map[string]any)
		if !ok {
			t.Fatalf("missing aps object in %v", got.Body)
		}
		alert, ok := aps["alert"].(map[string]any)
		if !ok {
			t.Fatalf("missing aps.alert in %v", aps)
		}
		if alert["title"] != expectedFallbacks[et].title || alert["body"] != "Open Outpost to view." {
			t.Fatalf("aps.alert = %v, want title=%q body=%q", alert, expectedFallbacks[et].title, "Open Outpost to view.")
		}
		if mc, _ := aps["mutable-content"].(json.Number); mc.String() != "1" {
			t.Fatalf("aps.mutable-content = %v, want 1", aps["mutable-content"])
		}
		if et == wire.EventTypeMail {
			if ca, _ := aps["content-available"].(json.Number); ca.String() != "1" {
				t.Fatalf("new-mail aps.content-available = %v, want 1", aps["content-available"])
			}
		} else if _, hasCA := aps["content-available"]; hasCA {
			t.Fatalf("%s notify must not set aps.content-available, got %v", et, aps["content-available"])
		}
		if badge != nil {
			if b, _ := aps["badge"].(json.Number); b.String() != "7" {
				t.Fatalf("aps.badge = %v, want 7", aps["badge"])
			}
		} else if _, hasBadge := aps["badge"]; hasBadge {
			t.Fatalf("aps.badge should be omitted when nil, got %v", aps["badge"])
		}
		if got.Body["op"] != wire.OpNotify || got.Body["event_type"] != et || got.Body["reference"] != ref || got.Body["collapse_id"] != cid {
			t.Fatalf("unexpected notify top-level keys: %v", got.Body)
		}
	}

	// 3. Advance clock 10 minutes: JWT should still be reused.
	fc.Advance(10 * time.Minute)
	if err := client.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:              wire.OpSweep,
		Platform:        wire.PlatformIOS,
		DeviceToken:     "tok-sweep",
		AppID:           "com.tumbleweedlabs.outpost.dev",
		APNsEnvironment: wire.APNsEnvDevelopment,
	}); err != nil {
		t.Fatalf("sweep: %v", err)
	}
	devMu.Lock()
	if len(*devReqs) != 1 {
		t.Fatalf("development server requests = %d, want 1", len(*devReqs))
	}
	sweepReq := (*devReqs)[0]
	devMu.Unlock()

	_, sweepJWT := verifyAPNsES256JWT(t, sweepReq.Headers.Get("Authorization"), &priv.PublicKey, "KEY1234567", "TEAM123456")
	if sweepJWT != firstJWT {
		t.Fatalf("JWT rotated too early after 10 minutes")
	}
	if sweepReq.Headers.Get("apns-push-type") != "background" {
		t.Fatalf("sweep apns-push-type = %q, want background", sweepReq.Headers.Get("apns-push-type"))
	}
	if sweepReq.Headers.Get("apns-priority") != "5" {
		t.Fatalf("sweep apns-priority = %q, want 5", sweepReq.Headers.Get("apns-priority"))
	}
	if sweepReq.Headers.Get("apns-expiration") != "0" {
		t.Fatalf("sweep apns-expiration = %q, want 0", sweepReq.Headers.Get("apns-expiration"))
	}
	if sweepReq.Headers.Get("apns-collapse-id") != "" {
		t.Fatalf("sweep must not set apns-collapse-id, got %q", sweepReq.Headers.Get("apns-collapse-id"))
	}
	sweepAPS := sweepReq.Body["aps"].(map[string]any)
	if ca, _ := sweepAPS["content-available"].(json.Number); ca.String() != "1" {
		t.Fatalf("sweep content-available = %v, want 1", sweepAPS["content-available"])
	}
	if _, hasBadge := sweepAPS["badge"]; hasBadge {
		t.Fatalf("sweep must not set aps.badge")
	}
	if _, hasAlert := sweepAPS["alert"]; hasAlert {
		t.Fatalf("sweep must not set aps.alert")
	}
	if sweepReq.Body["op"] != wire.OpSweep {
		t.Fatalf("sweep op = %v, want sweep", sweepReq.Body["op"])
	}

	// 4. Advance clock another 40 minutes (total 50m >= 45m): JWT must rotate!
	fc.Advance(40 * time.Minute)
	if err := client.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:              wire.OpChallenge,
		Platform:        wire.PlatformIOS,
		DeviceToken:     "tok-chal",
		AppID:           "com.tumbleweedlabs.outpost",
		APNsEnvironment: wire.APNsEnvProduction,
		ChallengeNonce:  "nonce-1234567890abcdef",
		InstanceIDHash:  wire.SHA256Hex("rli_test"),
	}); err != nil {
		t.Fatalf("challenge: %v", err)
	}
	prodMu.Lock()
	chalReq := (*prodReqs)[len(*prodReqs)-1]
	prodMu.Unlock()

	chalIAT, chalJWT := verifyAPNsES256JWT(t, chalReq.Headers.Get("Authorization"), &priv.PublicKey, "KEY1234567", "TEAM123456")
	if chalJWT == firstJWT || chalIAT != fc.Now().Unix() {
		t.Fatalf("expected rotated JWT after 50 minutes (iat=%d, want=%d)", chalIAT, fc.Now().Unix())
	}
	if chalReq.Headers.Get("apns-push-type") != "background" ||
		chalReq.Headers.Get("apns-priority") != "5" ||
		chalReq.Headers.Get("apns-expiration") != "0" {
		t.Fatalf("unexpected challenge headers: %v", chalReq.Headers)
	}
	chalAPS := chalReq.Body["aps"].(map[string]any)
	if ca, _ := chalAPS["content-available"].(json.Number); ca.String() != "1" {
		t.Fatalf("challenge content-available = %v, want 1", chalAPS["content-available"])
	}
	if _, hasBadge := chalAPS["badge"]; hasBadge {
		t.Fatalf("challenge must not include badge")
	}
	if chalReq.Body["op"] != wire.OpChallenge ||
		chalReq.Body["challenge_nonce"] != "nonce-1234567890abcdef" ||
		chalReq.Body["instance_id_hash"] != wire.SHA256Hex("rli_test") {
		t.Fatalf("unexpected challenge body: %v", chalReq.Body)
	}

	// 5. Dismiss is Android-only and must be rejected on APNs.
	if err := client.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpDismiss,
		Platform:    wire.PlatformIOS,
		DeviceToken: "tok-dismiss",
		AppID:       "com.tumbleweedlabs.outpost",
		CollapseID:  wire.MustNewCollapseID(),
	}); err == nil {
		t.Fatal("expected dismiss on APNs to return error")
	}
}

func TestAPNsClientErrorMappingAndServerBindingDeletion(t *testing.T) {
	t.Parallel()

	priv, p8 := generateTestAPNsP8(t)
	fc := clock.NewFake(time.Date(2026, 12, 20, 16, 0, 0, 0, time.UTC))

	var (
		mu         sync.Mutex
		nextStatus int
		nextReason string
	)
	setResp := func(status int, reason string) {
		mu.Lock()
		nextStatus = status
		nextReason = reason
		mu.Unlock()
	}

	apnsSrv, apnsReqs, apnsMu := startFakeAPNsH2Server(t, func(w http.ResponseWriter, _ *http.Request, _ capturedAPNsReq) {
		mu.Lock()
		st, reason := nextStatus, nextReason
		mu.Unlock()
		if st == 0 || st == http.StatusOK {
			w.WriteHeader(http.StatusOK)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(st)
		_ = json.NewEncoder(w).Encode(map[string]string{"reason": reason})
	})

	pool := x509.NewCertPool()
	pool.AddCert(apnsSrv.Certificate())

	apnsClient, err := pushrelay.NewAPNsClient(pushrelay.APNsConfig{
		KeyPEM:           p8,
		TeamID:           "TEAM123456",
		KeyID:            "KEY1234567",
		AllowedBundleIDs: []string{"com.tumbleweedlabs.outpost"},
		ProductionURL:    apnsSrv.URL,
		DevelopmentURL:   apnsSrv.URL,
		RootCAs:          pool,
		Clock:            fc,
	})
	if err != nil {
		t.Fatalf("NewAPNsClient: %v", err)
	}

	// Direct unit check on error mappings.
	for _, tc := range []struct {
		name      string
		status    int
		reason    string
		wantUnreg bool
	}{
		{"410 Unregistered", http.StatusGone, "Unregistered", true},
		{"400 BadDeviceToken", http.StatusBadRequest, "BadDeviceToken", true},
		{"400 BadExpirationDate", http.StatusBadRequest, "BadExpirationDate", false},
		{"429 TooManyRequests", http.StatusTooManyRequests, "TooManyRequests", false},
		{"500 InternalServerError", http.StatusInternalServerError, "InternalServerError", false},
	} {
		setResp(tc.status, tc.reason)
		secretTok := "secret-raw-apns-token-do-not-log"
		err := apnsClient.Send(t.Context(), pushrelay.UpstreamMessage{
			Op:          wire.OpSweep,
			Platform:    wire.PlatformIOS,
			DeviceToken: secretTok,
			AppID:       "com.tumbleweedlabs.outpost",
		})
		if err == nil {
			t.Fatalf("%s: expected error", tc.name)
		}
		if errors.Is(err, pushrelay.ErrDeviceUnregistered) != tc.wantUnreg {
			t.Fatalf("%s: errors.Is(ErrDeviceUnregistered) = %v, want %v (err=%v)", tc.name, !tc.wantUnreg, tc.wantUnreg, err)
		}
		if strings.Contains(err.Error(), secretTok) {
			t.Fatalf("%s: error leaked raw device token: %v", tc.name, err)
		}
	}

	// 403 ExpiredProviderToken / InvalidProviderToken must invalidate cached JWT
	// immediately so the very next send signs a fresh token with a new iat.
	setResp(http.StatusOK, "")
	if err := apnsClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpSweep,
		Platform:    wire.PlatformIOS,
		DeviceToken: "tok-jwt-cache-check",
		AppID:       "com.tumbleweedlabs.outpost",
	}); err != nil {
		t.Fatalf("initial sweep before 403: %v", err)
	}
	apnsMu.Lock()
	firstAuth := (*apnsReqs)[len(*apnsReqs)-1].Headers.Get("Authorization")
	apnsMu.Unlock()
	firstIAT, firstTok := verifyAPNsES256JWT(t, firstAuth, &priv.PublicKey, "KEY1234567", "TEAM123456")

	fc.Advance(1 * time.Minute)
	setResp(http.StatusForbidden, "ExpiredProviderToken")
	err = apnsClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpSweep,
		Platform:    wire.PlatformIOS,
		DeviceToken: "tok-jwt-cache-check",
		AppID:       "com.tumbleweedlabs.outpost",
	})
	if err == nil || errors.Is(err, pushrelay.ErrDeviceUnregistered) {
		t.Fatalf("403 ExpiredProviderToken err = %v, want non-unregistered UpstreamError", err)
	}

	setResp(http.StatusOK, "")
	if err := apnsClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpSweep,
		Platform:    wire.PlatformIOS,
		DeviceToken: "tok-jwt-cache-check",
		AppID:       "com.tumbleweedlabs.outpost",
	}); err != nil {
		t.Fatalf("sweep after 403 invalidation: %v", err)
	}
	apnsMu.Lock()
	refreshedAuth := (*apnsReqs)[len(*apnsReqs)-1].Headers.Get("Authorization")
	apnsMu.Unlock()
	refreshedIAT, refreshedTok := verifyAPNsES256JWT(t, refreshedAuth, &priv.PublicKey, "KEY1234567", "TEAM123456")
	if refreshedTok == firstTok || refreshedIAT <= firstIAT {
		t.Fatalf("expected fresh JWT after 403 ExpiredProviderToken (firstIAT=%d, refreshedIAT=%d)", firstIAT, refreshedIAT)
	}

	// End-to-end with pushrelay.Server: APNs 410 Unregistered and 400 BadDeviceToken
	// trigger immediate binding deletion + 410 device_unregistered.
	store, err := pushrelay.OpenStore(t.Context(), pushrelay.StoreOptions{
		DBPath: filepath.Join(t.TempDir(), "relay.db"),
		Clock:  fc,
	})
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	srv := pushrelay.NewServer(pushrelay.ServerConfig{
		Store:         store,
		Clock:         fc,
		Sender:        pushrelay.NewPlatformRouter(apnsClient, nil),
		AllowedAppIDs: map[string][]string{wire.PlatformIOS: {"com.tumbleweedlabs.outpost"}},
	})

	rc := newTestRelayClient(t, srv, fc, "198.51.100.10:12345")
	rc.mustEnroll("1.0.4", "")

	for _, tc := range []struct {
		name   string
		token  string
		status int
		reason string
	}{
		{"410 Unregistered", "apns-dead-token-410", http.StatusGone, "Unregistered"},
		{"400 BadDeviceToken", "apns-dead-token-400", http.StatusBadRequest, "BadDeviceToken"},
	} {
		// Allow challenge push to succeed first.
		setResp(http.StatusOK, "")
		devPriv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatalf("generate device key: %v", err)
		}
		devPub, _ := wire.EncodeES256PublicKey(&devPriv.PublicKey)
		tokenHash := wire.SHA256Hex(tc.token)
		regSig, _ := wire.SignES256(devPriv, wire.DeviceRegisterSigningPayload(wire.PlatformIOS, tokenHash, "com.tumbleweedlabs.outpost", 1))

		// Register device -> APNs receives silent challenge push.
		regRec := rc.postJSON("/v1/devices/register", wire.RegisterDeviceRequest{
			RelayInstanceID:    rc.instanceID,
			Platform:           wire.PlatformIOS,
			DeviceToken:        tc.token,
			AppID:              "com.tumbleweedlabs.outpost",
			APNsEnvironment:    wire.APNsEnvProduction,
			DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
			DevicePublicKey:    devPub,
			KeyCounter:         1,
			DeviceSignature:    regSig,
		})
		if regRec.Code != http.StatusOK {
			t.Fatalf("%s register status = %d body=%s", tc.name, regRec.Code, regRec.Body.String())
		}
		var regResp wire.RegisterDeviceResponse
		if err := json.Unmarshal(regRec.Body.Bytes(), &regResp); err != nil {
			t.Fatalf("unmarshal register: %v", err)
		}

		apnsMu.Lock()
		chalReq := (*apnsReqs)[len(*apnsReqs)-1]
		apnsMu.Unlock()
		nonce, _ := chalReq.Body["challenge_nonce"].(string)
		if nonce == "" {
			t.Fatalf("%s: expected challenge_nonce in APNs challenge push, got %v", tc.name, chalReq.Body)
		}

		verSig, _ := wire.SignES256(devPriv, wire.DeviceChallengeSigningPayload(nonce, tokenHash, regResp.InstanceIDHash))
		verRec := rc.postJSON("/v1/devices/verify", wire.VerifyDeviceRequest{
			RelayInstanceID:    rc.instanceID,
			Platform:           wire.PlatformIOS,
			DeviceToken:        tc.token,
			DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
			DevicePublicKey:    devPub,
			ChallengeNonce:     nonce,
			DeviceSignature:    verSig,
		})
		if verRec.Code != http.StatusOK {
			t.Fatalf("%s verify status = %d body=%s", tc.name, verRec.Code, verRec.Body.String())
		}

		// Inject APNs dead-token response and send a notification.
		setResp(tc.status, tc.reason)
		sendRec := rc.postJSON("/v1/push/send", wire.SendPushRequest{
			RelayInstanceID: rc.instanceID,
			Op:              wire.OpNotify,
			Platform:        wire.PlatformIOS,
			DeviceToken:     tc.token,
			AppID:           "com.tumbleweedlabs.outpost",
			EventType:       wire.EventTypeMail,
			Reference:       wire.MustNewReference(),
			CollapseID:      wire.MustNewCollapseID(),
		})
		if sendRec.Code != http.StatusGone {
			t.Fatalf("%s send status = %d, want 410 body=%s", tc.name, sendRec.Code, sendRec.Body.String())
		}
		var errResp wire.ErrorResponse
		_ = json.Unmarshal(sendRec.Body.Bytes(), &errResp)
		if errResp.Error != wire.ErrCodeDeviceUnregistered {
			t.Fatalf("%s error = %q, want %q", tc.name, errResp.Error, wire.ErrCodeDeviceUnregistered)
		}

		// Binding must have been deleted immediately: next send returns 410 device_not_registered without hitting APNs.
		apnsMu.Lock()
		countBefore := len(*apnsReqs)
		apnsMu.Unlock()
		secondRec := rc.postJSON("/v1/push/send", wire.SendPushRequest{
			RelayInstanceID: rc.instanceID,
			Op:              wire.OpSweep,
			Platform:        wire.PlatformIOS,
			DeviceToken:     tc.token,
			AppID:           "com.tumbleweedlabs.outpost",
		})
		if secondRec.Code != http.StatusGone {
			t.Fatalf("%s second send status = %d, want 410", tc.name, secondRec.Code)
		}
		var errResp2 wire.ErrorResponse
		_ = json.Unmarshal(secondRec.Body.Bytes(), &errResp2)
		if errResp2.Error != wire.ErrCodeDeviceNotRegistered {
			t.Fatalf("%s second error = %q, want %q", tc.name, errResp2.Error, wire.ErrCodeDeviceNotRegistered)
		}
		apnsMu.Lock()
		countAfter := len(*apnsReqs)
		apnsMu.Unlock()
		if countAfter != countBefore {
			t.Fatalf("%s: expected deleted binding not to call APNs again", tc.name)
		}
	}
}

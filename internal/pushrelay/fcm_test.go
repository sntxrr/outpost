package pushrelay_test

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

type capturedFCMReq struct {
	Method  string
	Path    string
	Headers http.Header
	Body    map[string]any
	RawBody string
}

func generateTestServiceAccountJSON(t *testing.T, projectID, tokenURI string) (*rsa.PrivateKey, []byte) {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA key: %v", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatalf("marshal PKCS8 RSA: %v", err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
	sa := map[string]string{
		"type":         "service_account",
		"project_id":   projectID,
		"private_key":  string(pemBytes),
		"client_email": "push-relay@" + projectID + ".iam.gserviceaccount.com",
		"token_uri":    tokenURI,
	}
	raw, err := json.Marshal(sa)
	if err != nil {
		t.Fatalf("marshal service account JSON: %v", err)
	}
	return priv, raw
}

func startFakeGoogleOAuthAndFCM(t *testing.T, projectID string, rsaPub *rsa.PublicKey, fcmHandler func(w http.ResponseWriter, r *http.Request, req capturedFCMReq)) (*httptest.Server, *[]capturedFCMReq, *sync.Mutex, *atomic.Int32) {
	t.Helper()
	var (
		mu         sync.Mutex
		captured   []capturedFCMReq
		oauthCalls atomic.Int32
	)
	const issuedToken = "ya29.fake-fcm-access-token"

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/oauth2/token" {
			oauthCalls.Add(1)
			if err := r.ParseForm(); err != nil {
				http.Error(w, "bad form", http.StatusBadRequest)
				return
			}
			if got := r.FormValue("grant_type"); got != "urn:ietf:params:oauth:grant-type:jwt-bearer" {
				http.Error(w, "bad grant_type", http.StatusBadRequest)
				return
			}
			assertion := r.FormValue("assertion")
			parts := strings.Split(assertion, ".")
			if len(parts) != 3 {
				http.Error(w, "bad jwt", http.StatusBadRequest)
				return
			}
			sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
			if err != nil {
				http.Error(w, "bad sig encoding", http.StatusBadRequest)
				return
			}
			digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
			if err := rsa.VerifyPKCS1v15(rsaPub, crypto.SHA256, digest[:], sigBytes); err != nil {
				http.Error(w, "invalid RS256 signature", http.StatusUnauthorized)
				return
			}
			claimsBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
			if err != nil || !strings.Contains(string(claimsBytes), "https://www.googleapis.com/auth/firebase.messaging") {
				http.Error(w, "missing firebase.messaging scope", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": issuedToken,
				"token_type":   "Bearer",
				"expires_in":   3600,
			})
			return
		}

		if r.Header.Get("Authorization") != "Bearer "+issuedToken {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{"code": 401, "status": "UNAUTHENTICATED"},
			})
			return
		}

		var body map[string]any
		dec := json.NewDecoder(r.Body)
		dec.UseNumber()
		_ = dec.Decode(&body)
		raw, _ := json.Marshal(body)

		req := capturedFCMReq{
			Method:  r.Method,
			Path:    r.URL.Path,
			Headers: r.Header.Clone(),
			Body:    body,
			RawBody: string(raw),
		}
		mu.Lock()
		captured = append(captured, req)
		mu.Unlock()

		if fcmHandler != nil {
			fcmHandler(w, r, req)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"name": "projects/" + projectID + "/messages/12345",
		})
	}))
	t.Cleanup(srv.Close)
	return srv, &captured, &mu, &oauthCalls
}

func TestFCMClientConfigValidation(t *testing.T) {
	t.Parallel()
	_, saJSON := generateTestServiceAccountJSON(t, "proj-1", "https://127.0.0.1/oauth2/token")

	cases := []struct {
		name string
		cfg  pushrelay.FCMConfig
	}{
		{"missing credentials", pushrelay.FCMConfig{ProjectID: "proj-1", AllowedPackageIDs: []string{"com.tumbleweedlabs.outpost"}}},
		{"bad json", pushrelay.FCMConfig{ServiceAccountJSON: []byte("{bad"), AllowedPackageIDs: []string{"com.tumbleweedlabs.outpost"}}},
		{"missing allowed packages", pushrelay.FCMConfig{ServiceAccountJSON: saJSON}},
		{"missing project id", pushrelay.FCMConfig{ServiceAccountJSON: []byte(`{"type":"service_account","client_email":"a@b.iam.gserviceaccount.com","private_key":""}`), AllowedPackageIDs: []string{"com.tumbleweedlabs.outpost"}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := pushrelay.NewFCMClient(tc.cfg); err == nil {
				t.Fatalf("NewFCMClient(%s) unexpectedly succeeded", tc.name)
			}
		})
	}
}

func TestFCMClientNotifyDismissSweepChallengeAndOAuth(t *testing.T) {
	t.Parallel()

	const projectID = "outpost-test-proj"
	// Bootstrap TLS server first so we know its token_uri, then sign with the RSA key.
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA key: %v", err)
	}
	srv, reqs, mu, oauthCalls := startFakeGoogleOAuthAndFCM(t, projectID, &rsaKey.PublicKey, nil)

	der, err := x509.MarshalPKCS8PrivateKey(rsaKey)
	if err != nil {
		t.Fatalf("marshal PKCS8: %v", err)
	}
	saJSON, _ := json.Marshal(map[string]string{
		"type":         "service_account",
		"project_id":   projectID,
		"private_key":  string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})),
		"client_email": "push-relay@" + projectID + ".iam.gserviceaccount.com",
		"token_uri":    srv.URL + "/oauth2/token",
	})

	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())

	client, err := pushrelay.NewFCMClient(pushrelay.FCMConfig{
		ServiceAccountJSON: saJSON,
		AllowedPackageIDs:  []string{"com.tumbleweedlabs.outpost", "com.tumbleweedlabs.outpost.dev"},
		Endpoint:           srv.URL,
		RootCAs:            pool,
	})
	if err != nil {
		t.Fatalf("NewFCMClient: %v", err)
	}

	// 1. Disallowed app_id must fail closed before OAuth or FCM calls.
	err = client.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpNotify,
		Platform:    wire.PlatformAndroid,
		DeviceToken: "fcm-tok-evil",
		AppID:       "com.evil.android",
		EventType:   wire.EventTypeMail,
		Reference:   wire.MustNewReference(),
		CollapseID:  wire.MustNewCollapseID(),
	})
	if !errors.Is(err, pushrelay.ErrAppIDNotAllowed) {
		t.Fatalf("disallowed app_id err = %v, want ErrAppIDNotAllowed", err)
	}
	if oauthCalls.Load() != 0 {
		t.Fatalf("disallowed app_id should not call OAuth endpoint")
	}

	// 2. Notify: HIGH priority, data-only (no notification block), restricted_package_name, NO collapse_key!
	ref := wire.MustNewReference()
	cid := wire.MustNewCollapseID()
	ttl := 900
	if err := client.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpNotify,
		Platform:    wire.PlatformAndroid,
		DeviceToken: "fcm-tok-1",
		AppID:       "com.tumbleweedlabs.outpost",
		EventType:   wire.EventTypeMail,
		Reference:   ref,
		CollapseID:  cid,
		TTLSeconds:  &ttl,
	}); err != nil {
		t.Fatalf("FCM notify: %v", err)
	}

	mu.Lock()
	notifyReq := (*reqs)[len(*reqs)-1]
	mu.Unlock()

	if notifyReq.Path != "/v1/projects/"+projectID+"/messages:send" {
		t.Fatalf("FCM path = %q", notifyReq.Path)
	}
	msgObj := notifyReq.Body["message"].(map[string]any)
	if _, hasNotif := msgObj["notification"]; hasNotif {
		t.Fatalf("FCM notify must be data-only, found notification block: %v", msgObj)
	}
	if msgObj["token"] != "fcm-tok-1" {
		t.Fatalf("message.token = %v", msgObj["token"])
	}
	android := msgObj["android"].(map[string]any)
	if android["restricted_package_name"] != "com.tumbleweedlabs.outpost" {
		t.Fatalf("restricted_package_name = %v", android["restricted_package_name"])
	}
	if android["priority"] != "HIGH" {
		t.Fatalf("notify android.priority = %v, want HIGH", android["priority"])
	}
	if _, hasCollapseKey := android["collapse_key"]; hasCollapseKey {
		t.Fatalf("FCM notify must NEVER set android.collapse_key, got %v", android["collapse_key"])
	}
	if android["ttl"] != "900s" {
		t.Fatalf("notify android.ttl = %v, want 900s", android["ttl"])
	}
	data := msgObj["data"].(map[string]any)
	if data["op"] != wire.OpNotify || data["event_type"] != wire.EventTypeMail || data["reference"] != ref || data["collapse_id"] != cid {
		t.Fatalf("unexpected notify data: %v", data)
	}

	// 3. Dismiss: NORMAL priority, data-only {op: dismiss, collapse_id}, restricted_package_name.
	if err := client.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpDismiss,
		Platform:    wire.PlatformAndroid,
		DeviceToken: "fcm-tok-1",
		AppID:       "com.tumbleweedlabs.outpost",
		CollapseID:  cid,
	}); err != nil {
		t.Fatalf("FCM dismiss: %v", err)
	}
	mu.Lock()
	dismissReq := (*reqs)[len(*reqs)-1]
	mu.Unlock()
	dMsg := dismissReq.Body["message"].(map[string]any)
	dAndroid := dMsg["android"].(map[string]any)
	if dAndroid["priority"] != "NORMAL" || dAndroid["restricted_package_name"] != "com.tumbleweedlabs.outpost" {
		t.Fatalf("unexpected dismiss android config: %v", dAndroid)
	}
	if _, hasCK := dAndroid["collapse_key"]; hasCK {
		t.Fatalf("dismiss must not set collapse_key")
	}
	dData := dMsg["data"].(map[string]any)
	if len(dData) != 2 || dData["op"] != wire.OpDismiss || dData["collapse_id"] != cid {
		t.Fatalf("unexpected dismiss data: %v", dData)
	}

	// 4. Sweep: NORMAL priority, data-only {op: sweep}.
	if err := client.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpSweep,
		Platform:    wire.PlatformAndroid,
		DeviceToken: "fcm-tok-1",
		AppID:       "com.tumbleweedlabs.outpost.dev",
	}); err != nil {
		t.Fatalf("FCM sweep: %v", err)
	}
	mu.Lock()
	sweepReq := (*reqs)[len(*reqs)-1]
	mu.Unlock()
	sMsg := sweepReq.Body["message"].(map[string]any)
	sAndroid := sMsg["android"].(map[string]any)
	if sAndroid["priority"] != "NORMAL" || sAndroid["restricted_package_name"] != "com.tumbleweedlabs.outpost.dev" {
		t.Fatalf("unexpected sweep android config: %v", sAndroid)
	}
	sData := sMsg["data"].(map[string]any)
	if len(sData) != 1 || sData["op"] != wire.OpSweep {
		t.Fatalf("unexpected sweep data: %v", sData)
	}

	// 5. Challenge: NORMAL priority, data-only {op: challenge, challenge_nonce, instance_id_hash}.
	instHash := wire.SHA256Hex("rli_fcm_test")
	if err := client.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:             wire.OpChallenge,
		Platform:       wire.PlatformAndroid,
		DeviceToken:    "fcm-tok-1",
		AppID:          "com.tumbleweedlabs.outpost",
		ChallengeNonce: "fcm-nonce-1234567890",
		InstanceIDHash: instHash,
	}); err != nil {
		t.Fatalf("FCM challenge: %v", err)
	}
	mu.Lock()
	chalReq := (*reqs)[len(*reqs)-1]
	mu.Unlock()
	cMsg := chalReq.Body["message"].(map[string]any)
	cAndroid := cMsg["android"].(map[string]any)
	if cAndroid["priority"] != "NORMAL" {
		t.Fatalf("challenge android.priority = %v, want NORMAL", cAndroid["priority"])
	}
	cData := cMsg["data"].(map[string]any)
	if len(cData) != 3 || cData["op"] != wire.OpChallenge || cData["challenge_nonce"] != "fcm-nonce-1234567890" || cData["instance_id_hash"] != instHash {
		t.Fatalf("unexpected challenge data: %v", cData)
	}

	// OAuth token should have been fetched once and cached across all 4 FCM sends.
	if got := oauthCalls.Load(); got != 1 {
		t.Fatalf("OAuth token endpoint calls = %d, want 1 (token should be cached)", got)
	}
}

func TestFCMClientErrorMappingAndServerBindingDeletion(t *testing.T) {
	t.Parallel()

	const projectID = "outpost-err-proj"
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA key: %v", err)
	}

	var (
		mu       sync.Mutex
		nextCode int
		nextBody map[string]any
	)
	setResp := func(code int, body map[string]any) {
		mu.Lock()
		nextCode = code
		nextBody = body
		mu.Unlock()
	}

	srv, fcmReqs, fcmMu, oauthCalls := startFakeGoogleOAuthAndFCM(t, projectID, &rsaKey.PublicKey, func(w http.ResponseWriter, _ *http.Request, _ capturedFCMReq) {
		mu.Lock()
		code, body := nextCode, nextBody
		mu.Unlock()
		if code == 0 || code == http.StatusOK {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"name": "projects/" + projectID + "/messages/1"})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_ = json.NewEncoder(w).Encode(body)
	})

	der, _ := x509.MarshalPKCS8PrivateKey(rsaKey)
	saJSON, _ := json.Marshal(map[string]string{
		"type":         "service_account",
		"project_id":   projectID,
		"private_key":  string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})),
		"client_email": "push-relay@" + projectID + ".iam.gserviceaccount.com",
		"token_uri":    srv.URL + "/oauth2/token",
	})
	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())

	fcmClient, err := pushrelay.NewFCMClient(pushrelay.FCMConfig{
		ServiceAccountJSON: saJSON,
		AllowedPackageIDs:  []string{"com.tumbleweedlabs.outpost"},
		Endpoint:           srv.URL,
		RootCAs:            pool,
	})
	if err != nil {
		t.Fatalf("NewFCMClient: %v", err)
	}

	unregBody := map[string]any{
		"error": map[string]any{
			"code":    404,
			"message": "Requested entity was not found.",
			"status":  "NOT_FOUND",
			"details": []map[string]any{
				{
					"@type":     "type.googleapis.com/google.firebase.fcm.v1.FcmError",
					"errorCode": "UNREGISTERED",
				},
			},
		},
	}
	generic404Body := map[string]any{
		"error": map[string]any{
			"code":    404,
			"message": "Project not found.",
			"status":  "NOT_FOUND",
		},
	}

	for _, tc := range []struct {
		name      string
		code      int
		body      map[string]any
		wantUnreg bool
	}{
		{"404 UNREGISTERED", http.StatusNotFound, unregBody, true},
		{"404 generic NOT_FOUND", http.StatusNotFound, generic404Body, false},
		{"429 QUOTA_EXCEEDED", http.StatusTooManyRequests, map[string]any{"error": map[string]any{"code": 429, "status": "RESOURCE_EXHAUSTED"}}, false},
		{"503 UNAVAILABLE", http.StatusServiceUnavailable, map[string]any{"error": map[string]any{"code": 503, "status": "UNAVAILABLE"}}, false},
	} {
		setResp(tc.code, tc.body)
		secretTok := "secret-fcm-token-must-not-leak"
		err := fcmClient.Send(t.Context(), pushrelay.UpstreamMessage{
			Op:          wire.OpSweep,
			Platform:    wire.PlatformAndroid,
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

	// 401 UNAUTHENTICATED must invalidate the cached OAuth token so the next send
	// fetches a fresh access token from the OAuth endpoint.
	oauthBefore401 := oauthCalls.Load()
	setResp(http.StatusUnauthorized, map[string]any{
		"error": map[string]any{"code": 401, "status": "UNAUTHENTICATED"},
	})
	if err := fcmClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpSweep,
		Platform:    wire.PlatformAndroid,
		DeviceToken: "tok-fcm-401-refresh",
		AppID:       "com.tumbleweedlabs.outpost",
	}); err == nil {
		t.Fatal("expected 401 error from FCM")
	}
	setResp(http.StatusOK, nil)
	if err := fcmClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpSweep,
		Platform:    wire.PlatformAndroid,
		DeviceToken: "tok-fcm-401-refresh",
		AppID:       "com.tumbleweedlabs.outpost",
	}); err != nil {
		t.Fatalf("FCM send after 401 refresh: %v", err)
	}
	if oauthCalls.Load() != oauthBefore401+1 {
		t.Fatalf("OAuth calls after 401 = %d, want %d", oauthCalls.Load(), oauthBefore401+1)
	}

	// End-to-end with pushrelay.Server: FCM 404 UNREGISTERED immediately deletes binding + returns 410 device_unregistered.
	fc := clock.NewFake(time.Date(2026, 12, 20, 17, 0, 0, 0, time.UTC))
	store, err := pushrelay.OpenStore(t.Context(), pushrelay.StoreOptions{
		DBPath: filepath.Join(t.TempDir(), "relay.db"),
		Clock:  fc,
	})
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	relaySrv := pushrelay.NewServer(pushrelay.ServerConfig{
		Store:         store,
		Clock:         fc,
		Sender:        pushrelay.NewPlatformRouter(nil, fcmClient),
		AllowedAppIDs: map[string][]string{wire.PlatformAndroid: {"com.tumbleweedlabs.outpost"}},
	})
	rc := newTestRelayClient(t, relaySrv, fc, "198.51.100.20:23456")
	rc.mustEnroll("1.0.4", "")

	setResp(http.StatusOK, nil)
	devPriv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	devPub, _ := wire.EncodeES256PublicKey(&devPriv.PublicKey)
	deadTok := "android-dead-token-404"
	tokenHash := wire.SHA256Hex(deadTok)
	regSig, _ := wire.SignES256(devPriv, wire.DeviceRegisterSigningPayload(wire.PlatformAndroid, tokenHash, "com.tumbleweedlabs.outpost", 1))

	regRec := rc.postJSON("/v1/devices/register", wire.RegisterDeviceRequest{
		RelayInstanceID:    rc.instanceID,
		Platform:           wire.PlatformAndroid,
		DeviceToken:        deadTok,
		AppID:              "com.tumbleweedlabs.outpost",
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    devPub,
		KeyCounter:         1,
		DeviceSignature:    regSig,
	})
	if regRec.Code != http.StatusOK {
		t.Fatalf("register status = %d body=%s", regRec.Code, regRec.Body.String())
	}
	var regResp wire.RegisterDeviceResponse
	_ = json.Unmarshal(regRec.Body.Bytes(), &regResp)

	fcmMu.Lock()
	chalReq := (*fcmReqs)[len(*fcmReqs)-1]
	fcmMu.Unlock()
	chalData := chalReq.Body["message"].(map[string]any)["data"].(map[string]any)
	nonce := chalData["challenge_nonce"].(string)

	verSig, _ := wire.SignES256(devPriv, wire.DeviceChallengeSigningPayload(nonce, tokenHash, regResp.InstanceIDHash))
	verRec := rc.postJSON("/v1/devices/verify", wire.VerifyDeviceRequest{
		RelayInstanceID:    rc.instanceID,
		Platform:           wire.PlatformAndroid,
		DeviceToken:        deadTok,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    devPub,
		ChallengeNonce:     nonce,
		DeviceSignature:    verSig,
	})
	if verRec.Code != http.StatusOK {
		t.Fatalf("verify status = %d body=%s", verRec.Code, verRec.Body.String())
	}

	// Inject FCM 404 UNREGISTERED.
	setResp(http.StatusNotFound, unregBody)
	sendRec := rc.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: rc.instanceID,
		Op:              wire.OpNotify,
		Platform:        wire.PlatformAndroid,
		DeviceToken:     deadTok,
		AppID:           "com.tumbleweedlabs.outpost",
		EventType:       wire.EventTypeTaskReminder,
		Reference:       wire.MustNewReference(),
		CollapseID:      wire.MustNewCollapseID(),
	})
	if sendRec.Code != http.StatusGone {
		t.Fatalf("send status = %d, want 410 body=%s", sendRec.Code, sendRec.Body.String())
	}
	var errResp wire.ErrorResponse
	_ = json.Unmarshal(sendRec.Body.Bytes(), &errResp)
	if errResp.Error != wire.ErrCodeDeviceUnregistered {
		t.Fatalf("error = %q, want %q", errResp.Error, wire.ErrCodeDeviceUnregistered)
	}

	// Next send must immediately fail with 410 device_not_registered without calling FCM.
	fcmMu.Lock()
	countBefore := len(*fcmReqs)
	fcmMu.Unlock()
	secondRec := rc.postJSON("/v1/push/send", wire.SendPushRequest{
		RelayInstanceID: rc.instanceID,
		Op:              wire.OpDismiss,
		Platform:        wire.PlatformAndroid,
		DeviceToken:     deadTok,
		AppID:           "com.tumbleweedlabs.outpost",
		CollapseID:      wire.MustNewCollapseID(),
	})
	if secondRec.Code != http.StatusGone {
		t.Fatalf("second send status = %d, want 410", secondRec.Code)
	}
	var errResp2 wire.ErrorResponse
	_ = json.Unmarshal(secondRec.Body.Bytes(), &errResp2)
	if errResp2.Error != wire.ErrCodeDeviceNotRegistered {
		t.Fatalf("second error = %q, want %q", errResp2.Error, wire.ErrCodeDeviceNotRegistered)
	}
	fcmMu.Lock()
	countAfter := len(*fcmReqs)
	fcmMu.Unlock()
	if countAfter != countBefore {
		t.Fatalf("expected deleted binding not to call FCM again")
	}
}

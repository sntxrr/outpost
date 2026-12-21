package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

func TestOutpostPushRelayLoopbackTLSAndAPNsDispatch(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()

	// Create a fake APNs HTTP/2 TLS server.
	apnsReceived := make(chan map[string]any, 4)
	apnsSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 2 {
			http.Error(w, "h2 required", http.StatusUpgradeRequired)
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		apnsReceived <- body
		w.WriteHeader(http.StatusOK)
	}))
	apnsSrv.EnableHTTP2 = true
	apnsSrv.StartTLS()
	t.Cleanup(apnsSrv.Close)

	// Write fake APNs CA cert + test .p8 key.
	upstreamCAFile := filepath.Join(tmpDir, "upstream-ca.pem")
	if err := os.WriteFile(upstreamCAFile, pem.EncodeToMemory(&pem.Block{
		Type:  "CERTIFICATE",
		Bytes: apnsSrv.Certificate().Raw,
	}), 0o600); err != nil {
		t.Fatalf("write upstream CA: %v", err)
	}

	apnsPriv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate P-256 key: %v", err)
	}
	apnsDER, err := x509.MarshalPKCS8PrivateKey(apnsPriv)
	if err != nil {
		t.Fatalf("marshal PKCS8: %v", err)
	}
	apnsKeyFile := filepath.Join(tmpDir, "apns.p8")
	if err := os.WriteFile(apnsKeyFile, pem.EncodeToMemory(&pem.Block{
		Type:  "PRIVATE KEY",
		Bytes: apnsDER,
	}), 0o600); err != nil {
		t.Fatalf("write apns.p8: %v", err)
	}

	relayCAOut := filepath.Join(tmpDir, "relay-ca.pem")
	dbPath := filepath.Join(tmpDir, "relay.db")

	ctx, cancel := context.WithCancel(t.Context())
	pr, pw := io.Pipe()
	var stderrBuf bytes.Buffer
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{
			"-listen", "127.0.0.1:0",
			"-db", dbPath,
			"-tls-self-signed",
			"-tls-ca-out", relayCAOut,
			"-apns-key-file", apnsKeyFile,
			"-apns-team-id", "TEAM123456",
			"-apns-key-id", "KEY1234567",
			"-apns-bundle-ids", "com.tumbleweedlabs.outpost",
			"-apns-production-url", apnsSrv.URL,
			"-apns-development-url", apnsSrv.URL,
			"-upstream-ca-file", upstreamCAFile,
		}, pw, &stderrBuf)
		_ = pw.Close()
	}()

	line, err := bufio.NewReader(pr).ReadBytes('\n')
	if err != nil {
		cancel()
		t.Fatalf("read listening event: %v (stderr=%s)", err, stderrBuf.String())
	}
	var ev listeningEvent
	if err := json.Unmarshal(line, &ev); err != nil {
		cancel()
		t.Fatalf("unmarshal listening event %q: %v", string(line), err)
	}
	if ev.Msg != "listening" || !ev.TLS || !strings.HasPrefix(ev.URL, "https://127.0.0.1:") || ev.CAFile != relayCAOut {
		cancel()
		t.Fatalf("unexpected listening event: %+v", ev)
	}

	// Build HTTPS client trusting the relay's self-signed CA.
	caPEM, err := os.ReadFile(ev.CAFile)
	if err != nil {
		cancel()
		t.Fatalf("read relay CA file: %v", err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caPEM) {
		cancel()
		t.Fatalf("failed to parse relay CA PEM")
	}
	client := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{
				MinVersion: tls.VersionTLS12,
				RootCAs:    pool,
			},
		},
		Timeout: 10 * time.Second,
	}

	// 1. Health endpoint works over TLS.
	resp, err := client.Get(ev.URL + "/healthz")
	if err != nil {
		cancel()
		t.Fatalf("GET /healthz: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		cancel()
		t.Fatalf("GET /healthz status = %d, want 200", resp.StatusCode)
	}

	// 2. Enroll -> Register -> Verify -> Send over real TLS to relay -> APNs HTTP/2!
	instPub, instPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		cancel()
		t.Fatalf("ed25519 key: %v", err)
	}

	nonceSeq := 0
	doSigned := func(path, instanceID string, body any) (*http.Response, []byte) {
		t.Helper()
		raw, _ := json.Marshal(body)
		nonceSeq++
		nonce := "cli-test-nonce-" + strconv.Itoa(nonceSeq) + "-abcdef012345"
		ts := strconv.FormatInt(time.Now().UTC().Unix(), 10)
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, ev.URL+path, bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(wire.HeaderTimestamp, ts)
		req.Header.Set(wire.HeaderNonce, nonce)
		req.Header.Set(wire.HeaderSignature, wire.SignRequest(instPriv, http.MethodPost, path, ts, nonce, raw))
		if instanceID != "" {
			req.Header.Set(wire.HeaderInstance, instanceID)
		}
		r, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		b, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		return r, b
	}

	enrollResp, enrollBody := doSigned("/v1/instances/enroll", "", wire.EnrollRequest{
		PublicKeyEd25519: wire.EncodeEd25519PublicKey(instPub),
		OutpostVersion:   "1.0.4",
	})
	if enrollResp.StatusCode != http.StatusCreated {
		cancel()
		t.Fatalf("enroll status = %d body=%s", enrollResp.StatusCode, string(enrollBody))
	}
	var enrollData wire.EnrollResponse
	_ = json.Unmarshal(enrollBody, &enrollData)

	devPriv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	devPub, _ := wire.EncodeES256PublicKey(&devPriv.PublicKey)
	devTok := "ios-cli-device-token-01"
	tokHash := wire.SHA256Hex(devTok)
	regSig, _ := wire.SignES256(devPriv, wire.DeviceRegisterSigningPayload(wire.PlatformIOS, tokHash, "com.tumbleweedlabs.outpost", 1))

	regResp, regBody := doSigned("/v1/devices/register", enrollData.RelayInstanceID, wire.RegisterDeviceRequest{
		RelayInstanceID:    enrollData.RelayInstanceID,
		Platform:           wire.PlatformIOS,
		DeviceToken:        devTok,
		AppID:              "com.tumbleweedlabs.outpost",
		APNsEnvironment:    wire.APNsEnvProduction,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    devPub,
		KeyCounter:         1,
		DeviceSignature:    regSig,
	})
	if regResp.StatusCode != http.StatusOK {
		cancel()
		t.Fatalf("register status = %d body=%s", regResp.StatusCode, string(regBody))
	}
	var regData wire.RegisterDeviceResponse
	_ = json.Unmarshal(regBody, &regData)

	chalPayload := <-apnsReceived
	chalNonce, _ := chalPayload["challenge_nonce"].(string)
	if chalNonce == "" {
		cancel()
		t.Fatalf("expected challenge_nonce on APNs push, got %v", chalPayload)
	}

	verSig, _ := wire.SignES256(devPriv, wire.DeviceChallengeSigningPayload(chalNonce, tokHash, regData.InstanceIDHash))
	verResp, verBody := doSigned("/v1/devices/verify", enrollData.RelayInstanceID, wire.VerifyDeviceRequest{
		RelayInstanceID:    enrollData.RelayInstanceID,
		Platform:           wire.PlatformIOS,
		DeviceToken:        devTok,
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    devPub,
		ChallengeNonce:     chalNonce,
		DeviceSignature:    verSig,
	})
	if verResp.StatusCode != http.StatusOK {
		cancel()
		t.Fatalf("verify status = %d body=%s", verResp.StatusCode, string(verBody))
	}

	ref := wire.MustNewReference()
	cid := wire.MustNewCollapseID()
	sendResp, sendBody := doSigned("/v1/push/send", enrollData.RelayInstanceID, wire.SendPushRequest{
		RelayInstanceID: enrollData.RelayInstanceID,
		Op:              wire.OpNotify,
		Platform:        wire.PlatformIOS,
		DeviceToken:     devTok,
		AppID:           "com.tumbleweedlabs.outpost",
		EventType:       wire.EventTypeMail,
		Reference:       ref,
		CollapseID:      cid,
	})
	if sendResp.StatusCode != http.StatusOK {
		cancel()
		t.Fatalf("send status = %d body=%s", sendResp.StatusCode, string(sendBody))
	}

	notifyPayload := <-apnsReceived
	if notifyPayload["op"] != wire.OpNotify || notifyPayload["reference"] != ref || notifyPayload["collapse_id"] != cid {
		cancel()
		t.Fatalf("unexpected APNs notify payload: %v", notifyPayload)
	}

	// Ensure stderr logs never recorded client IP or raw device token.
	cancel()
	if err := <-done; err != nil {
		t.Fatalf("clean shutdown returned error: %v", err)
	}
	logs := stderrBuf.String()
	if strings.Contains(logs, devTok) || strings.Contains(logs, "127.0.0.1") {
		t.Fatalf("relay logs leaked sensitive token or IP: %s", logs)
	}
}

func TestOutpostPushRelayConfigGuards(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "guard.db")

	cases := []struct {
		name string
		args []string
	}{
		{"non-loopback without TLS", []string{"-listen", "0.0.0.0:0", "-db", dbPath}},
		{"self-signed on non-loopback", []string{"-listen", "0.0.0.0:0", "-db", dbPath, "-tls-self-signed"}},
		{"partial TLS cert only", []string{"-listen", "127.0.0.1:0", "-db", dbPath, "-tls-cert", "cert.pem"}},
		{"self-signed plus tls-cert", []string{"-listen", "127.0.0.1:0", "-db", dbPath, "-tls-self-signed", "-tls-cert", "cert.pem", "-tls-key", "key.pem"}},
		{"partial APNs config", []string{"-listen", "127.0.0.1:0", "-db", dbPath, "-apns-team-id", "TEAM123"}},
		{"partial FCM config", []string{"-listen", "127.0.0.1:0", "-db", dbPath, "-fcm-package-ids", "com.tumbleweedlabs.outpost"}},
		{"non-loopback admin without token", []string{"-listen", "127.0.0.1:0", "-db", dbPath, "-admin-listen", "0.0.0.0:0"}},
		{"both admin-token and admin-token-file", []string{"-listen", "127.0.0.1:0", "-db", dbPath, "-admin-listen", "127.0.0.1:0", "-admin-token", "a", "-admin-token-file", "b"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if err := run(t.Context(), tc.args, io.Discard, io.Discard); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}

func TestOutpostPushRelayRejectsInvalidEnvVars(t *testing.T) {
	t.Setenv("OUTPOST_PUSH_RELAY_TRUSTED_PROXY_HOPS", "two")
	err := run(t.Context(), []string{"-listen", "127.0.0.1:0", "-db", filepath.Join(t.TempDir(), "env.db")}, io.Discard, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "OUTPOST_PUSH_RELAY_TRUSTED_PROXY_HOPS") {
		t.Fatalf("expected invalid env var error, got %v", err)
	}
}

func TestOutpostPushRelayFCMConfigAndLoopbackHTTP(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	fcmReceived := make(chan map[string]any, 4)

	fcmSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/oauth2/token" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "fake-token",
				"token_type":   "Bearer",
				"expires_in":   3600,
			})
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		fcmReceived <- body
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"name": "projects/p/messages/1"})
	}))
	t.Cleanup(fcmSrv.Close)

	upstreamCAFile := filepath.Join(tmpDir, "fcm-ca.pem")
	if err := os.WriteFile(upstreamCAFile, pem.EncodeToMemory(&pem.Block{
		Type:  "CERTIFICATE",
		Bytes: fcmSrv.Certificate().Raw,
	}), 0o600); err != nil {
		t.Fatalf("write CA: %v", err)
	}

	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA key: %v", err)
	}
	rsaDER, err := x509.MarshalPKCS8PrivateKey(rsaKey)
	if err != nil {
		t.Fatalf("marshal RSA: %v", err)
	}
	credsFile := filepath.Join(tmpDir, "fcm-sa.json")
	credsJSON, _ := json.Marshal(map[string]string{
		"type":         "service_account",
		"project_id":   "outpost-fcm-cli",
		"private_key":  string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: rsaDER})),
		"client_email": "relay@outpost-fcm-cli.iam.gserviceaccount.com",
		"token_uri":    fcmSrv.URL + "/oauth2/token",
	})
	if err := os.WriteFile(credsFile, credsJSON, 0o600); err != nil {
		t.Fatalf("write creds: %v", err)
	}

	ctx, cancel := context.WithCancel(t.Context())
	pr, pw := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{
			"-listen", "127.0.0.1:0",
			"-db", filepath.Join(tmpDir, "fcm-relay.db"),
			"-fcm-credentials-file", credsFile,
			"-fcm-package-ids", "com.tumbleweedlabs.outpost",
			"-fcm-endpoint", fcmSrv.URL,
			"-fcm-ca-file", upstreamCAFile,
		}, pw, io.Discard)
		_ = pw.Close()
	}()

	line, err := bufio.NewReader(pr).ReadBytes('\n')
	if err != nil {
		cancel()
		t.Fatalf("read listening event: %v", err)
	}
	var ev listeningEvent
	if err := json.Unmarshal(line, &ev); err != nil {
		cancel()
		t.Fatalf("unmarshal listening event: %v", err)
	}
	if ev.TLS || !strings.HasPrefix(ev.URL, "http://127.0.0.1:") {
		cancel()
		t.Fatalf("unexpected loopback HTTP listening event: %+v", ev)
	}

	// Enroll and register an Android device -> relay dispatches challenge over FCM.
	instPub, instPriv, _ := ed25519.GenerateKey(rand.Reader)
	postSigned := func(path, instID string, payload any) (*http.Response, []byte) {
		raw, _ := json.Marshal(payload)
		nonce := "fcm-cli-nonce-" + path + "-0123456789abcdef"
		ts := strconv.FormatInt(time.Now().UTC().Unix(), 10)
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, ev.URL+path, bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(wire.HeaderTimestamp, ts)
		req.Header.Set(wire.HeaderNonce, nonce)
		req.Header.Set(wire.HeaderSignature, wire.SignRequest(instPriv, http.MethodPost, path, ts, nonce, raw))
		if instID != "" {
			req.Header.Set(wire.HeaderInstance, instID)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, b
	}

	er, eb := postSigned("/v1/instances/enroll", "", wire.EnrollRequest{
		PublicKeyEd25519: wire.EncodeEd25519PublicKey(instPub),
		OutpostVersion:   "1.0.4",
	})
	if er.StatusCode != http.StatusCreated {
		cancel()
		t.Fatalf("enroll status = %d body=%s", er.StatusCode, string(eb))
	}
	var ed wire.EnrollResponse
	_ = json.Unmarshal(eb, &ed)

	devPriv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	devPub, _ := wire.EncodeES256PublicKey(&devPriv.PublicKey)
	devTok := "android-cli-tok-1"
	regSig, _ := wire.SignES256(devPriv, wire.DeviceRegisterSigningPayload(wire.PlatformAndroid, wire.SHA256Hex(devTok), "com.tumbleweedlabs.outpost", 1))
	rr, rb := postSigned("/v1/devices/register", ed.RelayInstanceID, wire.RegisterDeviceRequest{
		RelayInstanceID:    ed.RelayInstanceID,
		Platform:           wire.PlatformAndroid,
		DeviceToken:        devTok,
		AppID:              "com.tumbleweedlabs.outpost",
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    devPub,
		KeyCounter:         1,
		DeviceSignature:    regSig,
	})
	if rr.StatusCode != http.StatusOK {
		cancel()
		t.Fatalf("register status = %d body=%s", rr.StatusCode, string(rb))
	}

	chal := <-fcmReceived
	msgMap := chal["message"].(map[string]any)
	androidMap := msgMap["android"].(map[string]any)
	if androidMap["priority"] != "NORMAL" || androidMap["restricted_package_name"] != "com.tumbleweedlabs.outpost" {
		cancel()
		t.Fatalf("unexpected FCM challenge android block: %v", androidMap)
	}

	cancel()
	if err := <-done; err != nil {
		t.Fatalf("clean shutdown error: %v", err)
	}
}

func TestOutpostPushRelayOperatorCLIAndAdminListener(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "ops-relay.db")
	tokenFile := filepath.Join(tmpDir, "admin.token")
	if err := os.WriteFile(tokenFile, []byte("super-secret-admin-token\n"), 0o600); err != nil {
		t.Fatalf("write admin token file: %v", err)
	}

	ctx, cancel := context.WithCancel(t.Context())
	pr, pw := io.Pipe()
	var stderrBuf bytes.Buffer
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{
			"serve",
			"-listen", "127.0.0.1:0",
			"-db", dbPath,
			"-admin-listen", "127.0.0.1:0",
			"-admin-token-file", tokenFile,
		}, pw, &stderrBuf)
		_ = pw.Close()
	}()

	line, err := bufio.NewReader(pr).ReadBytes('\n')
	if err != nil {
		cancel()
		t.Fatalf("read listening event: %v (stderr=%s)", err, stderrBuf.String())
	}
	var ev listeningEvent
	if err := json.Unmarshal(line, &ev); err != nil {
		cancel()
		t.Fatalf("unmarshal listening event %q: %v", string(line), err)
	}
	if ev.AdminURL == "" || !strings.HasPrefix(ev.AdminURL, "http://127.0.0.1:") {
		cancel()
		t.Fatalf("expected AdminURL in listening event, got %+v", ev)
	}

	// Enroll one Instance against the running relay.
	instPub, instPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		cancel()
		t.Fatalf("ed25519 key: %v", err)
	}
	seq := 0
	postSigned := func(path, instID string, payload any) (*http.Response, []byte) {
		t.Helper()
		seq++
		raw, _ := json.Marshal(payload)
		nonce := "ops-cli-nonce-" + strconv.Itoa(seq) + "-abcdef012345"
		ts := strconv.FormatInt(time.Now().UTC().Unix(), 10)
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, ev.URL+path, bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(wire.HeaderTimestamp, ts)
		req.Header.Set(wire.HeaderNonce, nonce)
		req.Header.Set(wire.HeaderSignature, wire.SignRequest(instPriv, http.MethodPost, path, ts, nonce, raw))
		if instID != "" {
			req.Header.Set(wire.HeaderInstance, instID)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, b
	}

	er, eb := postSigned("/v1/instances/enroll", "", wire.EnrollRequest{
		PublicKeyEd25519:  wire.EncodeEd25519PublicKey(instPub),
		OutpostVersion:    "1.0.5",
		AdminContactEmail: "hidden-admin@example.org",
	})
	if er.StatusCode != http.StatusCreated {
		cancel()
		t.Fatalf("enroll status = %d body=%s", er.StatusCode, string(eb))
	}
	var enrolled wire.EnrollResponse
	_ = json.Unmarshal(eb, &enrolled)

	runCLI := func(args ...string) string {
		t.Helper()
		var out, errOut bytes.Buffer
		if err := run(t.Context(), args, &out, &errOut); err != nil {
			t.Fatalf("CLI %v failed: %v (stderr=%s)", args, err, errOut.String())
		}
		return out.String()
	}

	// 1. Publish notice via admin HTTP CLI, verify heartbeat receives it, then retire via direct DB CLI.
	_ = runCLI("notice", "publish", "-admin-url", ev.AdminURL, "-admin-token-file", tokenFile, "-id", "maint-01", "-text", "Maintenance window Saturday 03:00 UTC.")
	listOut := runCLI("notice", "list", "-admin-url", ev.AdminURL, "-admin-token-file", tokenFile)
	if !strings.Contains(listOut, "maint-01") {
		cancel()
		t.Fatalf("notice list missing maint-01: %s", listOut)
	}

	hbr, hbb := postSigned("/v1/instances/heartbeat", enrolled.RelayInstanceID, wire.HeartbeatRequest{
		RelayInstanceID: enrolled.RelayInstanceID,
		OutpostVersion:  "1.0.6",
	})
	if hbr.StatusCode != http.StatusOK || !strings.Contains(string(hbb), "maint-01") {
		cancel()
		t.Fatalf("heartbeat status=%d body=%s, expected maint-01", hbr.StatusCode, string(hbb))
	}

	_ = runCLI("notice", "retire", "-db", dbPath, "-id", "maint-01")
	hbr2, hbb2 := postSigned("/v1/instances/heartbeat", enrolled.RelayInstanceID, wire.HeartbeatRequest{
		RelayInstanceID: enrolled.RelayInstanceID,
		OutpostVersion:  "1.0.6",
	})
	if hbr2.StatusCode != http.StatusOK || strings.Contains(string(hbb2), "maint-01") {
		cancel()
		t.Fatalf("heartbeat after retire status=%d body=%s, expected notice retired", hbr2.StatusCode, string(hbb2))
	}

	// 2. Revoke via admin HTTP CLI -> live relay immediately returns 403 instance_revoked.
	_ = runCLI("revoke", "-admin-url", ev.AdminURL, "-admin-token-file", tokenFile, "-id", enrolled.RelayInstanceID, "-reason", "flooding")
	revResp, revBody := postSigned("/v1/instances/heartbeat", enrolled.RelayInstanceID, wire.HeartbeatRequest{
		RelayInstanceID: enrolled.RelayInstanceID,
		OutpostVersion:  "1.0.6",
	})
	if revResp.StatusCode != http.StatusForbidden || !strings.Contains(string(revBody), wire.ErrCodeInstanceRevoked) {
		cancel()
		t.Fatalf("revoked heartbeat status=%d body=%s, want 403 instance_revoked", revResp.StatusCode, string(revBody))
	}

	// 3. Unrevoke via direct DB CLI -> live relay accepts heartbeat again.
	_ = runCLI("unrevoke", "-db", dbPath, "-id", enrolled.RelayInstanceID)
	unrevResp, unrevBody := postSigned("/v1/instances/heartbeat", enrolled.RelayInstanceID, wire.HeartbeatRequest{
		RelayInstanceID: enrolled.RelayInstanceID,
		OutpostVersion:  "1.0.6",
	})
	if unrevResp.StatusCode != http.StatusOK {
		cancel()
		t.Fatalf("unrevoked heartbeat status=%d body=%s, want 200", unrevResp.StatusCode, string(unrevBody))
	}

	// 4. Diagnostics & Prometheus metrics via both admin HTTP and direct DB modes.
	diagHTTP := runCLI("diagnostics", "-admin-url", ev.AdminURL, "-admin-token-file", tokenFile)
	diagDB := runCLI("diagnostics", "-db", dbPath)
	for name, out := range map[string]string{"http": diagHTTP, "db": diagDB} {
		if !strings.Contains(out, enrolled.RelayInstanceID) || !strings.Contains(out, `"outpost_version": "1.0.6"`) && !strings.Contains(out, `"outpost_version":"1.0.6"`) {
			cancel()
			t.Fatalf("diagnostics(%s) missing instance/version: %s", name, out)
		}
		if strings.Contains(out, "hidden-admin@example.org") || strings.Contains(out, "super-secret-admin-token") {
			cancel()
			t.Fatalf("diagnostics(%s) leaked sensitive data: %s", name, out)
		}
	}

	metricsHTTP := runCLI("metrics", "-admin-url", ev.AdminURL, "-admin-token-file", tokenFile)
	metricsDB := runCLI("metrics", "-db", dbPath)
	for name, out := range map[string]string{"http": metricsHTTP, "db": metricsDB} {
		if !strings.Contains(out, "outpost_push_relay_instances{state=\"active\"} 1") ||
			!strings.Contains(out, "outpost_push_relay_instance_last_seen_timestamp_seconds") {
			cancel()
			t.Fatalf("metrics(%s) missing expected prometheus series: %s", name, out)
		}
		if strings.Contains(out, "hidden-admin@example.org") || strings.Contains(out, "super-secret-admin-token") {
			cancel()
			t.Fatalf("metrics(%s) leaked sensitive data: %s", name, out)
		}
	}

	// 5. Prune subcommand works via admin HTTP and direct DB, and rejects
	// custom retention flags when targeting -admin-url instead of ignoring them.
	pruneHTTP := runCLI("prune", "-admin-url", ev.AdminURL, "-admin-token-file", tokenFile)
	pruneDB := runCLI("prune", "-db", dbPath)
	if !strings.Contains(pruneHTTP, "instances_pruned") || !strings.Contains(pruneDB, "instances_pruned") {
		cancel()
		t.Fatalf("unexpected prune outputs: http=%s db=%s", pruneHTTP, pruneDB)
	}
	if err := run(t.Context(), []string{"prune", "-admin-url", ev.AdminURL, "-admin-token-file", tokenFile, "-instance-max-age", "2400h"}, io.Discard, io.Discard); err == nil {
		cancel()
		t.Fatal("expected prune -admin-url with -instance-max-age to fail instead of silently ignoring flag")
	}

	// Direct DB revoke enforces the same reason validation as the HTTP endpoint.
	if err := run(t.Context(), []string{"revoke", "-db", dbPath, "-id", enrolled.RelayInstanceID, "-reason", strings.Repeat("x", 501)}, io.Discard, io.Discard); err == nil {
		cancel()
		t.Fatal("expected direct DB revoke with >500-rune reason to fail")
	}

	cancel()
	if err := <-done; err != nil {
		t.Fatalf("clean shutdown error: %v", err)
	}
	logs := stderrBuf.String()
	if strings.Contains(logs, "127.0.0.1") || strings.Contains(logs, "super-secret-admin-token") || strings.Contains(logs, "hidden-admin@example.org") {
		t.Fatalf("relay stderr logs leaked sensitive data: %s", logs)
	}
}

package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

func TestOutpostFakePushEndToEndAPNsFCMFaultsAndReset(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())
	pr, pw := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{"-artifacts-dir", t.TempDir()}, pw)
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
		t.Fatalf("unmarshal listening event %q: %v", string(line), err)
	}
	if ev.Msg != "listening" || ev.APNsURL == "" || ev.APNsSandboxURL == "" || ev.FCMURL == "" ||
		ev.OAuthTokenURL == "" || ev.ControlURL == "" || ev.CAFile == "" ||
		ev.APNsKeyFile == "" || ev.FCMCredentialsFile == "" {
		cancel()
		t.Fatalf("incomplete listening event: %+v", ev)
	}

	// Control /readyz is up.
	readyResp, err := http.Get(ev.ControlURL + "/readyz")
	if err != nil {
		cancel()
		t.Fatalf("GET /readyz: %v", err)
	}
	_ = readyResp.Body.Close()
	if readyResp.StatusCode != http.StatusOK {
		cancel()
		t.Fatalf("GET /readyz status = %d, want 200", readyResp.StatusCode)
	}

	// Build real APNsClient and FCMClient from the generated fakepush artifacts.
	caPool, err := pushrelay.LoadRootCAsFromFile(ev.CAFile)
	if err != nil {
		cancel()
		t.Fatalf("LoadRootCAsFromFile: %v", err)
	}
	apnsKeyPEM, err := os.ReadFile(ev.APNsKeyFile)
	if err != nil {
		cancel()
		t.Fatalf("read apns key: %v", err)
	}
	fcmCredsJSON, err := os.ReadFile(ev.FCMCredentialsFile)
	if err != nil {
		cancel()
		t.Fatalf("read fcm creds: %v", err)
	}

	fc := clock.NewFake(time.Date(2026, 12, 20, 20, 0, 0, 0, time.UTC))
	apnsClient, err := pushrelay.NewAPNsClient(pushrelay.APNsConfig{
		KeyPEM:           apnsKeyPEM,
		TeamID:           ev.APNsTeamID,
		KeyID:            ev.APNsKeyID,
		AllowedBundleIDs: []string{"com.tumbleweedlabs.outpost", "com.tumbleweedlabs.outpost.dev"},
		ProductionURL:    ev.APNsURL,
		DevelopmentURL:   ev.APNsSandboxURL,
		RootCAs:          caPool,
		Clock:            fc,
	})
	if err != nil {
		cancel()
		t.Fatalf("NewAPNsClient: %v", err)
	}
	fcmClient, err := pushrelay.NewFCMClient(pushrelay.FCMConfig{
		ServiceAccountJSON: fcmCredsJSON,
		ProjectID:          ev.FCMProjectID,
		AllowedPackageIDs:  []string{"com.tumbleweedlabs.outpost"},
		Endpoint:           ev.FCMURL,
		RootCAs:            caPool,
	})
	if err != nil {
		cancel()
		t.Fatalf("NewFCMClient: %v", err)
	}

	// 1. Send real APNs notify (production) and sweep (development/sandbox).
	badge := 3
	refIOS := wire.MustNewReference()
	cidIOS := wire.MustNewCollapseID()
	if err := apnsClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:              wire.OpNotify,
		Platform:        wire.PlatformIOS,
		DeviceToken:     "ios-prod-tok-1",
		AppID:           "com.tumbleweedlabs.outpost",
		APNsEnvironment: wire.APNsEnvProduction,
		EventType:       wire.EventTypeMail,
		Reference:       refIOS,
		CollapseID:      cidIOS,
		Badge:           &badge,
	}); err != nil {
		cancel()
		t.Fatalf("APNs prod notify: %v", err)
	}
	if err := apnsClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:              wire.OpSweep,
		Platform:        wire.PlatformIOS,
		DeviceToken:     "ios-dev-tok-1",
		AppID:           "com.tumbleweedlabs.outpost.dev",
		APNsEnvironment: wire.APNsEnvDevelopment,
	}); err != nil {
		cancel()
		t.Fatalf("APNs dev sweep: %v", err)
	}

	// 2. Send real FCM notify + dismiss (exercises fake OAuth token exchange too).
	refAnd := wire.MustNewReference()
	cidAnd := wire.MustNewCollapseID()
	if err := fcmClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpNotify,
		Platform:    wire.PlatformAndroid,
		DeviceToken: "and-tok-1",
		AppID:       "com.tumbleweedlabs.outpost",
		EventType:   wire.EventTypeCalendarReminder,
		Reference:   refAnd,
		CollapseID:  cidAnd,
	}); err != nil {
		cancel()
		t.Fatalf("FCM notify: %v", err)
	}
	if err := fcmClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpDismiss,
		Platform:    wire.PlatformAndroid,
		DeviceToken: "and-tok-1",
		AppID:       "com.tumbleweedlabs.outpost",
		CollapseID:  cidAnd,
	}); err != nil {
		cancel()
		t.Fatalf("FCM dismiss: %v", err)
	}

	// 3. Inspect recorded requests via JSON control API.
	inspectResp, err := http.Get(ev.ControlURL + "/requests")
	if err != nil {
		cancel()
		t.Fatalf("GET /requests: %v", err)
	}
	var inspected struct {
		Requests           []recordedRequest `json:"requests"`
		APNs               []recordedRequest `json:"apns"`
		FCM                []recordedRequest `json:"fcm"`
		OAuthTokenRequests int               `json:"oauth_token_requests"`
	}
	if err := json.NewDecoder(inspectResp.Body).Decode(&inspected); err != nil {
		_ = inspectResp.Body.Close()
		cancel()
		t.Fatalf("decode /requests: %v", err)
	}
	_ = inspectResp.Body.Close()

	if len(inspected.APNs) != 2 || len(inspected.FCM) != 2 || len(inspected.Requests) != 4 {
		cancel()
		t.Fatalf("counts: apns=%d fcm=%d total=%d, want 2/2/4", len(inspected.APNs), len(inspected.FCM), len(inspected.Requests))
	}
	if inspected.OAuthTokenRequests != 1 {
		cancel()
		t.Fatalf("oauth_token_requests = %d, want 1", inspected.OAuthTokenRequests)
	}
	if inspected.APNs[0].Proto != "HTTP/2.0" || inspected.APNs[0].Environment != "production" || inspected.APNs[1].Environment != "development" {
		cancel()
		t.Fatalf("unexpected APNs metadata: [0]=%+v [1]=%+v", inspected.APNs[0], inspected.APNs[1])
	}
	if strings.Contains(inspected.FCM[0].RawBody, "collapse_key") || strings.Contains(inspected.FCM[0].RawBody, `"notification"`) {
		cancel()
		t.Fatalf("FCM notify leaked collapse_key or notification block: %s", inspected.FCM[0].RawBody)
	}

	// 4. Inject APNs 410 Unregistered and FCM 404 UNREGISTERED faults.
	postControl := func(path string, body any) {
		t.Helper()
		raw, _ := json.Marshal(body)
		r, err := http.Post(ev.ControlURL+path, "application/json", bytes.NewReader(raw))
		if err != nil {
			cancel()
			t.Fatalf("POST %s: %v", path, err)
		}
		_ = r.Body.Close()
		if r.StatusCode < 200 || r.StatusCode >= 300 {
			cancel()
			t.Fatalf("POST %s status = %d", path, r.StatusCode)
		}
	}

	postControl("/faults", map[string]any{
		"service":      "apns",
		"device_token": "ios-dead-tok",
		"status":       http.StatusGone,
		"reason":       "Unregistered",
		"count":        1,
	})
	postControl("/faults", map[string]any{
		"service":      "fcm",
		"device_token": "and-dead-tok",
		"status":       http.StatusNotFound,
		"reason":       "UNREGISTERED",
		"count":        1,
	})

	err = apnsClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpSweep,
		Platform:    wire.PlatformIOS,
		DeviceToken: "ios-dead-tok",
		AppID:       "com.tumbleweedlabs.outpost",
	})
	if !errors.Is(err, pushrelay.ErrDeviceUnregistered) {
		cancel()
		t.Fatalf("APNs fault err = %v, want ErrDeviceUnregistered", err)
	}

	err = fcmClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpSweep,
		Platform:    wire.PlatformAndroid,
		DeviceToken: "and-dead-tok",
		AppID:       "com.tumbleweedlabs.outpost",
	})
	if !errors.Is(err, pushrelay.ErrDeviceUnregistered) {
		cancel()
		t.Fatalf("FCM fault err = %v, want ErrDeviceUnregistered", err)
	}

	// 5. Reset clears requests and faults while keeping cached OAuth tokens valid.
	postControl("/reset", map[string]any{})
	afterResetResp, err := http.Get(ev.ControlURL + "/requests")
	if err != nil {
		cancel()
		t.Fatalf("GET /requests after reset: %v", err)
	}
	var afterReset struct {
		Requests           []recordedRequest `json:"requests"`
		OAuthTokenRequests int               `json:"oauth_token_requests"`
	}
	_ = json.NewDecoder(afterResetResp.Body).Decode(&afterReset)
	_ = afterResetResp.Body.Close()
	if len(afterReset.Requests) != 0 || afterReset.OAuthTokenRequests != 0 {
		cancel()
		t.Fatalf("after reset: requests=%d oauth=%d, want 0/0", len(afterReset.Requests), afterReset.OAuthTokenRequests)
	}

	// Cached FCM OAuth token must still work cleanly after /reset.
	if err := fcmClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpSweep,
		Platform:    wire.PlatformAndroid,
		DeviceToken: "and-tok-after-reset",
		AppID:       "com.tumbleweedlabs.outpost",
	}); err != nil {
		cancel()
		t.Fatalf("FCM send after /reset failed: %v", err)
	}

	cancel()
	if err := <-done; err != nil {
		t.Fatalf("clean shutdown returned error: %v", err)
	}

	// Non-loopback listen addresses must be rejected.
	if err := run(t.Context(), []string{"-apns-addr", "0.0.0.0:0"}, io.Discard); err == nil {
		t.Fatal("expected non-loopback -apns-addr to be rejected")
	}
	if err := run(t.Context(), []string{"-control-addr", "0.0.0.0:0"}, io.Discard); err == nil {
		t.Fatal("expected non-loopback -control-addr to be rejected")
	}
}

func TestOutpostFakePushAuthValidationAndFaultLifecycle(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())
	pr, pw := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{"-artifacts-dir", t.TempDir()}, pw)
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

	caPool, err := pushrelay.LoadRootCAsFromFile(ev.CAFile)
	if err != nil {
		cancel()
		t.Fatalf("LoadRootCAsFromFile: %v", err)
	}
	fcmCredsJSON, err := os.ReadFile(ev.FCMCredentialsFile)
	if err != nil {
		cancel()
		t.Fatalf("read fcm creds: %v", err)
	}

	// Persistent fault (count=0) fires repeatedly until DELETE /faults clears it.
	rawFault, _ := json.Marshal(map[string]any{
		"service": "fcm",
		"status":  http.StatusServiceUnavailable,
		"reason":  "UNAVAILABLE",
		"count":   0,
	})
	resp, err := http.Post(ev.ControlURL+"/faults", "application/json", bytes.NewReader(rawFault))
	if err != nil || resp.StatusCode != http.StatusCreated {
		cancel()
		t.Fatalf("POST /faults failed: err=%v", err)
	}
	_ = resp.Body.Close()

	fcmClient, err := pushrelay.NewFCMClient(pushrelay.FCMConfig{
		ServiceAccountJSON: fcmCredsJSON,
		ProjectID:          ev.FCMProjectID,
		AllowedPackageIDs:  []string{"com.tumbleweedlabs.outpost"},
		Endpoint:           ev.FCMURL,
		RootCAs:            caPool,
	})
	if err != nil {
		cancel()
		t.Fatalf("NewFCMClient: %v", err)
	}

	for range 2 {
		err := fcmClient.Send(t.Context(), pushrelay.UpstreamMessage{
			Op:          wire.OpSweep,
			Platform:    wire.PlatformAndroid,
			DeviceToken: "tok-persistent",
			AppID:       "com.tumbleweedlabs.outpost",
		})
		if err == nil || errors.Is(err, pushrelay.ErrDeviceUnregistered) {
			cancel()
			t.Fatalf("expected transient 503 error, got %v", err)
		}
	}

	// DELETE /faults clears persistent faults.
	delReq, _ := http.NewRequestWithContext(t.Context(), http.MethodDelete, ev.ControlURL+"/faults", nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil || delResp.StatusCode != http.StatusOK {
		cancel()
		t.Fatalf("DELETE /faults failed: err=%v", err)
	}
	_ = delResp.Body.Close()

	if err := fcmClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpSweep,
		Platform:    wire.PlatformAndroid,
		DeviceToken: "tok-persistent",
		AppID:       "com.tumbleweedlabs.outpost",
	}); err != nil {
		cancel()
		t.Fatalf("FCM send after DELETE /faults failed: %v", err)
	}

	// Verify /fcm/requests filter by device_token.
	listResp, err := http.Get(ev.ControlURL + "/fcm/requests?device_token=tok-persistent")
	if err != nil {
		cancel()
		t.Fatalf("GET /fcm/requests: %v", err)
	}
	var listed struct {
		Requests []recordedRequest `json:"requests"`
	}
	_ = json.NewDecoder(listResp.Body).Decode(&listed)
	_ = listResp.Body.Close()
	if len(listed.Requests) != 3 {
		cancel()
		t.Fatalf("len(fcm/requests) = %d, want 3", len(listed.Requests))
	}

	// Wrong project_id on FCM returns generic 404 (not ErrDeviceUnregistered).
	wrongProjClient, err := pushrelay.NewFCMClient(pushrelay.FCMConfig{
		ServiceAccountJSON: fcmCredsJSON,
		ProjectID:          "wrong-project-id",
		AllowedPackageIDs:  []string{"com.tumbleweedlabs.outpost"},
		Endpoint:           ev.FCMURL,
		RootCAs:            caPool,
	})
	if err != nil {
		cancel()
		t.Fatalf("NewFCMClient wrong proj: %v", err)
	}
	err = wrongProjClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpSweep,
		Platform:    wire.PlatformAndroid,
		DeviceToken: "tok-wrong-proj",
		AppID:       "com.tumbleweedlabs.outpost",
	})
	if err == nil || errors.Is(err, pushrelay.ErrDeviceUnregistered) {
		cancel()
		t.Fatalf("wrong project_id err = %v, want non-unregistered 404 error", err)
	}

	// Invalid APNs JWT returns 403 InvalidProviderToken and is still recorded in /apns/requests.
	badAPNsClient, err := pushrelay.NewAPNsClient(pushrelay.APNsConfig{
		KeyPEM:           mustReadFile(t, ev.APNsKeyFile),
		TeamID:           "WRONGTEAM1",
		KeyID:            ev.APNsKeyID,
		AllowedBundleIDs: []string{"com.tumbleweedlabs.outpost"},
		ProductionURL:    ev.APNsURL,
		DevelopmentURL:   ev.APNsSandboxURL,
		RootCAs:          caPool,
	})
	if err != nil {
		cancel()
		t.Fatalf("NewAPNsClient bad team: %v", err)
	}
	if err := badAPNsClient.Send(t.Context(), pushrelay.UpstreamMessage{
		Op:          wire.OpSweep,
		Platform:    wire.PlatformIOS,
		DeviceToken: "tok-bad-jwt",
		AppID:       "com.tumbleweedlabs.outpost",
	}); err == nil {
		cancel()
		t.Fatal("expected 403 InvalidProviderToken error")
	}
	apnsBadResp, err := http.Get(ev.ControlURL + "/apns/requests?device_token=tok-bad-jwt")
	if err != nil {
		cancel()
		t.Fatalf("GET /apns/requests: %v", err)
	}
	var apnsBadListed struct {
		Requests []recordedRequest `json:"requests"`
	}
	_ = json.NewDecoder(apnsBadResp.Body).Decode(&apnsBadListed)
	_ = apnsBadResp.Body.Close()
	if len(apnsBadListed.Requests) != 1 || apnsBadListed.Requests[0].Status != http.StatusForbidden || apnsBadListed.Requests[0].Reason != "InvalidProviderToken" {
		cancel()
		t.Fatalf("expected recorded 403 InvalidProviderToken, got %+v", apnsBadListed.Requests)
	}

	cancel()
	if err := <-done; err != nil {
		t.Fatalf("clean shutdown error: %v", err)
	}
}

func mustReadFile(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return b
}

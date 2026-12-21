package app_test

import (
	"bufio"
	"context"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func init() {
	registerAdminContentCheck("admin_mobile_push", func(t *testing.T, f adminContentFixture) []byte {
		return f.getAdmin(t, "/api/v1/admin/mobile-push")
	})
}

type appPushRelayFixture struct {
	server   *httptest.Server
	store    *pushrelay.Store
	caFile   string
	requests *atomic.Int64
}

func newAppLoopbackPushRelay(t *testing.T, clk clock.Clock) *appPushRelayFixture {
	t.Helper()
	relayStore, err := pushrelay.OpenStore(t.Context(), pushrelay.StoreOptions{
		DBPath: filepath.Join(t.TempDir(), "relay.db"),
		Clock:  clk,
	})
	if err != nil {
		t.Fatalf("pushrelay.OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = relayStore.Close() })

	relaySrv := pushrelay.NewServer(pushrelay.ServerConfig{
		Store: relayStore,
		Clock: clk,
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
	return &appPushRelayFixture{
		server:   tlsSrv,
		store:    relayStore,
		caFile:   caPath,
		requests: &reqCount,
	}
}

func TestMobilePushAdminLifecycleHTTP(t *testing.T) {
	t.Parallel()

	// Share a single FakeClock time base so signed relay timestamps match.
	startTime := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	relayClock := clock.NewFake(startTime)
	relay := newAppLoopbackPushRelay(t, relayClock)

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     relay.server.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": relay.caFile,
			"OUTPOST_AUTH_SESSION_IDLE_DAYS":    "90",
			"OUTPOST_AUTH_SESSION_MAX_DAYS":     "180",
		}),
	)
	ti := f.ti
	adminCookie := f.adminCookie
	aliceCookie := f.aliceCookie
	advanceBoth := func(d time.Duration) {
		ti.Clock.Advance(d)
		relayClock.Advance(d)
	}

	headers := sameOriginHeaders(ti)

	// Zero relay traffic before Admin opts in.
	if got := relay.requests.Load(); got != 0 {
		t.Fatalf("relay requests at startup with mobile_push disabled = %d, want 0", got)
	}

	// GET /api/v1/meta advertises "mobile_push" and keeps mobile_protocol_revision == 1.
	metaResp, metaBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/meta", nil, nil, nil)
	assertAccountStatus(t, metaResp, metaBody, http.StatusOK, "")
	var metaPayload struct {
		MobileProtocolRevision int      `json:"mobile_protocol_revision"`
		Capabilities           []string `json:"capabilities"`
	}
	if err := json.Unmarshal(metaBody, &metaPayload); err != nil {
		t.Fatalf("decode /api/v1/meta: %v", err)
	}
	if metaPayload.MobileProtocolRevision != 1 {
		t.Fatalf("mobile_protocol_revision = %d, want 1", metaPayload.MobileProtocolRevision)
	}
	if !slices.IsSorted(metaPayload.Capabilities) || !slices.Contains(metaPayload.Capabilities, "mobile_push") {
		t.Fatalf("meta capabilities = %v, want sorted and containing mobile_push", metaPayload.Capabilities)
	}

	readCaps := func(cookie *http.Cookie) (mobilePush bool, caps []string) {
		t.Helper()
		r, b := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/capabilities", nil, cookie, nil)
		assertAccountStatus(t, r, b, http.StatusOK, "")
		var payload struct {
			Features struct {
				MobilePush bool `json:"mobile_push"`
			} `json:"features"`
			Capabilities []string `json:"capabilities"`
		}
		if err := json.Unmarshal(b, &payload); err != nil {
			t.Fatalf("decode /api/v1/me/capabilities: %v", err)
		}
		return payload.Features.MobilePush, payload.Capabilities
	}

	active, caps := readCaps(aliceCookie)
	if active {
		t.Fatal("features.mobile_push = true before enrollment, want false")
	}
	if !slices.Equal(caps, metaPayload.Capabilities) {
		t.Fatalf("/me/capabilities %v != /meta capabilities %v", caps, metaPayload.Capabilities)
	}

	// Non-Admin is refused on both GET and POST /api/v1/admin/mobile-push*.
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/admin/mobile-push", nil, aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "admin_required")
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "admin_required")

	// Expired Step-up is refused on POST /api/v1/admin/mobile-push/enroll.
	advanceBoth(auth.StepUpWindow + time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	stepUpAccount(t, ti, adminCookie, isolationPassword)

	// GET /api/v1/admin/mobile-push reports disabled, custom relay boolean, and never leaks relay_url or relay_ca_file.
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/admin/mobile-push", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), relay.server.URL) || strings.Contains(string(body), relay.caFile) {
		t.Fatalf("GET /api/v1/admin/mobile-push leaked config-only relay_url or relay_ca_file: %s", body)
	}
	var st mobilepush.AdminStatus
	if err := json.Unmarshal(body, &st); err != nil {
		t.Fatalf("decode admin mobile push status: %v", err)
	}
	if st.Status != mobilepush.StatusDisabled || !st.UsingCustomRelay || st.RelayInstanceID != nil || len(st.Notices) != 0 {
		t.Fatalf("initial admin mobile push status = %+v", st)
	}

	// Enabling via PATCH /api/v1/admin/settings before enrollment returns 422 enrollment_required.
	resp, body = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"mobile_push_enabled": true,
	}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "enrollment_required")

	// One-click Admin enrollment with optional contact_email succeeds and audits admin.mobile_push_enabled.
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{
		"contact_email": "ops@example.test",
	}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if err := json.Unmarshal(body, &st); err != nil {
		t.Fatalf("decode enroll response: %v", err)
	}
	if st.Status != mobilepush.StatusEnabled || st.RelayInstanceID == nil || *st.RelayInstanceID == "" || st.ContactEmail != "ops@example.test" {
		t.Fatalf("enrolled status = %+v", st)
	}
	firstRelayID := *st.RelayInstanceID

	if active, _ = readCaps(aliceCookie); !active {
		t.Fatal("features.mobile_push = false after enrollment, want true")
	}

	// Disable via PATCH /api/v1/admin/settings pauses weekly heartbeats and audits admin.mobile_push_disabled.
	resp, body = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"mobile_push_enabled": false,
	}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if active, capsAfterDisable := readCaps(aliceCookie); active || !slices.Contains(capsAfterDisable, "mobile_push") {
		t.Fatalf("after disable: features.mobile_push=%v capabilities=%v", active, capsAfterDisable)
	}

	beforePaused := relay.requests.Load()
	advanceBoth(mobilepush.WeeklyHeartbeatInterval)
	if err := ti.Instance.MobilePush().RunHeartbeat(t.Context()); err != nil {
		t.Fatalf("RunHeartbeat while disabled: %v", err)
	}
	if got := relay.requests.Load(); got != beforePaused {
		t.Fatalf("relay received %d requests while paused, want 0", got-beforePaused)
	}

	// Re-enable via PATCH /api/v1/admin/settings succeeds because Instance is already enrolled.
	stepUpAccount(t, ti, adminCookie, isolationPassword)
	resp, body = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"mobile_push_enabled": true,
	}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if active, _ = readCaps(aliceCookie); !active {
		t.Fatal("features.mobile_push = false after re-enable, want true")
	}

	// One-click disable_optional_external_calls disables mobile_push alongside web_push/dkim/external_lookups.
	resp, body = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"disable_optional_external_calls": true,
	}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var settingsPayload struct {
		Settings []settings.GeneralSetting `json:"settings"`
	}
	if err := json.Unmarshal(body, &settingsPayload); err != nil {
		t.Fatalf("decode PATCH /api/v1/admin/settings: %v", err)
	}
	if row, ok := findGeneralSetting(settingsPayload.Settings, config.MobilePushEnabledKey); !ok || row.Value != false {
		t.Fatalf("mobile_push.enabled after one-click opt-out = %+v, want false", row)
	}
	if active, _ = readCaps(aliceCookie); active {
		t.Fatal("features.mobile_push = true after disable_optional_external_calls, want false")
	}

	// Re-enable, publish operator notice, run heartbeat, and verify notice appears in GET /api/v1/admin/mobile-push.
	resp, body = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"mobile_push_enabled": true,
	}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if err := relay.store.PublishNotice(t.Context(), "notice-maint", "Scheduled relay maintenance window."); err != nil {
		t.Fatalf("PublishNotice: %v", err)
	}
	if err := ti.Instance.MobilePush().RunHeartbeat(t.Context()); err != nil {
		t.Fatalf("RunHeartbeat: %v", err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/admin/mobile-push", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if err := json.Unmarshal(body, &st); err != nil {
		t.Fatalf("decode status after heartbeat: %v", err)
	}
	if st.LastHeartbeatAt == nil || len(st.Notices) != 1 || st.Notices[0].ID != "notice-maint" {
		t.Fatalf("status after heartbeat = %+v, want LastHeartbeatAt and notice-maint", st)
	}

	// Simulate 30-day relay prune (404 instance_not_found) -> auto-re-enroll + OnReenrolled hook.
	var reenrolledID atomic.Value
	ti.Instance.MobilePush().SetOnReenrolled(func(_ context.Context, newID string) error {
		reenrolledID.Store(newID)
		return nil
	})
	advanceBoth(31 * 24 * time.Hour)
	if _, err := relay.store.Prune(t.Context(), 90*24*time.Hour, 30*24*time.Hour); err != nil {
		t.Fatalf("relay.store.Prune: %v", err)
	}
	if err := ti.Instance.MobilePush().RunHeartbeat(t.Context()); err != nil {
		t.Fatalf("RunHeartbeat after 404 prune: %v", err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/admin/mobile-push", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if err := json.Unmarshal(body, &st); err != nil {
		t.Fatalf("decode status after 404 re-enroll: %v", err)
	}
	if st.Status != mobilepush.StatusEnabled || st.RelayInstanceID == nil || *st.RelayInstanceID == firstRelayID {
		t.Fatalf("expected new relay_instance_id after 404 re-enroll, got %+v", st)
	}
	if gotHook, _ := reenrolledID.Load().(string); gotHook != *st.RelayInstanceID {
		t.Fatalf("OnReenrolled hook ID = %q, want %q", gotHook, *st.RelayInstanceID)
	}
	secondRelayID := *st.RelayInstanceID

	// Connect an Admin SSE stream to verify 403 instance_revoked alerts Admins live without polling.
	streamCtx, streamCancel := context.WithCancel(t.Context())
	defer streamCancel()
	sseReq, err := http.NewRequestWithContext(streamCtx, http.MethodGet, ti.URL+"/api/v1/admin/events", nil)
	if err != nil {
		t.Fatalf("build admin SSE request: %v", err)
	}
	sseReq.AddCookie(adminCookie)
	sseResp, err := ti.NewHTTPClient().Do(sseReq)
	if err != nil {
		t.Fatalf("open admin SSE stream: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/admin/events status = %d, want 200", sseResp.StatusCode)
	}

	revokedEventCh := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(sseResp.Body)
		var curEvent string
		for scanner.Scan() {
			line := scanner.Text()
			if strings.HasPrefix(line, "event: ") {
				curEvent = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") && curEvent == adminstream.EventMobilePushUpdated {
				select {
				case revokedEventCh <- strings.TrimPrefix(line, "data: "):
				default:
				}
				return
			}
		}
	}()

	// Revoke Instance on relay -> heartbeat observes 403, hard-stops, and alerts Admins.
	if err := relay.store.RevokeInstance(t.Context(), secondRelayID, "policy violation"); err != nil {
		t.Fatalf("RevokeInstance: %v", err)
	}
	if err := ti.Instance.MobilePush().RunHeartbeat(t.Context()); err != nil {
		t.Fatalf("RunHeartbeat on 403 revoked: %v", err)
	}

	select {
	case rawEvent := <-revokedEventCh:
		var evStatus mobilepush.AdminStatus
		if err := json.Unmarshal([]byte(rawEvent), &evStatus); err != nil {
			t.Fatalf("decode mobile_push.updated SSE event: %v (%s)", err, rawEvent)
		}
		if evStatus.Status != mobilepush.StatusRevoked {
			t.Fatalf("SSE mobile_push.updated status = %q, want revoked", evStatus.Status)
		}
	case <-t.Context().Done():
		t.Fatal("did not receive mobile_push.updated SSE alert on revocation")
	}

	// Revoked Instance reports status=revoked, features.mobile_push=false, and refuses re-enable with 409 instance_revoked.
	if active, _ = readCaps(aliceCookie); active {
		t.Fatal("features.mobile_push = true after revocation, want false")
	}
	stepUpAccount(t, ti, adminCookie, isolationPassword)
	resp, body = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"mobile_push_enabled": true,
	}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "instance_revoked")
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "instance_revoked")

	// Non-dismissible admin:mobile-push-revoked bell alert cannot be dismissed via API.
	resp, body = doJSONReq(t, ti, http.MethodPut, "/api/v1/me/notifications/dismissals", map[string]any{
		"items": []map[string]any{
			{"item_id": settings.NonDismissibleMobilePushRevokedID, "revision": "revoked"},
		},
	}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Subsequent heartbeat after revocation makes zero relay requests.
	beforeAfterRevoke := relay.requests.Load()
	advanceBoth(mobilepush.WeeklyHeartbeatInterval)
	if err := ti.Instance.MobilePush().RunHeartbeat(t.Context()); err != nil {
		t.Fatalf("RunHeartbeat after revocation: %v", err)
	}
	if got := relay.requests.Load(); got != beforeAfterRevoke {
		t.Fatalf("relay received %d requests after revocation, want 0", got-beforeAfterRevoke)
	}

	// Verify audit log recorded both admin.mobile_push_enabled and admin.mobile_push_disabled.
	auditRows, err := ti.DB.Reader().QueryContext(t.Context(), `SELECT action FROM audit_logs`)
	if err != nil {
		t.Fatalf("query audit_logs: %v", err)
	}
	defer auditRows.Close()
	var actions []string
	for auditRows.Next() {
		var a string
		if err := auditRows.Scan(&a); err != nil {
			t.Fatalf("scan audit action: %v", err)
		}
		actions = append(actions, a)
	}
	for _, want := range []string{"admin.mobile_push_enabled", "admin.mobile_push_disabled"} {
		if !slices.Contains(actions, want) {
			t.Fatalf("audit_logs missing %q; got %v", want, actions)
		}
	}
}

func TestMobilePushAdminConfigManagedAutoEnrollHTTP(t *testing.T) {
	t.Parallel()

	startTime := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	relayClock := clock.NewFake(startTime)
	relay := newAppLoopbackPushRelay(t, relayClock)

	// Case 1: OUTPOST_MOBILE_PUSH_ENABLED=true counts as explicit Admin consent and auto-enrolls on startup
	// via the non-blocking PoolIO job.
	enrollDone := make(chan struct{}, 1)
	ti := testutil.NewTestInstance(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_MOBILE_PUSH_ENABLED":       "true",
			"OUTPOST_MOBILE_PUSH_CONTACT_EMAIL": "config-admin@example.test",
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     relay.server.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": relay.caFile,
		}),
		testutil.WithJobRegistrar(func(m *jobs.Manager) error {
			m.SetOnAdminJobUpdated(func(j jobs.Job) {
				if j.Kind == mobilepush.JobKindConfigEnroll && j.Status == jobs.StatusSucceeded {
					select {
					case enrollDone <- struct{}{}:
					default:
					}
				}
			})
			return nil
		}),
	)
	select {
	case <-enrollDone:
	case <-t.Context().Done():
		t.Fatalf("config-managed startup enrollment job did not complete: %v", t.Context().Err())
	}
	_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
	stepUpAccount(t, ti, adminCookie, isolationPassword)
	headers := sameOriginHeaders(ti)

	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/admin/mobile-push", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var st mobilepush.AdminStatus
	if err := json.Unmarshal(body, &st); err != nil {
		t.Fatalf("decode config-managed mobile push status: %v", err)
	}
	if st.Status != mobilepush.StatusEnabled || !st.ManagedByConfig || !st.Locked || st.RelayInstanceID == nil || st.ContactEmail != "config-admin@example.test" {
		t.Fatalf("config-managed status = %+v", st)
	}

	// Capabilities reflect active mobile push immediately after config-managed startup enrollment.
	capResp, capBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/capabilities", nil, adminCookie, nil)
	assertAccountStatus(t, capResp, capBody, http.StatusOK, "")
	var capPayload struct {
		Features struct {
			MobilePush bool `json:"mobile_push"`
		} `json:"features"`
	}
	if err := json.Unmarshal(capBody, &capPayload); err != nil {
		t.Fatalf("decode /api/v1/me/capabilities: %v", err)
	}
	if !capPayload.Features.MobilePush {
		t.Fatal("features.mobile_push = false after config-managed startup auto-enroll, want true")
	}

	// Config-locked true rejects disabling via PATCH /api/v1/admin/settings and via one-click disable.
	resp, body = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"mobile_push_enabled": false,
	}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "managed_by_config")
	resp, body = doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"disable_optional_external_calls": true,
	}, adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "managed_by_config")

	// Case 2: OUTPOST_MOBILE_PUSH_ENABLED=false locks mobile push off and refuses enrollment with zero relay calls.
	relay2 := newAppLoopbackPushRelay(t, relayClock)
	tiOff := testutil.NewTestInstance(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_MOBILE_PUSH_ENABLED":       "false",
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     relay2.server.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": relay2.caFile,
		}),
	)
	_, adminOff := setupAdminHTTP(t, tiOff, "admin@example.test", "admin", isolationPassword)
	stepUpAccount(t, tiOff, adminOff, isolationPassword)
	resp, body = doJSONReq(t, tiOff, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, adminOff, sameOriginHeaders(tiOff))
	assertAccountStatus(t, resp, body, http.StatusConflict, "managed_by_config")
	if got := relay2.requests.Load(); got != 0 {
		t.Fatalf("locked-off Instance sent %d requests to relay, want 0", got)
	}

	// Case 3: Unreachable relay returns 502 relay_unavailable on POST /api/v1/admin/mobile-push/enroll.
	deadRelay := httptest.NewTLSServer(http.NotFoundHandler())
	deadURL := deadRelay.URL
	deadRelay.Close()
	tiDead := testutil.NewTestInstance(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_MOBILE_PUSH_RELAY_URL": deadURL,
		}),
	)
	_, adminDead := setupAdminHTTP(t, tiDead, "admin@example.test", "admin", isolationPassword)
	stepUpAccount(t, tiDead, adminDead, isolationPassword)
	resp, body = doJSONReq(t, tiDead, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, adminDead, sameOriginHeaders(tiDead))
	assertAccountStatus(t, resp, body, http.StatusBadGateway, "relay_unavailable")
}

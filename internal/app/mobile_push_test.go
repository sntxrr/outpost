package app_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"encoding/pem"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
	"github.com/tumbleweedlabs/outpost/internal/pushcoord"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

func init() {
	registerAdminContentCheck("admin_mobile_push", func(t *testing.T, f adminContentFixture) []byte {
		return f.getAdmin(t, "/api/v1/admin/mobile-push")
	})
}

type captureAppUpstreamSender struct {
	mu       sync.Mutex
	messages []pushrelay.UpstreamMessage
	sentCh   chan pushrelay.UpstreamMessage
	nextErr  func(pushrelay.UpstreamMessage) error
}

func (c *captureAppUpstreamSender) Send(_ context.Context, msg pushrelay.UpstreamMessage) error {
	c.mu.Lock()
	errFn := c.nextErr
	c.messages = append(c.messages, msg)
	c.mu.Unlock()
	if errFn != nil {
		if err := errFn(msg); err != nil {
			return err
		}
	}
	if c.sentCh != nil {
		select {
		case c.sentCh <- msg:
		default:
		}
	}
	return nil
}

func (c *captureAppUpstreamSender) setNextErr(fn func(pushrelay.UpstreamMessage) error) {
	c.mu.Lock()
	c.nextErr = fn
	c.mu.Unlock()
}

func (c *captureAppUpstreamSender) waitMatch(t *testing.T, desc string, pred func(pushrelay.UpstreamMessage) bool) pushrelay.UpstreamMessage {
	t.Helper()
	for {
		select {
		case msg := <-c.sentCh:
			if pred(msg) {
				return msg
			}
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for upstream push (%s): %v", desc, t.Context().Err())
		}
	}
}

func (c *captureAppUpstreamSender) snapshotNonChallenge() []pushrelay.UpstreamMessage {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]pushrelay.UpstreamMessage, 0, len(c.messages))
	for _, m := range c.messages {
		if m.Op != wire.OpChallenge {
			out = append(out, m)
		}
	}
	return out
}

func (c *captureAppUpstreamSender) lastChallenge() (pushrelay.UpstreamMessage, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := len(c.messages) - 1; i >= 0; i-- {
		if c.messages[i].Op == wire.OpChallenge {
			return c.messages[i], true
		}
	}
	return pushrelay.UpstreamMessage{}, false
}

type appPushRelayFixture struct {
	server       *httptest.Server
	store        *pushrelay.Store
	caFile       string
	requests     *atomic.Int64
	upstream     *captureAppUpstreamSender
	unregisterCh chan string
}

func (f *appPushRelayFixture) waitUnregisterHash(t *testing.T, wantHash string) {
	t.Helper()
	for {
		select {
		case got := <-f.unregisterCh:
			if got == wantHash {
				return
			}
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for Push Relay POST /v1/devices/unregister for %s", wantHash)
		}
	}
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

	upstream := &captureAppUpstreamSender{
		sentCh: make(chan pushrelay.UpstreamMessage, 256),
	}
	relaySrv := pushrelay.NewServer(pushrelay.ServerConfig{
		Store:  relayStore,
		Clock:  clk,
		Sender: upstream,
	})
	var reqCount atomic.Int64
	unregCh := make(chan string, 64)
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqCount.Add(1)
		var unregHash string
		if r.URL.Path == "/v1/devices/unregister" {
			raw, _ := io.ReadAll(r.Body)
			r.Body = io.NopCloser(bytes.NewReader(raw))
			var payload wire.UnregisterDeviceRequest
			if json.Unmarshal(raw, &payload) == nil {
				unregHash = payload.TokenHash
			}
		}
		relaySrv.ServeHTTP(w, r)
		if unregHash != "" {
			select {
			case unregCh <- unregHash:
			default:
			}
		}
	}))
	t.Cleanup(tlsSrv.Close)

	caPath := filepath.Join(t.TempDir(), "relay-ca.pem")
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tlsSrv.Certificate().Raw})
	if err := os.WriteFile(caPath, pemBytes, 0o600); err != nil {
		t.Fatalf("write relay CA file: %v", err)
	}
	return &appPushRelayFixture{
		server:       tlsSrv,
		store:        relayStore,
		caFile:       caPath,
		requests:     &reqCount,
		upstream:     upstream,
		unregisterCh: unregCh,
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

func TestMobilePushDeviceLifecycleHTTP(t *testing.T) {
	t.Parallel()

	startTime := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	relayClock := clock.NewFake(startTime)
	relay := newAppLoopbackPushRelay(t, relayClock)
	drainDone := make(chan struct{}, 16)

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     relay.server.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": relay.caFile,
			"OUTPOST_AUTH_SESSION_IDLE_DAYS":    "180",
			"OUTPOST_AUTH_SESSION_MAX_DAYS":     "365",
		}),
		testutil.WithJobRegistrar(func(m *jobs.Manager) error {
			m.SetOnAdminJobUpdated(func(j jobs.Job) {
				if j.Kind == mobilepush.JobKindDrainUnregisterOutbox && j.Status == jobs.StatusSucceeded {
					select {
					case drainDone <- struct{}{}:
					default:
					}
				}
			})
			return nil
		}),
	)
	ti := f.ti
	advanceBoth := func(d time.Duration) {
		ti.Clock.Advance(d)
		relayClock.Advance(d)
	}

	aliceMob := pairMobileDeviceHTTP(t, ti, f.aliceCookie, "Alice iPhone", "ios", "1.0.0", "")
	bobMob := pairMobileDeviceHTTP(t, ti, f.bobCookie, "Bob iPhone", "ios", "1.0.0", "")
	privA, pubA := newAppDeviceKey(t)
	privB, pubB := newAppDeviceKey(t)
	const sharedToken = "apns-lifecycle-shared-token"
	const appID = "com.tumbleweedlabs.outpost"

	// 1. Disabled / unenrolled Instance rejects POST /api/v1/push/mobile/devices with 403 mobile_push_disabled.
	regSigA, err := wire.SignES256(privA, wire.DeviceRegisterSigningPayload(wire.PlatformIOS, wire.SHA256Hex(sharedToken), appID, 1))
	if err != nil {
		t.Fatalf("SignES256: %v", err)
	}
	resp, body := doJSONReq(t, ti, http.MethodPost, mobilePushDevicesPath, map[string]any{
		"platform":              wire.PlatformIOS,
		"device_token":          sharedToken,
		"app_id":                appID,
		"apns_environment":      wire.APNsEnvProduction,
		"device_public_key_alg": wire.DeviceKeyAlgES256,
		"device_public_key":     pubA,
		"key_counter":           1,
		"device_signature":      regSigA,
	}, nil, map[string]string{"Authorization": "Bearer " + aliceMob.AccessToken})
	assertAccountStatus(t, resp, body, http.StatusForbidden, "mobile_push_disabled")

	// Enroll Instance with Push Relay.
	stepUpAccount(t, ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, f.adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var enrolled mobilepush.AdminStatus
	if err := json.Unmarshal(body, &enrolled); err != nil {
		t.Fatalf("decode enroll: %v", err)
	}

	// Browser session cannot register a mobile push device -> 403 mobile_oauth_required.
	resp, body = doJSONReq(t, ti, http.MethodPost, mobilePushDevicesPath, map[string]any{
		"platform":              wire.PlatformIOS,
		"device_token":          sharedToken,
		"app_id":                appID,
		"apns_environment":      wire.APNsEnvProduction,
		"device_public_key_alg": wire.DeviceKeyAlgES256,
		"device_public_key":     pubA,
		"key_counter":           1,
		"device_signature":      regSigA,
	}, f.aliceCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "mobile_oauth_required")

	// 2. Register + verify Alice's device via HTTP.
	regA := registerMobileDeviceHTTP(t, ti, aliceMob.AccessToken, privA, pubA, wire.PlatformIOS, sharedToken, appID, wire.APNsEnvProduction, "Alice iPhone", 1)
	if !regA.ChallengePending || regA.RelayInstanceIDHash != wire.SHA256Hex(*enrolled.RelayInstanceID) {
		t.Fatalf("unexpected register result: %+v", regA)
	}
	chalA, ok := relay.upstream.lastChallenge()
	if !ok {
		t.Fatal("missing relay challenge for Alice")
	}
	verifiedA := verifyMobileDeviceHTTP(t, ti, aliceMob.AccessToken, regA.Device.ID, privA, pubA, chalA.ChallengeNonce, sharedToken, chalA.InstanceIDHash)
	if verifiedA.RegistrationState != mobilepush.RegistrationStateActive {
		t.Fatalf("verifiedA state = %q, want active", verifiedA.RegistrationState)
	}

	// 3. Touch last_seen_at on BOTH GET /api/v1/push/notifications/{id} AND POST /api/v1/push/notifications/status.
	cal := createCalendarHTTP(t, f)
	ev := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id":   cal.ID,
		"summary":       "Touch Last Seen Event",
		"start":         "2026-12-02T10:00:00",
		"timezone":      "UTC",
		"alarm_offsets": []map[string]int{{"minutes_before": 15}},
	}, "")
	ref, err := ti.Instance.WebPush().AllocateNotificationRef(t.Context(), f.alice.WorkspaceID, webpush.NotificationTarget{
		EventType:  webpush.EventTypeCalendarReminder,
		ResourceID: ev.ID,
	})
	if err != nil {
		t.Fatalf("AllocateNotificationRef: %v", err)
	}

	readAliceLastSeen := func() time.Time {
		t.Helper()
		r, b := doJSONReq(t, ti, http.MethodGet, pushDevicesPath, nil, nil, map[string]string{
			"Authorization": "Bearer " + aliceMob.AccessToken,
		})
		assertAccountStatus(t, r, b, http.StatusOK, "")
		out := decodeIsolation[httpapi.PushDevicesResponse](t, b)
		if len(out.Items) != 1 || out.Items[0].LastSeenAt == nil {
			t.Fatalf("unexpected Alice push devices: %+v", out.Items)
		}
		return out.Items[0].LastSeenAt.UTC()
	}

	seen0 := readAliceLastSeen()
	advanceBoth(3 * time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodGet, pushNotificationsPath+"/"+ref.Reference, nil, nil, map[string]string{
		"Authorization": "Bearer " + aliceMob.AccessToken,
	})
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	seenAfterDetail := readAliceLastSeen()
	if !seenAfterDetail.After(seen0) {
		t.Fatalf("GET /push/notifications/{id} did not advance last_seen_at: before=%v after=%v", seen0, seenAfterDetail)
	}

	advanceBoth(3 * time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPost, pushNotificationStatusPath, map[string]any{
		"references": []string{ref.Reference},
	}, nil, map[string]string{
		"Authorization": "Bearer " + aliceMob.AccessToken,
	})
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	seenAfterStatus := readAliceLastSeen()
	if !seenAfterStatus.After(seenAfterDetail) {
		t.Fatalf("POST /push/notifications/status did not advance last_seen_at: before=%v after=%v", seenAfterDetail, seenAfterStatus)
	}

	// 4. PATCH /api/v1/push/mobile/devices/{id} updates enabled, os_notifications_enabled, label, timezone, and last_seen_at.
	advanceBoth(3 * time.Minute)
	resp, body = doJSONReq(t, ti, http.MethodPatch, mobilePushDevicesPath+"/"+regA.Device.ID, map[string]any{
		"enabled":                  false,
		"os_notifications_enabled": false,
		"device_label":             "Alice Work iPhone",
		"timezone":                 "America/New_York",
	}, f.aliceCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	patched := decodeIsolation[mobilepush.Device](t, body)
	if patched.Enabled || patched.OSNotificationsEnabled || patched.DeviceLabel != "Alice Work iPhone" || patched.Timezone != "America/New_York" || patched.LastSeenAt == nil || !patched.LastSeenAt.After(seenAfterStatus) {
		t.Fatalf("unexpected PATCH response: %+v", patched)
	}

	// 5. Same-Instance User A -> User B token_hash replacement via HTTP.
	regB := registerMobileDeviceHTTP(t, ti, bobMob.AccessToken, privB, pubB, wire.PlatformIOS, sharedToken, appID, wire.APNsEnvProduction, "Bob iPhone", 1)
	chalB, _ := relay.upstream.lastChallenge()
	verifyMobileDeviceHTTP(t, ti, bobMob.AccessToken, regB.Device.ID, privB, pubB, chalB.ChallengeNonce, sharedToken, chalB.InstanceIDHash)

	resp, body = doJSONReq(t, ti, http.MethodGet, pushDevicesPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := decodeIsolation[httpapi.PushDevicesResponse](t, body); len(got.Items) != 0 {
		t.Fatalf("Alice still has devices after Bob replaced token_hash: %+v", got.Items)
	}
	if err := ti.Instance.MobilePush().DrainUnregisterOutbox(t.Context()); err != nil {
		t.Fatalf("DrainUnregisterOutbox: %v", err)
	}
	state, _, err := relay.store.LookupDeviceForSend(t.Context(), *enrolled.RelayInstanceID, wire.PlatformIOS, wire.SHA256Hex(sharedToken))
	if err != nil || state != pushrelay.SendTargetActive {
		t.Fatalf("relay state after User B replacement = (%v, %v), want SendTargetActive", state, err)
	}

	// 6. 404 instance_not_found auto-re-enroll marks Bob's device needs_reregister.
	advanceBoth(31 * 24 * time.Hour)
	if _, err := relay.store.Prune(t.Context(), 90*24*time.Hour, 30*24*time.Hour); err != nil {
		t.Fatalf("relay.store.Prune: %v", err)
	}
	if err := ti.Instance.MobilePush().RunHeartbeat(t.Context()); err != nil {
		t.Fatalf("RunHeartbeat(404): %v", err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, pushDevicesPath, nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobAfterReenroll := decodeIsolation[httpapi.PushDevicesResponse](t, body)
	if len(bobAfterReenroll.Items) != 1 || bobAfterReenroll.Items[0].RegistrationState != mobilepush.RegistrationStateNeedsReregister {
		t.Fatalf("Bob device after 404 re-enroll = %+v, want needs_reregister", bobAfterReenroll.Items)
	}

	// 7. DELETE /api/v1/push/mobile/devices/{id} removes row and wakes PoolIO drainer -> POST /v1/devices/unregister on relay.
	// Refresh Bob's access token after advancing 31 days and re-register on the new relay_instance_id.
	refStatus, bobRefreshed := oauthPost(t, ti, "token", mobileRefreshForm(bobMob.RefreshToken, "bob-ref-1"))
	if refStatus != http.StatusOK || bobRefreshed.Access == "" {
		t.Fatalf("refresh bob token status=%d", refStatus)
	}
	bobMob.AccessToken = bobRefreshed.Access
	bobMob.RefreshToken = bobRefreshed.Refresh

	regB2 := registerMobileDeviceHTTP(t, ti, bobMob.AccessToken, privB, pubB, wire.PlatformIOS, sharedToken, appID, wire.APNsEnvProduction, "Bob iPhone", 2)
	chalB2, _ := relay.upstream.lastChallenge()
	verifyMobileDeviceHTTP(t, ti, bobMob.AccessToken, regB2.Device.ID, privB, pubB, chalB2.ChallengeNonce, sharedToken, chalB2.InstanceIDHash)
	stAfterReenroll, err := ti.Instance.MobilePush().Status(t.Context())
	if err != nil {
		t.Fatalf("Status: %v", err)
	}

	resp, body = doJSONReq(t, ti, http.MethodDelete, mobilePushDevicesPath+"/"+regB2.Device.ID, nil, f.bobCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	relay.waitUnregisterHash(t, wire.SHA256Hex(sharedToken))
	select {
	case <-drainDone:
	case <-t.Context().Done():
		t.Fatal("timed out waiting for mobilepush.drain_unregister_outbox PoolIO job to finish")
	}
	state, _, err = relay.store.LookupDeviceForSend(t.Context(), *stAfterReenroll.RelayInstanceID, wire.PlatformIOS, wire.SHA256Hex(sharedToken))
	if err != nil || state != pushrelay.SendTargetNotRegistered {
		t.Fatalf("relay state after DELETE drain = (%v, %v), want SendTargetNotRegistered", state, err)
	}

	// 8. 90-day inactive pruning removes stale browser + mobile sign-ups and wakes PoolIO unregister drain.
	refStatus, aliceRefreshed := oauthPost(t, ti, "token", mobileRefreshForm(aliceMob.RefreshToken, "alice-ref-1"))
	if refStatus != http.StatusOK || aliceRefreshed.Access == "" {
		t.Fatalf("refresh alice token status=%d", refStatus)
	}
	aliceMob.AccessToken = aliceRefreshed.Access
	aliceMob.RefreshToken = aliceRefreshed.Refresh

	staleBrowser, _, _ := createTestPushSubscriptionHTTP(t, ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/prune-stale", "Stale Chrome")
	regStale := registerMobileDeviceHTTP(t, ti, aliceMob.AccessToken, privA, pubA, wire.PlatformIOS, "apns-stale-90d", appID, wire.APNsEnvProduction, "Stale iPhone", 2)
	chalStale, _ := relay.upstream.lastChallenge()
	verifyMobileDeviceHTTP(t, ti, aliceMob.AccessToken, regStale.Device.ID, privA, pubA, chalStale.ChallengeNonce, "apns-stale-90d", chalStale.InstanceIDHash)

	advanceBoth(91 * 24 * time.Hour)
	prunedBrowsers, prunedMobile, err := ti.Instance.MobilePush().PruneInactivePushDevices(t.Context())
	if err != nil {
		t.Fatalf("PruneInactivePushDevices: %v", err)
	}
	if prunedBrowsers != 1 || prunedMobile != 1 {
		t.Fatalf("PruneInactivePushDevices = (%d, %d), want (1, 1)", prunedBrowsers, prunedMobile)
	}
	_ = staleBrowser
	relay.waitUnregisterHash(t, wire.SHA256Hex("apns-stale-90d"))

	// 9. Revoked Instance returns 403 mobile_push_disabled on POST /api/v1/push/mobile/devices.
	refStatus, aliceRefreshed2 := oauthPost(t, ti, "token", mobileRefreshForm(aliceMob.RefreshToken, "alice-ref-2"))
	if refStatus != http.StatusOK || aliceRefreshed2.Access == "" {
		t.Fatalf("refresh alice token 2 status=%d", refStatus)
	}
	aliceMob.AccessToken = aliceRefreshed2.Access
	aliceMob.RefreshToken = aliceRefreshed2.Refresh
	stNow, err := ti.Instance.MobilePush().Status(t.Context())
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if err := relay.store.RevokeInstance(t.Context(), *stNow.RelayInstanceID, "revoked in lifecycle test"); err != nil {
		t.Fatalf("RevokeInstance: %v", err)
	}
	if err := ti.Instance.MobilePush().RunHeartbeat(t.Context()); err != nil {
		t.Fatalf("RunHeartbeat(revoked): %v", err)
	}
	regSigRevoked, err := wire.SignES256(privA, wire.DeviceRegisterSigningPayload(wire.PlatformIOS, wire.SHA256Hex("apns-after-revoke"), appID, 3))
	if err != nil {
		t.Fatalf("SignES256: %v", err)
	}
	resp, body = doJSONReq(t, ti, http.MethodPost, mobilePushDevicesPath, map[string]any{
		"platform":              wire.PlatformIOS,
		"device_token":          "apns-after-revoke",
		"app_id":                appID,
		"apns_environment":      wire.APNsEnvProduction,
		"device_public_key_alg": wire.DeviceKeyAlgES256,
		"device_public_key":     pubA,
		"key_counter":           3,
		"device_signature":      regSigRevoked,
	}, nil, map[string]string{"Authorization": "Bearer " + aliceMob.AccessToken})
	assertAccountStatus(t, resp, body, http.StatusForbidden, "mobile_push_disabled")
}

func TestMobilePushTeardownOutboxAllReasons(t *testing.T) {
	t.Parallel()

	// Table-driven test asserting that EVERY auth.OAuthTeardownReason AND offline
	// break-glass CLI recovery creates an exact (platform, token_hash) row in
	// mobile_push_unregister_outbox via the SQLite AFTER DELETE trigger, and that
	// online teardown wakes the PoolIO drainer to call POST /v1/devices/unregister.
	startTime := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	relayClock := clock.NewFake(startTime)
	relay := newAppLoopbackPushRelay(t, relayClock)

	// Subtest 1: Verify SQLite trigger creates an outbox row for every single
	// OAuthTeardownReason (13 reasons, including offline break-glass).
	// Keep mobile_push disabled during this phase so outbox rows remain intact
	// in SQLite for deterministic assertion without racing the PoolIO drainer.
	ti := testutil.NewTestInstance(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     relay.server.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": relay.caFile,
			"OUTPOST_AUTH_SESSION_IDLE_DAYS":    "90",
			"OUTPOST_AUTH_SESSION_MAX_DAYS":     "180",
		}),
	)
	const adminPass = "admin teardown outbox pass"
	const userPass1 = "alice teardown outbox pass 1"
	const userPass2 = "alice teardown outbox pass 2"
	const userPass3 = "alice teardown outbox pass 3"
	headers := sameOriginHeaders(ti)

	admin, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", adminPass)

	createUser := func(email, username, password string) (auth.User, *http.Cookie) {
		t.Helper()
		stepUpAccount(t, ti, adminCookie, adminPass)
		r, b := doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/users", map[string]string{
			"email":    email,
			"username": username,
			"password": password,
		}, adminCookie, headers)
		assertAccountStatus(t, r, b, http.StatusCreated, "")
		var u auth.User
		if err := json.Unmarshal(b, &u); err != nil || u.ID == "" {
			t.Fatalf("decode user %s: %v (%s)", username, err, b)
		}
		return u, loginAccount(t, ti, username, password)
	}

	issueResetToken := func(userID, kind string) string {
		t.Helper()
		stepUpAccount(t, ti, adminCookie, adminPass)
		r, b := doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/users/"+userID+"/reset-links", map[string]string{
			"kind": kind,
		}, adminCookie, headers)
		assertAccountStatus(t, r, b, http.StatusCreated, "")
		var linkResp struct {
			URL string `json:"url"`
		}
		if err := json.Unmarshal(b, &linkResp); err != nil || linkResp.URL == "" {
			t.Fatalf("decode reset link: %v (%s)", err, b)
		}
		u, err := url.Parse(linkResp.URL)
		if err != nil {
			t.Fatalf("parse reset link: %v", err)
		}
		return strings.TrimPrefix(u.Fragment, "token=")
	}

	assertOutboxHasToken := func(t *testing.T, reason auth.OAuthTeardownReason, platform, rawToken string) {
		t.Helper()
		wantHash := wire.SHA256Hex(rawToken)
		var count int
		if err := ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM mobile_push_unregister_outbox WHERE platform = ? AND token_hash = ?`,
			platform, wantHash,
		).Scan(&count); err != nil {
			t.Fatalf("query outbox for %s: %v", reason, err)
		}
		if count != 1 {
			t.Fatalf("reason %s: outbox rows for (%s, %s) = %d, want 1", reason, platform, wantHash, count)
		}
	}

	_, pub := newAppDeviceKey(t)

	cases := []struct {
		reason   auth.OAuthTeardownReason
		platform string
		trigger  func(t *testing.T, rawToken string)
	}{
		{
			reason:   auth.OAuthTeardownReasonRevoke,
			platform: wire.PlatformIOS,
			trigger: func(t *testing.T, rawToken string) {
				mob, _ := exchangeMobileOAuthWithMeta(t, ti, adminCookie, "Revoke Phone", "ios")
				seedMobilePushDeviceRow(t, ti, admin.ID, admin.WorkspaceID, mob.FamilyID, wire.PlatformIOS, rawToken, "Revoke Phone", pub, mobilepush.RegistrationStateActive)
				status, _ := oauthPost(t, ti, "revoke", url.Values{
					"client_id": {auth.ClientIDMobile},
					"token":     {mob.Refresh},
				})
				if status != http.StatusOK {
					t.Fatalf("POST /api/v1/oauth/revoke status = %d, want 200", status)
				}
			},
		},
		{
			reason:   auth.OAuthTeardownReasonLogout,
			platform: wire.PlatformAndroid,
			trigger: func(t *testing.T, rawToken string) {
				mob, _ := exchangeMobileOAuthWithMeta(t, ti, adminCookie, "Logout Phone", "android")
				seedMobilePushDeviceRow(t, ti, admin.ID, admin.WorkspaceID, mob.FamilyID, wire.PlatformAndroid, rawToken, "Logout Phone", pub, mobilepush.RegistrationStateActive)
				r, b := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, nil, map[string]string{
					"Authorization": "Bearer " + mob.Access,
				})
				assertAccountStatus(t, r, b, http.StatusNoContent, "")
			},
		},
		{
			reason:   auth.OAuthTeardownReasonDeviceRevoked,
			platform: wire.PlatformIOS,
			trigger: func(t *testing.T, rawToken string) {
				mob, _ := exchangeMobileOAuthWithMeta(t, ti, adminCookie, "Remote Revoke Phone", "ios")
				seedMobilePushDeviceRow(t, ti, admin.ID, admin.WorkspaceID, mob.FamilyID, wire.PlatformIOS, rawToken, "Remote Revoke Phone", pub, mobilepush.RegistrationStateActive)
				r, b := doJSONReq(t, ti, http.MethodDelete, "/api/v1/me/devices/"+mob.FamilyID, nil, adminCookie, headers)
				assertAccountStatus(t, r, b, http.StatusNoContent, "")
			},
		},
		{
			reason:   auth.OAuthTeardownReasonPasswordChanged,
			platform: wire.PlatformAndroid,
			trigger: func(t *testing.T, rawToken string) {
				u, cookie := createUser("pwchange@example.test", "pwchange", userPass1)
				mob, _ := exchangeMobileOAuthWithMeta(t, ti, cookie, "PW Change Phone", "android")
				seedMobilePushDeviceRow(t, ti, u.ID, u.WorkspaceID, mob.FamilyID, wire.PlatformAndroid, rawToken, "PW Change Phone", pub, mobilepush.RegistrationStateActive)
				stepUpAccount(t, ti, cookie, userPass1)
				r, b := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/password", map[string]any{
					"current_password":       userPass1,
					"new_password":           userPass2,
					"revoke_other_sessions":  true,
					"revoke_mcp_connections": false,
				}, cookie, headers)
				assertAccountStatus(t, r, b, http.StatusNoContent, "")
			},
		},
		{
			reason:   auth.OAuthTeardownReasonPasswordReset,
			platform: wire.PlatformIOS,
			trigger: func(t *testing.T, rawToken string) {
				u, cookie := createUser("pwreset@example.test", "pwreset", userPass1)
				mob, _ := exchangeMobileOAuthWithMeta(t, ti, cookie, "PW Reset Phone", "ios")
				seedMobilePushDeviceRow(t, ti, u.ID, u.WorkspaceID, mob.FamilyID, wire.PlatformIOS, rawToken, "PW Reset Phone", pub, mobilepush.RegistrationStateActive)
				tok := issueResetToken(u.ID, "password")
				r, b := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/reset/password", map[string]string{
					"token":    tok,
					"password": userPass3,
				}, nil, nil)
				assertAccountStatus(t, r, b, http.StatusNoContent, "")
			},
		},
		{
			reason:   auth.OAuthTeardownReasonTOTPReset,
			platform: wire.PlatformAndroid,
			trigger: func(t *testing.T, rawToken string) {
				u, cookie := createUser("totpreset@example.test", "totpreset", userPass1)
				_ = enrollOAuthTOTP(t, ti, cookie)
				mob, _ := exchangeMobileOAuthWithMeta(t, ti, cookie, "TOTP Reset Phone", "android")
				seedMobilePushDeviceRow(t, ti, u.ID, u.WorkspaceID, mob.FamilyID, wire.PlatformAndroid, rawToken, "TOTP Reset Phone", pub, mobilepush.RegistrationStateActive)
				tok := issueResetToken(u.ID, "totp")
				r, b := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/reset/totp", map[string]string{
					"token": tok,
				}, nil, nil)
				assertAccountStatus(t, r, b, http.StatusNoContent, "")
			},
		},
		{
			reason:   auth.OAuthTeardownReasonUserSuspended,
			platform: wire.PlatformIOS,
			trigger: func(t *testing.T, rawToken string) {
				u, cookie := createUser("suspend@example.test", "suspendu", userPass1)
				mob, _ := exchangeMobileOAuthWithMeta(t, ti, cookie, "Suspend Phone", "ios")
				seedMobilePushDeviceRow(t, ti, u.ID, u.WorkspaceID, mob.FamilyID, wire.PlatformIOS, rawToken, "Suspend Phone", pub, mobilepush.RegistrationStateActive)
				stepUpAccount(t, ti, adminCookie, adminPass)
				r, b := doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/users/"+u.ID, map[string]string{"status": "suspended"}, adminCookie, headers)
				assertAccountStatus(t, r, b, http.StatusOK, "")
			},
		},
		{
			reason:   auth.OAuthTeardownReasonUserDeleted,
			platform: wire.PlatformAndroid,
			trigger: func(t *testing.T, rawToken string) {
				u, cookie := createUser("deleteu@example.test", "deleteu", userPass1)
				mob, _ := exchangeMobileOAuthWithMeta(t, ti, cookie, "Delete User Phone", "android")
				seedMobilePushDeviceRow(t, ti, u.ID, u.WorkspaceID, mob.FamilyID, wire.PlatformAndroid, rawToken, "Delete User Phone", pub, mobilepush.RegistrationStateActive)
				stepUpAccount(t, ti, adminCookie, adminPass)
				r, b := doJSONReq(t, ti, http.MethodDelete, "/api/v1/admin/users/"+u.ID, nil, adminCookie, headers)
				assertAccountStatus(t, r, b, http.StatusNoContent, "")
			},
		},
		{
			reason:   auth.OAuthTeardownReasonCodeReplayed,
			platform: wire.PlatformIOS,
			trigger: func(t *testing.T, rawToken string) {
				mob, usedCode := exchangeMobileOAuthWithMeta(t, ti, adminCookie, "Code Replay Phone", "ios")
				seedMobilePushDeviceRow(t, ti, admin.ID, admin.WorkspaceID, mob.FamilyID, wire.PlatformIOS, rawToken, "Code Replay Phone", pub, mobilepush.RegistrationStateActive)
				status, _ := oauthPost(t, ti, "token", url.Values{
					"grant_type":               {"authorization_code"},
					"client_id":                {auth.ClientIDMobile},
					"redirect_uri":             {"com.tumbleweedlabs.outpost:/oauth/callback"},
					"code":                     {usedCode},
					"code_verifier":            {oauthVerifier},
					"mobile_protocol_revision": {"1"},
				})
				if status != http.StatusBadRequest {
					t.Fatalf("replayed code status = %d, want 400", status)
				}
			},
		},
		{
			reason:   auth.OAuthTeardownReasonRefreshReused,
			platform: wire.PlatformAndroid,
			trigger: func(t *testing.T, rawToken string) {
				mob, _ := exchangeMobileOAuthWithMeta(t, ti, adminCookie, "Refresh Reuse Phone", "android")
				seedMobilePushDeviceRow(t, ti, admin.ID, admin.WorkspaceID, mob.FamilyID, wire.PlatformAndroid, rawToken, "Refresh Reuse Phone", pub, mobilepush.RegistrationStateActive)
				// Rotate once, advance past mobile refresh retry grace window (72h), then replay stale refresh token.
				status, _ := oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, "reuse-ref-1"))
				if status != http.StatusOK {
					t.Fatalf("first refresh status = %d, want 200", status)
				}
				ti.Clock.Advance(73 * time.Hour)
				relayClock.Advance(73 * time.Hour)
				status, _ = oauthPost(t, ti, "token", mobileRefreshForm(mob.Refresh, "reuse-ref-2"))
				if status != http.StatusBadRequest {
					t.Fatalf("reused refresh status = %d, want 400", status)
				}
			},
		},
		{
			reason:   auth.OAuthTeardownReasonSessionRevoked,
			platform: wire.PlatformIOS,
			trigger: func(t *testing.T, rawToken string) {
				sessCookie, sessID := loginWithMetaHTTP(t, ti, "admin", adminPass, "TestBrowser/1.0", "")
				codeForm := oauthCode(t, ti, sessCookie, "workspace:read offline_access")
				status, desk := oauthPost(t, ti, "token", codeForm)
				if status != http.StatusOK || desk.FamilyID == "" {
					t.Fatalf("desktop OAuth exchange status=%d family=%q", status, desk.FamilyID)
				}
				seedMobilePushDeviceRow(t, ti, admin.ID, admin.WorkspaceID, desk.FamilyID, wire.PlatformIOS, rawToken, "Session Linked Device", pub, mobilepush.RegistrationStateActive)
				r, b := doJSONReq(t, ti, http.MethodDelete, "/api/v1/me/sessions/"+sessID, nil, adminCookie, headers)
				assertAccountStatus(t, r, b, http.StatusNoContent, "")
			},
		},
		{
			reason:   auth.OAuthTeardownReasonBreakGlassPasswordReset,
			platform: wire.PlatformIOS,
			trigger: func(t *testing.T, rawToken string) {
				mob, _ := exchangeMobileOAuthWithMeta(t, ti, adminCookie, "BreakGlass PW Phone", "ios")
				seedMobilePushDeviceRow(t, ti, admin.ID, admin.WorkspaceID, mob.FamilyID, wire.PlatformIOS, rawToken, "BreakGlass PW Phone", pub, mobilepush.RegistrationStateActive)
				if err := auth.ResetAdminPasswordOffline(t.Context(), ti.DB, ti.Clock, "admin@example.test", "offline reset password 1"); err != nil {
					t.Fatalf("ResetAdminPasswordOffline: %v", err)
				}
				adminCookie = loginAccount(t, ti, "admin", "offline reset password 1")
			},
		},
		{
			reason:   auth.OAuthTeardownReasonBreakGlassTOTPDisable,
			platform: wire.PlatformAndroid,
			trigger: func(t *testing.T, rawToken string) {
				mob, _ := exchangeMobileOAuthWithMeta(t, ti, adminCookie, "BreakGlass TOTP Phone", "android")
				seedMobilePushDeviceRow(t, ti, admin.ID, admin.WorkspaceID, mob.FamilyID, wire.PlatformAndroid, rawToken, "BreakGlass TOTP Phone", pub, mobilepush.RegistrationStateActive)
				if err := auth.DisableAdminTOTPOffline(t.Context(), ti.DB, ti.Clock, "admin@example.test"); err != nil {
					t.Fatalf("DisableAdminTOTPOffline: %v", err)
				}
			},
		},
		{
			reason:   auth.OAuthTeardownReasonBulkDevicesRevoked,
			platform: wire.PlatformIOS,
			trigger: func(t *testing.T, rawToken string) {
				adminCookie = loginAccount(t, ti, "admin", "offline reset password 1")
				mob, _ := exchangeMobileOAuthWithMeta(t, ti, adminCookie, "Bulk Revoke Phone", "ios")
				seedMobilePushDeviceRow(t, ti, admin.ID, admin.WorkspaceID, mob.FamilyID, wire.PlatformIOS, rawToken, "Bulk Revoke Phone", pub, mobilepush.RegistrationStateActive)
				r, b := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/devices/sign-out-others", nil, adminCookie, headers)
				assertAccountStatus(t, r, b, http.StatusNoContent, "")
			},
		},
	}

	// Guard against missing or duplicating any OAuthTeardownReason constant.
	allReasons := []auth.OAuthTeardownReason{
		auth.OAuthTeardownReasonRevoke,
		auth.OAuthTeardownReasonLogout,
		auth.OAuthTeardownReasonDeviceRevoked,
		auth.OAuthTeardownReasonPasswordChanged,
		auth.OAuthTeardownReasonPasswordReset,
		auth.OAuthTeardownReasonTOTPReset,
		auth.OAuthTeardownReasonBreakGlassPasswordReset,
		auth.OAuthTeardownReasonBreakGlassTOTPDisable,
		auth.OAuthTeardownReasonUserSuspended,
		auth.OAuthTeardownReasonUserDeleted,
		auth.OAuthTeardownReasonCodeReplayed,
		auth.OAuthTeardownReasonRefreshReused,
		auth.OAuthTeardownReasonSessionRevoked,
		auth.OAuthTeardownReasonBulkDevicesRevoked,
	}
	seenReasons := make(map[auth.OAuthTeardownReason]bool, len(cases))
	for _, tc := range cases {
		if seenReasons[tc.reason] {
			t.Fatalf("duplicate teardown reason case %q", tc.reason)
		}
		seenReasons[tc.reason] = true
	}
	for _, want := range allReasons {
		if !seenReasons[want] {
			t.Fatalf("missing teardown outbox test case for OAuthTeardownReason %q", want)
		}
	}
	if len(cases) != len(allReasons) {
		t.Fatalf("teardown reason case count = %d, want %d", len(cases), len(allReasons))
	}

	for _, tc := range cases {
		t.Run(string(tc.reason), func(t *testing.T) {
			rawToken := "tok-teardown-" + string(tc.reason)
			tc.trigger(t, rawToken)
			assertOutboxHasToken(t, tc.reason, tc.platform, rawToken)
		})
	}

	// Subtest 2: Verify online OAuth revocation wakes PoolIO via OAuthPushRelayHook
	// and drains POST /v1/devices/unregister to the Push Relay end-to-end.
	t.Run("online_revocation_wakes_pool_io_drainer", func(t *testing.T) {
		adminCookie = loginAccount(t, ti, "admin", "offline reset password 1")
		stepUpAccount(t, ti, adminCookie, "offline reset password 1")
		r, b := doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, adminCookie, headers)
		assertAccountStatus(t, r, b, http.StatusOK, "")
		var st mobilepush.AdminStatus
		if err := json.Unmarshal(b, &st); err != nil {
			t.Fatalf("decode enroll status: %v", err)
		}

		// Drain any prior outbox rows from the table cases above.
		if err := ti.Instance.MobilePush().DrainUnregisterOutbox(t.Context()); err != nil {
			t.Fatalf("DrainUnregisterOutbox(pre): %v", err)
		}
		// Drain buffered channel signals from prior unregisters.
	drainLoop:
		for {
			select {
			case <-relay.unregisterCh:
			default:
				break drainLoop
			}
		}

		mob := pairMobileDeviceHTTP(t, ti, adminCookie, "Live Teardown Phone", "ios", "1.0.0", "")
		privLive, pubLive := newAppDeviceKey(t)
		const liveToken = "apns-live-teardown-wake"
		reg := registerMobileDeviceHTTP(t, ti, mob.AccessToken, privLive, pubLive, wire.PlatformIOS, liveToken, "com.tumbleweedlabs.outpost", wire.APNsEnvProduction, "Live Teardown Phone", 1)
		chal, _ := relay.upstream.lastChallenge()
		verifyMobileDeviceHTTP(t, ti, mob.AccessToken, reg.Device.ID, privLive, pubLive, chal.ChallengeNonce, liveToken, chal.InstanceIDHash)

		// Revoke via DELETE /api/v1/me/devices/{id} -> triggers OAuthPushRelayHook.OnOAuthFamilyRevoked -> wakes PoolIO drainer!
		r, b = doJSONReq(t, ti, http.MethodDelete, "/api/v1/me/devices/"+mob.FamilyID, nil, adminCookie, headers)
		assertAccountStatus(t, r, b, http.StatusNoContent, "")

		relay.waitUnregisterHash(t, wire.SHA256Hex(liveToken))
		state, _, err := relay.store.LookupDeviceForSend(t.Context(), *st.RelayInstanceID, wire.PlatformIOS, wire.SHA256Hex(liveToken))
		if err != nil || state != pushrelay.SendTargetNotRegistered {
			t.Fatalf("relay binding state after OAuth revocation = (%v, %v), want SendTargetNotRegistered", state, err)
		}
	})
}

func patchAlicePushPrefsHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, patch map[string]any) {
	t.Helper()
	resp, raw := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/preferences", nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var prefs struct {
		ETag string `json:"etag"`
	}
	if err := json.Unmarshal(raw, &prefs); err != nil {
		t.Fatalf("decode preferences: %v", err)
	}
	h := sameOriginHeaders(ti)
	h["If-Match"] = prefs.ETag
	resp, raw = doJSONReq(t, ti, http.MethodPatch, "/api/v1/me/preferences", patch, cookie, h)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
}

func registerAndVerifyMobileDeviceHTTP(
	t *testing.T,
	ti *testutil.TestInstance,
	relay *appPushRelayFixture,
	userCookie *http.Cookie,
	platform, rawToken, label string,
) (mobilepush.Device, string) {
	t.Helper()
	mob := pairMobileDeviceHTTP(t, ti, userCookie, label, platform, "1.0.0", "")
	priv, pub := newAppDeviceKey(t)
	apnsEnv := ""
	if platform == wire.PlatformIOS {
		apnsEnv = wire.APNsEnvProduction
	}
	reg := registerMobileDeviceHTTP(t, ti, mob.AccessToken, priv, pub, platform, rawToken, "com.tumbleweedlabs.outpost", apnsEnv, label, 1)
	if !reg.ChallengePending {
		return reg.Device, mob.AccessToken
	}
	chal, ok := relay.upstream.lastChallenge()
	if !ok {
		t.Fatalf("missing relay challenge for %s (%s)", label, platform)
	}
	verified := verifyMobileDeviceHTTP(t, ti, mob.AccessToken, reg.Device.ID, priv, pub, chal.ChallengeNonce, rawToken, chal.InstanceIDHash)
	return verified, mob.AccessToken
}

func TestMobilePushDeliverAllTriggersAndErrorsHTTP(t *testing.T) {
	t.Parallel()

	// Start at 2027-04-10T16:44:00Z == 09:44 America/Los_Angeles (PDT = UTC-7).
	// Floating 10:00 LA Calendar event (-PT15M alarm) is due at 09:45 PDT (16:45Z).
	// Floating 10:00 LA Task (at_time reminder) is due at 10:00 PDT (17:00Z).
	startTime := time.Date(2027, 4, 10, 16, 44, 0, 0, time.UTC)
	relayClock := clock.NewFake(startTime)
	relay := newAppLoopbackPushRelay(t, relayClock)

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	_, portStr, err := net.SplitHostPort(fake.PlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	imapPort, _ := strconv.Atoi(portStr)
	box, err := fake.AddAccount("alice@example.test", "sync-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	// Seed one initial message so first sync establishes INBOX cleanly.
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From: "init@example.test", To: []string{"alice@example.test"},
		Subject: "Seed mail", Body: "Initial", Date: startTime.Add(-time.Hour),
		Flags: []imap.Flag{imap.FlagSeen},
	}); err != nil {
		t.Fatalf("DeliverMessage seed: %v", err)
	}

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_WEB_PUSH_ENABLED":          "false",
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     relay.server.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": relay.caFile,
		}),
	)
	ti := f.ti
	advanceBoth := func(d time.Duration) {
		ti.Clock.Advance(d)
		relayClock.Advance(d)
	}

	// Confirm Web Push is OFF and enroll mobile push.
	if ti.Instance.WebPush().Enabled() {
		t.Fatal("expected Web Push disabled")
	}
	stepUpAccount(t, ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, f.adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Register ONLY mobile devices for Alice (zero browser subscriptions), both in America/Los_Angeles.
	iosDev, iosToken := registerAndVerifyMobileDeviceHTTP(t, ti, relay, f.aliceCookie, wire.PlatformIOS, "apns-all-triggers-1", "Alice iPhone")
	andDev, _ := registerAndVerifyMobileDeviceHTTP(t, ti, relay, f.aliceCookie, wire.PlatformAndroid, "fcm-all-triggers-1", "Alice Pixel")
	_ = iosDev
	_ = andDev

	// Enable all 4 categories, set badge_mode = "count", leave calendar_timezone empty (uses mobile device TZ).
	patchAlicePushPrefsHTTP(t, ti, f.aliceCookie, map[string]any{
		"mail_desktop_notifications":           true,
		"mail_followup_desktop_notifications":  true,
		"calendar_desktop_notifications":       true,
		"tasks_desktop_notifications":          true,
		"badge_mode":                           "count",
		"calendar_timezone":                    "",
		"tasks_default_timed_reminder":         "at_time",
		"tasks_default_date_reminder":          "none",
		"tasks_date_reminder_time":             "09:00",
	})

	// Seed a floating LA Calendar event & floating LA Task (also makes 1 due-today open task for badge count!).
	cal := createCalendarHTTP(t, f)
	floatingICS := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:mob-deliver-cal@example.test\r\nSUMMARY:LA Standup\r\nDTSTART:20270410T100000\r\nDTEND:20270410T103000\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	ev := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID,
		"icalendar":   floatingICS,
	}, "")
	task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "LA Mobile Task",
		"due_date": "2027-04-10",
		"due_time": "10:00",
	})

	// Connect Alice's IMAP account and run first sync.
	mailStream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name": "Personal", "email": "alice@example.test",
		"imap_host": "127.0.0.1", "imap_port": imapPort, "imap_security": "local_bridge",
		"imap_username": "alice@example.test", "imap_password": "sync-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, mailStream, f.aliceCookie, acct.ID, "succeeded")

	// 1. New mail burst of 4 unread messages in one sync -> capped to MaxMailPushesPerBatch = 3 (6 sends total across iOS + Android).
	for i := 1; i <= 4; i++ {
		if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    "sender@example.test",
			To:      []string{"alice@example.test"},
			Subject: "Burst mail " + strconv.Itoa(i),
			Body:    "Body " + strconv.Itoa(i),
			Date:    startTime.Add(time.Duration(i) * time.Second),
		}); err != nil {
			t.Fatalf("DeliverMessage %d: %v", i, err)
		}
	}
	triggerMailSyncAndWaitSSE(t, f, mailStream, f.aliceCookie, acct.ID, "succeeded")

	iosMailRefs := make(map[string]pushrelay.UpstreamMessage)
	andMailRefs := make(map[string]pushrelay.UpstreamMessage)
	for len(iosMailRefs) < pushcoord.MaxMailPushesPerBatch || len(andMailRefs) < pushcoord.MaxMailPushesPerBatch {
		msg := relay.upstream.waitMatch(t, "mail notify", func(m pushrelay.UpstreamMessage) bool {
			return m.Op == wire.OpNotify && m.EventType == wire.EventTypeMail
		})
		if msg.TTLSeconds == nil || *msg.TTLSeconds != wire.DefaultMailTTLSeconds {
			t.Fatalf("mail notify ttl_seconds = %v, want %d", msg.TTLSeconds, wire.DefaultMailTTLSeconds)
		}
		if msg.Platform == wire.PlatformIOS {
			if msg.Badge == nil || *msg.Badge != 5 { // 4 unread inbox mails + 1 due-today task
				t.Fatalf("iOS mail badge = %v, want 5 (4 unread mails + 1 due task)", msg.Badge)
			}
			iosMailRefs[msg.Reference] = msg
		} else {
			if msg.Badge != nil {
				t.Fatalf("Android mail push must not include badge, got %v", *msg.Badge)
			}
			andMailRefs[msg.Reference] = msg
		}
	}
	// Verify iOS and Android received the exact same 3 random references & collapse IDs,
	// and that SQLite queued exactly MaxMailPushesPerBatch*2 (6) deliver jobs (not 8).
	for ref, im := range iosMailRefs {
		am, ok := andMailRefs[ref]
		if !ok || am.CollapseID != im.CollapseID {
			t.Fatalf("mismatch between iOS (%+v) and Android (%+v) for ref %s", im, am, ref)
		}
	}
	var mailDeliverJobs int
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ?`,
		f.alice.WorkspaceID, mobilepush.JobKindDeliver,
	).Scan(&mailDeliverJobs); err != nil {
		t.Fatalf("count mail deliver jobs: %v", err)
	}
	if mailDeliverJobs != pushcoord.MaxMailPushesPerBatch*2 {
		t.Fatalf("mail mobilepush.deliver jobs = %d, want %d (4 unread emails capped to 3 x 2 devices)", mailDeliverJobs, pushcoord.MaxMailPushesPerBatch*2)
	}

	// Verify one mail reference hydrates via GET /api/v1/push/notifications/{ref} with mobile OAuth token.
	for ref := range iosMailRefs {
		r, b := doJSONReq(t, ti, http.MethodGet, pushNotificationsPath+"/"+ref, nil, nil, map[string]string{
			"Authorization": "Bearer " + iosToken,
		})
		assertAccountStatus(t, r, b, http.StatusOK, "")
		detail := decodeIsolation[httpapi.PushNotificationDetail](t, b)
		if detail.Type != webpush.EventTypeMail || detail.Resolved || detail.Reference != ref {
			t.Fatalf("unexpected hydrated mail detail: %+v", detail)
		}
		break
	}

	// 2. Follow-up reminder trigger -> mail_followup notify with 24h TTL.
	// Create a sent message + follow-up via mail_follow_ups table and invoke OnFollowUpDue.
	// First check GET /api/v1/push/devices has last_push_at stamped from the mail deliveries.
	resp, body = doJSONReq(t, ti, http.MethodGet, pushDevicesPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	devList := decodeIsolation[httpapi.PushDevicesResponse](t, body)
	if len(devList.Items) != 2 {
		t.Fatalf("push devices = %d, want 2", len(devList.Items))
	}
	for _, item := range devList.Items {
		if item.LastPushAt == nil {
			t.Fatalf("device %s (%s) missing last_push_at after 2xx notify", item.ID, item.Kind)
		}
	}

	// Trigger mail_followup via a real follow-up row (status='due').
	sentMsgID := ""
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT id FROM mail_messages WHERE workspace_id = ? LIMIT 1`, f.alice.WorkspaceID,
	).Scan(&sentMsgID); err != nil {
		t.Fatalf("query mail message: %v", err)
	}
	var threadID string
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT thread_id FROM mail_messages WHERE id = ?`, sentMsgID,
	).Scan(&threadID); err != nil {
		t.Fatalf("query thread_id: %v", err)
	}
	fuID := "mfu_01950000-0000-7000-8000-000000000001"
	nowStr := startTime.UTC().Format("2006-01-02T15:04:05.000000Z")
	if _, err := ti.DB.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_follow_ups (id, workspace_id, mail_account_id, thread_id, sent_message_id, message_id_header, outbox_id, remind_at, status, notified_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, '<fu@example.test>', '', ?, 'due', '', ?, ?)
	`, fuID, f.alice.WorkspaceID, acct.ID, threadID, sentMsgID, nowStr, nowStr, nowStr); err != nil {
		t.Fatalf("insert mail_follow_ups: %v", err)
	}
	ti.Instance.PushCoord().OnFollowUpDue(t.Context(), pushcoord.FollowUpDueEvent{
		WorkspaceID:   f.alice.WorkspaceID,
		UserID:        f.alice.ID,
		AccountID:     acct.ID,
		FollowUpID:    fuID,
		ThreadID:      threadID,
		SentMessageID: sentMsgID,
		RemindAt:      nowStr,
	})
	for range 2 {
		m := relay.upstream.waitMatch(t, "mail_followup notify", func(m pushrelay.UpstreamMessage) bool {
			return m.Op == wire.OpNotify && m.EventType == wire.EventTypeMailFollowUp
		})
		if m.TTLSeconds == nil || *m.TTLSeconds != wire.DefaultMailTTLSeconds {
			t.Fatalf("mail_followup ttl_seconds = %v, want %d", m.TTLSeconds, wire.DefaultMailTTLSeconds)
		}
	}

	// 3. Calendar reminder using Alice's mobile device timezone (America/Los_Angeles) with Web Push OFF!
	adminCtx, cancelAdmin := context.WithCancel(t.Context())
	defer cancelAdmin()
	adminResp, adminReader := openSSEWithCookie(t, ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	waitPollCycles := func(kinds ...string) {
		t.Helper()
		succeeded := make(map[string]bool, len(kinds))
		done := make(map[string]bool, len(kinds))
		for len(done) < len(kinds) {
			sseEv, err := readAdminSSEEvent(adminReader)
			if err != nil {
				t.Fatalf("read admin SSE waiting for %v: %v", kinds, err)
			}
			if sseEv.Event != adminstream.EventJobUpdated {
				continue
			}
			var payload httpapi.AdminJobUpdatedEvent
			if err := json.Unmarshal([]byte(sseEv.Data), &payload); err != nil {
				continue
			}
			if !slices.Contains(kinds, payload.Job.Kind) || done[payload.Job.Kind] {
				continue
			}
			switch payload.Job.Status {
			case "failed", "cancelled":
				t.Fatalf("reminder poll job %s ended unexpectedly: %+v", payload.Job.Kind, payload.Job)
			case "succeeded":
				succeeded[payload.Job.Kind] = true
			case "queued":
				if succeeded[payload.Job.Kind] {
					done[payload.Job.Kind] = true
				}
			}
		}
	}

	advanceBoth(time.Minute) // 16:45Z == 09:45 PDT
	waitPollCycles(webpush.JobKindPollCalendarReminders, webpush.JobKindPollTaskReminders)
	for range 2 {
		m := relay.upstream.waitMatch(t, "calendar_reminder notify", func(m pushrelay.UpstreamMessage) bool {
			return m.Op == wire.OpNotify && m.EventType == wire.EventTypeCalendarReminder
		})
		if m.TTLSeconds == nil || *m.TTLSeconds != wire.DefaultReminderTTLSeconds {
			t.Fatalf("calendar_reminder ttl_seconds = %v, want %d", m.TTLSeconds, wire.DefaultReminderTTLSeconds)
		}
	}
	_ = ev

	// 4. Task reminder using Alice's mobile device timezone (America/Los_Angeles) with Web Push OFF!
	advanceBoth(15 * time.Minute) // 17:00Z == 10:00 PDT
	waitPollCycles(webpush.JobKindPollTaskReminders)
	for range 2 {
		m := relay.upstream.waitMatch(t, "task_reminder notify", func(m pushrelay.UpstreamMessage) bool {
			return m.Op == wire.OpNotify && m.EventType == wire.EventTypeTaskReminder
		})
		if m.TTLSeconds == nil || *m.TTLSeconds != wire.DefaultReminderTTLSeconds {
			t.Fatalf("task_reminder ttl_seconds = %v, want %d", m.TTLSeconds, wire.DefaultReminderTTLSeconds)
		}
	}
	_ = task

	// 5. Upstream 410 device_unregistered deletes the dead device row cleanly on next delivery.
	// Snapshot prior mobilepush.deliver job IDs (steps 1-4) and open a fresh Admin SSE stream
	// before triggering step 5 so lingering step 4 job-completion events are ignored and we
	// wait specifically for the 2 new step 5 deliver jobs (iOS 2xx + Android 410 -> delete).
	priorDeliverJobIDs := make(map[string]struct{})
	priorRows, err := ti.DB.Reader().QueryContext(t.Context(),
		`SELECT id FROM jobs WHERE workspace_id = ? AND kind = ?`,
		f.alice.WorkspaceID, mobilepush.JobKindDeliver,
	)
	if err != nil {
		t.Fatalf("query prior mobilepush.deliver job IDs: %v", err)
	}
	for priorRows.Next() {
		var jobID string
		if err := priorRows.Scan(&jobID); err != nil {
			priorRows.Close()
			t.Fatalf("scan prior mobilepush.deliver job ID: %v", err)
		}
		priorDeliverJobIDs[jobID] = struct{}{}
	}
	if err := priorRows.Err(); err != nil {
		priorRows.Close()
		t.Fatalf("iterate prior mobilepush.deliver job IDs: %v", err)
	}
	priorRows.Close()

	admin2Ctx, cancelAdmin2 := context.WithCancel(t.Context())
	defer cancelAdmin2()
	admin2Resp, admin2Reader := openSSEWithCookie(t, ti, admin2Ctx, adminEventsPath, f.adminCookie)
	defer admin2Resp.Body.Close()

	relay.upstream.setNextErr(func(m pushrelay.UpstreamMessage) error {
		if m.Platform == wire.PlatformAndroid {
			return pushrelay.ErrDeviceUnregistered
		}
		return nil
	})
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From: "dead@example.test", To: []string{"alice@example.test"},
		Subject: "Trigger 410", Body: "Trigger dead token", Date: ti.Clock.Now().UTC(),
	}); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f, mailStream, f.aliceCookie, acct.ID, "succeeded")
	// Wait for both new iOS (2xx) and Android (410 -> delete) deliver jobs to succeed.
	step5Done := make(map[string]struct{}, 2)
	for len(step5Done) < 2 {
		sseEv, err := readAdminSSEEvent(admin2Reader)
		if err != nil {
			t.Fatalf("read admin SSE for 410 deliver completion: %v", err)
		}
		if sseEv.Event != adminstream.EventJobUpdated {
			continue
		}
		var payload httpapi.AdminJobUpdatedEvent
		if err := json.Unmarshal([]byte(sseEv.Data), &payload); err != nil {
			continue
		}
		if payload.Job.Kind != mobilepush.JobKindDeliver {
			continue
		}
		if _, prior := priorDeliverJobIDs[payload.Job.ID]; prior {
			continue
		}
		switch payload.Job.Status {
		case "succeeded":
			step5Done[payload.Job.ID] = struct{}{}
		case "failed", "cancelled":
			t.Fatalf("step 5 mobilepush.deliver job %s ended unexpectedly: %+v", payload.Job.ID, payload.Job)
		}
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, pushDevicesPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterGone := decodeIsolation[httpapi.PushDevicesResponse](t, body)
	if len(afterGone.Items) != 1 || afterGone.Items[0].Kind != "ios" {
		t.Fatalf("expected Android device deleted on 410 device_unregistered, got %+v", afterGone.Items)
	}
}

func TestMobilePushDismissAndroidBurstAndIOSTrailingEdgeHTTP(t *testing.T) {
	t.Parallel()

	startTime := time.Date(2027, 4, 10, 17, 0, 0, 0, time.UTC)
	relayClock := clock.NewFake(startTime)
	relay := newAppLoopbackPushRelay(t, relayClock)

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_WEB_PUSH_ENABLED":          "false",
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     relay.server.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": relay.caFile,
		}),
	)
	ti := f.ti
	advanceBoth := func(d time.Duration) {
		ti.Clock.Advance(d)
		relayClock.Advance(d)
	}

	stepUpAccount(t, ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, f.adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	registerAndVerifyMobileDeviceHTTP(t, ti, relay, f.aliceCookie, wire.PlatformIOS, "apns-dismiss-app-1", "Alice iPhone")
	registerAndVerifyMobileDeviceHTTP(t, ti, relay, f.aliceCookie, wire.PlatformAndroid, "fcm-dismiss-app-1", "Alice Pixel")

	// Create 14 open tasks and allocate unresolved push_notification_refs for them.
	taskIDs := make([]string, 14)
	refs := make([]webpush.NotificationRef, 14)
	for i := range 14 {
		tk := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
			"title":    "Dismiss Task " + strconv.Itoa(i),
			"due_date": "2027-04-10",
			"due_time": "10:00",
		})
		taskIDs[i] = tk.ID
		ref, err := ti.Instance.WebPush().AllocateNotificationRef(t.Context(), f.alice.WorkspaceID, webpush.NotificationTarget{
			EventType:  webpush.EventTypeTaskReminder,
			ResourceID: tk.ID,
		})
		if err != nil {
			t.Fatalf("AllocateNotificationRef(%d): %v", i, err)
		}
		refs[i] = ref
	}

	completeTask := func(taskID string) {
		t.Helper()
		r, b := doJSONReq(t, ti, http.MethodPost, tasksAPIPath+"/"+taskID+"/complete", nil, f.aliceCookie, sameOriginHeaders(ti))
		assertAccountStatus(t, r, b, http.StatusOK, "")
	}

	adminCtx, cancelAdmin := context.WithCancel(t.Context())
	defer cancelAdmin()
	adminResp, adminReader := openSSEWithCookie(t, ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	// 1. Complete task 0 -> Android gets immediate NORMAL op="dismiss" for refs[0].CollapseID,
	//    iOS gets immediate ID-free op="sweep" (and stamps last_sweep_push_at).
	//    Collect both in one loop so delivery order between the two parallel PoolIO jobs cannot flake.
	completeTask(taskIDs[0])
	advanceBoth(pushcoord.DefaultDismissalDebounce)

	gotAndDismiss0, gotIOSSweep1 := false, false
	for !gotAndDismiss0 || !gotIOSSweep1 {
		m := relay.upstream.waitMatch(t, "initial dismiss+sweep", func(m pushrelay.UpstreamMessage) bool {
			return m.Op == wire.OpDismiss || m.Op == wire.OpSweep
		})
		switch m.Platform {
		case wire.PlatformAndroid:
			if m.Op != wire.OpDismiss || m.CollapseID != refs[0].CollapseID {
				t.Fatalf("Android dismiss 0 = %+v, want op=dismiss collapse_id=%q", m, refs[0].CollapseID)
			}
			gotAndDismiss0 = true
		case wire.PlatformIOS:
			if m.Op != wire.OpSweep || m.CollapseID != "" || m.Reference != "" || m.Badge != nil {
				t.Fatalf("iOS sweep 1 must be ID-free, got %+v", m)
			}
			gotIOSSweep1 = true
		}
	}
	// Wait for both deliver jobs (Android dismiss + iOS sweep) to complete so
	// last_sweep_push_at is committed to SQLite before advancing the clock.
	for done := 0; done < 2; {
		sseEv, err := readAdminSSEEvent(adminReader)
		if err != nil {
			t.Fatalf("read admin SSE waiting for sweep completion: %v", err)
		}
		if sseEv.Event != adminstream.EventJobUpdated {
			continue
		}
		var payload httpapi.AdminJobUpdatedEvent
		if err := json.Unmarshal([]byte(sseEv.Data), &payload); err != nil {
			continue
		}
		if payload.Job.Kind == mobilepush.JobKindDeliver && payload.Job.Status == "succeeded" {
			done++
		}
	}

	// 2. Complete tasks 1 and 2 inside iOS's 20m cooldown (+5m, +10m):
	//    Android gets immediate op="dismiss" for each, while iOS sends ZERO pushes yet and
	//    schedules ONE deduped trailing-edge sweep at last_sweep_push_at + 20m.
	advanceBoth(5 * time.Minute)
	completeTask(taskIDs[1])
	advanceBoth(pushcoord.DefaultDismissalDebounce)
	d1 := relay.upstream.waitMatch(t, "android dismiss 1", func(m pushrelay.UpstreamMessage) bool {
		return m.Platform == wire.PlatformAndroid && m.Op == wire.OpDismiss
	})
	if d1.CollapseID != refs[1].CollapseID {
		t.Fatalf("Android dismiss 1 collapse_id = %q, want %q", d1.CollapseID, refs[1].CollapseID)
	}

	advanceBoth(5 * time.Minute)
	completeTask(taskIDs[2])
	advanceBoth(pushcoord.DefaultDismissalDebounce)
	d2 := relay.upstream.waitMatch(t, "android dismiss 2", func(m pushrelay.UpstreamMessage) bool {
		return m.Platform == wire.PlatformAndroid && m.Op == wire.OpDismiss
	})
	if d2.CollapseID != refs[2].CollapseID {
		t.Fatalf("Android dismiss 2 collapse_id = %q, want %q", d2.CollapseID, refs[2].CollapseID)
	}

	// Count iOS sweeps sent so far -> must still be 1!
	iosSweepCount := 0
	for _, m := range relay.upstream.snapshotNonChallenge() {
		if m.Platform == wire.PlatformIOS && m.Op == wire.OpSweep {
			iosSweepCount++
		}
	}
	if iosSweepCount != 1 {
		t.Fatalf("iOS sweeps during 20m cooldown = %d, want 1", iosSweepCount)
	}

	// Advance past the 20m trailing-edge flush window (+11m -> total > 20m since sweep 1):
	// the single deduped trailing-edge iOS sweep fires!
	advanceBoth(11 * time.Minute)
	_ = relay.upstream.waitMatch(t, "ios trailing-edge sweep", func(m pushrelay.UpstreamMessage) bool {
		return m.Platform == wire.PlatformIOS && m.Op == wire.OpSweep
	})

	// 3. Burst of 11 resolutions (>10) in one dismissal evaluation coalesces Android into ONE op="sweep".
	for i := 3; i < 14; i++ {
		if _, err := ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE tasks SET completed_at = ? WHERE id = ?`,
			ti.Clock.Now().UTC().Format("2006-01-02T15:04:05.000000Z"), taskIDs[i],
		); err != nil {
			t.Fatalf("complete burst task %d: %v", i, err)
		}
	}
	beforeBurstAnd := 0
	for _, m := range relay.upstream.snapshotNonChallenge() {
		if m.Platform == wire.PlatformAndroid {
			beforeBurstAnd++
		}
	}
	resolved, err := ti.Instance.PushCoord().EvaluateWorkspace(t.Context(), f.alice.WorkspaceID)
	if err != nil {
		t.Fatalf("EvaluateWorkspace burst: %v", err)
	}
	if len(resolved) != 11 {
		t.Fatalf("burst resolved = %d, want 11", len(resolved))
	}
	gotBurstSweep := relay.upstream.waitMatch(t, "android burst sweep", func(m pushrelay.UpstreamMessage) bool {
		return m.Platform == wire.PlatformAndroid && m.Op == wire.OpSweep
	})
	if gotBurstSweep.CollapseID != "" || gotBurstSweep.Reference != "" {
		t.Fatalf("Android burst sweep must be ID-free, got %+v", gotBurstSweep)
	}
	afterBurstAnd := 0
	for _, m := range relay.upstream.snapshotNonChallenge() {
		if m.Platform == wire.PlatformAndroid {
			afterBurstAnd++
		}
	}
	if afterBurstAnd-beforeBurstAnd != 1 {
		t.Fatalf("Android messages for 11-item burst = %d, want 1 coalesced sweep", afterBurstAnd-beforeBurstAnd)
	}
}

func TestMobilePushIMAPExternalSeenDismissal(t *testing.T) {
	t.Parallel()

	startTime := time.Date(2027, 4, 10, 12, 0, 0, 0, time.UTC)
	relayClock := clock.NewFake(startTime)
	relay := newAppLoopbackPushRelay(t, relayClock)

	// Start in-process fakemail (same engine backing cmd/outpost-fakemail).
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	_, portStr, err := net.SplitHostPort(fake.PlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	imapPort, _ := strconv.Atoi(portStr)
	box, err := fake.AddAccount("alice@example.test", "imap-secret")
	if err != nil {
		t.Fatalf("fakemail.AddAccount: %v", err)
	}
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From: "welcome@example.test", To: []string{"alice@example.test"},
		Subject: "Already Read", Body: "Seed", Date: startTime.Add(-time.Hour),
		Flags: []imap.Flag{imap.FlagSeen},
	}); err != nil {
		t.Fatalf("DeliverMessage seed: %v", err)
	}

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_WEB_PUSH_ENABLED":          "false",
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     relay.server.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": relay.caFile,
		}),
	)
	ti := f.ti
	advanceBoth := func(d time.Duration) {
		ti.Clock.Advance(d)
		relayClock.Advance(d)
	}

	// Enroll mobile push and register both an Android and an iOS device for Alice.
	stepUpAccount(t, ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/mobile-push/enroll", map[string]any{}, f.adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	_, iosAccessToken := registerAndVerifyMobileDeviceHTTP(t, ti, relay, f.aliceCookie, wire.PlatformIOS, "apns-imap-seen-1", "Alice iPhone")
	registerAndVerifyMobileDeviceHTTP(t, ti, relay, f.aliceCookie, wire.PlatformAndroid, "fcm-imap-seen-1", "Alice Pixel")

	patchAlicePushPrefsHTTP(t, ti, f.aliceCookie, map[string]any{
		"mail_desktop_notifications": true,
	})

	// Subscribe to syncSvc AFTER Instance.Start so our callback runs right after
	// pushcoord.OnSyncChange has already armed its debounce timer on ti.Clock.
	mailSyncCh := make(chan wsync.Change, 64)
	unsubSync := ti.Instance.Sync().Subscribe(func(ch wsync.Change) {
		if ch.WorkspaceID == f.alice.WorkspaceID && ch.Pillar == "mail" {
			select {
			case mailSyncCh <- ch:
			default:
			}
		}
	})
	t.Cleanup(unsubSync)

	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name": "Fakemail", "email": "alice@example.test",
		"imap_host": "127.0.0.1", "imap_port": imapPort, "imap_security": "local_bridge",
		"imap_username": "alice@example.test", "imap_password": "imap-secret",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	inboxID := folders["INBOX"].ID

	// Wait deterministically for Outpost's IMAP IDLE session on INBOX.
	if _, err := box.WaitConnections(t.Context(), func(c fakemail.ConnStats) bool { return c.Idling == 1 }); err != nil {
		t.Fatalf("WaitConnections(Idling==1): %v", err)
	}

	// 1. Deliver a fresh unread email -> IDLE sync notifies both Android and iOS!
	uid, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "friend@example.test",
		To:      []string{"alice@example.test"},
		Subject: "Read me on Thunderbird",
		Body:    "Will be marked \\Seen by a second IMAP client.",
		Date:    startTime,
	})
	if err != nil {
		t.Fatalf("DeliverMessage unread: %v", err)
	}

	stream.waitMailCounts(t, func(ev sse.MailCountsUpdatedEvent) bool {
		if ev.AccountID != acct.ID {
			return false
		}
		for _, fc := range ev.Folders {
			if fc.FolderID == inboxID && fc.UnreadCount == 1 {
				return true
			}
		}
		return false
	})

	var mailRef, mailCollapseID string
	gotIOSNotify, gotAndNotify := false, false
	for !gotIOSNotify || !gotAndNotify {
		m := relay.upstream.waitMatch(t, "mail notify from IDLE", func(m pushrelay.UpstreamMessage) bool {
			return m.Op == wire.OpNotify && m.EventType == wire.EventTypeMail
		})
		if mailRef == "" {
			mailRef = m.Reference
			mailCollapseID = m.CollapseID
		} else if m.Reference != mailRef || m.CollapseID != mailCollapseID {
			t.Fatalf("notify ref/collapse mismatch across platforms: (%s,%s) vs (%s,%s)", m.Reference, m.CollapseID, mailRef, mailCollapseID)
		}
		if m.Platform == wire.PlatformIOS {
			gotIOSNotify = true
		} else {
			gotAndNotify = true
		}
	}

	// Drain any earlier sync events before the second IMAP client marks \Seen.
drainSync:
	for {
		select {
		case <-mailSyncCh:
		default:
			break drainSync
		}
	}

	// 2. Connect a second independent IMAP client to fakemail and mark the UID \Seen!
	extClient, err := imapclient.DialInsecure(fake.PlainAddr(), nil)
	if err != nil {
		t.Fatalf("second IMAP client DialInsecure: %v", err)
	}
	defer func() { _ = extClient.Close() }()
	if err := extClient.Login("alice@example.test", "imap-secret").Wait(); err != nil {
		t.Fatalf("second IMAP client Login: %v", err)
	}
	if _, err := extClient.Select("INBOX", nil).Wait(); err != nil {
		t.Fatalf("second IMAP client Select(INBOX): %v", err)
	}
	var uidSet imap.UIDSet
	uidSet.AddNum(uid)
	if err := extClient.Store(uidSet, &imap.StoreFlags{
		Op:     imap.StoreFlagsAdd,
		Silent: true,
		Flags:  []imap.Flag{imap.FlagSeen},
	}, nil).Close(); err != nil {
		t.Fatalf("second IMAP client UID STORE +FLAGS (\\Seen): %v", err)
	}
	_ = extClient.Logout().Wait()

	// Wait for Outpost's IDLE sync to ingest \Seen (observable via SSE unread == 0
	// AND syncSvc mail change, guaranteeing pushcoord's debounce timer is armed).
	stream.waitMailCounts(t, func(ev sse.MailCountsUpdatedEvent) bool {
		if ev.AccountID != acct.ID {
			return false
		}
		for _, fc := range ev.Folders {
			if fc.FolderID == inboxID && fc.UnreadCount == 0 {
				return true
			}
		}
		return false
	})
	select {
	case <-mailSyncCh:
	case <-t.Context().Done():
		t.Fatal("timed out waiting for syncSvc mail change after external IMAP \\Seen")
	}

	// Advance clock by pushcoord's debounce delay -> debounced re-check resolves the
	// reference and queues Android NORMAL op="dismiss" + iOS ID-free op="sweep"!
	advanceBoth(pushcoord.DefaultDismissalDebounce)

	gotAndDismiss, gotIOSSweep := false, false
	for !gotAndDismiss || !gotIOSSweep {
		m := relay.upstream.waitMatch(t, "external IMAP \\Seen dismissal", func(m pushrelay.UpstreamMessage) bool {
			return m.Op == wire.OpDismiss || m.Op == wire.OpSweep
		})
		switch m.Platform {
		case wire.PlatformAndroid:
			if m.Op != wire.OpDismiss || m.CollapseID != mailCollapseID {
				t.Fatalf("unexpected Android dismissal after IMAP \\Seen: %+v (want collapse_id=%s)", m, mailCollapseID)
			}
			gotAndDismiss = true
		case wire.PlatformIOS:
			if m.Op != wire.OpSweep || m.CollapseID != "" || m.Reference != "" {
				t.Fatalf("unexpected iOS sweep after IMAP \\Seen: %+v", m)
			}
			gotIOSSweep = true
		}
	}

	// Confirm push_notification_refs.resolved_at is stamped and /status reports resolved: true.
	var resolvedAt string
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COALESCE(resolved_at, '') FROM push_notification_refs WHERE workspace_id = ? AND reference = ?`,
		f.alice.WorkspaceID, mailRef,
	).Scan(&resolvedAt); err != nil {
		t.Fatalf("query resolved_at: %v", err)
	}
	if resolvedAt == "" {
		t.Fatalf("push_notification_refs.resolved_at was not stamped for %s", mailRef)
	}

	resp, body = doJSONReq(t, ti, http.MethodPost, pushNotificationStatusPath, map[string]any{
		"references": []string{mailRef},
	}, nil, map[string]string{
		"Authorization": "Bearer " + iosAccessToken,
	})
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	statusResp := decodeIsolation[httpapi.PushNotificationStatusResponse](t, body)
	if st, ok := statusResp.Statuses[mailRef]; !ok || !st.Resolved {
		t.Fatalf("/push/notifications/status[%s] = %+v, want resolved=true", mailRef, st)
	}
}

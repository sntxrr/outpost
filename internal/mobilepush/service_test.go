package mobilepush_test

import (
	"context"
	"crypto/x509"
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

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

type relayFixture struct {
	server   *httptest.Server
	store    *pushrelay.Store
	caFile   string
	requests *atomic.Int64
}

func newLoopbackTLSRelay(t *testing.T, clk clock.Clock) *relayFixture {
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

	// Write the httptest server's leaf/CA certificate to a PEM file to verify
	// mobile_push.relay_ca_file end-to-end against loopback TLS.
	cert := tlsSrv.Certificate()
	caPath := filepath.Join(t.TempDir(), "relay-ca.pem")
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})
	if err := os.WriteFile(caPath, pemBytes, 0o600); err != nil {
		t.Fatalf("write relay CA file: %v", err)
	}
	return &relayFixture{
		server:   tlsSrv,
		store:    relayStore,
		caFile:   caPath,
		requests: &reqCount,
	}
}

type serviceHarness struct {
	svc    *mobilepush.Service
	store  *db.Store
	crypto *crypto.Service
	clock  *clock.FakeClock
	cfg    atomic.Pointer[config.Config]
	relay  *relayFixture
}

func newServiceHarness(t *testing.T, env map[string]string, tomlBytes []byte) *serviceHarness {
	t.Helper()
	clk := clock.NewFake(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))
	relay := newLoopbackTLSRelay(t, clk)

	mergedEnv := map[string]string{
		"OUTPOST_MOBILE_PUSH_RELAY_URL":     relay.server.URL,
		"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": relay.caFile,
	}
	for k, v := range env {
		mergedEnv[k] = v
	}

	cfg, err := config.Resolve(config.Input{
		Env:       mergedEnv,
		TOMLBytes: tomlBytes,
	})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}

	store := dbtest.Open(t, db.OpenOptions{})
	ring, err := crypto.GenerateMasterKey("k1")
	if err != nil {
		t.Fatalf("GenerateMasterKey: %v", err)
	}
	if err != nil {
		t.Fatalf("ParseKeyRing: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(t.Context()); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}

	h := &serviceHarness{
		store:  store,
		crypto: cryptoSvc,
		clock:  clk,
		relay:  relay,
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

func adminPrincipal() *authctx.Principal {
	return &authctx.Principal{
		UserID:      "usr_admin_test",
		WorkspaceID: "ws_admin_test",
		IsAdmin:     true,
		AuthKind:    authctx.AuthKindSession,
	}
}

func TestMobilePushEnrollHeartbeatNoticesAndDisablePause(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newServiceHarness(t, nil, nil)

	// Starts disabled, unenrolled, and zero relay traffic.
	st, err := h.svc.Status(ctx)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if st.Status != mobilepush.StatusDisabled || st.RelayInstanceID != nil || !st.UsingCustomRelay || st.ManagedByConfig {
		t.Fatalf("initial status = %+v", st)
	}
	if h.svc.IsActive(ctx) {
		t.Fatal("IsActive() = true before enrollment, want false")
	}
	if err := h.svc.CheckCanEnableTx(ctx, h.store.Queries()); !errors.Is(err, mobilepush.ErrEnrollmentRequired) {
		t.Fatalf("CheckCanEnableTx before enroll = %v, want ErrEnrollmentRequired", err)
	}
	if err := h.svc.RunHeartbeat(ctx); err != nil {
		t.Fatalf("RunHeartbeat while disabled: %v", err)
	}
	if got := h.relay.requests.Load(); got != 0 {
		t.Fatalf("relay requests while disabled = %d, want 0", got)
	}

	// Admin one-click enrollment encrypts Ed25519 key with EncryptForInstance and stores state.
	email := "ops@example.com"
	enrolled, err := h.svc.Enroll(ctx, adminPrincipal(), &email, "127.0.0.1")
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if enrolled.Status != mobilepush.StatusEnabled || enrolled.RelayInstanceID == nil || *enrolled.RelayInstanceID == "" {
		t.Fatalf("enrolled status = %+v", enrolled)
	}
	if enrolled.ContactEmail != email || enrolled.EnrolledAt == nil {
		t.Fatalf("enrolled metadata = %+v", enrolled)
	}
	if !h.svc.IsActive(ctx) {
		t.Fatal("IsActive() = false after enrollment, want true")
	}
	if err := h.svc.CheckCanEnableTx(ctx, h.store.Queries()); err != nil {
		t.Fatalf("CheckCanEnableTx after enroll = %v, want nil", err)
	}

	// Re-calling Enroll with a different contact_email after enrollment is rejected (L2).
	otherEmail := "different@example.com"
	if _, err := h.svc.Enroll(ctx, adminPrincipal(), &otherEmail, "127.0.0.1"); !errors.Is(err, mobilepush.ErrValidation) {
		t.Fatalf("Enroll with changed contact_email after enrollment err = %v, want ErrValidation", err)
	}

	// Verify signing key is encrypted in instance_settings (not plaintext).
	keyRow, err := h.store.Queries().GetSetting(ctx, mobilepush.SigningKeySettingKey)
	if err != nil {
		t.Fatalf("GetSetting(signing_key): %v", err)
	}
	if strings.Contains(keyRow.Value, `"seed"`) {
		t.Fatalf("signing_key appears unencrypted in instance_settings: %q", keyRow.Value)
	}

	// Publish 6 operator notices on relay (relay caps to 5) and run weekly heartbeat.
	for i := 1; i <= 6; i++ {
		if err := h.relay.store.PublishNotice(ctx, "notice-"+string(rune('0'+i)), "Maintenance notice text"); err != nil {
			t.Fatalf("PublishNotice(%d): %v", i, err)
		}
	}
	h.clock.Advance(mobilepush.WeeklyHeartbeatInterval)
	if err := h.svc.RunHeartbeat(ctx); err != nil {
		t.Fatalf("RunHeartbeat: %v", err)
	}

	afterHB, err := h.svc.Status(ctx)
	if err != nil {
		t.Fatalf("Status after heartbeat: %v", err)
	}
	if afterHB.LastHeartbeatAt == nil {
		t.Fatal("LastHeartbeatAt = nil after successful heartbeat")
	}
	if len(afterHB.Notices) != wire.MaxNotices {
		t.Fatalf("len(Notices) = %d, want %d", len(afterHB.Notices), wire.MaxNotices)
	}

	// Pausing (disabling) mobile push prevents heartbeat from contacting the relay.
	disabledCfg, err := h.cfg.Load().WithOperationalSettings(map[string]string{
		config.MobilePushEnabledKey: "false",
	})
	if err != nil {
		t.Fatalf("WithOperationalSettings(false): %v", err)
	}
	h.cfg.Store(disabledCfg)
	beforePaused := h.relay.requests.Load()
	h.clock.Advance(mobilepush.WeeklyHeartbeatInterval)
	if err := h.svc.RunHeartbeat(ctx); err != nil {
		t.Fatalf("RunHeartbeat while paused: %v", err)
	}
	if got := h.relay.requests.Load(); got != beforePaused {
		t.Fatalf("relay received %d requests while disabled/paused, want 0", got-beforePaused)
	}
	if h.svc.IsActive(ctx) {
		t.Fatal("IsActive() = true while disabled, want false")
	}
}

func TestMobilePushHeartbeat404AutoReenrollsAndInvokesHook(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newServiceHarness(t, nil, nil)

	var hookCalled atomic.Int64
	var hookNewID atomic.Value
	h.svc.SetOnReenrolled(func(_ context.Context, newID string) error {
		hookCalled.Add(1)
		hookNewID.Store(newID)
		return nil
	})

	enrolled, err := h.svc.Enroll(ctx, adminPrincipal(), nil, "127.0.0.1")
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	oldID := *enrolled.RelayInstanceID

	// Advance 31 days and prune inactive Instances on the relay so heartbeat hits 404.
	h.clock.Advance(31 * 24 * time.Hour)
	pruned, err := h.relay.store.Prune(ctx, 90*24*time.Hour, 30*24*time.Hour)
	if err != nil {
		t.Fatalf("PruneExpired: %v", err)
	}
	if pruned.InstancesPruned != 1 {
		t.Fatalf("InstancesPruned = %d, want 1", pruned.InstancesPruned)
	}

	if err := h.svc.RunHeartbeat(ctx); err != nil {
		t.Fatalf("RunHeartbeat after 404 prune: %v", err)
	}

	after, err := h.svc.Status(ctx)
	if err != nil {
		t.Fatalf("Status after auto-re-enroll: %v", err)
	}
	if after.Status != mobilepush.StatusEnabled || after.RelayInstanceID == nil {
		t.Fatalf("status after auto-re-enroll = %+v", after)
	}
	if *after.RelayInstanceID == oldID {
		t.Fatalf("expected new relay_instance_id after 404 auto-re-enroll, still got %q", oldID)
	}
	if hookCalled.Load() != 1 {
		t.Fatalf("OnReenrolled hook calls = %d, want 1", hookCalled.Load())
	}
	if gotID, _ := hookNewID.Load().(string); gotID != *after.RelayInstanceID {
		t.Fatalf("OnReenrolled hook ID = %q, want %q", gotID, *after.RelayInstanceID)
	}
	if after.LastHeartbeatAt == nil {
		t.Fatal("expected follow-up heartbeat to populate LastHeartbeatAt after auto-re-enroll")
	}
}

func TestMobilePushHeartbeat403RevokesHardStopsAndNeverReenrolls(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newServiceHarness(t, nil, nil)

	var hookCalled atomic.Int64
	h.svc.SetOnReenrolled(func(context.Context, string) error {
		hookCalled.Add(1)
		return nil
	})

	enrolled, err := h.svc.Enroll(ctx, adminPrincipal(), nil, "127.0.0.1")
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if err := h.relay.store.RevokeInstance(ctx, *enrolled.RelayInstanceID, "abuse detected"); err != nil {
		t.Fatalf("RevokeInstance: %v", err)
	}

	// First heartbeat observes 403 instance_revoked and transitions permanently to revoked.
	h.clock.Advance(mobilepush.WeeklyHeartbeatInterval)
	if err := h.svc.RunHeartbeat(ctx); err != nil {
		t.Fatalf("RunHeartbeat on 403 revoked: %v", err)
	}

	st, err := h.svc.Status(ctx)
	if err != nil {
		t.Fatalf("Status after revoke: %v", err)
	}
	if st.Status != mobilepush.StatusRevoked || st.RevokedAt == nil || st.RevokedReason == nil {
		t.Fatalf("revoked status = %+v", st)
	}
	if h.svc.IsActive(ctx) {
		t.Fatal("IsActive() = true after revocation, want false")
	}
	if hookCalled.Load() != 0 {
		t.Fatalf("OnReenrolled must never fire on revocation, got %d", hookCalled.Load())
	}
	if err := h.svc.CheckCanEnableTx(ctx, h.store.Queries()); !errors.Is(err, mobilepush.ErrInstanceRevoked) {
		t.Fatalf("CheckCanEnableTx after revoke = %v, want ErrInstanceRevoked", err)
	}

	// Subsequent heartbeats make ZERO network calls (hard stop).
	before := h.relay.requests.Load()
	h.clock.Advance(mobilepush.WeeklyHeartbeatInterval)
	if err := h.svc.RunHeartbeat(ctx); err != nil {
		t.Fatalf("RunHeartbeat while already revoked: %v", err)
	}
	if got := h.relay.requests.Load(); got != before {
		t.Fatalf("relay received %d requests after revocation, want 0", got-before)
	}

	// Admin re-enroll attempt is rejected locally with ErrInstanceRevoked without contacting relay.
	if _, err := h.svc.Enroll(ctx, adminPrincipal(), nil, "127.0.0.1"); !errors.Is(err, mobilepush.ErrInstanceRevoked) {
		t.Fatalf("Enroll after revocation = %v, want ErrInstanceRevoked", err)
	}
	if got := h.relay.requests.Load(); got != before {
		t.Fatalf("Enroll contacted relay after revocation (%d new requests)", got-before)
	}
}

func TestMobilePushConfigManagedAutoEnrollAndPeriodicJob(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newServiceHarness(t, map[string]string{
		"OUTPOST_MOBILE_PUSH_ENABLED":       "true",
		"OUTPOST_MOBILE_PUSH_CONTACT_EMAIL": "cfg-ops@example.com",
	}, nil)

	if err := h.svc.EnsureConfigManagedEnrollment(ctx); err != nil {
		t.Fatalf("EnsureConfigManagedEnrollment: %v", err)
	}

	st, err := h.svc.Status(ctx)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if st.Status != mobilepush.StatusEnabled || !st.ManagedByConfig || !st.Locked {
		t.Fatalf("config-managed status = %+v", st)
	}
	if st.RelayInstanceID == nil || st.ContactEmail != "cfg-ops@example.com" {
		t.Fatalf("config-managed details = %+v", st)
	}

	// Verify RegisterJobs schedules the weekly heartbeat on PoolMaintenance.
	mgr, err := jobs.NewManager(jobs.Options{
		Store: h.store,
		Clock: h.clock,
	})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	heartbeatDone := make(chan jobs.Job, 1)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		if j.Kind == mobilepush.JobKindHeartbeat && j.Status == jobs.StatusSucceeded {
			select {
			case heartbeatDone <- j:
			default:
			}
		}
	})
	if err := h.svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("jobs.Start: %v", err)
	}
	t.Cleanup(func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(shutdownCtx)
	})

	if err := h.relay.store.PublishNotice(ctx, "weekly-1", "Scheduled weekly notice"); err != nil {
		t.Fatalf("PublishNotice: %v", err)
	}
	// Advance FakeClock by 7 days to trigger the PoolMaintenance periodic heartbeat.
	h.clock.Advance(mobilepush.WeeklyHeartbeatInterval + time.Minute)
	select {
	case <-heartbeatDone:
	case <-ctx.Done():
		t.Fatalf("weekly heartbeat periodic job did not complete before test context ended: %v", ctx.Err())
	}
	cur, err := h.svc.Status(ctx)
	if err != nil {
		t.Fatalf("Status after weekly job: %v", err)
	}
	if cur.LastHeartbeatAt == nil || len(cur.Notices) != 1 || cur.Notices[0].ID != "weekly-1" {
		t.Fatalf("status after weekly heartbeat job = %+v, want LastHeartbeatAt and weekly-1 notice", cur)
	}
}

func TestMobilePushRelayCAFileRejectsUntrustedCert(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	// Empty relay_ca_file against self-signed loopback TLS must fail TLS verification.
	h := newServiceHarness(t, map[string]string{
		"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": "",
	}, nil)
	_, err := h.svc.Enroll(ctx, adminPrincipal(), nil, "127.0.0.1")
	if !errors.Is(err, mobilepush.ErrRelayUnavailable) {
		t.Fatalf("Enroll without custom CA err = %v, want ErrRelayUnavailable", err)
	}
	var unknownAuth x509.UnknownAuthorityError
	if !errors.As(err, &unknownAuth) {
		t.Fatalf("expected x509.UnknownAuthorityError in error chain, got %v", err)
	}

	// Non-PEM CA file returns clear error.
	badCA := filepath.Join(t.TempDir(), "not-pem.txt")
	if err := os.WriteFile(badCA, []byte("not a certificate"), 0o600); err != nil {
		t.Fatal(err)
	}
	hBad := newServiceHarness(t, map[string]string{
		"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": badCA,
	}, nil)
	if _, err := hBad.svc.Enroll(ctx, adminPrincipal(), nil, "127.0.0.1"); !errors.Is(err, mobilepush.ErrRelayUnavailable) {
		t.Fatalf("Enroll with invalid PEM CA err = %v, want ErrRelayUnavailable", err)
	}
}

func TestMobilePushHandleInstanceNotFoundDeduplicatesStaleID(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newServiceHarness(t, nil, nil)

	var hookCalls atomic.Int64
	h.svc.SetOnReenrolled(func(context.Context, string) error {
		hookCalls.Add(1)
		return nil
	})

	enrolled, err := h.svc.Enroll(ctx, adminPrincipal(), nil, "127.0.0.1")
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	staleID := *enrolled.RelayInstanceID

	// Prune the Instance on the relay so re-enrollment is needed.
	h.clock.Advance(31 * 24 * time.Hour)
	if _, err := h.relay.store.Prune(ctx, 90*24*time.Hour, 30*24*time.Hour); err != nil {
		t.Fatalf("Prune: %v", err)
	}

	// Three concurrent callers holding the same stale relay_instance_id must
	// produce exactly one re-enrollment and one OnReenrolled callback (H1).
	const workers = 3
	results := make([]string, workers)
	errs := make([]error, workers)
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := range workers {
		go func(idx int) {
			defer wg.Done()
			results[idx], errs[idx] = h.svc.HandleInstanceNotFound(ctx, staleID)
		}(i)
	}
	wg.Wait()

	for i := range workers {
		if errs[i] != nil {
			t.Fatalf("worker %d HandleInstanceNotFound error: %v", i, errs[i])
		}
		if results[i] == "" || results[i] == staleID {
			t.Fatalf("worker %d got relay ID %q, want fresh non-stale ID", i, results[i])
		}
		if results[i] != results[0] {
			t.Fatalf("worker %d got %q, worker 0 got %q; want identical deduplicated ID", i, results[i], results[0])
		}
	}
	if got := hookCalls.Load(); got != 1 {
		t.Fatalf("OnReenrolled calls = %d, want 1", got)
	}
}

func TestMobilePushConfigManagedEnrollmentRetriesAfterTransientFailure(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	clk := clock.NewFake(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))
	relayStore, err := pushrelay.OpenStore(ctx, pushrelay.StoreOptions{
		DBPath: filepath.Join(t.TempDir(), "relay.db"),
		Clock:  clk,
	})
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = relayStore.Close() })
	relaySrv := pushrelay.NewServer(pushrelay.ServerConfig{Store: relayStore, Clock: clk})

	// First attempt returns 503; second attempt succeeds against the real relay.
	var attempts atomic.Int64
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if attempts.Add(1) == 1 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"upstream_error","message":"temporary outage"}`))
			return
		}
		relaySrv.ServeHTTP(w, r)
	}))
	t.Cleanup(tlsSrv.Close)

	caPath := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(caPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tlsSrv.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_MOBILE_PUSH_ENABLED":       "true",
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     tlsSrv.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": caPath,
		},
	})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	store := dbtest.Open(t, db.OpenOptions{})
	ring, err := crypto.GenerateMasterKey("k1")
	if err != nil {
		t.Fatalf("GenerateMasterKey: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatal(err)
	}

	svc, err := mobilepush.NewService(mobilepush.Options{
		Store:          store,
		Crypto:         cryptoSvc,
		Config:         func() *config.Config { return cfg },
		Clock:          clk,
		OutpostVersion: "1.2.3-test",
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(svc.Close)

	mgr, err := jobs.NewManager(jobs.Options{
		Store:       store,
		Clock:       clk,
		BaseBackoff: time.Minute,
	})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	retryQueued := make(chan struct{}, 4)
	enrollSucceeded := make(chan struct{}, 1)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		if j.Kind != mobilepush.JobKindConfigEnroll {
			return
		}
		if j.Status == jobs.StatusQueued && j.Attempts >= 1 {
			select {
			case retryQueued <- struct{}{}:
			default:
			}
		}
		if j.Status == jobs.StatusSucceeded {
			select {
			case enrollSucceeded <- struct{}{}:
			default:
			}
		}
	})
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(shutdownCtx)
	})

	if err := svc.ScheduleConfigManagedEnrollment(ctx); err != nil {
		t.Fatalf("ScheduleConfigManagedEnrollment: %v", err)
	}

	// Wait for attempt 1 (503) to fail and reschedule with backoff.
	select {
	case <-retryQueued:
	case <-ctx.Done():
		t.Fatalf("first enroll attempt did not reschedule: %v", ctx.Err())
	}

	// Advance FakeClock past retry backoff (minutes, not 7 days) so attempt 2 succeeds.
	clk.Advance(5 * time.Minute)
	select {
	case <-enrollSucceeded:
	case <-ctx.Done():
		t.Fatalf("retried config-managed enrollment did not succeed: %v", ctx.Err())
	}

	if !svc.IsActive(ctx) {
		t.Fatal("IsActive() = false after retried config-managed enrollment, want true")
	}
	if got := attempts.Load(); got != 2 {
		t.Fatalf("relay enrollment attempts = %d, want 2", got)
	}
}

func TestMobilePushNoticeTimestampSanitizationAndRevokedReenrollError(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	clk := clock.NewFake(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))

	// Stub relay returning one malformed published_at and one valid RFC 3339 timestamp,
	// then returning 403 instance_revoked on re-enrollment after 404.
	var phase atomic.Int64
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/instances/enroll":
			if phase.Load() == 0 {
				w.WriteHeader(http.StatusCreated)
				_, _ = w.Write([]byte(`{"relay_instance_id":"rli_123456789012345678901234"}`))
				return
			}
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"instance_revoked","message":"key revoked"}`))
		case "/v1/instances/heartbeat":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true,"notices":[{"id":"n1","text":"Good date","published_at":"2026-12-01T10:00:00Z"},{"id":"n2","text":"Bad date","published_at":"not-a-timestamp"}]}`))
		}
	}))
	t.Cleanup(tlsSrv.Close)

	caPath := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(caPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tlsSrv.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     tlsSrv.URL,
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": caPath,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	var liveCfg atomic.Pointer[config.Config]
	liveCfg.Store(cfg)

	store := dbtest.Open(t, db.OpenOptions{})
	ring, err := crypto.GenerateMasterKey("k1")
	if err != nil {
		t.Fatal(err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatal(err)
	}

	svc, err := mobilepush.NewService(mobilepush.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Config:            func() *config.Config { return liveCfg.Load() },
		ApplyConfig:       func(next *config.Config) { liveCfg.Store(next) },
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil },
		Clock:             clk,
		OutpostVersion:    "1.2.3-test",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.Close)

	st, err := svc.Enroll(ctx, adminPrincipal(), nil, "127.0.0.1")
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if err := svc.RunHeartbeat(ctx); err != nil {
		t.Fatalf("RunHeartbeat: %v", err)
	}
	afterHB, err := svc.Status(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterHB.Notices) != 2 {
		t.Fatalf("notices = %+v, want 2", afterHB.Notices)
	}
	if afterHB.Notices[0].PublishedAt != "2026-12-01T10:00:00Z" {
		t.Fatalf("valid published_at = %q, want 2026-12-01T10:00:00Z", afterHB.Notices[0].PublishedAt)
	}
	if afterHB.Notices[1].PublishedAt != "" {
		t.Fatalf("invalid published_at = %q, want empty string", afterHB.Notices[1].PublishedAt)
	}

	// HandleInstanceNotFound receiving 403 instance_revoked returns ErrInstanceRevoked (L1).
	phase.Store(1)
	if _, err := svc.HandleInstanceNotFound(ctx, *st.RelayInstanceID); !errors.Is(err, mobilepush.ErrInstanceRevoked) {
		t.Fatalf("HandleInstanceNotFound on 403 err = %v, want ErrInstanceRevoked", err)
	}
}

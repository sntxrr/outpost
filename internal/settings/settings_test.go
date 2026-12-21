package settings_test

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mailer"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type fakeMailer struct {
	configured atomic.Bool
	mu         sync.Mutex
	sent       []mailer.Message
	sentCh     chan mailer.Message
}

func newFakeMailer(configured bool) *fakeMailer {
	m := &fakeMailer{sentCh: make(chan mailer.Message, 32)}
	m.configured.Store(configured)
	return m
}

func (m *fakeMailer) Configured() bool {
	return m.configured.Load()
}

func (m *fakeMailer) Send(_ context.Context, msg mailer.Message) (mailer.SendResult, error) {
	if !m.configured.Load() {
		return mailer.SendResult{}, mailer.ErrNotConfigured
	}
	m.mu.Lock()
	m.sent = append(m.sent, msg)
	m.mu.Unlock()
	m.sentCh <- msg
	return mailer.SendResult{ServerResponse: "250 OK", MessageID: "msg-test"}, nil
}

func (m *fakeMailer) waitMessages(t *testing.T, count int, jobErrCh <-chan error) []mailer.Message {
	t.Helper()
	out := make([]mailer.Message, 0, count)
	for len(out) < count {
		select {
		case msg := <-m.sentCh:
			out = append(out, msg)
		case err := <-jobErrCh:
			t.Fatalf("storage warning job failed while waiting for %d messages (got %d): %v", count, len(out), err)
		case <-t.Context().Done():
			t.Fatalf("context canceled waiting for %d messages (got %d)", count, len(out))
		}
	}
	return out
}

type stubDriveStorage struct {
	mu               sync.Mutex
	validatedRoots   []string
	validatedS3      []config.S3Settings
	updateCalls      int
	workspaceStorage drive.WorkspaceStorage
}

func (d *stubDriveStorage) ValidateRoot(_ context.Context, _ *sqlcgen.Queries, path string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.validatedRoots = append(d.validatedRoots, path)
	return nil
}

func (d *stubDriveStorage) ValidateS3Default(_ context.Context, _ *sqlcgen.Queries, proposed config.S3Settings, _ bool) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.validatedS3 = append(d.validatedS3, proposed)
	return nil
}

func (d *stubDriveStorage) WorkspaceStorage(_ context.Context, _ string) (drive.WorkspaceStorage, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.workspaceStorage, nil
}

func (d *stubDriveStorage) UpdateWorkspaceStorageV2(
	ctx context.Context,
	_ string,
	update drive.WorkspaceStorageUpdate,
	_ string,
	_ *config.S3Settings,
	authorize func(context.Context, *sqlcgen.Queries) error,
) (drive.WorkspaceStorage, error) {
	d.mu.Lock()
	d.updateCalls++
	d.mu.Unlock()
	if authorize != nil {
		if err := authorize(ctx, nil); err != nil {
			return drive.WorkspaceStorage{}, err
		}
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.workspaceStorage.LocalRoot = update.LocalRoot
	return d.workspaceStorage, nil
}

type countingLocker struct {
	inner    auth.OperationalSettingsLocker
	calls    atomic.Int64
	inFlight *atomic.Int32
	overlap  *atomic.Bool
}

func (l *countingLocker) WithOperationalSettingsLock(fn func() error) error {
	l.calls.Add(1)
	return l.inner.WithOperationalSettingsLock(func() error {
		if l.inFlight.Add(1) > 1 {
			l.overlap.Store(true)
		}
		defer l.inFlight.Add(-1)
		return fn()
	})
}

type settingsHarness struct {
	t              *testing.T
	store          *db.Store
	crypto         *crypto.Service
	clock          *clock.FakeClock
	sync           *wsync.Service
	jobs           *jobs.Manager
	jobErrCh       chan error
	mailer         *fakeMailer
	drive          *stubDriveStorage
	cfg            atomic.Pointer[config.Config]
	auth           *auth.Service
	settings       *settings.Service
	locker         *countingLocker
	lockInFlight   atomic.Int32
	lockOverlap    atomic.Bool
	trackAuthInMut atomic.Bool
	admin          auth.User
	adminPrin      *authctx.Principal
	alice          auth.User
	alicePrin      *authctx.Principal
}

func newSettingsHarness(t *testing.T, env map[string]string, withJobs bool) *settingsHarness {
	t.Helper()
	ctx := t.Context()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC))

	fullEnv := map[string]string{
		"OUTPOST_DATA_DIR":   dataDir,
		"OUTPOST_PUBLIC_URL": "https://outpost.example.test",
		"OUTPOST_MASTER_KEY": base64.StdEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef")),
	}
	for k, v := range env {
		fullEnv[k] = v
	}

	cfg, err := config.Resolve(config.Input{Env: fullEnv})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}

	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir, Clock: fc})

	ring, err := crypto.LoadKeyRingWithAutoGenerate(cfg.MasterKey, cfg.MasterKeyFile, cfg.DataDir, true)
	if err != nil {
		t.Fatalf("LoadKeyRingWithAutoGenerate: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, fc)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}

	syncSvc := wsync.NewService(store, fc)
	fm := newFakeMailer(true)
	driveStub := &stubDriveStorage{workspaceStorage: drive.WorkspaceStorage{Backend: drive.StorageBackendLocal}}

	h := &settingsHarness{
		t:        t,
		store:    store,
		crypto:   cryptoSvc,
		clock:    fc,
		sync:     syncSvc,
		jobErrCh: make(chan error, 8),
		mailer:   fm,
		drive:    driveStub,
	}
	h.cfg.Store(cfg)

	settingsSvc, err := settings.NewService(settings.Options{
		Store:       store,
		Crypto:      cryptoSvc,
		Drive:       driveStub,
		Clock:       fc,
		Config:      func() *config.Config { return h.cfg.Load() },
		ApplyConfig: func(next *config.Config) { h.cfg.Store(next) },
		AuthorizeMutation: func(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, admin, stepUp bool) error {
			if h.trackAuthInMut.Load() && admin && stepUp {
				if h.lockInFlight.Add(1) > 1 {
					h.lockOverlap.Store(true)
				}
				defer h.lockInFlight.Add(-1)
			}
			if q == nil {
				q = store.Queries()
			}
			return h.auth.AuthorizeMutation(ctx, q, p, admin, stepUp)
		},
		OnWorkspaceChange: syncSvc.NotifyChange,
		Mailer:            fm,
	})
	if err != nil {
		t.Fatalf("settings.NewService: %v", err)
	}
	h.settings = settingsSvc
	h.locker = &countingLocker{
		inner:    settingsSvc,
		inFlight: &h.lockInFlight,
		overlap:  &h.lockOverlap,
	}

	authSvc, err := auth.NewService(auth.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Clock:             fc,
		Config:            func() *config.Config { return h.cfg.Load() },
		ApplyConfig:       func(next *config.Config) { h.cfg.Store(next) },
		SettingsLock:      h.locker,
		Argon2Params:      auth.Argon2Params{Memory: 64, Iterations: 1, Parallelism: 1, SaltLength: 16, KeyLength: 32},
		OnWorkspaceChange: syncSvc.NotifyChange,
	})
	if err != nil {
		t.Fatalf("auth.NewService: %v", err)
	}
	h.auth = authSvc

	setupRes, err := authSvc.SetupFirstAdmin(ctx, auth.SetupInput{
		Email:         "admin@example.test",
		Username:      "admin",
		DisplayName:   "Admin",
		Password:      "admin-password-1234",
		Source:        "web",
		CreateSession: true,
	})
	if err != nil {
		t.Fatalf("SetupFirstAdmin: %v", err)
	}
	h.admin = setupRes.User
	h.adminPrin = principalFromSession(t, ctx, authSvc, setupRes.SessionToken)

	alice, err := authSvc.CreateUser(ctx, h.adminPrin, auth.NewAccount{
		Email:       "alice@example.test",
		Username:    "alice",
		DisplayName: "Alice",
		Password:    "alice-password-1234",
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("CreateUser(alice): %v", err)
	}
	h.alice = alice
	aliceLogin, err := authSvc.Login(ctx, auth.LoginInput{
		Identifier: "alice@example.test",
		Password:   "alice-password-1234",
	})
	if err != nil {
		t.Fatalf("Login(alice): %v", err)
	}
	h.alicePrin = principalFromSession(t, ctx, authSvc, aliceLogin.SessionToken)

	if withJobs {
		mgr, err := jobs.NewManager(jobs.Options{
			Store:         store,
			Clock:         fc,
			LeaseDuration: 30 * time.Second,
			BaseBackoff:   10 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("jobs.NewManager: %v", err)
		}
		if err := settingsSvc.RegisterStorageWarningJobs(mgr); err != nil {
			t.Fatalf("RegisterStorageWarningJobs: %v", err)
		}
		mgr.SetOnJobUpdated(func(job jobs.Job) {
			if job.Kind != settings.JobKindStorageWarningEmail {
				return
			}
			if job.Status == jobs.StatusFailed || job.Status == jobs.StatusCancelled {
				lastErr := ""
				if job.LastError != nil {
					lastErr = *job.LastError
				}
				select {
				case h.jobErrCh <- fmt.Errorf("job %s ended with status %s: %s", job.ID, job.Status, lastErr):
				default:
				}
			}
		})
		if err := mgr.Start(context.Background()); err != nil {
			t.Fatalf("jobs.Start: %v", err)
		}
		t.Cleanup(func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = mgr.Shutdown(shutdownCtx)
		})
		h.jobs = mgr
	}

	return h
}

func principalFromSession(t *testing.T, ctx context.Context, authSvc *auth.Service, rawToken string) *authctx.Principal {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "https://outpost.example.test/", nil)
	req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: rawToken})
	p, err := authSvc.AuthenticateSession(ctx, req)
	if err != nil {
		t.Fatalf("AuthenticateSession: %v", err)
	}
	return p
}

func ptr[T any](v T) *T { return &v }

func TestConfigLocksAndOperationalSettingsPersistence(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	h := newSettingsHarness(t, map[string]string{
		"OUTPOST_INSTANCE_NAME":     "Locked Instance",
		"OUTPOST_SMTP_HOST":         "smtp.locked.test",
		"OUTPOST_SMTP_FROM_ADDRESS": "locked@example.test",
		"OUTPOST_STORAGE_BACKEND":   "local",
	}, false)

	// General setting lock enforced.
	general := settings.GeneralSettings(h.cfg.Load())
	nameIdx := slices.IndexFunc(general, func(s settings.GeneralSetting) bool { return s.Key == "instance.name" })
	if nameIdx < 0 || !general[nameIdx].Locked || !general[nameIdx].ManagedByConfig || general[nameIdx].Source != config.SourceEnv {
		t.Fatalf("unexpected locked instance.name metadata: %+v", general)
	}
	if _, err := h.settings.UpdateGeneralSettings(ctx, h.adminPrin, settings.GeneralSettingsPatch{
		InstanceName: ptr("Should Fail"),
	}, "127.0.0.1"); !errors.Is(err, config.ErrSettingLocked) {
		t.Fatalf("UpdateGeneralSettings(locked) err = %v, want ErrSettingLocked", err)
	}

	// Unlocked Share Link policy updates persist and apply immediately.
	rows, err := h.settings.UpdateGeneralSettings(ctx, h.adminPrin, settings.GeneralSettingsPatch{
		SharesEnabled:          ptr(false),
		SharesMaxLifetimeHours: ptr(48),
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("UpdateGeneralSettings(shares): %v", err)
	}
	if h.cfg.Load().SharesEnabled || h.cfg.Load().SharesMaxLifetimeHours != 48 {
		t.Fatalf("live config shares = (%v, %d), want (false, 48)", h.cfg.Load().SharesEnabled, h.cfg.Load().SharesMaxLifetimeHours)
	}
	if idx := slices.IndexFunc(rows, func(s settings.GeneralSetting) bool { return s.Key == config.SharesMaxLifetimeHoursKey }); idx < 0 || rows[idx].Value != 48 {
		t.Fatalf("returned general settings missing updated shares_max_lifetime_hours: %+v", rows)
	}

	// SMTP lock enforced on host, while unlocked SMTP password encrypts with exact AEAD purpose.
	smtpView := settings.SMTPSettings(h.cfg.Load())
	if !slices.Contains(smtpView.ManagedFields, "host") {
		t.Fatalf("SMTP managed fields = %v, want host", smtpView.ManagedFields)
	}
	if _, err := h.settings.UpdateSMTPSettings(ctx, h.adminPrin, settings.SMTPSettingsPatch{
		Host: ptr("smtp.other.test"),
	}, "127.0.0.1"); !errors.Is(err, config.ErrSettingLocked) {
		t.Fatalf("UpdateSMTPSettings(locked host) err = %v, want ErrSettingLocked", err)
	}
	smtpView, err = h.settings.UpdateSMTPSettings(ctx, h.adminPrin, settings.SMTPSettingsPatch{
		Username: ptr("relay-user"),
		Password: ptr("relay-secret"),
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("UpdateSMTPSettings(unlocked creds): %v", err)
	}
	if !smtpView.PasswordSet || smtpView.Username != "relay-user" {
		t.Fatalf("unexpected smtp view: %+v", smtpView)
	}
	dbSettings, err := h.store.LoadOperationalSettings(ctx)
	if err != nil {
		t.Fatalf("LoadOperationalSettings: %v", err)
	}
	plainSMTP, err := h.crypto.DecryptForInstance(ctx, config.SMTPPasswordRecordID, config.SMTPPasswordKey, dbSettings[config.SMTPPasswordKey])
	if err != nil || string(plainSMTP) != "relay-secret" {
		t.Fatalf("SMTP password AEAD decrypt = (%q, %v), want %q", string(plainSMTP), err, "relay-secret")
	}

	// Storage lock enforced on backend; unlocked S3 credentials encrypt with exact AEAD purpose.
	storageView := settings.StorageSettings(h.cfg.Load())
	if !slices.Contains(storageView.ManagedFields, "backend") {
		t.Fatalf("Storage managed fields = %v, want backend", storageView.ManagedFields)
	}
	if _, err := h.settings.UpdateStorageSettings(ctx, h.adminPrin, settings.StorageSettingsPatch{
		Backend: ptr("s3"),
	}, "127.0.0.1"); !errors.Is(err, config.ErrSettingLocked) {
		t.Fatalf("UpdateStorageSettings(locked backend) err = %v, want ErrSettingLocked", err)
	}
	storageView, err = h.settings.UpdateStorageSettings(ctx, h.adminPrin, settings.StorageSettingsPatch{
		AccessKeyID:     ptr("AKIA-TEST-KEY"),
		SecretAccessKey: ptr("SECRET-TEST-KEY"),
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("UpdateStorageSettings(unlocked S3 creds): %v", err)
	}
	if !storageView.AccessKeyIDSet || !storageView.SecretAccessKeySet {
		t.Fatalf("unexpected storage view: %+v", storageView)
	}
	dbSettings, err = h.store.LoadOperationalSettings(ctx)
	if err != nil {
		t.Fatalf("LoadOperationalSettings(s3): %v", err)
	}
	plainAK, err := h.crypto.DecryptForInstance(ctx, "storage_s3", "storage.s3.access_key_id", dbSettings["storage.s3.access_key_id"])
	if err != nil || string(plainAK) != "AKIA-TEST-KEY" {
		t.Fatalf("S3 access key AEAD decrypt = (%q, %v), want %q", string(plainAK), err, "AKIA-TEST-KEY")
	}
	plainSK, err := h.crypto.DecryptForInstance(ctx, "storage_s3", "storage.s3.secret_access_key", dbSettings["storage.s3.secret_access_key"])
	if err != nil || string(plainSK) != "SECRET-TEST-KEY" {
		t.Fatalf("S3 secret key AEAD decrypt = (%q, %v), want %q", string(plainSK), err, "SECRET-TEST-KEY")
	}
}

func TestTransactionalAdminAndStepUpAuthorization(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	h := newSettingsHarness(t, nil, false)

	// Non-admin rejected on all operational settings mutations.
	if _, err := h.settings.UpdateGeneralSettings(ctx, h.alicePrin, settings.GeneralSettingsPatch{
		InstanceName: ptr("Alice Name"),
	}, "127.0.0.1"); !errors.Is(err, auth.ErrAdminRequired) {
		t.Fatalf("UpdateGeneralSettings(non-admin) err = %v, want ErrAdminRequired", err)
	}
	if _, err := h.settings.UpdateSMTPSettings(ctx, h.alicePrin, settings.SMTPSettingsPatch{
		Host: ptr("smtp.alice.test"), FromAddress: ptr("a@alice.test"),
	}, "127.0.0.1"); !errors.Is(err, auth.ErrAdminRequired) {
		t.Fatalf("UpdateSMTPSettings(non-admin) err = %v, want ErrAdminRequired", err)
	}
	if _, err := h.settings.UpdateStorageSettings(ctx, h.alicePrin, settings.StorageSettingsPatch{
		Prefix: ptr("alice-prefix"),
	}, "127.0.0.1"); !errors.Is(err, auth.ErrAdminRequired) {
		t.Fatalf("UpdateStorageSettings(non-admin) err = %v, want ErrAdminRequired", err)
	}
	if _, err := h.settings.UpdateDefaultStorageThreshold(ctx, h.alicePrin, 1024, "127.0.0.1"); !errors.Is(err, auth.ErrAdminRequired) {
		t.Fatalf("UpdateDefaultStorageThreshold(non-admin) err = %v, want ErrAdminRequired", err)
	}
	if _, err := h.settings.UpdateUserStorageThreshold(ctx, h.alicePrin, h.alice.ID, 1024, "127.0.0.1"); !errors.Is(err, auth.ErrAdminRequired) {
		t.Fatalf("UpdateUserStorageThreshold(non-admin) err = %v, want ErrAdminRequired", err)
	}
	if _, err := h.settings.UpdateWorkspaceStorageV2(ctx, h.alicePrin, h.alice.ID, drive.WorkspaceStorageUpdate{LocalRoot: "/tmp/alice"}, "127.0.0.1"); !errors.Is(err, auth.ErrAdminRequired) {
		t.Fatalf("UpdateWorkspaceStorageV2(non-admin) err = %v, want ErrAdminRequired", err)
	}

	// Expire Admin's Step-up Re-authentication window; all Admin operational saves must fail with ErrStepUpRequired.
	h.clock.Advance(auth.StepUpWindow + time.Minute)
	if _, err := h.settings.UpdateGeneralSettings(ctx, h.adminPrin, settings.GeneralSettingsPatch{
		InstanceName: ptr("Stale StepUp"),
	}, "127.0.0.1"); !errors.Is(err, auth.ErrStepUpRequired) {
		t.Fatalf("UpdateGeneralSettings(stale step-up) err = %v, want ErrStepUpRequired", err)
	}
	if _, err := h.settings.UpdateSMTPSettings(ctx, h.adminPrin, settings.SMTPSettingsPatch{
		Host: ptr("smtp.stale.test"), FromAddress: ptr("stale@example.test"),
	}, "127.0.0.1"); !errors.Is(err, auth.ErrStepUpRequired) {
		t.Fatalf("UpdateSMTPSettings(stale step-up) err = %v, want ErrStepUpRequired", err)
	}
	if _, err := h.settings.UpdateStorageSettings(ctx, h.adminPrin, settings.StorageSettingsPatch{
		Prefix: ptr("stale-prefix"),
	}, "127.0.0.1"); !errors.Is(err, auth.ErrStepUpRequired) {
		t.Fatalf("UpdateStorageSettings(stale step-up) err = %v, want ErrStepUpRequired", err)
	}
	if _, err := h.settings.UpdateDefaultStorageThreshold(ctx, h.adminPrin, 2048, "127.0.0.1"); !errors.Is(err, auth.ErrStepUpRequired) {
		t.Fatalf("UpdateDefaultStorageThreshold(stale step-up) err = %v, want ErrStepUpRequired", err)
	}
	if _, err := h.settings.UpdateUserStorageThreshold(ctx, h.adminPrin, h.alice.ID, 2048, "127.0.0.1"); !errors.Is(err, auth.ErrStepUpRequired) {
		t.Fatalf("UpdateUserStorageThreshold(stale step-up) err = %v, want ErrStepUpRequired", err)
	}
	if _, err := h.settings.UpdateWorkspaceStorageV2(ctx, h.adminPrin, h.alice.ID, drive.WorkspaceStorageUpdate{LocalRoot: "/tmp/stale"}, "127.0.0.1"); !errors.Is(err, auth.ErrStepUpRequired) {
		t.Fatalf("UpdateWorkspaceStorageV2(stale step-up) err = %v, want ErrStepUpRequired", err)
	}
	if h.cfg.Load().InstanceName == "Stale StepUp" {
		t.Fatal("stale step-up mutation leaked into live config")
	}

	// Refresh step-up and verify saves succeed again.
	if _, err := h.auth.StepUp(ctx, auth.StepUpInput{
		UserID:      h.admin.ID,
		WorkspaceID: h.admin.WorkspaceID,
		SessionID:   h.adminPrin.TokenID,
		Password:    "admin-password-1234",
		ClientIP:    "127.0.0.1",
	}); err != nil {
		t.Fatalf("VerifyStepUp: %v", err)
	}
	if _, err := h.settings.UpdateGeneralSettings(ctx, h.adminPrin, settings.GeneralSettingsPatch{
		InstanceName: ptr("Fresh StepUp"),
	}, "127.0.0.1"); err != nil {
		t.Fatalf("UpdateGeneralSettings(fresh step-up): %v", err)
	}
	if got := h.cfg.Load().InstanceName; got != "Fresh StepUp" {
		t.Fatalf("InstanceName = %q, want %q", got, "Fresh StepUp")
	}

	// Preferences enforce ETag preconditions, shortcuts If-Match requirement, and session validity.
	prefs, err := h.settings.Preferences(ctx, h.alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences: %v", err)
	}
	updated, err := h.settings.UpdatePreferences(ctx, h.alicePrin, prefs.ETag, settings.PreferencePatch{
		Theme: ptr("cobalt"),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences: %v", err)
	}
	if updated.Theme != "cobalt" || updated.ETag == prefs.ETag {
		t.Fatalf("unexpected updated preferences: %+v", updated)
	}
	var conflict *settings.PreferenceConflict
	if _, err := h.settings.UpdatePreferences(ctx, h.alicePrin, prefs.ETag, settings.PreferencePatch{
		Theme: ptr("crimson"),
	}, nil); !errors.As(err, &conflict) {
		t.Fatalf("stale ETag err = %v, want *PreferenceConflict", err)
	}
	shortcuts := map[string]string{"search": "k"}
	if _, err := h.settings.UpdatePreferences(ctx, h.alicePrin, "", settings.PreferencePatch{}, &shortcuts); !errors.Is(err, settings.ErrIfMatchRequired) {
		t.Fatalf("shortcuts without If-Match err = %v, want ErrIfMatchRequired", err)
	}
	if err := h.auth.Logout(ctx, h.alice.ID, h.alice.WorkspaceID, h.alicePrin.TokenID, "127.0.0.1"); err != nil {
		t.Fatalf("Logout(alice): %v", err)
	}
	if _, err := h.settings.UpdatePreferences(ctx, h.alicePrin, updated.ETag, settings.PreferencePatch{
		Theme: ptr("nordic"),
	}, nil); !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("UpdatePreferences(revoked session) err = %v, want ErrUnauthenticated", err)
	}
}

func TestConcurrentOperationalSettingsAndOIDCSavesShareSingleLock(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	h := newSettingsHarness(t, nil, false)
	h.trackAuthInMut.Store(true)

	// Guard against split-mutex wiring: ApplyConfig without SettingsLock must fail.
	if _, err := auth.NewService(auth.Options{
		Store:       h.store,
		Crypto:      h.crypto,
		ApplyConfig: func(*config.Config) {},
	}); err == nil {
		t.Fatal("auth.NewService(ApplyConfig without SettingsLock) succeeded, want error")
	}

	const rounds = 12
	var wg sync.WaitGroup
	errCh := make(chan error, rounds*4)

	for r := 1; r <= rounds; r++ {
		round := r
		wg.Add(4)
		go func() {
			defer wg.Done()
			name := fmt.Sprintf("Outpost Round %d", round)
			if _, err := h.settings.UpdateGeneralSettings(ctx, h.adminPrin, settings.GeneralSettingsPatch{
				InstanceName: ptr(name),
			}, "127.0.0.1"); err != nil {
				errCh <- fmt.Errorf("general round %d: %w", round, err)
			}
		}()
		go func() {
			defer wg.Done()
			host := fmt.Sprintf("smtp-%d.example.test", round)
			if _, err := h.settings.UpdateSMTPSettings(ctx, h.adminPrin, settings.SMTPSettingsPatch{
				Host:        ptr(host),
				FromAddress: ptr("outpost@example.test"),
			}, "127.0.0.1"); err != nil {
				errCh <- fmt.Errorf("smtp round %d: %w", round, err)
			}
		}()
		go func() {
			defer wg.Done()
			if _, err := h.settings.UpdateDefaultStorageThreshold(ctx, h.adminPrin, int64(round*1024), "127.0.0.1"); err != nil {
				errCh <- fmt.Errorf("threshold round %d: %w", round, err)
			}
		}()
		go func() {
			defer wg.Done()
			label := fmt.Sprintf("SSO Round %d", round)
			if _, err := h.auth.UpdateOIDCSettings(ctx, h.adminPrin, auth.OIDCSettingsPatch{
				DisplayName: ptr(label),
			}, "127.0.0.1"); err != nil {
				errCh <- fmt.Errorf("oidc round %d: %w", round, err)
			}
		}()
	}
	wg.Wait()
	close(errCh)

	for err := range errCh {
		t.Errorf("concurrent save failed: %v", err)
	}

	if h.locker.calls.Load() != rounds {
		t.Fatalf("OIDC shared locker calls = %d, want %d", h.locker.calls.Load(), rounds)
	}
	if h.lockOverlap.Load() {
		t.Fatal("detected overlapping critical sections between settings and OIDC saves")
	}

	// Verify zero lost updates: every disjoint setting domain persisted in both
	// SQLite and the live resolved Config snapshot.
	live := h.cfg.Load()
	dbMap, err := h.store.LoadOperationalSettings(ctx)
	if err != nil {
		t.Fatalf("LoadOperationalSettings: %v", err)
	}
	if !strings.HasPrefix(live.InstanceName, "Outpost Round ") || dbMap["instance.name"] != live.InstanceName {
		t.Fatalf("general setting lost or diverged: live=%q db=%q", live.InstanceName, dbMap["instance.name"])
	}
	if !strings.HasPrefix(live.SMTP.Host, "smtp-") || dbMap[config.SMTPHostKey] != live.SMTP.Host {
		t.Fatalf("SMTP setting lost or diverged: live=%q db=%q", live.SMTP.Host, dbMap[config.SMTPHostKey])
	}
	if live.StorageThresholdBytes == 0 || dbMap[config.StorageDefaultThresholdKey] == "" {
		t.Fatalf("storage threshold lost: live=%d db=%q", live.StorageThresholdBytes, dbMap[config.StorageDefaultThresholdKey])
	}
	if !strings.HasPrefix(live.OIDC.DisplayName, "SSO Round ") || dbMap["auth.oidc.display_name"] != live.OIDC.DisplayName {
		t.Fatalf("OIDC setting lost or diverged: live=%q db=%q", live.OIDC.DisplayName, dbMap["auth.oidc.display_name"])
	}
}

func TestStorageUsageAndQuotaWarnings85And100(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	h := newSettingsHarness(t, nil, true)

	// Wire ordered subscribers matching Instance.Start: SSE first, storage warnings second.
	var orderMu sync.Mutex
	var deliveryOrder []string
	h.sync.Subscribe(func(ch wsync.Change) {
		orderMu.Lock()
		deliveryOrder = append(deliveryOrder, "sse:"+ch.ResourceType)
		orderMu.Unlock()
	})
	h.sync.Subscribe(func(ch wsync.Change) {
		orderMu.Lock()
		deliveryOrder = append(deliveryOrder, "warnings:"+ch.ResourceType)
		orderMu.Unlock()
		h.settings.OnWorkspaceChange(ch)
	})

	setUsageBytes := func(bytes int64) {
		t.Helper()
		_, err := h.store.Writer().ExecContext(ctx,
			`INSERT INTO indexed_storage_usage (workspace_id, folder, bytes) VALUES (?, 'Files', ?)
			 ON CONFLICT(workspace_id, folder) DO UPDATE SET bytes = excluded.bytes`,
			h.alice.WorkspaceID, bytes,
		)
		if err != nil {
			t.Fatalf("setUsageBytes(%d): %v", bytes, err)
		}
		if _, err := h.sync.AppendChange(ctx, wsync.AppendInput{
			WorkspaceID:  h.alice.WorkspaceID,
			Pillar:       "drive",
			ResourceType: "item",
			ResourceID:   "itm_usage",
			Op:           wsync.OpUpsert,
		}); err != nil {
			t.Fatalf("AppendChange: %v", err)
		}
	}

	warningJobCount := func() int {
		t.Helper()
		var n int
		if err := h.store.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM jobs WHERE kind = ?`,
			settings.JobKindStorageWarningEmail,
		).Scan(&n); err != nil {
			t.Fatalf("count storage warning jobs: %v", err)
		}
		return n
	}

	// Set Alice's threshold to 100 bytes; usage starts at 80 bytes (normal).
	setUsageBytes(80)
	usage, err := h.settings.UpdateUserStorageThreshold(ctx, h.adminPrin, h.alice.ID, 100, "127.0.0.1")
	if err != nil {
		t.Fatalf("UpdateUserStorageThreshold(100): %v", err)
	}
	if usage.Status != config.StorageNormal || usage.TotalBytes != 80 || usage.ThresholdBytes != 100 {
		t.Fatalf("unexpected usage at 80/100: %+v", usage)
	}
	orderMu.Lock()
	gotOrder := slices.Clone(deliveryOrder)
	orderMu.Unlock()
	wantOrder := []string{"sse:item", "warnings:item", "sse:storage_usage", "warnings:storage_usage"}
	if !slices.Equal(gotOrder, wantOrder) {
		t.Fatalf("subscriber delivery order = %v, want %v", gotOrder, wantOrder)
	}
	if got := warningJobCount(); got != 0 {
		t.Fatalf("expected 0 warning jobs queued at 80%%, got %d", got)
	}

	// Cross 85% -> sends 85% warning email to Alice and Admin (2 recipients).
	setUsageBytes(85)
	if got := warningJobCount(); got != 1 {
		t.Fatalf("expected 1 warning job queued at 85%%, got %d", got)
	}
	msgs85 := h.mailer.waitMessages(t, 2, h.jobErrCh)
	for _, msg := range msgs85 {
		if !strings.Contains(msg.Subject, "85%") {
			t.Fatalf("expected 85%% subject, got %q", msg.Subject)
		}
	}
	instUsage, err := h.settings.InstanceStorageUsage(ctx)
	if err != nil {
		t.Fatalf("InstanceStorageUsage(85%%): %v", err)
	}
	if instUsage.WarningWorkspaces != 1 || instUsage.ExceededWorkspaces != 0 {
		t.Fatalf("InstanceStorageUsage(85%%) = %+v, want 1 warning, 0 exceeded", instUsage)
	}

	// Staying in warning band (90%) must not enqueue a duplicate 85% job.
	setUsageBytes(90)
	if got := warningJobCount(); got != 1 {
		t.Fatalf("expected still 1 warning job at 90%%, got %d", got)
	}

	// Cross 100% -> sends 100% warning email to Alice and Admin (2 more messages).
	setUsageBytes(100)
	if got := warningJobCount(); got != 2 {
		t.Fatalf("expected 2 warning jobs at 100%%, got %d", got)
	}
	msgs100 := h.mailer.waitMessages(t, 2, h.jobErrCh)
	for _, msg := range msgs100 {
		if !strings.Contains(msg.Subject, "100%") {
			t.Fatalf("expected 100%% subject, got %q", msg.Subject)
		}
	}
	instUsage, err = h.settings.InstanceStorageUsage(ctx)
	if err != nil {
		t.Fatalf("InstanceStorageUsage(100%%): %v", err)
	}
	if instUsage.WarningWorkspaces != 0 || instUsage.ExceededWorkspaces != 1 {
		t.Fatalf("InstanceStorageUsage(100%%) = %+v, want 0 warning, 1 exceeded", instUsage)
	}

	// Drop below 85% -> clears warning records; crossing 85% again fires fresh 85% warning.
	setUsageBytes(50)
	setUsageBytes(86)
	msgsAgain := h.mailer.waitMessages(t, 2, h.jobErrCh)
	for _, msg := range msgsAgain {
		if !strings.Contains(msg.Subject, "85%") {
			t.Fatalf("expected fresh 85%% warning after reset, got %q", msg.Subject)
		}
	}

	// Raising default threshold for a Workspace inheriting default triggers CheckAllStorageWarnings.
	if _, err := h.settings.UpdateUserStorageThreshold(ctx, h.adminPrin, h.alice.ID, -1, "127.0.0.1"); err != nil {
		t.Fatalf("clear user threshold override: %v", err)
	}
	if _, err := h.settings.UpdateDefaultStorageThreshold(ctx, h.adminPrin, 100, "127.0.0.1"); err != nil {
		t.Fatalf("UpdateDefaultStorageThreshold(100): %v", err)
	}
	msgsDefault := h.mailer.waitMessages(t, 2, h.jobErrCh)
	for _, msg := range msgsDefault {
		if !strings.Contains(msg.Subject, "85%") {
			t.Fatalf("expected 85%% warning from default threshold update, got %q", msg.Subject)
		}
	}
}

func TestGeneralSettingsExternalLookupsAndOneClickDisable(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	h := newSettingsHarness(t, nil, false)

	// Default GeneralSettings exposes external_lookups.enabled = true.
	initial := settings.GeneralSettings(h.cfg.Load())
	extIdx := slices.IndexFunc(initial, func(s settings.GeneralSetting) bool { return s.Key == config.ExternalLookupsEnabledKey })
	if extIdx < 0 || initial[extIdx].Value != true || initial[extIdx].Locked {
		t.Fatalf("initial %s metadata = %+v, want value=true unlocked", config.ExternalLookupsEnabledKey, initial)
	}

	// Individual toggle persists and writes audit logs.
	rows, err := h.settings.UpdateGeneralSettings(ctx, h.adminPrin, settings.GeneralSettingsPatch{
		ExternalLookupsEnabled: ptr(false),
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("UpdateGeneralSettings(external_lookups_enabled=false): %v", err)
	}
	if h.cfg.Load().ExternalLookupsEnabled {
		t.Fatal("live ExternalLookupsEnabled = true, want false")
	}
	if idx := slices.IndexFunc(rows, func(s settings.GeneralSetting) bool { return s.Key == config.ExternalLookupsEnabledKey }); idx < 0 || rows[idx].Value != false {
		t.Fatalf("returned rows missing external_lookups.enabled=false: %+v", rows)
	}
	rows, err = h.settings.UpdateGeneralSettings(ctx, h.adminPrin, settings.GeneralSettingsPatch{
		ExternalLookupsEnabled: ptr(true),
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("UpdateGeneralSettings(external_lookups_enabled=true): %v", err)
	}
	if !h.cfg.Load().ExternalLookupsEnabled {
		t.Fatal("live ExternalLookupsEnabled = false, want true")
	}
	if idx := slices.IndexFunc(rows, func(s settings.GeneralSetting) bool { return s.Key == config.ExternalLookupsEnabledKey }); idx < 0 || rows[idx].Value != true {
		t.Fatalf("returned rows missing external_lookups.enabled=true: %+v", rows)
	}

	// disable_optional_external_calls=false is a no-op.
	if _, err := h.settings.UpdateGeneralSettings(ctx, h.adminPrin, settings.GeneralSettingsPatch{
		DisableOptionalExternalCalls: ptr(false),
	}, "127.0.0.1"); err != nil {
		t.Fatalf("UpdateGeneralSettings(disable_optional_external_calls=false): %v", err)
	}
	if !h.cfg.Load().ExternalLookupsEnabled || !h.cfg.Load().MailDKIMDNSVerification || !h.cfg.Load().WebPushEnabled {
		t.Fatalf("false disable_optional_external_calls unexpectedly mutated settings: %+v", h.cfg.Load())
	}

	// Contradictory patch (disable + enable an optional external setting) returns ErrValidation.
	for _, badPatch := range []settings.GeneralSettingsPatch{
		{DisableOptionalExternalCalls: ptr(true), ExternalLookupsEnabled: ptr(true)},
		{DisableOptionalExternalCalls: ptr(true), MailDKIMDNSVerification: ptr(true)},
		{DisableOptionalExternalCalls: ptr(true), WebPushEnabled: ptr(true)},
	} {
		if _, err := h.settings.UpdateGeneralSettings(ctx, h.adminPrin, badPatch, "127.0.0.1"); !errors.Is(err, settings.ErrValidation) {
			t.Fatalf("contradictory patch %+v err = %v, want ErrValidation", badPatch, err)
		}
	}

	// One-click disable turns off external_lookups, mail_dkim_dns_verification, and web_push
	// while keeping mail_remote_image_proxy (privacy-preserving proxy) and shares_enabled intact.
	rows, err = h.settings.UpdateGeneralSettings(ctx, h.adminPrin, settings.GeneralSettingsPatch{
		DisableOptionalExternalCalls: ptr(true),
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("UpdateGeneralSettings(disable_optional_external_calls=true): %v", err)
	}
	live := h.cfg.Load()
	if live.ExternalLookupsEnabled || live.MailDKIMDNSVerification || live.WebPushEnabled {
		t.Fatalf("optional external settings still enabled after one-click disable: ext=%v dkim=%v webpush=%v",
			live.ExternalLookupsEnabled, live.MailDKIMDNSVerification, live.WebPushEnabled)
	}
	if !live.MailRemoteImageProxy || !live.SharesEnabled {
		t.Fatalf("non-optional settings unexpectedly disabled: imageProxy=%v shares=%v",
			live.MailRemoteImageProxy, live.SharesEnabled)
	}
	for _, key := range []string{config.ExternalLookupsEnabledKey, config.MailDKIMDNSVerificationKey, config.WebPushEnabledKey} {
		idx := slices.IndexFunc(rows, func(s settings.GeneralSetting) bool { return s.Key == key })
		if idx < 0 || rows[idx].Value != false {
			t.Fatalf("returned general settings %s = %+v, want false", key, rows)
		}
	}

	// Audit log recorded external_lookups, web_push, and one-click metadata (including DKIM key).
	var actions []string
	var oneClickMeta string
	auditRows, err := h.store.Reader().QueryContext(ctx, `SELECT action, metadata_json FROM audit_logs ORDER BY id ASC`)
	if err != nil {
		t.Fatalf("query audit_logs: %v", err)
	}
	defer auditRows.Close()
	for auditRows.Next() {
		var action, meta string
		if err := auditRows.Scan(&action, &meta); err != nil {
			t.Fatalf("scan audit action: %v", err)
		}
		actions = append(actions, action)
		if action == "admin.general_settings_updated" && strings.Contains(meta, "disable_optional_external_calls") {
			oneClickMeta = meta
		}
	}
	for _, want := range []string{"admin.external_lookups_disabled", "admin.external_lookups_enabled", "admin.web_push_disabled"} {
		if !slices.Contains(actions, want) {
			t.Fatalf("audit actions = %v, missing %q", actions, want)
		}
	}
	for _, wantSubstr := range []string{`"disable_optional_external_calls":true`, config.ExternalLookupsEnabledKey, config.MailDKIMDNSVerificationKey, config.WebPushEnabledKey, config.MobilePushEnabledKey} {
		if !strings.Contains(oneClickMeta, wantSubstr) {
			t.Fatalf("one-click audit metadata = %q, missing %q", oneClickMeta, wantSubstr)
		}
	}

	// When one optional setting is already locked FALSE by env, one-click disable succeeds
	// and disables the remaining unlocked optional settings.
	lockedFalse := newSettingsHarness(t, map[string]string{
		"OUTPOST_WEB_PUSH_ENABLED": "false",
	}, false)
	if _, err := lockedFalse.settings.UpdateGeneralSettings(ctx, lockedFalse.adminPrin, settings.GeneralSettingsPatch{
		DisableOptionalExternalCalls: ptr(true),
	}, "127.0.0.1"); err != nil {
		t.Fatalf("one-click disable with locked-false web_push: %v", err)
	}
	if lockedFalse.cfg.Load().ExternalLookupsEnabled || lockedFalse.cfg.Load().MailDKIMDNSVerification || lockedFalse.cfg.Load().WebPushEnabled {
		t.Fatalf("locked-false harness still had optional calls enabled: ext=%v dkim=%v webpush=%v",
			lockedFalse.cfg.Load().ExternalLookupsEnabled, lockedFalse.cfg.Load().MailDKIMDNSVerification, lockedFalse.cfg.Load().WebPushEnabled)
	}

	// When one optional setting is locked TRUE by env, one-click disable rejects with
	// ErrSettingLocked and rolls back atomically so no partial state is applied.
	lockedTrue := newSettingsHarness(t, map[string]string{
		"OUTPOST_WEB_PUSH_ENABLED": "true",
	}, false)
	if _, err := lockedTrue.settings.UpdateGeneralSettings(ctx, lockedTrue.adminPrin, settings.GeneralSettingsPatch{
		DisableOptionalExternalCalls: ptr(true),
	}, "127.0.0.1"); !errors.Is(err, config.ErrSettingLocked) {
		t.Fatalf("one-click disable with locked-true web_push err = %v, want ErrSettingLocked", err)
	}
	if !lockedTrue.cfg.Load().ExternalLookupsEnabled || !lockedTrue.cfg.Load().MailDKIMDNSVerification || !lockedTrue.cfg.Load().WebPushEnabled {
		t.Fatalf("locked-true failure partially mutated live config: ext=%v dkim=%v webpush=%v",
			lockedTrue.cfg.Load().ExternalLookupsEnabled, lockedTrue.cfg.Load().MailDKIMDNSVerification, lockedTrue.cfg.Load().WebPushEnabled)
	}

	// mobile_push.enabled locked TRUE also blocks one-click disable atomically.
	lockedMobile := newSettingsHarness(t, map[string]string{
		"OUTPOST_MOBILE_PUSH_ENABLED": "true",
	}, false)
	if _, err := lockedMobile.settings.UpdateGeneralSettings(ctx, lockedMobile.adminPrin, settings.GeneralSettingsPatch{
		DisableOptionalExternalCalls: ptr(true),
	}, "127.0.0.1"); !errors.Is(err, config.ErrSettingLocked) {
		t.Fatalf("one-click disable with locked-true mobile_push err = %v, want ErrSettingLocked", err)
	}
	if !lockedMobile.cfg.Load().MobilePush.Enabled || !lockedMobile.cfg.Load().WebPushEnabled {
		t.Fatalf("locked-true mobile_push partially mutated live config: mobile=%v web=%v",
			lockedMobile.cfg.Load().MobilePush.Enabled, lockedMobile.cfg.Load().WebPushEnabled)
	}

	// Enabling mobile_push_enabled without ValidateMobilePushEnable returns ErrMobilePushEnrollmentRequired.
	if _, err := h.settings.UpdateGeneralSettings(ctx, h.adminPrin, settings.GeneralSettingsPatch{
		MobilePushEnabled: ptr(true),
	}, "127.0.0.1"); !errors.Is(err, settings.ErrMobilePushEnrollmentRequired) {
		t.Fatalf("UpdateGeneralSettings(mobile_push_enabled=true) without enrollment err = %v, want ErrMobilePushEnrollmentRequired", err)
	}
}

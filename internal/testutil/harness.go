package testutil

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/aihelper"
	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

// SyncBuffer is a goroutine-safe bytes.Buffer for capturing structured logs
// from a running TestInstance under go test -race.
type SyncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *SyncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *SyncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func (b *SyncBuffer) Reset() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf.Reset()
}

// TestInstance wraps an isolated, parallel-safe running Outpost Instance for
// HTTP and SQLite integration tests.
type TestInstance struct {
	Server      *httptest.Server
	URL         string
	Client      *http.Client
	Instance    *app.Instance
	Clock       *clock.FakeClock
	Logs        *SyncBuffer
	DataDir     string
	DB          *db.Store
	Crypto      *crypto.Service
	Auth        *auth.Service
	Mail        *mail.Service
	Embeddings  *embeddings.Service
	Sync        *wsync.Service
	Jobs        *jobs.Manager
	SSE         *sse.Hub
	AdminStream *adminstream.Hub
	LogTail     *logging.TailBuffer
}

type configOptions struct {
	env                          map[string]string
	tomlPath                     string
	tomlBytes                    []byte
	dataDir                      string
	freshDB                      bool
	startTime                    time.Time
	oidcClient                   *http.Client
	s3Client                     *http.Client
	providerNetwork              outbound.Network
	mailImageTimeout             time.Duration
	authenticator                authctx.Authenticator
	migrationsFS                 fs.FS
	staticFS                     fs.FS
	registerJobs                 func(*jobs.Manager) error
	jobLeaseDuration             time.Duration
	jobBaseBackoff               time.Duration
	sseBufferSize                int
	sseMaxReplay                 int
	shareRateLimit               shares.RateLimitConfig
	deferStart                   bool
	customizeAIHelper            func(*aihelper.Config)
	embeddingsProviders          []embeddings.Provider
	embeddingsBatchSize          int
	embeddingsInteractiveTimeout time.Duration
	onEmbeddingsBackfillBatch    func(embeddings.BackfillCheckpoint)
	modelDownloadClient          *http.Client
	modelCatalogOverride         []embeddings.CatalogModel
	mobileProtocol               func() version.MobileProtocolPolicy
	driveProtocol                func() version.DriveProtocolPolicy
	plainHTTP                    bool
}

// Option customizes a TestInstance.
type Option func(*configOptions)

// WithEnv merges additional OUTPOST_* environment entries for the TestInstance.
func WithEnv(env map[string]string) Option {
	return func(o *configOptions) {
		for k, v := range env {
			o.env[k] = v
		}
	}
}

// WithTOMLPath points the TestInstance at a specific outpost.toml file.
func WithTOMLPath(path string) Option {
	return func(o *configOptions) { o.tomlPath = path }
}

// WithTOMLBytes supplies inline outpost.toml content.
func WithTOMLBytes(b []byte) Option {
	return func(o *configOptions) { o.tomlBytes = b }
}

// WithDataDir reuses a specific data directory (useful for restart tests).
func WithDataDir(dir string) Option {
	return func(o *configOptions) { o.dataDir = dir }
}

// WithStartTime sets the initial FakeClock timestamp.
func WithStartTime(t time.Time) Option {
	return func(o *configOptions) { o.startTime = t }
}

// WithOIDCHTTPClient injects an outbound HTTP client (e.g. from httptest.NewTLSServer).
func WithOIDCHTTPClient(c *http.Client) Option {
	return func(o *configOptions) { o.oidcClient = c }
}

// WithS3HTTPClient injects an outbound HTTP client for S3-compatible storage tests.
func WithS3HTTPClient(c *http.Client) Option {
	return func(o *configOptions) { o.s3Client = c }
}

// WithProviderNetwork supplies DNS and a socket for an in-process provider.
func WithProviderNetwork(network outbound.Network) Option {
	return func(o *configOptions) { o.providerNetwork = network }
}

// WithMailRemoteImageTimeout shortens the mail image proxy's fetch timeout.
func WithMailRemoteImageTimeout(d time.Duration) Option {
	return func(o *configOptions) { o.mailImageTimeout = d }
}

// WithAuthenticator injects an HTTP request Authenticator seam.
func WithAuthenticator(a authctx.Authenticator) Option {
	return func(o *configOptions) { o.authenticator = a }
}

// WithMigrationsFS overrides the SQLite migrations filesystem (e.g. failing migration tests).
func WithMigrationsFS(fsys fs.FS) Option {
	return func(o *configOptions) { o.migrationsFS = fsys }
}

// WithStaticFS overrides the embedded SPA filesystem.
func WithStaticFS(fsys fs.FS) Option {
	return func(o *configOptions) { o.staticFS = fsys }
}

// WithJobRegistrar registers custom job handlers before the job pools start.
func WithJobRegistrar(fn func(*jobs.Manager) error) Option {
	return func(o *configOptions) { o.registerJobs = fn }
}

// testJobLeaseDuration is the job lease a test Instance gets by default:
// longer than any jump a test makes on the fake clock.
const testJobLeaseDuration = 100 * 365 * 24 * time.Hour

// WithJobLeaseDuration overrides the job lease duration.
func WithJobLeaseDuration(d time.Duration) Option {
	return func(o *configOptions) { o.jobLeaseDuration = d }
}

// WithJobBaseBackoff overrides the initial retry backoff duration.
func WithJobBaseBackoff(d time.Duration) Option {
	return func(o *configOptions) { o.jobBaseBackoff = d }
}

// WithSSEBufferSize overrides the per-connection SSE send buffer size.
func WithSSEBufferSize(n int) Option {
	return func(o *configOptions) { o.sseBufferSize = n }
}

// WithSSEMaxReplay overrides the SSE Last-Event-ID replay cap.
func WithSSEMaxReplay(n int) Option {
	return func(o *configOptions) { o.sseMaxReplay = n }
}

// WithShareRateLimit overrides the public Share Link rate limiter configuration.
func WithShareRateLimit(cfg shares.RateLimitConfig) Option {
	return func(o *configOptions) { o.shareRateLimit = cfg }
}

// WithDeferStart creates the Instance and httptest.Server without calling
// Start(ctx) yet, allowing tests to observe /readyz returning 503 before migrations.
func WithDeferStart() Option {
	return func(o *configOptions) { o.deferStart = true }
}

// WithCustomizeAIHelper customizes the built-in AI helper supervisor config.
func WithCustomizeAIHelper(fn func(*aihelper.Config)) Option {
	return func(o *configOptions) { o.customizeAIHelper = fn }
}

// WithEmbeddingsProviders registers item-kind embeddings providers before Start.
func WithEmbeddingsProviders(providers ...embeddings.Provider) Option {
	return func(o *configOptions) { o.embeddingsProviders = append(o.embeddingsProviders, providers...) }
}

// WithEmbeddingsBatchSize overrides the embeddings worker/backfill slice size.
func WithEmbeddingsBatchSize(n int) Option {
	return func(o *configOptions) { o.embeddingsBatchSize = n }
}

// WithEmbeddingsInteractiveTimeout overrides the interactive EmbedQuery timeout.
func WithEmbeddingsInteractiveTimeout(d time.Duration) Option {
	return func(o *configOptions) { o.embeddingsInteractiveTimeout = d }
}

// WithOnEmbeddingsBackfillBatch registers a callback invoked after each backfill checkpoint.
func WithOnEmbeddingsBackfillBatch(fn func(embeddings.BackfillCheckpoint)) Option {
	return func(o *configOptions) { o.onEmbeddingsBackfillBatch = fn }
}

// WithModelDownloadClient overrides the HTTP client used by the curated AI
// model download maintenance job (tests only).
func WithModelDownloadClient(c *http.Client) Option {
	return func(o *configOptions) { o.modelDownloadClient = c }
}

// WithModelCatalogOverride replaces the curated AI model catalog entries used
// in tests (never exposed via config or HTTP APIs).
func WithModelCatalogOverride(models []embeddings.CatalogModel) Option {
	return func(o *configOptions) {
		o.modelCatalogOverride = append([]embeddings.CatalogModel(nil), models...)
	}
}

// WithFreshDatabase makes the Instance create and migrate its own database,
// as a first start does, instead of starting on the ready-made one.
func WithFreshDatabase() Option {
	return func(o *configOptions) { o.freshDB = true }
}

// WithPlainHTTP starts the TestInstance's httptest.Server over plain HTTP
// instead of local TLS. This is independent of OUTPOST_PUBLIC_URL overrides,
// allowing tests to exercise plain-HTTP refusal or reverse-proxy headers
// against an https:// public URL.
func WithPlainHTTP() Option {
	return func(o *configOptions) { o.plainHTTP = true }
}

// WithMobileProtocolPolicy overrides the server's mobile protocol revision
// policy for this TestInstance without mutating process globals.
func WithMobileProtocolPolicy(fn func() version.MobileProtocolPolicy) Option {
	return func(o *configOptions) { o.mobileProtocol = fn }
}

// WithDriveProtocolPolicy overrides the server's Outpost Drive protocol
// revision policy for this TestInstance without mutating process globals.
func WithDriveProtocolPolicy(fn func() version.DriveProtocolPolicy) Option {
	return func(o *configOptions) { o.driveProtocol = fn }
}

// NewTestInstance spins up a fully wired, parallel-safe Outpost Instance backed
// by a temp SQLite database, FakeClock, local TLS httptest.Server (by default),
// and captured JSON log sink.
func NewTestInstance(t testing.TB, opts ...Option) *TestInstance {
	t.Helper()

	cfg := &configOptions{
		env: map[string]string{
			"OUTPOST_LOG_LEVEL":  "debug",
			"OUTPOST_LOG_FORMAT": "json",
		},
		startTime: time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC),
	}
	for _, opt := range opts {
		opt(cfg)
	}

	// Bind the listener before app.New so OUTPOST_PUBLIC_URL defaults to the
	// exact bound https:// (or http:// with WithPlainHTTP) srv.URL.
	srv := httptest.NewUnstartedServer(nil)
	started := false
	defer func() {
		if !started {
			_ = srv.Listener.Close()
		}
	}()

	scheme := "https"
	if cfg.plainHTTP {
		scheme = "http"
	}
	if _, ok := cfg.env["OUTPOST_PUBLIC_URL"]; !ok {
		cfg.env["OUTPOST_PUBLIC_URL"] = scheme + "://" + srv.Listener.Addr().String()
	}

	dataDir := cfg.dataDir
	if dataDir == "" {
		dataDir = t.TempDir()
	}
	_, envDataDir := cfg.env["OUTPOST_DATA_DIR"]
	if !envDataDir {
		cfg.env["OUTPOST_DATA_DIR"] = dataDir
	}
	// Seed the ready-made migrated database whenever this start has no
	// existing database yet and is not explicitly testing migrations or
	// first-start creation.
	seeded := false
	effectiveDataDir := cfg.env["OUTPOST_DATA_DIR"]
	if cfg.migrationsFS == nil && !cfg.freshDB {
		if _, err := os.Stat(filepath.Join(effectiveDataDir, "outpost.db")); errors.Is(err, os.ErrNotExist) {
			seedMigratedDB(t, effectiveDataDir)
			seeded = true
		}
	}

	// A test moves the fake clock in jumps, and a jump past the lease while
	// a job is running fails that job as abandoned, however healthy it is.
	// Tests get a lease no jump reaches. One that checks lease expiry sets
	// its own with WithJobLeaseDuration.
	if cfg.jobLeaseDuration <= 0 {
		cfg.jobLeaseDuration = testJobLeaseDuration
	}

	fc := clock.NewFake(cfg.startTime)
	// An upgrade test runs today's Instance on an older schema. See
	// startupColumns. A freshly seeded database is already on the full schema.
	if !seeded {
		lendStartupColumns(t, effectiveDataDir, cfg.migrationsFS, fc)
	}
	logs := &SyncBuffer{}
	argon2 := app.TestArgon2Params()

	inst, err := app.New(app.Options{
		Env:                          cfg.env,
		TOMLPath:                     cfg.tomlPath,
		TOMLBytes:                    cfg.tomlBytes,
		Clock:                        fc,
		LogSink:                      logs,
		OIDCHTTPClient:               cfg.oidcClient,
		S3HTTPClient:                 cfg.s3Client,
		ProviderNetwork:              cfg.providerNetwork,
		MailRemoteImageTimeout:       cfg.mailImageTimeout,
		Argon2Params:                 &argon2,
		Authenticator:                cfg.authenticator,
		MigrationsFS:                 cfg.migrationsFS,
		StaticFS:                     cfg.staticFS,
		RegisterJobs:                 cfg.registerJobs,
		JobLeaseDuration:             cfg.jobLeaseDuration,
		JobBaseBackoff:               cfg.jobBaseBackoff,
		SSEBufferSize:                cfg.sseBufferSize,
		SSEMaxReplay:                 cfg.sseMaxReplay,
		ShareRateLimit:               cfg.shareRateLimit,
		CustomizeAIHelper:            cfg.customizeAIHelper,
		EmbeddingsProviders:          cfg.embeddingsProviders,
		EmbeddingsBatchSize:          cfg.embeddingsBatchSize,
		EmbeddingsInteractiveTimeout: cfg.embeddingsInteractiveTimeout,
		OnEmbeddingsBackfillBatch:    cfg.onEmbeddingsBackfillBatch,
		ModelDownloadClient:          cfg.modelDownloadClient,
		ModelCatalogOverride:         cfg.modelCatalogOverride,
		MobileProtocol:               cfg.mobileProtocol,
		DriveProtocol:                cfg.driveProtocol,
	})
	if err != nil {
		t.Fatalf("testutil.NewTestInstance: app.New error = %v", err)
	}

	if !cfg.deferStart {
		if err := inst.Start(context.Background()); err != nil {
			_ = inst.Close()
			t.Fatalf("testutil.NewTestInstance: inst.Start error = %v", err)
		}
	}

	srv.Config.Handler = inst.Handler()
	if cfg.plainHTTP {
		srv.Start()
	} else {
		srv.StartTLS()
	}
	started = true
	t.Cleanup(func() {
		// Close SSE hubs first so httptest.Server.Close never blocks on open SSE streams.
		if hub := inst.SSE(); hub != nil {
			hub.Shutdown()
		}
		if adminHub := inst.AdminStream(); adminHub != nil {
			adminHub.Shutdown()
		}
		srv.Close()
		_ = inst.Close()
	})

	return &TestInstance{
		Server:      srv,
		URL:         srv.URL,
		Client:      srv.Client(),
		Instance:    inst,
		Clock:       fc,
		Logs:        logs,
		DataDir:     dataDir,
		DB:          inst.DB(),
		Crypto:      inst.Crypto(),
		Auth:        inst.Auth(),
		Mail:        inst.Mail(),
		Embeddings:  inst.Embeddings(),
		Sync:        inst.Sync(),
		Jobs:        inst.Jobs(),
		SSE:         inst.SSE(),
		AdminStream: inst.AdminStream(),
		LogTail:     inst.LogTail(),
	}
}

// NewHTTPClient returns a fresh *http.Client with a cloned *http.Transport
// that trusts the TestInstance's local TLS certificate (when TLS is enabled).
// Callers may customize CheckRedirect/Jar or call CloseIdleConnections without
// affecting ti.Client.
func (ti *TestInstance) NewHTTPClient() *http.Client {
	c := *ti.Client
	if tr, ok := ti.Client.Transport.(*http.Transport); ok {
		c.Transport = tr.Clone()
	}
	return &c
}

// WorkspaceStoragePath locates a fixture's actual local Workspace directory.
func (ti *TestInstance) WorkspaceStoragePath(t testing.TB, workspaceID string) string {
	t.Helper()
	slug, err := ti.DB.Queries().GetDriveStorageSlug(t.Context(), workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Join(ti.Instance.Config().LocalStorageRoot(), "users", slug)
}

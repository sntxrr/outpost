package app

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/aihelper"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mailer"
	"github.com/tumbleweedlabs/outpost/internal/mcp"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/pushcoord"
	"github.com/tumbleweedlabs/outpost/internal/search"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
	"github.com/tumbleweedlabs/outpost/internal/system"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/version"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

// Argon2Params configures Argon2id password hashing costs so tests can use
// fast deterministic costs while production uses strong defaults.
type Argon2Params struct {
	Memory      uint32
	Iterations  uint32
	Parallelism uint8
	SaltLength  uint32
	KeyLength   uint32
}

// DefaultArgon2Params returns production-strength Argon2id parameters.
func DefaultArgon2Params() Argon2Params {
	return Argon2Params{
		Memory:      64 * 1024,
		Iterations:  3,
		Parallelism: 2,
		SaltLength:  16,
		KeyLength:   32,
	}
}

// TestArgon2Params returns fast Argon2id parameters for automated tests.
func TestArgon2Params() Argon2Params {
	return Argon2Params{
		Memory:      64,
		Iterations:  1,
		Parallelism: 1,
		SaltLength:  16,
		KeyLength:   32,
	}
}

// Options injects all external seams for constructing an Outpost Instance so
// tests run in parallel without mutating process globals.
type Options struct {
	Env              map[string]string
	TOMLPath         string
	TOMLBytes        []byte
	Clock            clock.Clock
	LogSink          io.Writer
	OIDCHTTPClient   *http.Client
	S3HTTPClient     *http.Client
	Argon2Params     *Argon2Params
	LoginRateLimit   auth.RateLimitConfig
	OAuthPushRelay   auth.OAuthPushRelayHook
	ShareRateLimit   shares.RateLimitConfig
	SkipEnvBootstrap bool
	Authenticator    authctx.Authenticator
	MigrationsFS     fs.FS
	StaticFS         fs.FS
	ProviderNetwork  outbound.Network
	// MailRemoteImageTimeout bounds one mail image proxy fetch. Zero means
	// the proxy's default.
	MailRemoteImageTimeout time.Duration
	// HTTPIdleTimeout overrides DefaultIdleTimeout on the main and metrics
	// HTTP servers. Zero means DefaultIdleTimeout (120s).
	HTTPIdleTimeout  time.Duration
	RegisterJobs     func(m *jobs.Manager) error
	JobLeaseDuration time.Duration
	JobBaseBackoff   time.Duration
	SSEBufferSize    int
	SSEMaxReplay     int
	// Optional embeddings runtime hooks (primarily for tests).
	CustomizeAIHelper            func(*aihelper.Config)
	EmbeddingsProviders          []embeddings.Provider
	EmbeddingsBatchSize          int
	EmbeddingsInteractiveTimeout time.Duration
	OnEmbeddingsBackfillBatch    func(embeddings.BackfillCheckpoint)
	ModelDownloadClient          *http.Client
	ModelCatalogOverride         []embeddings.CatalogModel
	// MobileProtocol overrides the compiled-in mobile protocol revision policy
	// (primarily for tests). Nil uses version.DefaultMobileProtocolPolicy.
	MobileProtocol func() version.MobileProtocolPolicy
	// DriveProtocol overrides the compiled-in Outpost Drive protocol revision
	// policy (primarily for tests). Nil uses version.DefaultDriveProtocolPolicy.
	DriveProtocol func() version.DriveProtocolPolicy
}

type authHolder struct {
	auth authctx.Authenticator
}

// Instance is a single self-hosted Outpost deployment owning its config,
// logger, SQLite store, envelope crypto, durable jobs, delta-sync, SSE hub,
// and HTTP handler.
type Instance struct {
	opts           Options
	cfg            atomic.Pointer[config.Config]
	auth           atomic.Pointer[authHolder]
	logger         *slog.Logger
	logTail        *logging.TailBuffer
	clock          clock.Clock
	oidcHTTPClient *http.Client
	argon2         Argon2Params
	systemCounters *system.Counters
	mcpMetrics     *mcp.Metrics
	router         *httpapi.Router
	metricsHandler http.Handler

	mu                     sync.Mutex
	store                  *db.Store
	cryptoSvc              *crypto.Service
	authSvc                *auth.Service
	settingsSvc            *settings.Service
	providerOAuthSvc       *provideroauth.Service
	driveSvc               *drive.Service
	calendarSvc            *calendar.Service
	contactsSvc            *contacts.Service
	tasksSvc               *tasks.Service
	davHandler             *dav.Handler
	syncConnSvc            *syncconn.Service
	mailSvc                *mail.Service
	mailerSvc              *mailer.Sender
	sharesSvc              *shares.Service
	syncSvc                *wsync.Service
	jobsMgr                *jobs.Manager
	sseHub                 *sse.Hub
	adminStream            *adminstream.Hub
	systemSvc              *system.Service
	systemSampler          *system.Sampler
	webpushSvc             *webpush.Service
	mobilepushSvc          *mobilepush.Service
	pushCoord              *pushcoord.Coordinator
	embeddingsSvc          *embeddings.Service
	autoGeneratedMasterKey atomic.Bool
	ready                  atomic.Bool
}

// New constructs an Instance from explicit Options without opening the database
// yet. Call Start(ctx) to open SQLite, run migrations, load the Master Key ring
// and verify DEKs, start background worker pools, and flip /readyz to 200 OK.
func New(opts Options) (*Instance, error) {
	initialCfg, err := config.Resolve(config.Input{
		Env:       opts.Env,
		TOMLPath:  opts.TOMLPath,
		TOMLBytes: opts.TOMLBytes,
	})
	if err != nil {
		return nil, fmt.Errorf("app: resolve initial config: %w", err)
	}

	logTail := logging.NewTailBuffer(logging.DefaultTailCapacity)
	logger, err := logging.New(logging.Options{
		Writer: opts.LogSink,
		Level:  initialCfg.LogLevel,
		Format: initialCfg.LogFormat,
		Tail:   logTail,
	})
	if err != nil {
		return nil, fmt.Errorf("app: init logger: %w", err)
	}

	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	oidcClient := opts.OIDCHTTPClient
	if oidcClient == nil {
		oidcClient = &http.Client{Timeout: 10 * time.Second}
	}
	argon2 := DefaultArgon2Params()
	if opts.Argon2Params != nil {
		argon2 = *opts.Argon2Params
	}

	systemCounters := system.NewCounters()
	mcpMetrics := mcp.NewMetrics()
	inst := &Instance{
		opts:           opts,
		logger:         logger,
		logTail:        logTail,
		clock:          clk,
		oidcHTTPClient: oidcClient,
		argon2:         argon2,
		systemCounters: systemCounters,
		mcpMetrics:     mcpMetrics,
	}
	inst.cfg.Store(initialCfg)

	var auth authctx.Authenticator = authctx.DenyAllAuthenticator{}
	if opts.Authenticator != nil {
		auth = opts.Authenticator
	}
	inst.auth.Store(&authHolder{auth: auth})

	if initialCfg.IsNonLoopbackHTTP() {
		if initialCfg.HTTPSEnforced() {
			logger.Warn("OUTPOST_PUBLIC_URL uses plain http:// on a non-loopback host while OUTPOST_HTTPS_ENFORCEMENT=enforce; Outpost is running in a limited state refusing sign-in, authenticated requests, and Share Links until OUTPOST_PUBLIC_URL is changed to https://",
				"public_url", initialCfg.PublicURL,
				"https_enforcement", initialCfg.HTTPSEnforcement,
				"insecure_http_warning", true,
				"limited_http_state", true,
			)
		} else {
			logger.Warn("OUTPOST_PUBLIC_URL uses plain http:// on a non-loopback host; the next release will refuse plain-HTTP sign-in. Change OUTPOST_PUBLIC_URL to https:// behind a TLS reverse proxy with OUTPOST_TRUSTED_PROXIES (or direct TLS), or opt in early with OUTPOST_HTTPS_ENFORCEMENT=enforce",
				"public_url", initialCfg.PublicURL,
				"https_enforcement", initialCfg.HTTPSEnforcement,
				"insecure_http_warning", true,
			)
		}
	}

	router, err := httpapi.NewRouter(httpapi.Dependencies{
		Config:          inst.Config,
		Logger:          logger,
		Clock:           clk,
		IsReady:         inst.IsReady,
		IsInitialized:   inst.IsInitialized,
		Authenticator:   inst.Authenticator,
		Auth:            inst.Auth,
		Settings:        inst.Settings,
		ProviderOAuth:   inst.ProviderOAuth,
		Drive:           inst.Drive,
		Calendar:        inst.Calendar,
		Contacts:        inst.Contacts,
		Tasks:           inst.Tasks,
		DAV:             inst.DAV,
		SyncConn:        inst.SyncConn,
		Mail:            inst.Mail,
		Mailer:          inst.Mailer,
		Shares:          inst.Shares,
		Store:           inst.DB,
		Crypto:          inst.Crypto,
		Jobs:            inst.Jobs,
		Sync:            inst.Sync,
		SSE:             inst.SSE,
		AdminStream:     inst.AdminStream,
		System:          inst.System,
		WebPush:         inst.WebPush,
		MobilePush:      inst.MobilePush,
		PushCoord:       inst.PushCoord,
		Embeddings:      inst.Embeddings,
		SystemCounters:  systemCounters,
		MCPMetrics:      mcpMetrics,
		StaticFS:        opts.StaticFS,
		ProviderNetwork: opts.ProviderNetwork,
		MobileProtocol:  opts.MobileProtocol,
		DriveProtocol:   opts.DriveProtocol,
	})
	if err != nil {
		return nil, fmt.Errorf("app: init http router: %w", err)
	}
	inst.router = router
	metricsHandler, err := inst.newMetricsHandler()
	if err != nil {
		return nil, fmt.Errorf("app: init metrics handler: %w", err)
	}
	inst.metricsHandler = metricsHandler

	return inst, nil
}

// closeOnStartErr tears down any partially initialized Instance resources and
// returns err unchanged so Start preserves consistent cleanup on failure.
func (i *Instance) closeOnStartErr(err error) error {
	_ = i.Close()
	return err
}

// Start opens outpost.db, runs pending goose migrations (taking a pre-migration
// backup first), merges SQLite operational settings under env > toml > db
// precedence, loads and verifies the Instance Master Key ring against stored
// DEKs, initializes delta-sync + SSE + durable job pools, and marks the Instance ready.
func (i *Instance) Start(ctx context.Context) error {
	// Phase 1: Database, migrations, and operational config.
	store, err := i.startOpenStore(ctx, i.Config())
	if err != nil {
		return err
	}
	i.mu.Lock()
	i.store = store
	i.mu.Unlock()
	if err := i.ReloadConfig(ctx); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: load operational settings: %w", err))
	}
	cfg := i.Config()

	// Phase 2: Master Key ring, crypto service, and DEK verification.
	cryptoSvc, err := i.startOpenCrypto(ctx, cfg, store)
	if err != nil {
		return i.closeOnStartErr(err)
	}
	i.mu.Lock()
	i.cryptoSvc = cryptoSvc
	i.mu.Unlock()
	if err := i.startVerifyCrypto(ctx, cryptoSvc); err != nil {
		return i.closeOnStartErr(err)
	}

	// Phase 3: Delta-sync, Drive, Shares, and live SSE/Admin streams.
	syncSvc := wsync.NewService(store, i.clock)
	driveSvc, sharesSvc, err := i.startDriveAndShares(ctx, cfg, store, cryptoSvc, syncSvc)
	if err != nil {
		return i.closeOnStartErr(err)
	}
	i.mu.Lock()
	i.driveSvc = driveSvc
	i.sharesSvc = sharesSvc
	i.mu.Unlock()

	sseHub, adminStream := i.startStreams(syncSvc)
	i.mu.Lock()
	i.adminStream = adminStream
	i.mu.Unlock()
	i.wireStreamCallbacks(syncSvc, driveSvc, sseHub, adminStream)

	// Phase 4: Mailer, Settings, Auth, and Provider OAuth.
	mailerSvc, settingsSvc, authSvc, providerOAuthSvc, err := i.startCoreServices(store, cryptoSvc, driveSvc, syncSvc, sseHub, adminStream)
	if err != nil {
		return i.closeOnStartErr(err)
	}
	i.mu.Lock()
	i.mailerSvc = mailerSvc
	i.providerOAuthSvc = providerOAuthSvc
	i.mu.Unlock()

	// Phase 5: Durable jobs manager and core maintenance/backup/Drive/search jobs.
	jobsMgr, err := i.startJobsManager(ctx, store, cryptoSvc, mailerSvc, syncSvc, driveSvc, settingsSvc, authSvc, sseHub, adminStream)
	if err != nil {
		return i.closeOnStartErr(err)
	}

	// Phase 6: Pillar services in strict dependency order
	// (webpush -> pushcoord -> mail -> calendar -> contacts -> tasks -> syncconn -> dav).
	webpushSvc, err := i.startWebPush(ctx, store, cryptoSvc, syncSvc, jobsMgr)
	if err != nil {
		return i.closeOnStartErr(err)
	}
	i.mu.Lock()
	i.webpushSvc = webpushSvc
	i.mu.Unlock()

	mobilepushSvc, err := i.startMobilePush(store, cryptoSvc, syncSvc, jobsMgr, settingsSvc, adminStream)
	if err != nil {
		return i.closeOnStartErr(err)
	}
	i.mu.Lock()
	i.mobilepushSvc = mobilepushSvc
	i.mu.Unlock()
	if i.opts.OAuthPushRelay != nil {
		authSvc.SetOAuthPushRelayHook(compositeOAuthPushRelayHook{
			hooks: []auth.OAuthPushRelayHook{mobilepushSvc, i.opts.OAuthPushRelay},
		})
	} else {
		authSvc.SetOAuthPushRelayHook(mobilepushSvc)
	}

	pushCoord, err := i.startPushCoord(store, syncSvc, jobsMgr, settingsSvc, webpushSvc, mobilepushSvc)
	if err != nil {
		return i.closeOnStartErr(err)
	}
	mobilepushSvc.SetFallbackTimezone(pushCoord.WorkspaceFallbackTimezone)
	i.mu.Lock()
	i.pushCoord = pushCoord
	i.mu.Unlock()

	mailSvc, err := i.startMail(store, cryptoSvc, syncSvc, jobsMgr, sseHub, driveSvc, sharesSvc, providerOAuthSvc, settingsSvc, pushCoord, authSvc)
	if err != nil {
		return i.closeOnStartErr(err)
	}
	i.mu.Lock()
	i.mailSvc = mailSvc
	i.mu.Unlock()
	if err := mailSvc.RegisterJobs(jobsMgr); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: register mail jobs: %w", err))
	}

	syncConnOutbox := &syncConnOutboxAdapter{}
	calendarSvc, err := i.startCalendar(store, cryptoSvc, syncSvc, jobsMgr, sseHub, syncConnOutbox)
	if err != nil {
		return i.closeOnStartErr(err)
	}
	i.mu.Lock()
	i.calendarSvc = calendarSvc
	i.mu.Unlock()
	if err := calendarSvc.RegisterJobs(jobsMgr); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: register Calendar jobs: %w", err))
	}

	contactsSvc, err := i.startContacts(store, syncSvc, jobsMgr, syncConnOutbox)
	if err != nil {
		return i.closeOnStartErr(err)
	}
	i.mu.Lock()
	i.contactsSvc = contactsSvc
	i.mu.Unlock()
	if err := contactsSvc.RegisterJobs(); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: register Contacts jobs: %w", err))
	}
	if err := contactsSvc.BackfillBirthdaysDAV(ctx); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: backfill Birthdays DAV state: %w", err))
	}

	tasksSvc, err := i.startTasks(store, cryptoSvc, syncSvc, settingsSvc)
	if err != nil {
		return i.closeOnStartErr(err)
	}
	i.mu.Lock()
	i.tasksSvc = tasksSvc
	i.mu.Unlock()
	if err := tasksSvc.BackfillTasksDAV(ctx); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: backfill Tasks DAV state: %w", err))
	}
	jobsMgr.SetTaskDAVSyncHook(tasksSvc.SyncTaskIDsDAVTx)
	calendarSvc.SetEventFollowHook(tasksSvc)
	contactsSvc.SetContactFollowHook(tasksSvc)

	syncConnSvc, err := i.startSyncConn(store, cryptoSvc, jobsMgr, providerOAuthSvc, calendarSvc, contactsSvc, sseHub)
	if err != nil {
		return i.closeOnStartErr(err)
	}
	syncConnOutbox.bind(syncConnSvc)
	i.mu.Lock()
	i.syncConnSvc = syncConnSvc
	i.mu.Unlock()
	syncConnSvc.RegisterOAuthCompleter()
	if err := syncConnSvc.RegisterJobs(jobsMgr); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: register Sync Connections jobs: %w", err))
	}
	i.runCardDAVUIDStartupRepair(ctx, store, contactsSvc, syncConnSvc)

	davHandler, err := i.startDAV(store, authSvc, calendarSvc, contactsSvc, tasksSvc, settingsSvc)
	if err != nil {
		return i.closeOnStartErr(err)
	}
	i.mu.Lock()
	i.davHandler = davHandler
	i.mu.Unlock()

	embeddingsCfg, err := effectiveEmbeddingsConfig(ctx, cfg, cryptoSvc)
	var embeddingsStartupErr, embeddingsStartupErrCode string
	if err != nil {
		// Never block Instance boot on a corrupt/unreadable DB embeddings API key:
		// degrade gracefully to FTS5-only search so the Instance and Admin UI stay up.
		i.logger.ErrorContext(ctx, "failed to decrypt stored ai.embeddings.api_key; starting with semantic search embeddings disabled (FTS5 keyword search remains available)",
			"error", err,
		)
		embeddingsCfg = config.AIEmbeddingsSettings{}
		embeddingsStartupErrCode = "api_key_decrypt_failed"
		embeddingsStartupErr = "Saved API key could not be decrypted. Enter a new API key or clear it to re-enable semantic search."
	}
	embeddingsModelPath := ""
	if embeddingsCfg.Mode() == config.AIEmbeddingsBuiltIn {
		embeddingsModelPath = cfg.AIEmbeddingsModelPath()
	}
	embeddingsSvc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:                   store,
		Jobs:                 jobsMgr,
		Config:               embeddingsCfg,
		ModelPath:            embeddingsModelPath,
		ModelsDir:            cfg.AIModelsDir(),
		AdminStream:          adminStream,
		Clock:                i.clock,
		Logger:               logging.WithSubsystem(i.logger, "embeddings"),
		ProviderNetwork:      i.opts.ProviderNetwork,
		InteractiveTimeout:   i.opts.EmbeddingsInteractiveTimeout,
		BatchSize:            i.opts.EmbeddingsBatchSize,
		Providers:            i.opts.EmbeddingsProviders,
		CustomizeHelper:      i.opts.CustomizeAIHelper,
		OnBackfillBatch:      i.opts.OnEmbeddingsBackfillBatch,
		ModelDownloadClient:  i.opts.ModelDownloadClient,
		ModelCatalogOverride: i.opts.ModelCatalogOverride,
		StartupError:         embeddingsStartupErr,
		StartupErrorCode:     embeddingsStartupErrCode,
	})
	if err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: init embeddings service: %w", err))
	}
	driveSvc.SetEmbeddings(embeddingsSvc)
	// Allow test fixtures that inject a custom Note provider via
	// opts.EmbeddingsProviders to override the default Drive Notes provider.
	if err := embeddingsSvc.RegisterProvider(driveSvc.NoteEmbeddingsProvider()); err != nil && !errors.Is(err, embeddings.ErrDuplicateProvider) {
		return i.closeOnStartErr(fmt.Errorf("app: register notes embeddings provider: %w", err))
	}
	if err := embeddingsSvc.RegisterProvider(driveSvc.DriveEmbeddingsProvider()); err != nil && !errors.Is(err, embeddings.ErrDuplicateProvider) {
		return i.closeOnStartErr(fmt.Errorf("app: register drive embeddings provider: %w", err))
	}
	if err := embeddingsSvc.RegisterJobs(jobsMgr); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: register embeddings jobs: %w", err))
	}
	if err := search.RegisterReindexJob(jobsMgr, store, driveSvc, embeddingsSvc); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: register search reindex job: %w", err))
	}
	if err := embeddingsSvc.SyncRuntimeState(ctx); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: sync embeddings runtime state: %w", err))
	}
	i.mu.Lock()
	i.embeddingsSvc = embeddingsSvc
	i.mu.Unlock()

	if i.opts.RegisterJobs != nil {
		if err := i.opts.RegisterJobs(jobsMgr); err != nil {
			return i.closeOnStartErr(fmt.Errorf("app: register custom jobs: %w", err))
		}
	}

	// Phase 7: Publish core services, run bootstrap, start workers, and mark ready.
	i.mu.Lock()
	i.authSvc = authSvc
	i.settingsSvc = settingsSvc
	i.syncSvc = syncSvc
	i.sseHub = sseHub
	i.jobsMgr = jobsMgr
	i.mu.Unlock()

	if i.opts.Authenticator == nil {
		i.SetAuthenticator(authSvc)
	}
	if err := i.runHeadlessBootstrap(ctx, cfg, authSvc); err != nil {
		return i.closeOnStartErr(err)
	}
	if err := i.registerRestoreReconcileJob(ctx, jobsMgr, driveSvc, cfg.DataDir); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: register restore reconcile job: %w", err))
	}
	mailSvc.SetEmbeddings(embeddingsSvc)
	if err := embeddingsSvc.RegisterProvider(mailSvc.EmbeddingsProvider()); err != nil && !errors.Is(err, embeddings.ErrDuplicateProvider) {
		return i.closeOnStartErr(fmt.Errorf("app: register mail embeddings provider: %w", err))
	}
	if err := jobsMgr.Start(context.Background()); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: start jobs manager: %w", err))
	}
	if err := embeddingsSvc.Start(ctx); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: start embeddings service: %w", err))
	}
	settingsSvc.CheckAllStorageWarnings(ctx)
	if err := settingsSvc.EnforceBootMCPConfig(ctx); err != nil {
		i.logger.ErrorContext(ctx, "failed to record boot MCP config enforcement", "error", err)
	}
	if err := mailSvc.Start(ctx); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: start mail service: %w", err))
	}

	systemSvc, systemSampler := i.newSystemMonitoring(store, driveSvc, adminStream)
	i.mu.Lock()
	i.systemSvc = systemSvc
	i.systemSampler = systemSampler
	i.mu.Unlock()

	if err := driveSvc.StartInitialScan(ctx); err != nil {
		return i.closeOnStartErr(fmt.Errorf("app: schedule local Drive startup scan: %w", err))
	}
	if err := mobilepushSvc.ScheduleConfigManagedEnrollment(ctx); err != nil {
		i.logger.WarnContext(ctx, "failed to schedule config-managed mobile push enrollment job; will retry on heartbeat", "error", err)
	}
	mobilepushSvc.WakeUnregisterOutbox(ctx)
	i.ready.Store(true)
	systemSampler.Start()
	i.logger.InfoContext(ctx, "outpost instance ready",
		"listen_addr", i.Config().ListenAddr,
		"public_url", i.Config().PublicURL,
		"docs_enabled", i.Config().DocsEnabled(),
	)
	return nil
}

// ReloadConfig refreshes SQLite operational settings and recomputes the
// effective Config with strict env > outpost.toml > SQLite > default precedence.
func (i *Instance) ReloadConfig(ctx context.Context) error {
	store := i.DB()
	if store == nil {
		return errors.New("app: database is not open")
	}
	dbSettings, err := store.LoadOperationalSettings(ctx)
	if err != nil {
		return err
	}
	resolved, err := i.resolveConfig(dbSettings)
	if err != nil {
		return err
	}
	i.applyConfig(resolved)
	return nil
}

func (i *Instance) storeConfig(cfg *config.Config) {
	if svc := i.Shares(); svc != nil {
		svc.ApplyConfig(cfg, i.cfg.Store)
		return
	}
	i.cfg.Store(cfg)
}

func (i *Instance) applyConfig(cfg *config.Config) {
	prev := i.Config()
	i.storeConfig(cfg)
	if prev != nil && cfg != nil {
		if h := i.MCP(); h != nil {
			prevProv := prev.MCPProvenance()
			nextProv := cfg.MCPProvenance()
			if !cfg.MCP.Enabled && prev.MCP.Enabled {
				h.DisconnectAll()
			} else if prev.MCP.MaxTier != cfg.MCP.MaxTier ||
				prev.MCP.AllowMailSend != cfg.MCP.AllowMailSend ||
				prevProv.MaxTier.Locked != nextProv.MaxTier.Locked ||
				prevProv.AllowMailSend.Locked != nextProv.AllowMailSend.Locked {
				h.NotifyAllToolsChanged()
			}
		}
	}
	if prev != nil && cfg != nil &&
		prev.AI.Embeddings == cfg.AI.Embeddings &&
		prev.AIEmbeddingsModelPath() == cfg.AIEmbeddingsModelPath() {
		return
	}
	if err := i.reconfigureEmbeddings(context.Background(), cfg, embeddings.ReconfigureOptions{}); err != nil {
		i.logger.Error("live embeddings reconfigure failed during config reload", "error", err)
	}
}

func (i *Instance) applyConfigWithEmbeddings(ctx context.Context, cfg *config.Config, opts embeddings.ReconfigureOptions) error {
	i.storeConfig(cfg)
	return i.reconfigureEmbeddings(context.WithoutCancel(ctx), cfg, opts)
}

func (i *Instance) reconfigureEmbeddings(ctx context.Context, cfg *config.Config, opts embeddings.ReconfigureOptions) error {
	svc := i.Embeddings()
	if svc == nil || cfg == nil {
		return nil
	}
	embCfg, err := effectiveEmbeddingsConfig(ctx, cfg, i.Crypto())
	if err != nil {
		return err
	}
	if embCfg.Mode() == config.AIEmbeddingsBuiltIn && opts.ModelPath == "" {
		opts.ModelPath = cfg.AIEmbeddingsModelPath()
	}
	return svc.Reconfigure(ctx, embCfg, opts)
}

func (i *Instance) resolveConfig(dbSettings map[string]string) (*config.Config, error) {
	return config.Resolve(config.Input{
		Env: i.opts.Env, TOMLPath: i.opts.TOMLPath, TOMLBytes: i.opts.TOMLBytes, DBSettings: dbSettings,
	})
}

// effectiveEmbeddingsConfig returns a copy of cfg.AI.Embeddings with any
// DB-sourced api_key decrypted under the Instance DEK, leaving env/TOML keys
// untouched and never applying a DB-stored key when ai.embeddings.url is
// overridden by env or outpost.toml.
func effectiveEmbeddingsConfig(ctx context.Context, cfg *config.Config, cryptoSvc *crypto.Service) (config.AIEmbeddingsSettings, error) {
	out := cfg.AI.Embeddings
	var decrypt func(recordID, purpose, encodedEnvelope string) ([]byte, error)
	if cryptoSvc != nil {
		decrypt = func(recordID, purpose, encodedEnvelope string) ([]byte, error) {
			return cryptoSvc.DecryptForInstance(ctx, recordID, purpose, encodedEnvelope)
		}
	}
	apiKey, err := cfg.ResolveAIEmbeddingsAPIKey(decrypt)
	if err != nil {
		return config.AIEmbeddingsSettings{}, err
	}
	out.APIKey = apiKey
	return out, nil
}

// IsReady reports whether the Instance database is open, migrated, and reachable.
func (i *Instance) IsReady(ctx context.Context) bool {
	if !i.ready.Load() {
		return false
	}
	store := i.DB()
	if store == nil {
		return false
	}
	return store.Ping(ctx) == nil
}

// IsInitialized reports whether the Instance has completed initial Admin setup.
func (i *Instance) IsInitialized(ctx context.Context) bool {
	svc := i.Auth()
	if svc == nil {
		return false
	}
	return svc.IsInitialized(ctx)
}

// AutoGeneratedMasterKey reports whether the Instance booted using the
// auto-generated <data_dir>/master.key fallback file.
func (i *Instance) AutoGeneratedMasterKey() bool {
	return i.autoGeneratedMasterKey.Load()
}

// MasterKeyBackupNotice returns the persistent Admin backup-warning notice state
// (supporting confirmation/dismissal) for an auto-generated Master Key file.
func (i *Instance) MasterKeyBackupNotice(ctx context.Context) (crypto.MasterKeyBackupNotice, error) {
	svc := i.Crypto()
	if svc == nil {
		return crypto.MasterKeyBackupNotice{}, errors.New("app: crypto service not started")
	}
	return svc.MasterKeyBackupNotice(ctx)
}

// ConfirmMasterKeyBackup records Admin confirmation/dismissal of the
// auto-generated Master Key backup warning banner.
func (i *Instance) ConfirmMasterKeyBackup(ctx context.Context) (crypto.MasterKeyBackupNotice, error) {
	svc := i.Crypto()
	if svc == nil {
		return crypto.MasterKeyBackupNotice{}, errors.New("app: crypto service not started")
	}
	return svc.ConfirmMasterKeyBackup(ctx)
}

// Config returns the current resolved configuration snapshot.
func (i *Instance) Config() *config.Config {
	return i.cfg.Load()
}

// Authenticator returns the active HTTP request Authenticator seam.
func (i *Instance) Authenticator() authctx.Authenticator {
	if h := i.auth.Load(); h != nil && h.auth != nil {
		return h.auth
	}
	return authctx.DenyAllAuthenticator{}
}

// SetAuthenticator swaps the HTTP request Authenticator seam atomically.
func (i *Instance) SetAuthenticator(auth authctx.Authenticator) {
	if auth == nil {
		auth = authctx.DenyAllAuthenticator{}
	}
	i.auth.Store(&authHolder{auth: auth})
}

// DB returns the active SQLite Store (nil before Start).
func (i *Instance) DB() *db.Store {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.store
}

// Crypto returns the envelope AEAD encryption Service (nil before Start).
func (i *Instance) Crypto() *crypto.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.cryptoSvc
}

// Auth returns the built-in authentication and session Service (nil before Start).
func (i *Instance) Auth() *auth.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.authSvc
}

// Settings returns the Instance operational settings and preferences Service (nil before Start).
func (i *Instance) Settings() *settings.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.settingsSvc
}

// ProviderOAuth returns the external Provider OAuth Service (nil before Start).
func (i *Instance) ProviderOAuth() *provideroauth.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.providerOAuthSvc
}

// Drive returns the local Drive Service (nil before Start).
func (i *Instance) Drive() *drive.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.driveSvc
}

// Calendar returns the Calendar domain Service (nil before Start).
func (i *Instance) Calendar() *calendar.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.calendarSvc
}

// Contacts returns the Contacts domain Service (nil before Start).
func (i *Instance) Contacts() *contacts.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.contactsSvc
}

// Tasks returns the Tasks domain Service (nil before Start).
func (i *Instance) Tasks() *tasks.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.tasksSvc
}

// DAV returns the embedded CalDAV/CardDAV HTTP Handler (nil before Start).
func (i *Instance) DAV() *dav.Handler {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.davHandler
}

// SyncConn returns the Sync Connections domain Service (nil before Start).
func (i *Instance) SyncConn() *syncconn.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.syncConnSvc
}

// Mail returns the Email domain Service (nil before Start).
func (i *Instance) Mail() *mail.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.mailSvc
}

// Mailer returns the shared Instance outbound SMTP Sender (nil before Start).
func (i *Instance) Mailer() *mailer.Sender {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.mailerSvc
}

// Shares returns the Share Links Service (nil before Start).
func (i *Instance) Shares() *shares.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.sharesSvc
}

// Sync returns the workspace_changes delta-sync Service (nil before Start).
func (i *Instance) Sync() *wsync.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.syncSvc
}

// Jobs returns the durable background job Manager (nil before Start).
func (i *Instance) Jobs() *jobs.Manager {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.jobsMgr
}

// SSE returns the per-User thin-signal SSE Hub (nil before Start).
func (i *Instance) SSE() *sse.Hub {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.sseHub
}

// AdminStream returns the dedicated Admin-only SSE Hub (nil before Start).
func (i *Instance) AdminStream() *adminstream.Hub {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.adminStream
}

// System returns the live Admin System overview Service (nil before Start).
func (i *Instance) System() *system.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.systemSvc
}

// SystemSampler returns the in-memory monitoring Sampler (nil before Start).
func (i *Instance) SystemSampler() *system.Sampler {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.systemSampler
}

// WebPush returns the Web Push Service (nil before Start).
func (i *Instance) WebPush() *webpush.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.webpushSvc
}

// MobilePush returns the Mobile Push Service (nil before Start).
func (i *Instance) MobilePush() *mobilepush.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.mobilepushSvc
}

// PushCoord returns the unified push Coordinator (nil before Start).
func (i *Instance) PushCoord() *pushcoord.Coordinator {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.pushCoord
}

// Embeddings returns the runtime semantic search Embeddings Service (nil before Start).
func (i *Instance) Embeddings() *embeddings.Service {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.embeddingsSvc
}

// LogTail returns the bounded in-memory buffer of redacted log entries.
func (i *Instance) LogTail() *logging.TailBuffer { return i.logTail }

// Logger returns the Instance structured logger.
func (i *Instance) Logger() *slog.Logger { return i.logger }

// Clock returns the Instance Clock.
func (i *Instance) Clock() clock.Clock { return i.clock }

// OIDCHTTPClient returns the configured outbound HTTP client for OIDC.
func (i *Instance) OIDCHTTPClient() *http.Client { return i.oidcHTTPClient }

// Argon2Params returns the configured Argon2id password hashing parameters.
func (i *Instance) Argon2Params() Argon2Params { return i.argon2 }

// Handler returns the root HTTP handler for the Instance.
func (i *Instance) Handler() http.Handler { return i.router.Handler }

// MCP returns the Instance's built-in MCP Streamable HTTP handler.
func (i *Instance) MCP() *mcp.Handler {
	if i.router == nil {
		return nil
	}
	return i.router.MCP
}

const (
	// ShutdownGracePeriod is the time in-flight requests and jobs have to finish
	// before shutdown interrupts them.
	ShutdownGracePeriod = 10 * time.Second

	// DefaultReadHeaderTimeout bounds how long HTTP servers wait for request
	// headers before closing the connection.
	DefaultReadHeaderTimeout = 10 * time.Second

	// DefaultIdleTimeout bounds how long HTTP servers keep idle keep-alive
	// connections open between requests. ReadTimeout and WriteTimeout stay 0
	// so long-lived SSE streams and large tus uploads are never cut short.
	DefaultIdleTimeout = 120 * time.Second
)

func (i *Instance) httpIdleTimeout() time.Duration {
	if i.opts.HTTPIdleTimeout > 0 {
		return i.opts.HTTPIdleTimeout
	}
	return DefaultIdleTimeout
}

func (i *Instance) newHTTPServer(cfg *config.Config) *http.Server {
	return &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           i.Handler(),
		ReadHeaderTimeout: DefaultReadHeaderTimeout,
		IdleTimeout:       i.httpIdleTimeout(),
	}
}

// Serve runs the HTTP(S) server until ctx is canceled, closing active SSE
// streams and performing a bounded graceful shutdown of in-flight HTTP requests
// and background worker jobs.
func (i *Instance) Serve(ctx context.Context, tlsReload <-chan os.Signal) error {
	cfg := i.Config()
	srv := i.newHTTPServer(cfg)

	if cfg.TLSCertFile != "" {
		cert, err := loadTLSCertificate(cfg.TLSCertFile, cfg.TLSKeyFile)
		if err != nil {
			return fmt.Errorf("app: configure direct TLS: %w", err)
		}
		srv.TLSConfig = &tls.Config{
			MinVersion:     tls.VersionTLS12,
			GetCertificate: cert.getCertificate,
		}
		watchCtx, stop := context.WithCancel(ctx)
		watchDone := make(chan struct{})
		go func() {
			defer close(watchDone)
			cert.watch(watchCtx, tlsReload, i.logger)
		}()
		defer func() {
			stop()
			<-watchDone
		}()
	}

	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("app: listen on %s: %w", cfg.ListenAddr, err)
	}
	defer ln.Close()

	return i.serveHTTPServer(ctx, cfg, srv, ln)
}

func (i *Instance) serveListener(ctx context.Context, ln net.Listener) error {
	cfg := i.Config()
	return i.serveHTTPServer(ctx, cfg, i.newHTTPServer(cfg), ln)
}

func (i *Instance) serveHTTPServer(ctx context.Context, cfg *config.Config, srv *http.Server, ln net.Listener) error {
	metricsSrv, err := i.startMetricsServer(cfg)
	if err != nil {
		return err
	}

	errCh := make(chan error, 1)
	go func() {
		if srv.TLSConfig != nil {
			i.logger.Info("listening with TLS", "addr", ln.Addr().String())
			errCh <- srv.ServeTLS(ln, "", "")
			return
		}
		i.logger.Info("listening", "addr", ln.Addr().String())
		errCh <- srv.Serve(ln)
	}()

	var metricsErrCh <-chan error
	if metricsSrv != nil {
		metricsErrCh = metricsSrv.errCh
	}

	select {
	case err := <-errCh:
		var metricsErr error
		if metricsSrv != nil {
			drainCtx, cancel := context.WithTimeout(context.Background(), ShutdownGracePeriod)
			metricsErr = errors.Join(metricsSrv.shutdown(drainCtx), serveError(<-metricsSrv.errCh))
			cancel()
		}
		return errors.Join(serveError(err), metricsErr)
	case err := <-metricsErrCh:
		drainErr := i.drain(srv, nil)
		return errors.Join(serveError(err), drainErr, serveError(<-errCh))
	case <-ctx.Done():
		drainErr := i.drain(srv, metricsSrv)
		var metricsErr error
		if metricsSrv != nil {
			metricsErr = serveError(<-metricsSrv.errCh)
		}
		return errors.Join(drainErr, serveError(<-errCh), metricsErr)
	}
}

func serveError(err error) error {
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func (i *Instance) drain(srv *http.Server, metricsSrv *metricsServer) error {
	i.ready.Store(false)
	ctx, cancel := context.WithTimeout(context.Background(), ShutdownGracePeriod)
	defer cancel()
	i.logger.Info("shutting down outpost http server")

	metricsDone := make(chan error, 1)
	go func() {
		metricsDone <- metricsSrv.shutdown(ctx)
	}()

	if sampler := i.SystemSampler(); sampler != nil {
		sampler.Stop()
	}

	streamsDone := make(chan struct{})
	go func() {
		defer close(streamsDone)
		if hub := i.SSE(); hub != nil {
			hub.Shutdown()
		}
		if adminHub := i.AdminStream(); adminHub != nil {
			adminHub.Shutdown()
		}
		if mcpHandler := i.MCP(); mcpHandler != nil {
			mcpHandler.Shutdown()
		}
	}()
	jobsDone := make(chan error, 1)
	go func() {
		if mgr := i.Jobs(); mgr != nil {
			jobsDone <- mgr.Shutdown(ctx)
			return
		}
		jobsDone <- nil
	}()

	httpErr := srv.Shutdown(ctx)
	if httpErr != nil {
		_ = srv.Close()
		httpErr = fmt.Errorf("app: drain HTTP requests: %w", httpErr)
	}
	metricsErr := <-metricsDone
	<-streamsDone
	jobErr := <-jobsDone
	if jobErr != nil {
		jobErr = fmt.Errorf("app: drain jobs: %w", jobErr)
	}
	var mailErr error
	if svc := i.Mail(); svc != nil {
		if err := svc.Close(); err != nil {
			mailErr = fmt.Errorf("app: drain mail service: %w", err)
		}
	}
	var embeddingsErr error
	if svc := i.Embeddings(); svc != nil {
		if err := svc.Close(ctx); err != nil {
			embeddingsErr = fmt.Errorf("app: drain embeddings service: %w", err)
		}
	}
	return errors.Join(httpErr, metricsErr, jobErr, mailErr, embeddingsErr)
}

// Close marks the Instance not ready, shuts down SSE streams and background
// jobs cleanly, zeroizes in-memory keys, and closes the SQLite Store.
func (i *Instance) Close() error {
	i.ready.Store(false)

	i.mu.Lock()
	sampler := i.systemSampler
	hub := i.sseHub
	adminHub := i.adminStream
	mgr := i.jobsMgr
	cryptoSvc := i.cryptoSvc
	driveSvc := i.driveSvc
	mailSvc := i.mailSvc
	sharesSvc := i.sharesSvc
	webpushSvc := i.webpushSvc
	mobilepushSvc := i.mobilepushSvc
	pushCoord := i.pushCoord
	embeddingsSvc := i.embeddingsSvc
	store := i.store
	i.systemSampler = nil
	i.systemSvc = nil
	i.sseHub = nil
	i.adminStream = nil
	i.jobsMgr = nil
	i.cryptoSvc = nil
	i.authSvc = nil
	i.settingsSvc = nil
	i.providerOAuthSvc = nil
	i.driveSvc = nil
	i.calendarSvc = nil
	i.contactsSvc = nil
	i.tasksSvc = nil
	i.davHandler = nil
	i.syncConnSvc = nil
	i.mailSvc = nil
	i.mailerSvc = nil
	i.sharesSvc = nil
	i.webpushSvc = nil
	i.mobilepushSvc = nil
	i.pushCoord = nil
	i.embeddingsSvc = nil
	i.syncSvc = nil
	i.store = nil
	i.mu.Unlock()

	if sampler != nil {
		sampler.Stop()
	}

	if i.logTail != nil {
		i.logTail.SetOnEntry(nil)
	}
	if hub != nil {
		hub.Shutdown()
	}
	if adminHub != nil {
		adminHub.Shutdown()
	}
	if mcpHandler := i.MCP(); mcpHandler != nil {
		mcpHandler.Shutdown()
	}
	if mgr != nil {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = mgr.Shutdown(shutdownCtx)
		cancel()
	}
	var err error
	if embeddingsSvc != nil {
		stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		err = errors.Join(err, embeddingsSvc.Close(stopCtx))
		cancel()
	}
	if mailSvc != nil {
		err = errors.Join(err, mailSvc.Close())
	}
	if sharesSvc != nil {
		err = errors.Join(err, sharesSvc.Close())
	}
	if driveSvc != nil {
		err = errors.Join(err, driveSvc.Close())
	}
	if pushCoord != nil {
		pushCoord.Close()
	}
	if webpushSvc != nil {
		webpushSvc.Close()
	}
	if mobilepushSvc != nil {
		mobilepushSvc.Close()
	}
	if cryptoSvc != nil {
		cryptoSvc.Close()
	}
	if store != nil {
		err = errors.Join(err, store.Close())
	}
	return err
}

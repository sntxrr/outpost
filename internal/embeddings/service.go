package embeddings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/aihelper"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	// JobKindDrainDirty drains pending rows from embedding_dirty_items in
	// bounded batches under single-concurrency coordination.
	JobKindDrainDirty = "embeddings.drain_dirty"

	// JobKindBackfill performs resumable, slice-yielding background indexing
	// across all registered providers and promotes building indexes to active.
	JobKindBackfill = "embeddings.backfill"

	// JobKindSweepOrphans periodically cleans up unreferenced embedding chunks,
	// stray vec0 rows/tables, and orphaned dirty rows.
	JobKindSweepOrphans = "maintenance.sweep_embedding_orphans"

	// DefaultBatchSize is the number of items processed per bounded slice
	// (settled 16-32 range).
	DefaultBatchSize = 24

	// MaxBatchSize caps the per-slice item batch size.
	MaxBatchSize = 32

	// DefaultMaxChunksPerRequest bounds the number of chunks sent in one
	// external /v1/embeddings HTTP batch call.
	DefaultMaxChunksPerRequest = 32

	// DefaultBuiltInMaxChunksPerRequest bounds the number of chunks sent in one
	// loopback /v1/embeddings call to the built-in AI helper so low-core CPU
	// hosts match its 4 parallel slots without risking batch timeouts.
	DefaultBuiltInMaxChunksPerRequest = 4

	// DefaultBuiltInMaxCharsPerRequest bounds the total character (rune) budget
	// sent in one built-in AI helper batch request so dense multi-chunk content
	// (code, Markdown tables, URLs) splits cleanly into smaller requests. A
	// single chunk is always allowed even if it exceeds this budget.
	DefaultBuiltInMaxCharsPerRequest = 4800

	// DefaultDeferDelay is the defer backoff used when waiting for the single
	// embedding worker slot or local AI helper readiness.
	DefaultDeferDelay = 5 * time.Second

	remoteHostCheckTimeout = 5 * time.Second
)

var (
	// ErrProviderNotRegistered indicates no item-text Provider was registered
	// for a dirty item's ItemKind.
	ErrProviderNotRegistered = errors.New("embeddings: provider not registered")
	// ErrDuplicateProvider indicates a Provider for the same ItemKind was already registered.
	ErrDuplicateProvider = errors.New("embeddings: duplicate provider for item kind")
	// ErrHelperNotReady indicates the built-in AI helper has not reached StateReady yet.
	ErrHelperNotReady = errors.New("embeddings: built-in AI helper is not ready")

	errStaleGeneration = errors.New("embeddings: runtime configuration superseded")
)

var canonicalItemKinds = []ItemKind{
	ItemKindNote,
	ItemKindDrive,
	ItemKindMail,
}

// BackfillCursor is a deterministic, privacy-safe keyset cursor for scanning
// one ItemKind during resumable backfill.
type BackfillCursor struct {
	WorkspaceID string `json:"workspace_id,omitempty"`
	ItemID      string `json:"item_id,omitempty"`
}

// BackfillItem identifies one canonical eligible item discovered during backfill.
type BackfillItem struct {
	WorkspaceID string
	ItemID      string
}

// Provider supplies canonical text extraction and resumable backfill listing
// for one ItemKind (note, drive, or mail). Domain services register their
// providers on Service so the runtime worker and backfill coordinator operate
// uniformly across Notes, Drive, and Mail without rewriting runtime plumbing.
type Provider interface {
	// Kind returns the canonical ItemKind served by this provider.
	Kind() ItemKind

	// FetchText loads the current indexable text for (workspaceID, itemID).
	// Returns (text, true, nil) when the item exists and is eligible for
	// embedding, or ("", false, nil) when deleted, ineligible (for example
	// trashed, moved out of a Note Folder, or draft), or empty.
	FetchText(ctx context.Context, workspaceID, itemID string) (text string, eligible bool, err error)

	// ListBackfillBatch returns up to limit eligible items strictly after after,
	// ordered deterministically by (workspace_id ASC, item_id ASC) for indexID.
	// Providers should return all eligible items after the cursor (rather than
	// pre-filtering embedding_item_refs) so the coordinator's content-hash check
	// both skips unchanged items with zero embedding calls and refreshes items
	// edited while embeddings were disabled.
	ListBackfillBatch(ctx context.Context, indexID int64, after BackfillCursor, limit int) ([]BackfillItem, error)

	// HasUnembeddedItems reports whether at least one eligible item lacks an
	// embedding_item_refs row for indexID (or whether any eligible item exists
	// when indexID <= 0).
	HasUnembeddedItems(ctx context.Context, indexID int64) (bool, error)

	// CountEligibleItems returns the privacy-safe aggregate count of currently
	// eligible candidate items across all Workspaces for this ItemKind (matching
	// what ListBackfillBatch scans) for Admin model-switch and backfill estimates.
	CountEligibleItems(ctx context.Context) (int64, error)
}

// ReconfigureOptions customizes a live Service.Reconfigure call.
type ReconfigureOptions struct {
	// ModelPath optionally specifies the resolved filesystem path for
	// cfg.ModelFile in built-in mode (for example cfg.AIEmbeddingsModelPath()).
	// When empty, relative cfg.ModelFile values resolve inside ModelsDir (or
	// are used as-is when absolute or ModelsDir is empty).
	ModelPath string

	// ClearVectors, when true and transitioning to disabled mode, cancels
	// active embedding jobs and purges all embedding_indexes,
	// embedding_item_refs, embedding_chunks, embedding_dirty_items, and vec0
	// virtual tables so subsequent VACUUM/backups reclaim space. Ignored when
	// cfg.Mode() != config.AIEmbeddingsDisabled.
	ClearVectors bool
}

// ServiceOptions configures the runtime embeddings Service.
type ServiceOptions struct {
	DB          *db.Store
	Jobs        *jobs.Manager
	Config      config.AIEmbeddingsSettings
	ModelPath   string
	ModelsDir   string
	AdminStream *adminstream.Hub
	Clock       clock.Clock
	Logger      *slog.Logger

	// ProviderNetwork supplies optional DNS/dial/root-CA hooks for external
	// endpoints under Option B outbound rules.
	ProviderNetwork outbound.Network

	// LoadPrivateOrigins re-reads Admin-approved private origins on every
	// external call. When nil, Service reads sync_provider_settings from DB.
	LoadPrivateOrigins func(context.Context) ([]string, error)

	InteractiveTimeout  time.Duration
	ProbeTimeout        time.Duration
	BatchTimeout        time.Duration
	BatchSize           int
	MaxChunksPerRequest int
	MaxCharsPerRequest  int
	DeferDelay          time.Duration

	// AIStatusThrottleInterval sets the minimum interval between throttled
	// ai.status progress emissions (defaults to DefaultAIStatusThrottleInterval).
	AIStatusThrottleInterval time.Duration

	// Providers registers initial item-kind providers before Start.
	Providers []Provider

	// HTTPClient optionally overrides the HTTP client for external endpoints (tests).
	HTTPClient *http.Client
	// ModelDownloadClient optionally overrides the HTTP client used by
	// maintenance.download_ai_model (tests only). When nil, Service uses
	// outbound.Policy{Network: ProviderNetwork}.DownloadClient(...).
	ModelDownloadClient *http.Client
	// ModelCatalogOverride optionally replaces the curated catalog entries used
	// for model downloads and listing (tests only, never exposed in production).
	ModelCatalogOverride []CatalogModel
	// CustomizeHelper optionally customizes aihelper.Config in built-in mode (tests).
	CustomizeHelper func(*aihelper.Config)
	// ProbeAvailability optionally overrides host binary availability probing (tests).
	ProbeAvailability func() aihelper.Availability
	// NumCPU optionally overrides host CPU core count reporting (tests).
	NumCPU func() int
	// OnBackfillBatch is an optional test/observer callback invoked right after
	// a backfill slice persists its durable checkpoint.
	OnBackfillBatch func(BackfillCheckpoint)
	// StartupError and StartupErrorCode optionally surface a degraded startup
	// condition (for example an unreadable DB-stored API key) in Status().
	StartupError     string
	StartupErrorCode string
}

type runtimeSnapshot struct {
	generation              uint64
	genCancelCh             <-chan struct{}
	cfg                     config.AIEmbeddingsSettings
	modelPath               string
	mode                    config.AIEmbeddingsMode
	enabled                 bool
	model                   string
	profile                 ModelProfile
	supervisor              *aihelper.Supervisor
	externalClient          *Client
	verifiedDims            int
	needsDimProbe           bool
	backfillFreshScanNeeded bool
	helperStartFailed       bool
	statusError             string
	statusErrorCode         string
	started                 bool
	closed                  bool
	jobs                    *jobs.Manager
}

func (snap runtimeSnapshot) indexMatches(idx Index) bool {
	return idx.Model == snap.model &&
		idx.Quantization == QuantizationFloat32 &&
		similarityFloorsEqual(idx.SimilarityFloor, snap.profile.SimilarityFloor)
}

// Service coordinates the built-in AI helper supervisor or external
// OpenAI-compatible embeddings client, the SQLite vec0 vector store,
// single-concurrency dirty-item draining, resumable backfill, live
// reconfiguration, and interactive query embedding.
type Service struct {
	db                   *db.Store
	store                *Store
	clock                clock.Clock
	logger               *slog.Logger
	modelsDir            string
	adminStream          *adminstream.Hub
	aiStatusThrottle     time.Duration
	interactiveTimeout   time.Duration
	probeTimeout         time.Duration
	batchTimeout         time.Duration // explicit override; 0 uses mode-aware default
	batchSize            int
	maxChunksPerRequest  int // explicit override; 0 uses mode-aware default
	maxCharsPerRequest   int // explicit override; 0 uses mode-aware default
	deferDelay           time.Duration
	providerNetwork      outbound.Network
	loadPrivateOrigins   func(context.Context) ([]string, error)
	httpClient           *http.Client
	modelDownloadClient  *http.Client
	modelCatalogOverride []CatalogModel
	customizeHelper      func(*aihelper.Config)
	probeAvailability    func() aihelper.Availability
	numCPU               func() int
	onBackfillBatch      func(BackfillCheckpoint)

	// reconfigureMu serializes lifecycle transitions (Start, Reconfigure, Close)
	// so helper startup/shutdown, job cancellation, and SQLite state updates
	// never interleave out of order.
	reconfigureMu sync.Mutex

	// mu guards all mutable runtime configuration and worker coordination fields.
	mu                      sync.RWMutex
	generation              uint64
	genCancelCh             chan struct{}
	cfg                     config.AIEmbeddingsSettings
	modelPath               string
	mode                    config.AIEmbeddingsMode
	enabled                 bool
	model                   string
	profile                 ModelProfile
	supervisor              *aihelper.Supervisor
	externalClient          *Client
	jobs                    *jobs.Manager
	providers               map[ItemKind]Provider
	helperClient            *Client
	helperClientURL         string
	helperClientKey         string
	verifiedDims            int
	needsDimProbe           bool
	backfillFreshScanNeeded bool
	runtimeSynced           bool
	reEnabled               bool
	helperStartFailed       bool
	statusError             string
	statusErrorCode         string
	started                 bool
	closed                  bool
	helperRunCancel         context.CancelFunc
	jobsRegistered          bool
	workerDone              chan struct{}

	statusEmitMu        sync.Mutex
	lastAIStatusEmit    time.Time
	cachedAvailSet      bool
	cachedAvail         aihelper.Availability
	cachedEligibleGen   uint64
	cachedEligibleAt    time.Time
	cachedEligibleTotal int64
	cachedStatsGen      uint64
	cachedStatsAt       time.Time
	cachedStats         StoreStats

	workerBusy atomic.Bool
}

// NewService constructs a runtime embeddings Service without starting the
// local AI helper or enqueueing background jobs yet. Call RegisterJobs before
// starting jobs.Manager, then call Start.
func NewService(opts ServiceOptions) (*Service, error) {
	if opts.DB == nil {
		return nil, errors.New("embeddings: db store is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}

	interactiveTimeout := opts.InteractiveTimeout
	if interactiveTimeout <= 0 {
		interactiveTimeout = DefaultInteractiveTimeout
	}
	probeTimeout := opts.ProbeTimeout
	if probeTimeout <= 0 {
		probeTimeout = DefaultProbeTimeout
	}
	batchTimeout := opts.BatchTimeout
	if batchTimeout < 0 {
		batchTimeout = 0
	}
	batchSize := opts.BatchSize
	if batchSize <= 0 {
		batchSize = DefaultBatchSize
	}
	if batchSize > MaxBatchSize {
		batchSize = MaxBatchSize
	}
	maxChunks := opts.MaxChunksPerRequest
	if maxChunks < 0 {
		maxChunks = 0
	}
	maxChars := opts.MaxCharsPerRequest
	if maxChars < 0 {
		maxChars = 0
	}
	deferDelay := opts.DeferDelay
	if deferDelay <= 0 {
		deferDelay = DefaultDeferDelay
	}
	throttle := opts.AIStatusThrottleInterval
	if throttle <= 0 {
		throttle = DefaultAIStatusThrottleInterval
	}
	loadOrigins := opts.LoadPrivateOrigins
	if loadOrigins == nil {
		loadOrigins = defaultPrivateOriginsLoader(opts.DB)
	}

	normalizedCfg := normalizeSettings(opts.Config)
	if normalizedCfg.URL != "" && normalizedCfg.ModelFile != "" {
		return nil, errors.New("embeddings: url and model_file cannot both be set")
	}
	mode := normalizedCfg.Mode()
	enabled := mode != config.AIEmbeddingsDisabled
	model := strings.TrimSpace(normalizedCfg.EffectiveModel())
	modelsDir := strings.TrimSpace(opts.ModelsDir)
	modelPath := resolveModelPath(modelsDir, normalizedCfg, opts.ModelPath)
	profile := resolveProfileForMode(mode, modelPath, model)

	var catalogOverride []CatalogModel
	if len(opts.ModelCatalogOverride) > 0 {
		catalogOverride = append([]CatalogModel(nil), opts.ModelCatalogOverride...)
	}

	svc := &Service{
		db:                   opts.DB,
		store:                NewStore(opts.DB, clk),
		clock:                clk,
		logger:               logger,
		modelsDir:            modelsDir,
		adminStream:          opts.AdminStream,
		aiStatusThrottle:     throttle,
		interactiveTimeout:   interactiveTimeout,
		probeTimeout:         probeTimeout,
		batchTimeout:         batchTimeout,
		batchSize:            batchSize,
		maxChunksPerRequest:  maxChunks,
		maxCharsPerRequest:   maxChars,
		deferDelay:           deferDelay,
		providerNetwork:      opts.ProviderNetwork,
		loadPrivateOrigins:   loadOrigins,
		httpClient:           opts.HTTPClient,
		modelDownloadClient:  opts.ModelDownloadClient,
		modelCatalogOverride: catalogOverride,
		customizeHelper:      opts.CustomizeHelper,
		probeAvailability:    opts.ProbeAvailability,
		numCPU:               opts.NumCPU,
		onBackfillBatch:      opts.OnBackfillBatch,
		generation:           1,
		genCancelCh:          make(chan struct{}),
		cfg:                  normalizedCfg,
		modelPath:            modelPath,
		mode:                 mode,
		enabled:              enabled,
		model:                model,
		profile:              profile,
		statusError:          strings.TrimSpace(opts.StartupError),
		statusErrorCode:      strings.TrimSpace(opts.StartupErrorCode),
		jobs:                 opts.Jobs,
		providers:            make(map[ItemKind]Provider),
	}

	for _, p := range opts.Providers {
		if err := svc.RegisterProvider(p); err != nil {
			return nil, err
		}
	}

	switch mode {
	case config.AIEmbeddingsDisabled:
		// Disabled: no helper supervisor and no HTTP client.
	case config.AIEmbeddingsBuiltIn:
		if model == "" {
			return nil, errors.New("embeddings: effective model name is required in built-in mode")
		}
		sup, err := svc.newHelperSupervisor(modelPath, normalizedCfg.Threads, profile, svc.generation)
		if err != nil {
			return nil, fmt.Errorf("embeddings: init ai helper supervisor: %w", err)
		}
		svc.supervisor = sup

	case config.AIEmbeddingsExternal:
		client, err := svc.newExternalClient(normalizedCfg, model, profile)
		if err != nil {
			return nil, fmt.Errorf("embeddings: init external client: %w", err)
		}
		svc.externalClient = client
	default:
		return nil, fmt.Errorf("embeddings: unsupported mode %q", mode)
	}

	return svc, nil
}

func normalizeSettings(cfg config.AIEmbeddingsSettings) config.AIEmbeddingsSettings {
	cfg.URL = strings.TrimSpace(cfg.URL)
	cfg.ModelFile = strings.TrimSpace(cfg.ModelFile)
	cfg.Model = strings.TrimSpace(cfg.Model)
	return cfg
}

func resolveModelPath(modelsDir string, cfg config.AIEmbeddingsSettings, explicitPath string) string {
	if cfg.Mode() != config.AIEmbeddingsBuiltIn {
		return ""
	}
	if p := strings.TrimSpace(explicitPath); p != "" {
		return filepath.Clean(p)
	}
	mf := strings.TrimSpace(cfg.ModelFile)
	if mf == "" {
		return ""
	}
	if filepath.IsAbs(mf) || modelsDir == "" {
		return filepath.Clean(mf)
	}
	return filepath.Join(modelsDir, filepath.Clean(mf))
}

func resolveProfileForMode(mode config.AIEmbeddingsMode, modelPath, model string) ModelProfile {
	switch mode {
	case config.AIEmbeddingsBuiltIn:
		return ResolveModelProfile(modelPath, model)
	case config.AIEmbeddingsExternal:
		return ResolveModelProfile(model)
	default:
		return GenericModelProfile()
	}
}

func (s *Service) newHelperSupervisor(modelPath string, threads int, profile ModelProfile, gen uint64) (*aihelper.Supervisor, error) {
	helperCfg := aihelper.Config{
		Enabled:    true,
		ModelFile:  modelPath,
		Threads:    threads,
		CtxSize:    profile.HelperCtxSize,
		BatchSize:  profile.HelperBatchSize,
		UBatchSize: profile.HelperUBatchSize,
		Logger:     logging.WithSubsystem(s.logger, "aihelper"),
		Clock:      s.clock,
	}
	if s.numCPU != nil {
		helperCfg.NumCPU = s.numCPU
	}
	if s.customizeHelper != nil {
		s.customizeHelper(&helperCfg)
	}
	userOnEvent := helperCfg.OnEvent
	helperCfg.OnEvent = func(ev aihelper.Event) {
		s.onHelperEvent(gen, ev)
		if userOnEvent != nil {
			userOnEvent(ev)
		}
	}
	return aihelper.New(helperCfg)
}

func (s *Service) batchTimeoutForMode(mode config.AIEmbeddingsMode) time.Duration {
	if s.batchTimeout > 0 {
		return s.batchTimeout
	}
	if mode == config.AIEmbeddingsBuiltIn {
		return DefaultBuiltInBatchTimeout
	}
	return DefaultBatchTimeout
}

func (s *Service) requestBatchLimits(mode config.AIEmbeddingsMode) (maxChunks, maxChars int) {
	maxChunks = s.maxChunksPerRequest
	if maxChunks <= 0 {
		if mode == config.AIEmbeddingsBuiltIn {
			maxChunks = DefaultBuiltInMaxChunksPerRequest
		} else {
			maxChunks = DefaultMaxChunksPerRequest
		}
	}
	maxChars = s.maxCharsPerRequest
	if maxChars <= 0 && mode == config.AIEmbeddingsBuiltIn {
		maxChars = DefaultBuiltInMaxCharsPerRequest
	}
	return maxChunks, maxChars
}

func (s *Service) newExternalClient(cfg config.AIEmbeddingsSettings, model string, profile ModelProfile) (*Client, error) {
	return NewClient(ClientOptions{
		BaseURL:            cfg.URL,
		Model:              model,
		Profile:            &profile,
		APIKey:             cfg.APIKey,
		InteractiveTimeout: s.interactiveTimeout,
		ProbeTimeout:       s.probeTimeout,
		BatchTimeout:       s.batchTimeoutForMode(config.AIEmbeddingsExternal),
		LoadPrivateOrigins: s.loadPrivateOrigins,
		Network:            s.providerNetwork,
		HTTPClient:         s.httpClient,
	})
}

func defaultPrivateOriginsLoader(store *db.Store) func(context.Context) ([]string, error) {
	return func(ctx context.Context) ([]string, error) {
		row, err := store.Queries().GetSyncProviderSettings(ctx)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		raw := strings.TrimSpace(row.PrivateOriginsJson)
		if raw == "" {
			return nil, nil
		}
		var origins []string
		if err := json.Unmarshal([]byte(raw), &origins); err != nil {
			return nil, err
		}
		return origins, nil
	}
}

func (s *Service) snapshot() runtimeSnapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return runtimeSnapshot{
		generation:              s.generation,
		genCancelCh:             s.genCancelCh,
		cfg:                     s.cfg,
		modelPath:               s.modelPath,
		mode:                    s.mode,
		enabled:                 s.enabled,
		model:                   s.model,
		profile:                 s.profile,
		supervisor:              s.supervisor,
		externalClient:          s.externalClient,
		verifiedDims:            s.verifiedDims,
		needsDimProbe:           s.needsDimProbe,
		backfillFreshScanNeeded: s.backfillFreshScanNeeded,
		helperStartFailed:       s.helperStartFailed,
		statusError:             s.statusError,
		statusErrorCode:         s.statusErrorCode,
		started:                 s.started,
		closed:                  s.closed,
		jobs:                    s.jobs,
	}
}

func (s *Service) isGenerationCurrent(gen uint64) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return !s.closed && s.generation == gen
}

func (s *Service) withGenerationCancel(ctx context.Context, snap runtimeSnapshot) (context.Context, context.CancelFunc) {
	workCtx, cancel := context.WithCancel(ctx)
	if snap.genCancelCh == nil {
		return workCtx, cancel
	}
	go func() {
		select {
		case <-snap.genCancelCh:
			cancel()
		case <-workCtx.Done():
		}
	}()
	return workCtx, cancel
}

// Generation returns the monotonic reconfiguration generation counter.
func (s *Service) Generation() uint64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.generation
}

// Store returns the underlying SQLite vec0 Store.
func (s *Service) Store() *Store { return s.store }

// Mode returns whether embeddings are disabled, built_in, or external.
func (s *Service) Mode() config.AIEmbeddingsMode {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.mode
}

// Enabled reports whether semantic search embeddings are configured.
func (s *Service) Enabled() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.enabled
}

// IsOperational reports whether embeddings are enabled and ready to schedule
// work (excluding built-in instances whose AI helper failed to start).
func (s *Service) IsOperational() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.enabled && !s.helperStartFailed && !s.closed
}

// Model returns the effective configured embedding model name, or empty when disabled.
func (s *Service) Model() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.model
}

// Profile returns the resolved prompt, chunking, similarity-floor, and helper
// profile for the active embedding model.
func (s *Service) Profile() ModelProfile {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.profile
}

// HelperStatus returns the current snapshot of the built-in AI helper
// supervisor, or a StateDisabled snapshot when not in built-in mode.
func (s *Service) HelperStatus() aihelper.Status {
	s.mu.RLock()
	sup := s.supervisor
	s.mu.RUnlock()
	if sup == nil {
		return aihelper.Status{State: aihelper.StateDisabled}
	}
	return sup.Status()
}

// RegisterProvider attaches an ItemKind text fetcher and backfill lister to
// the runtime service.
func (s *Service) RegisterProvider(p Provider) error {
	if p == nil {
		return errors.New("embeddings: provider is required")
	}
	kind := p.Kind()
	if !kind.Valid() {
		return fmt.Errorf("%w: %q", ErrInvalidItemKind, kind)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.providers[kind]; exists {
		return fmt.Errorf("%w: %s", ErrDuplicateProvider, kind)
	}
	s.providers[kind] = p
	return nil
}

func (s *Service) providerFor(kind ItemKind) (Provider, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	p, ok := s.providers[kind]
	return p, ok
}

func (s *Service) orderedProviders() []Provider {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Provider, 0, len(s.providers))
	for _, kind := range canonicalItemKinds {
		if p, ok := s.providers[kind]; ok {
			out = append(out, p)
		}
	}
	return out
}

// RegisterJobs registers the dirty-item drain worker, resumable backfill
// coordinator, and periodic orphan sweep job on mgr (PoolMaintenance).
func (s *Service) RegisterJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return errors.New("embeddings: jobs manager is required")
	}
	s.mu.Lock()
	if s.jobsRegistered {
		s.mu.Unlock()
		return nil
	}
	s.jobs = mgr
	s.jobsRegistered = true
	s.mu.Unlock()

	if err := mgr.Register(JobKindDrainDirty, jobs.PoolMaintenance, s.handleDrainDirtyJob); err != nil {
		return fmt.Errorf("embeddings: register %s: %w", JobKindDrainDirty, err)
	}
	if err := mgr.Register(JobKindBackfill, jobs.PoolMaintenance, s.handleBackfillJob); err != nil {
		return fmt.Errorf("embeddings: register %s: %w", JobKindBackfill, err)
	}
	if err := mgr.Register(JobKindSweepOrphans, jobs.PoolMaintenance, s.handleSweepOrphansJob); err != nil {
		return fmt.Errorf("embeddings: register %s: %w", JobKindSweepOrphans, err)
	}
	if err := mgr.Register(JobKindDownloadModel, jobs.PoolMaintenance, s.handleDownloadModelJob); err != nil {
		return fmt.Errorf("embeddings: register %s: %w", JobKindDownloadModel, err)
	}
	if err := mgr.SchedulePeriodic(jobs.PeriodicSpec{
		Kind:        JobKindSweepOrphans,
		Pool:        jobs.PoolMaintenance,
		Interval:    jobs.DailyPruningInterval,
		DedupeKey:   "daily:" + JobKindSweepOrphans,
		MaxAttempts: 3,
	}); err != nil {
		return fmt.Errorf("embeddings: schedule %s: %w", JobKindSweepOrphans, err)
	}
	return nil
}

// SyncRuntimeState synchronizes embedding_runtime_state.enabled in SQLite with
// the current configuration and records whether embeddings transitioned from
// disabled to enabled. Callers should invoke this before starting background
// job workers so leftover jobs never fire gated SQL triggers when embeddings
// are disabled. Safe to call more than once.
func (s *Service) SyncRuntimeState(ctx context.Context) error {
	s.mu.Lock()
	if s.runtimeSynced {
		s.mu.Unlock()
		return nil
	}
	enabled := s.enabled && !s.helperStartFailed
	s.mu.Unlock()

	prev, err := s.store.GetRuntimeState(ctx)
	if err != nil {
		return fmt.Errorf("embeddings: read previous runtime state: %w", err)
	}
	if err := s.store.SetEnabled(ctx, enabled); err != nil {
		return fmt.Errorf("embeddings: update runtime state: %w", err)
	}

	s.mu.Lock()
	if !s.runtimeSynced {
		s.reEnabled = !prev.Enabled && enabled
		if s.reEnabled {
			s.backfillFreshScanNeeded = true
		}
		s.runtimeSynced = true
	}
	s.mu.Unlock()
	return nil
}

// Start synchronizes embedding_runtime_state in SQLite (if not already synced),
// starts the built-in AI helper only in built-in mode (degrading cleanly to
// FTS5-only if prerequisites such as llama-server or model_file are missing),
// logs a structured startup warning when an external URL targets a public
// remote host, and enqueues startup backfill or dirty-item draining when needed.
func (s *Service) Start(ctx context.Context) error {
	s.reconfigureMu.Lock()
	defer s.reconfigureMu.Unlock()

	if err := s.SyncRuntimeState(ctx); err != nil {
		return err
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errors.New("embeddings: service is closed")
	}
	if s.started {
		s.mu.Unlock()
		return nil
	}
	s.started = true
	s.mu.Unlock()

	snap := s.snapshot()
	if !snap.enabled {
		return nil
	}

	s.hydrateBuildingDims(ctx, snap)

	switch snap.mode {
	case config.AIEmbeddingsBuiltIn:
		// Supervisor.Start expects a long-lived service context rather than a
		// short startup-timeout context because cancelling it stops llama-server.
		runCtx, cancel := context.WithCancel(context.Background())
		s.mu.Lock()
		s.helperRunCancel = cancel
		sup := s.supervisor
		s.mu.Unlock()
		if sup == nil {
			cancel()
			s.markHelperStartFailed(ctx, errors.New("built-in AI helper not initialized"), "helper")
			return nil
		}
		if err := sup.Start(runCtx); err != nil {
			cancel()
			s.markHelperStartFailed(ctx, err, "helper")
			return nil
		}

	case config.AIEmbeddingsExternal:
		s.logRemotePublicHostWarning(ctx, snap.mode, snap.externalClient)
	}

	if err := s.enqueueStartupWork(ctx); err != nil {
		return err
	}
	return nil
}

func (s *Service) hydrateBuildingDims(ctx context.Context, snap runtimeSnapshot) {
	// If a building index already exists for the configured model and profile
	// (e.g. an interrupted dimension-change or profile-upgrade rebuild), record
	// its dimensions so ActiveIndex stays FTS5-only until that building index
	// promotes.
	indexes, err := s.store.ListIndexes(ctx)
	if err != nil {
		return
	}
	for _, idx := range indexes {
		if idx.Status == IndexStatusBuilding && snap.indexMatches(idx) {
			s.mu.Lock()
			if s.generation == snap.generation {
				s.verifiedDims = idx.Dimensions
			}
			s.mu.Unlock()
			return
		}
	}
}

func (s *Service) markHelperStartFailed(ctx context.Context, err error, reason string) {
	code, msg := classifyHelperStartError(err)
	s.mu.Lock()
	s.supervisor = nil
	s.helperRunCancel = nil
	s.helperStartFailed = true
	s.statusError = msg
	s.statusErrorCode = code
	mode := s.mode
	s.mu.Unlock()

	// Degrade cleanly to FTS5-only so a missing helper binary or model file
	// never prevents Mail, Drive, or the rest of the Instance from starting or
	// reloading. Flip enabled=0 so gated triggers do not accumulate dirty rows.
	_ = s.store.SetEnabled(ctx, false)
	s.logger.WarnContext(ctx, "built-in AI helper failed to start; semantic search disabled (falling back to FTS5)",
		"embeddings_mode", string(mode),
		"built_in_helper_unavailable", true,
		"error_code", code,
		"error_summary", msg,
	)
	s.emitAIStatus(ctx, reason, nil, true)
}

func (s *Service) logRemotePublicHostWarning(ctx context.Context, mode config.AIEmbeddingsMode, client *Client) {
	if client == nil {
		return
	}
	checkCtx, cancel := withBoundedTimeout(ctx, remoteHostCheckTimeout)
	isRemote, err := client.IsRemotePublicHost(checkCtx)
	cancel()
	if err != nil {
		s.logger.WarnContext(ctx, "could not verify whether external embeddings endpoint is a public remote host",
			"error_summary", logging.SummarizeError(err.Error(), "embeddings host check failed"),
		)
	} else if isRemote {
		s.logger.WarnContext(ctx, "ai.embeddings.url targets a public remote host; Note, Drive, and Email text will leave this Instance to the remote embedding API",
			"remote_ai_privacy_warning", true,
			"embeddings_mode", string(mode),
		)
	}
}

// Reconfigure transitions the live embeddings Service across Off, Built-in, and
// External modes without restarting Outpost. It is thread-safe, serialized
// against Start/Close/concurrent Reconfigure calls, advances the monotonic
// generation counter so any in-flight worker aborts cleanly without writing
// stale vectors, cooperatively cancels superseded backfill/drain jobs, starts,
// stops, or restarts aihelper.Supervisor as needed, updates
// embedding_runtime_state.enabled, optionally purges all vectors on disable
// (opts.ClearVectors), degrades gracefully to FTS5-only when a built-in model
// file or binary is missing, enqueues backfill on enable or model switches, and
// emits a privacy-safe ai.status Admin SSE event.
//
// Note for HTTP callers: when a built-in model file or llama-server binary is
// missing on disk, Reconfigure degrades gracefully to FTS5-only and returns nil
// so runtime config reloads never fail; inspect Status() afterwards to report
// degraded runtime state and error details to Admins.
func (s *Service) Reconfigure(ctx context.Context, cfg config.AIEmbeddingsSettings, opts ReconfigureOptions) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	s.reconfigureMu.Lock()
	defer s.reconfigureMu.Unlock()

	if err := ctx.Err(); err != nil {
		return err
	}

	old := s.snapshot()
	if old.closed {
		return errors.New("embeddings: service is closed")
	}

	newCfg := normalizeSettings(cfg)
	if newCfg.URL != "" && newCfg.ModelFile != "" {
		return errors.New("embeddings: url and model_file cannot both be set")
	}
	newMode := newCfg.Mode()
	newEnabled := newMode != config.AIEmbeddingsDisabled
	newModel := strings.TrimSpace(newCfg.EffectiveModel())
	newModelPath := resolveModelPath(s.modelsDir, newCfg, opts.ModelPath)
	newProfile := resolveProfileForMode(newMode, newModelPath, newModel)

	if newMode == config.AIEmbeddingsBuiltIn && newModel == "" {
		return errors.New("embeddings: effective model name is required in built-in mode")
	}

	// Validate and build any new external client BEFORE mutating live state so
	// an invalid external configuration leaves the running service untouched.
	var newExternalClient *Client
	if newMode == config.AIEmbeddingsExternal {
		if old.mode == config.AIEmbeddingsExternal &&
			old.cfg.URL == newCfg.URL &&
			old.model == newModel &&
			old.cfg.APIKey == newCfg.APIKey &&
			old.profile == newProfile &&
			old.externalClient != nil {
			newExternalClient = old.externalClient
		} else {
			client, err := s.newExternalClient(newCfg, newModel, newProfile)
			if err != nil {
				return fmt.Errorf("embeddings: init external client: %w", err)
			}
			newExternalClient = client
		}
	}

	modeChanged := old.mode != newMode
	modelChanged := old.model != newModel || old.profile != newProfile
	modelPathChanged := old.modelPath != newModelPath
	urlChanged := old.cfg.URL != newCfg.URL
	apiKeyChanged := old.cfg.APIKey != newCfg.APIKey
	threadsChanged := old.cfg.Threads != newCfg.Threads
	clearVectors := newMode == config.AIEmbeddingsDisabled && opts.ClearVectors
	helperRestartNeeded := newMode == config.AIEmbeddingsBuiltIn &&
		(old.mode != config.AIEmbeddingsBuiltIn || modelPathChanged || threadsChanged || old.helperStartFailed || old.supervisor == nil)
	configChanged := modeChanged || modelChanged || modelPathChanged || urlChanged || apiKeyChanged || threadsChanged || helperRestartNeeded

	if !configChanged && !clearVectors {
		return nil
	}

	// Step 1: Request cooperative cancellation on queued/running embedding jobs
	// BEFORE bumping generation so running jobs transition to StatusCancelled
	// cleanly once interrupted.
	var waiters []<-chan struct{}
	if old.jobs != nil {
		var cerr error
		waiters, cerr = old.jobs.RequestCancelActiveByKinds(ctx, JobKindBackfill, JobKindDrainDirty)
		if cerr != nil {
			if newExternalClient != nil && newExternalClient != old.externalClient {
				newExternalClient.CloseIdleConnections()
			}
			return fmt.Errorf("embeddings: cancel active jobs: %w", cerr)
		}
	}

	// Step 2: Atomically advance the generation, close the old generation cancel
	// channel (interrupting any in-flight HTTP calls immediately), detach old
	// runtime resources, and publish the new configuration snapshot.
	var (
		newGen            uint64
		stopSup           *aihelper.Supervisor
		stopHelperCancel  context.CancelFunc
		closeHelperClient *Client
		closeExtClient    *Client
	)
	s.mu.Lock()
	s.generation++
	newGen = s.generation
	if s.genCancelCh != nil {
		close(s.genCancelCh)
	}
	s.genCancelCh = make(chan struct{})

	if s.supervisor != nil && (newMode != config.AIEmbeddingsBuiltIn || helperRestartNeeded) {
		stopSup = s.supervisor
		stopHelperCancel = s.helperRunCancel
		s.supervisor = nil
		s.helperRunCancel = nil
	}
	if s.helperClient != nil && (newMode != config.AIEmbeddingsBuiltIn || helperRestartNeeded || modelChanged) {
		closeHelperClient = s.helperClient
		s.helperClient = nil
		s.helperClientURL = ""
		s.helperClientKey = ""
	}
	if s.externalClient != nil && s.externalClient != newExternalClient {
		closeExtClient = s.externalClient
	}

	s.cfg = newCfg
	s.modelPath = newModelPath
	s.mode = newMode
	s.enabled = newEnabled
	s.model = newModel
	s.profile = newProfile
	s.externalClient = newExternalClient
	s.helperStartFailed = false
	s.statusError = ""
	s.statusErrorCode = ""
	s.runtimeSynced = true
	s.reEnabled = !old.enabled && newEnabled
	if !old.enabled && newEnabled {
		// Force a full rescan from the beginning so items edited while gated
		// triggers were off are not skipped by a pre-disable backfill cursor.
		s.backfillFreshScanNeeded = true
	} else if !newEnabled {
		s.backfillFreshScanNeeded = false
	}
	if modeChanged || modelChanged || modelPathChanged || urlChanged || !newEnabled || clearVectors {
		s.verifiedDims = 0
	}
	s.needsDimProbe = !modeChanged && !modelChanged && (urlChanged || modelPathChanged) && newEnabled
	jobsMgr := s.jobs
	s.mu.Unlock()

	s.invalidateStatusCaches()

	// Guarantee detached resources are always torn down even if an error occurs
	// during job drainage or SQLite updates so llama-server can never orphan.
	cleanupDetached := func() {
		if stopHelperCancel != nil {
			stopHelperCancel()
			stopHelperCancel = nil
		}
		if stopSup != nil {
			stopCtx, stopCancel := context.WithTimeout(context.Background(), aihelper.DefaultShutdownTimeout+2*time.Second)
			if err := stopSup.Stop(stopCtx); err != nil {
				s.logger.WarnContext(stopCtx, "built-in AI helper stop returned error during reconfigure",
					"error_summary", logging.SummarizeError(err.Error(), "ai helper stop failed"),
				)
			}
			stopCancel()
			stopSup = nil
		}
		if closeHelperClient != nil {
			closeHelperClient.CloseIdleConnections()
			closeHelperClient = nil
		}
		if closeExtClient != nil {
			closeExtClient.CloseIdleConnections()
			closeExtClient = nil
		}
	}
	defer cleanupDetached()

	// Once Step 2 has committed the new config in memory, detach from caller
	// cancellation under a bounded timeout so an HTTP disconnect or proxy
	// timeout never leaves a half-applied state or orphaned helper process.
	applyCtx, cancelApply := context.WithTimeout(context.WithoutCancel(ctx), aihelper.DefaultShutdownTimeout+15*time.Second)
	defer cancelApply()

	// Step 3: Wait for cancelled running jobs and any in-flight worker goroutine
	// to exit completely before tearing down helpers, clearing vectors, or
	// enqueueing replacement jobs (preventing DedupeKey collisions).
	if err := jobs.WaitDone(applyCtx, waiters); err != nil {
		return err
	}
	if jobsMgr != nil {
		moreWaiters, cerr := jobsMgr.RequestCancelActiveByKinds(applyCtx, JobKindBackfill, JobKindDrainDirty)
		if cerr != nil {
			return fmt.Errorf("embeddings: drain remaining active jobs: %w", cerr)
		}
		if err := jobs.WaitDone(applyCtx, moreWaiters); err != nil {
			return err
		}
	}
	if err := s.waitWorkerIdle(applyCtx); err != nil {
		return err
	}

	// Step 4: Stop superseded supervisor (SIGTERM -> SIGKILL + API key file
	// cleanup) and close idle keep-alive connections outside s.mu before
	// starting any replacement helper or mutating vector tables.
	cleanupDetached()

	// Step 5: Apply target mode state, SQLite runtime_state, optional vector
	// purge, helper startup, and backfill scheduling.
	switch newMode {
	case config.AIEmbeddingsDisabled:
		if err := s.store.SetEnabled(applyCtx, false); err != nil {
			return fmt.Errorf("embeddings: disable runtime state: %w", err)
		}
		if clearVectors {
			if _, err := s.store.ClearAllVectors(applyCtx); err != nil {
				return fmt.Errorf("embeddings: clear vectors on disable: %w", err)
			}
		}
		s.emitAIStatus(applyCtx, "reconfigure", nil, true)
		return nil

	case config.AIEmbeddingsBuiltIn:
		if helperRestartNeeded {
			newSup, err := s.newHelperSupervisor(newModelPath, newCfg.Threads, newProfile, newGen)
			if err != nil {
				s.markHelperStartFailed(applyCtx, err, "reconfigure")
				return nil
			}
			if old.started {
				runCtx, runCancel := context.WithCancel(context.Background())
				s.mu.Lock()
				s.supervisor = newSup
				s.helperRunCancel = runCancel
				s.mu.Unlock()
				if err := newSup.Start(runCtx); err != nil {
					runCancel()
					s.markHelperStartFailed(applyCtx, err, "reconfigure")
					return nil
				}
			} else {
				s.mu.Lock()
				s.supervisor = newSup
				s.mu.Unlock()
			}
		}
		if err := s.store.SetEnabled(applyCtx, true); err != nil {
			return fmt.Errorf("embeddings: enable runtime state: %w", err)
		}
		if old.started {
			snap := s.snapshot()
			if modeChanged || modelChanged || modelPathChanged {
				s.hydrateBuildingDims(applyCtx, snap)
			}
			if err := s.schedulePostReconfigureWork(applyCtx, !old.enabled || modeChanged || modelChanged || modelPathChanged || old.helperStartFailed); err != nil {
				return err
			}
		}
		s.emitAIStatus(applyCtx, "reconfigure", nil, true)
		return nil

	case config.AIEmbeddingsExternal:
		if err := s.store.SetEnabled(applyCtx, true); err != nil {
			return fmt.Errorf("embeddings: enable runtime state: %w", err)
		}
		if old.started {
			snap := s.snapshot()
			if modeChanged || urlChanged {
				s.logRemotePublicHostWarning(applyCtx, snap.mode, snap.externalClient)
			}
			if modeChanged || modelChanged || urlChanged {
				s.hydrateBuildingDims(applyCtx, snap)
			}
			if err := s.schedulePostReconfigureWork(applyCtx, !old.enabled || modeChanged || modelChanged || urlChanged); err != nil {
				return err
			}
		}
		s.emitAIStatus(applyCtx, "reconfigure", nil, true)
		return nil

	default:
		return fmt.Errorf("embeddings: unsupported mode %q", newMode)
	}
}

func (s *Service) schedulePostReconfigureWork(ctx context.Context, forceBackfill bool) error {
	snap := s.snapshot()
	if !snap.enabled || snap.helperStartFailed || snap.jobs == nil {
		return nil
	}

	dirty, err := s.store.ListDirtyItems(ctx, 1)
	if err != nil {
		return fmt.Errorf("embeddings: inspect pending dirty items after reconfigure: %w", err)
	}
	if len(dirty) > 0 {
		if err := s.WakeDirtyWorker(ctx); err != nil {
			return fmt.Errorf("embeddings: wake dirty worker after reconfigure: %w", err)
		}
	}

	if forceBackfill {
		if len(s.orderedProviders()) > 0 {
			if err := s.EnqueueBackfill(ctx); err != nil {
				return fmt.Errorf("embeddings: enqueue backfill after reconfigure: %w", err)
			}
		}
		return nil
	}

	needsBackfill, err := s.needsStartupBackfill(ctx)
	if err != nil {
		return fmt.Errorf("embeddings: check backfill after reconfigure: %w", err)
	}
	if needsBackfill {
		if err := s.EnqueueBackfill(ctx); err != nil {
			return fmt.Errorf("embeddings: enqueue backfill after reconfigure: %w", err)
		}
	}
	return nil
}

func shutdownContext(parent context.Context) (context.Context, context.CancelFunc) {
	if parent != nil {
		if _, hasDeadline := parent.Deadline(); hasDeadline {
			return parent, func() {}
		}
	}
	return context.WithTimeout(context.Background(), aihelper.DefaultShutdownTimeout+2*time.Second)
}

func (s *Service) enqueueStartupWork(ctx context.Context) error {
	snap := s.snapshot()
	if !snap.enabled || snap.helperStartFailed || snap.jobs == nil {
		return nil
	}

	// Resume draining any dirty rows persisted before a prior shutdown/crash.
	dirty, err := s.store.ListDirtyItems(ctx, 1)
	if err != nil {
		return fmt.Errorf("embeddings: inspect pending dirty items on startup: %w", err)
	}
	if len(dirty) > 0 {
		if err := s.WakeDirtyWorker(ctx); err != nil {
			return fmt.Errorf("embeddings: wake dirty worker on startup: %w", err)
		}
	}

	needsBackfill, err := s.needsStartupBackfill(ctx)
	if err != nil {
		return fmt.Errorf("embeddings: check startup backfill: %w", err)
	}
	if needsBackfill {
		if err := s.EnqueueBackfill(ctx); err != nil {
			return fmt.Errorf("embeddings: enqueue startup backfill: %w", err)
		}
	}
	return nil
}

func (s *Service) needsStartupBackfill(ctx context.Context) (bool, error) {
	s.mu.RLock()
	reEnabled := s.reEnabled
	s.mu.RUnlock()

	snap := s.snapshot()
	if !snap.enabled || snap.helperStartFailed {
		return false, nil
	}

	providers := s.orderedProviders()
	if len(providers) == 0 {
		return false, nil
	}

	// Re-enabling embeddings after a disabled period requires a full backfill
	// scan so items edited while gated triggers were off get re-embedded.
	if reEnabled {
		return true, nil
	}

	// Resume any interrupted building index (model switch, profile upgrade, or
	// dimension change).
	indexes, err := s.store.ListIndexes(ctx)
	if err != nil {
		return false, err
	}
	for _, idx := range indexes {
		if idx.Status == IndexStatusBuilding && snap.indexMatches(idx) {
			return true, nil
		}
	}

	active, hasActive, err := s.store.GetActiveIndex(ctx)
	if err != nil {
		return false, err
	}
	// Fresh install, restored DB with empty vectors, model switch across
	// restart, or profile upgrade (e.g., Stage 1 external nomic/bge/minilm
	// index created with 0.30 floor before per-model profiles shipped) all
	// require a clean background rebuild.
	if !hasActive || !snap.indexMatches(active) {
		return true, nil
	}

	for _, p := range providers {
		unembedded, err := p.HasUnembeddedItems(ctx, active.ID)
		if err != nil {
			return false, fmt.Errorf("check unembedded %s items: %w", p.Kind(), err)
		}
		if unembedded {
			return true, nil
		}
	}
	return false, nil
}

// Close stops the built-in AI helper (if running) and closes idle keep-alive
// HTTP connections. Safe to call multiple times.
func (s *Service) Close(ctx context.Context) error {
	s.reconfigureMu.Lock()
	defer s.reconfigureMu.Unlock()

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	s.generation++
	if s.genCancelCh != nil {
		close(s.genCancelCh)
		s.genCancelCh = nil
	}
	cancel := s.helperRunCancel
	s.helperRunCancel = nil
	sup := s.supervisor
	hc := s.helperClient
	s.helperClient = nil
	s.helperClientURL = ""
	s.helperClientKey = ""
	ec := s.externalClient
	s.externalClient = nil
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}

	var err error
	if sup != nil {
		stopCtx, stopCancel := shutdownContext(ctx)
		defer stopCancel()
		if stopErr := sup.Stop(stopCtx); stopErr != nil {
			err = errors.Join(err, stopErr)
		}
	}
	if hc != nil {
		hc.CloseIdleConnections()
	}
	if ec != nil {
		ec.CloseIdleConnections()
	}
	return err
}

// ActiveIndex returns the currently active embedding index ONLY when embeddings
// are enabled and the active index matches the currently configured model (and
// float32 quantization). During a model switch across restart or live
// Reconfigure, this returns (Index{}, false, nil) until the new index finishes
// backfilling and promotes.
func (s *Service) ActiveIndex(ctx context.Context) (Index, bool, error) {
	return s.activeIndexForSnapshot(ctx, s.snapshot())
}

func (s *Service) activeIndexForSnapshot(ctx context.Context, snap runtimeSnapshot) (Index, bool, error) {
	if !snap.enabled || snap.model == "" || snap.helperStartFailed || snap.closed {
		return Index{}, false, nil
	}
	active, ok, err := s.store.GetActiveIndex(ctx)
	if err != nil || !ok {
		return Index{}, false, err
	}
	if !snap.indexMatches(active) {
		return Index{}, false, nil
	}
	if snap.verifiedDims > 0 && active.Dimensions != snap.verifiedDims {
		return Index{}, false, nil
	}
	return active, true, nil
}

// EmbedQuery embeds a single interactive search query with the short (~2 s)
// timeout. It enforces model-switch safety (returning false with zero network
// calls whenever disabled or no active index matches the current model), falls
// back silently to FTS5 on errors/timeouts, and routes failure summaries
// through logging.SummarizeError without ever logging query text, chunk text,
// or raw endpoint error bodies.
func (s *Service) EmbedQuery(ctx context.Context, query string) (QueryEmbedding, bool) {
	snap := s.snapshot()
	if !snap.enabled || snap.helperStartFailed || snap.closed {
		return QueryEmbedding{}, false
	}

	active, ok, err := s.activeIndexForSnapshot(ctx, snap)
	if err != nil {
		s.logger.WarnContext(ctx, "embeddings active index lookup failed; falling back to FTS5",
			"error_summary", logging.SummarizeError(err.Error(), "embeddings index lookup failed"),
		)
		return QueryEmbedding{}, false
	}
	if !ok {
		return QueryEmbedding{}, false
	}

	client, err := s.currentClientForSnapshot(snap)
	if err != nil {
		if !errors.Is(err, ErrHelperNotReady) && !errors.Is(err, errStaleGeneration) {
			s.logger.WarnContext(ctx, "embeddings client unavailable; falling back to FTS5",
				"error_summary", logging.SummarizeError(err.Error(), "embeddings client unavailable"),
			)
		}
		return QueryEmbedding{}, false
	}

	vec, err := client.EmbedQuery(ctx, query)
	if err != nil {
		if !errors.Is(err, ErrEmptyInput) {
			s.logger.WarnContext(ctx, "embeddings query failed; falling back to FTS5",
				"error_summary", logging.SummarizeError(err.Error(), "embeddings query failed"),
			)
		}
		return QueryEmbedding{}, false
	}
	if len(vec) != active.Dimensions {
		s.logger.WarnContext(ctx, "embeddings query vector dimension mismatch; falling back to FTS5",
			"got_dimensions", len(vec),
			"expected_dimensions", active.Dimensions,
		)
		return QueryEmbedding{}, false
	}

	return QueryEmbedding{
		IndexID:    active.ID,
		Model:      active.Model,
		Dimensions: active.Dimensions,
		Vector:     vec,
	}, true
}

// WakeDirtyWorker enqueues (or deduplicates) the single dirty-item drain job on
// PoolMaintenance. No-op when embeddings are disabled or the built-in helper
// failed to start.
func (s *Service) WakeDirtyWorker(ctx context.Context) error {
	snap := s.snapshot()
	if !snap.enabled || snap.jobs == nil || snap.helperStartFailed || snap.closed {
		return nil
	}
	_, err := snap.jobs.Enqueue(ctx, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        JobKindDrainDirty,
		DedupeKey:   JobKindDrainDirty,
		MaxAttempts: jobs.DefaultMaxAttempts,
	})
	return err
}

// EnqueueBackfill enqueues (or deduplicates) the resumable backfill job on
// PoolMaintenance. No-op when embeddings are disabled or the built-in helper
// failed to start.
func (s *Service) EnqueueBackfill(ctx context.Context) error {
	_, err := s.EnqueueBackfillIfActive(ctx)
	return err
}

// EnqueueBackfillIfActive enqueues (or deduplicates) the resumable backfill job
// on PoolMaintenance and reports whether a job is actually queued/active.
func (s *Service) EnqueueBackfillIfActive(ctx context.Context) (bool, error) {
	snap := s.snapshot()
	if !snap.enabled || snap.jobs == nil || snap.helperStartFailed || snap.closed {
		return false, nil
	}
	_, err := snap.jobs.Enqueue(ctx, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        JobKindBackfill,
		DedupeKey:   JobKindBackfill,
		MaxAttempts: jobs.DefaultMaxAttempts,
	})
	if err != nil {
		return false, err
	}
	return true, nil
}

// currentClientForSnapshot returns the live keep-alive embeddings Client for
// snap. In built-in mode, it caches a loopback Client per (BaseURL, APIKey) so
// connections are reused and rotated cleanly whenever the helper restarts.
func (s *Service) currentClientForSnapshot(snap runtimeSnapshot) (*Client, error) {
	switch snap.mode {
	case config.AIEmbeddingsExternal:
		if snap.externalClient == nil {
			return nil, errors.New("embeddings: external client not initialized")
		}
		return snap.externalClient, nil

	case config.AIEmbeddingsBuiltIn:
		if snap.supervisor == nil {
			return nil, ErrHelperNotReady
		}
		ep, ok := snap.supervisor.Endpoint()
		if !ok {
			return nil, ErrHelperNotReady
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.closed || s.generation != snap.generation {
			return nil, errStaleGeneration
		}
		if s.helperClient != nil && s.helperClientURL == ep.BaseURL && s.helperClientKey == ep.APIKey {
			return s.helperClient, nil
		}
		profile := snap.profile
		client, err := NewClient(ClientOptions{
			BaseURL:            ep.BaseURL,
			Model:              snap.model,
			Profile:            &profile,
			APIKey:             ep.APIKey,
			InteractiveTimeout: s.interactiveTimeout,
			ProbeTimeout:       s.probeTimeout,
			BatchTimeout:       s.batchTimeoutForMode(config.AIEmbeddingsBuiltIn),
		})
		if err != nil {
			return nil, err
		}
		if s.helperClient != nil {
			s.helperClient.CloseIdleConnections()
		}
		s.helperClient = client
		s.helperClientURL = ep.BaseURL
		s.helperClientKey = ep.APIKey
		return client, nil

	default:
		return nil, errors.New("embeddings: service is disabled")
	}
}

func (s *Service) isHelperNotReady() bool {
	snap := s.snapshot()
	if snap.mode != config.AIEmbeddingsBuiltIn || snap.supervisor == nil {
		return false
	}
	_, ok := snap.supervisor.Endpoint()
	return !ok
}

func (s *Service) onHelperEvent(gen uint64, ev aihelper.Event) {
	if !s.isGenerationCurrent(gen) {
		return
	}
	switch ev.Kind {
	case aihelper.EventReady:
		s.onHelperReady(gen)
		s.emitAIStatus(context.Background(), "helper", nil, true)
	case aihelper.EventStarted, aihelper.EventExited, aihelper.EventBackoff, aihelper.EventStopped:
		s.emitAIStatus(context.Background(), "helper", nil, true)
	}
}

func (s *Service) onHelperReady(gen uint64) {
	snap := s.snapshot()
	if snap.closed || snap.generation != gen || snap.jobs == nil {
		return
	}
	ctx := context.Background()
	_ = snap.jobs.RunNowByKind(ctx, "", JobKindDrainDirty)
	_ = snap.jobs.RunNowByKind(ctx, "", JobKindBackfill)
}

func (s *Service) tryAcquireWorker() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.workerDone != nil {
		return false
	}
	s.workerDone = make(chan struct{})
	s.workerBusy.Store(true)
	return true
}

func (s *Service) releaseWorker(otherKind string) {
	s.mu.Lock()
	done := s.workerDone
	s.workerDone = nil
	s.workerBusy.Store(false)
	jobsMgr := s.jobs
	enabled := s.enabled && !s.helperStartFailed && !s.closed
	s.mu.Unlock()

	if done != nil {
		close(done)
	}
	if enabled && jobsMgr != nil && otherKind != "" {
		_ = jobsMgr.RunNowByKind(context.Background(), "", otherKind)
	}
}

func (s *Service) waitWorkerIdle(ctx context.Context) error {
	for {
		s.mu.RLock()
		done := s.workerDone
		s.mu.RUnlock()
		if done == nil {
			return nil
		}
		select {
		case <-done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (s *Service) isWorkerBusy() bool {
	return s.workerBusy.Load()
}

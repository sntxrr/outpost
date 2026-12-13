package embeddings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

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
	// /v1/embeddings HTTP batch call.
	DefaultMaxChunksPerRequest = 32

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
}

// ServiceOptions configures the runtime embeddings Service.
type ServiceOptions struct {
	DB        *db.Store
	Jobs      *jobs.Manager
	Config    config.AIEmbeddingsSettings
	ModelPath string
	Clock     clock.Clock
	Logger    *slog.Logger

	// ProviderNetwork supplies optional DNS/dial/root-CA hooks for external
	// endpoints under Option B outbound rules.
	ProviderNetwork outbound.Network

	// LoadPrivateOrigins re-reads Admin-approved private origins on every
	// external call. When nil, Service reads sync_provider_settings from DB.
	LoadPrivateOrigins func(context.Context) ([]string, error)

	InteractiveTimeout  time.Duration
	BatchTimeout        time.Duration
	BatchSize           int
	MaxChunksPerRequest int
	DeferDelay          time.Duration

	// Providers registers initial item-kind providers before Start.
	Providers []Provider

	// HTTPClient optionally overrides the HTTP client for external endpoints (tests).
	HTTPClient *http.Client
	// CustomizeHelper optionally customizes aihelper.Config in built-in mode (tests).
	CustomizeHelper func(*aihelper.Config)
	// OnBackfillBatch is an optional test/observer callback invoked right after
	// a backfill slice persists its durable checkpoint.
	OnBackfillBatch func(BackfillCheckpoint)
}

// Service coordinates the built-in AI helper supervisor or external
// OpenAI-compatible embeddings client, the SQLite vec0 vector store,
// single-concurrency dirty-item draining, resumable backfill, and interactive
// query embedding.
type Service struct {
	db                  *db.Store
	store               *Store
	jobs                *jobs.Manager
	clock               clock.Clock
	logger              *slog.Logger
	mode                config.AIEmbeddingsMode
	enabled             bool
	model               string
	profile             ModelProfile
	interactiveTimeout  time.Duration
	batchTimeout        time.Duration
	batchSize           int
	maxChunksPerRequest int
	deferDelay          time.Duration
	providerNetwork     outbound.Network
	onBackfillBatch     func(BackfillCheckpoint)

	supervisor     *aihelper.Supervisor
	externalClient *Client

	mu                sync.RWMutex
	providers         map[ItemKind]Provider
	helperClient      *Client
	helperClientURL   string
	helperClientKey   string
	verifiedDims      int
	runtimeSynced     bool
	reEnabled         bool
	helperStartFailed bool
	started           bool
	closed            bool
	helperRunCancel   context.CancelFunc
	jobsRegistered    bool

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
	batchTimeout := opts.BatchTimeout
	if batchTimeout <= 0 {
		batchTimeout = DefaultBatchTimeout
	}
	batchSize := opts.BatchSize
	if batchSize <= 0 {
		batchSize = DefaultBatchSize
	}
	if batchSize > MaxBatchSize {
		batchSize = MaxBatchSize
	}
	maxChunks := opts.MaxChunksPerRequest
	if maxChunks <= 0 {
		maxChunks = DefaultMaxChunksPerRequest
	}
	deferDelay := opts.DeferDelay
	if deferDelay <= 0 {
		deferDelay = DefaultDeferDelay
	}

	mode := opts.Config.Mode()
	enabled := mode != config.AIEmbeddingsDisabled
	model := strings.TrimSpace(opts.Config.EffectiveModel())
	modelPath := strings.TrimSpace(opts.ModelPath)
	if modelPath == "" {
		modelPath = strings.TrimSpace(opts.Config.ModelFile)
	}
	var profile ModelProfile
	switch mode {
	case config.AIEmbeddingsBuiltIn:
		profile = ResolveModelProfile(modelPath, model)
	case config.AIEmbeddingsExternal:
		profile = ResolveModelProfile(model)
	default:
		profile = GenericModelProfile()
	}

	svc := &Service{
		db:                  opts.DB,
		store:               NewStore(opts.DB, clk),
		jobs:                opts.Jobs,
		clock:               clk,
		logger:              logger,
		mode:                mode,
		enabled:             enabled,
		model:               model,
		profile:             profile,
		interactiveTimeout:  interactiveTimeout,
		batchTimeout:        batchTimeout,
		batchSize:           batchSize,
		maxChunksPerRequest: maxChunks,
		deferDelay:          deferDelay,
		providerNetwork:     opts.ProviderNetwork,
		onBackfillBatch:     opts.OnBackfillBatch,
		providers:           make(map[ItemKind]Provider),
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
		helperCfg := aihelper.Config{
			Enabled:    true,
			ModelFile:  modelPath,
			CtxSize:    profile.HelperCtxSize,
			BatchSize:  profile.HelperBatchSize,
			UBatchSize: profile.HelperUBatchSize,
			Logger:     logging.WithSubsystem(logger, "aihelper"),
			Clock:      clk,
		}
		if opts.CustomizeHelper != nil {
			opts.CustomizeHelper(&helperCfg)
		}
		userOnEvent := helperCfg.OnEvent
		helperCfg.OnEvent = func(ev aihelper.Event) {
			if ev.Kind == aihelper.EventReady {
				svc.onHelperReady()
			}
			if userOnEvent != nil {
				userOnEvent(ev)
			}
		}
		sup, err := aihelper.New(helperCfg)
		if err != nil {
			return nil, fmt.Errorf("embeddings: init ai helper supervisor: %w", err)
		}
		svc.supervisor = sup

	case config.AIEmbeddingsExternal:
		loadOrigins := opts.LoadPrivateOrigins
		if loadOrigins == nil {
			loadOrigins = defaultPrivateOriginsLoader(opts.DB)
		}
		client, err := NewClient(ClientOptions{
			BaseURL:            opts.Config.URL,
			Model:              model,
			Profile:            &profile,
			APIKey:             opts.Config.APIKey,
			InteractiveTimeout: interactiveTimeout,
			BatchTimeout:       batchTimeout,
			LoadPrivateOrigins: loadOrigins,
			Network:            opts.ProviderNetwork,
			HTTPClient:         opts.HTTPClient,
		})
		if err != nil {
			return nil, fmt.Errorf("embeddings: init external client: %w", err)
		}
		svc.externalClient = client
	default:
		return nil, fmt.Errorf("embeddings: unsupported mode %q", mode)
	}

	return svc, nil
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

// Store returns the underlying SQLite vec0 Store.
func (s *Service) Store() *Store { return s.store }

// Mode returns whether embeddings are disabled, built_in, or external.
func (s *Service) Mode() config.AIEmbeddingsMode { return s.mode }

// Enabled reports whether semantic search embeddings are configured.
func (s *Service) Enabled() bool { return s.enabled }

// IsOperational reports whether embeddings are enabled and ready to schedule
// work (excluding built-in instances whose AI helper failed to start).
func (s *Service) IsOperational() bool { return s.enabled && !s.isHelperStartFailed() }

// Model returns the effective configured embedding model name, or empty when disabled.
func (s *Service) Model() string { return s.model }

// Profile returns the resolved prompt, chunking, similarity-floor, and helper
// profile for the active embedding model.
func (s *Service) Profile() ModelProfile { return s.profile }

// HelperStatus returns the current snapshot of the built-in AI helper
// supervisor, or a StateDisabled snapshot when not in built-in mode.
func (s *Service) HelperStatus() aihelper.Status {
	if s.supervisor == nil {
		return aihelper.Status{State: aihelper.StateDisabled}
	}
	return s.supervisor.Status()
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
	s.mu.Unlock()

	prev, err := s.store.GetRuntimeState(ctx)
	if err != nil {
		return fmt.Errorf("embeddings: read previous runtime state: %w", err)
	}
	if err := s.store.SetEnabled(ctx, s.enabled); err != nil {
		return fmt.Errorf("embeddings: update runtime state: %w", err)
	}

	s.mu.Lock()
	if !s.runtimeSynced {
		s.reEnabled = !prev.Enabled && s.enabled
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

	if !s.enabled {
		return nil
	}

	// If a building index already exists for the configured model and profile
	// (e.g. an interrupted dimension-change or profile-upgrade rebuild), record
	// its dimensions so ActiveIndex stays FTS5-only until that building index
	// promotes.
	if indexes, err := s.store.ListIndexes(ctx); err == nil {
		for _, idx := range indexes {
			if idx.Status == IndexStatusBuilding && s.indexMatchesConfig(idx) {
				s.mu.Lock()
				s.verifiedDims = idx.Dimensions
				s.mu.Unlock()
				break
			}
		}
	}

	switch s.mode {
	case config.AIEmbeddingsBuiltIn:
		// Supervisor.Start expects a long-lived service context rather than a
		// short startup-timeout context because cancelling it stops llama-server.
		runCtx, cancel := context.WithCancel(context.Background())
		s.mu.Lock()
		s.helperRunCancel = cancel
		s.mu.Unlock()
		if err := s.supervisor.Start(runCtx); err != nil {
			cancel()
			s.mu.Lock()
			s.helperRunCancel = nil
			s.helperStartFailed = true
			s.mu.Unlock()
			// Degrade cleanly to FTS5-only so a missing helper binary or model
			// file never prevents Mail, Drive, or the rest of the Instance from
			// starting. Flip enabled=0 so gated triggers do not accumulate dirty rows.
			_ = s.store.SetEnabled(ctx, false)
			s.logger.WarnContext(ctx, "built-in AI helper failed to start; semantic search disabled (falling back to FTS5)",
				"embeddings_mode", string(s.mode),
				"built_in_helper_unavailable", true,
				"error_summary", logging.SummarizeError(err.Error(), "built-in AI helper unavailable"),
			)
			return nil
		}

	case config.AIEmbeddingsExternal:
		checkCtx, cancel := withBoundedTimeout(ctx, remoteHostCheckTimeout)
		isRemote, err := s.externalClient.IsRemotePublicHost(checkCtx)
		cancel()
		if err != nil {
			s.logger.WarnContext(ctx, "could not verify whether external embeddings endpoint is a public remote host",
				"error_summary", logging.SummarizeError(err.Error(), "embeddings host check failed"),
			)
		} else if isRemote {
			s.logger.WarnContext(ctx, "ai.embeddings.url targets a public remote host; Note, Drive, and Email text will leave this Instance to the remote embedding API",
				"remote_ai_privacy_warning", true,
				"embeddings_mode", string(s.mode),
			)
		}
	}

	if err := s.enqueueStartupWork(ctx); err != nil {
		return err
	}
	return nil
}

func (s *Service) enqueueStartupWork(ctx context.Context) error {
	if !s.enabled || s.jobs == nil {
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
	helperFailed := s.helperStartFailed
	s.mu.RUnlock()
	if helperFailed {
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
		if idx.Status == IndexStatusBuilding && s.indexMatchesConfig(idx) {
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
	if !hasActive || !s.indexMatchesConfig(active) {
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
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	cancel := s.helperRunCancel
	s.helperRunCancel = nil
	hc := s.helperClient
	s.helperClient = nil
	s.helperClientURL = ""
	s.helperClientKey = ""
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}

	var err error
	if s.supervisor != nil {
		stopCtx := ctx
		if stopCtx == nil {
			var stopCancel context.CancelFunc
			stopCtx, stopCancel = context.WithTimeout(context.Background(), aihelper.DefaultShutdownTimeout)
			defer stopCancel()
		}
		if stopErr := s.supervisor.Stop(stopCtx); stopErr != nil {
			err = errors.Join(err, stopErr)
		}
	}
	if hc != nil {
		hc.CloseIdleConnections()
	}
	if s.externalClient != nil {
		s.externalClient.CloseIdleConnections()
	}
	return err
}

// ActiveIndex returns the currently active embedding index ONLY when embeddings
// are enabled and the active index matches the currently configured model (and
// float32 quantization). During a model switch across restart, this returns
// (Index{}, false, nil) until the new index finishes backfilling and promotes.
func (s *Service) ActiveIndex(ctx context.Context) (Index, bool, error) {
	if !s.enabled || s.model == "" {
		return Index{}, false, nil
	}
	s.mu.RLock()
	verifiedDims := s.verifiedDims
	helperFailed := s.helperStartFailed
	s.mu.RUnlock()
	if helperFailed {
		return Index{}, false, nil
	}
	active, ok, err := s.store.GetActiveIndex(ctx)
	if err != nil || !ok {
		return Index{}, false, err
	}
	if !s.indexMatchesConfig(active) {
		return Index{}, false, nil
	}
	if verifiedDims > 0 && active.Dimensions != verifiedDims {
		return Index{}, false, nil
	}
	return active, true, nil
}

// indexMatchesConfig reports whether idx matches the configured model,
// float32 quantization, and active profile's calibrated similarity floor.
// Checking the floor ensures Stage 1 external indexes (created with 0.30 and
// without model-specific prefixes/chunk limits) rebuild cleanly in a new
// building index instead of mixing old and new vectors in place, while
// EmbeddingGemma indexes (0.30, empty HashTag) stay active without re-embedding.
func (s *Service) indexMatchesConfig(idx Index) bool {
	return idx.Model == s.model &&
		idx.Quantization == QuantizationFloat32 &&
		similarityFloorsEqual(idx.SimilarityFloor, s.profile.SimilarityFloor)
}

// EmbedQuery embeds a single interactive search query with the short (~2 s)
// timeout. It enforces model-switch safety (returning false with zero network
// calls whenever disabled or no active index matches the current model), falls
// back silently to FTS5 on errors/timeouts, and routes failure summaries
// through logging.SummarizeError without ever logging query text, chunk text,
// or raw endpoint error bodies.
func (s *Service) EmbedQuery(ctx context.Context, query string) (QueryEmbedding, bool) {
	if !s.enabled {
		return QueryEmbedding{}, false
	}

	active, ok, err := s.ActiveIndex(ctx)
	if err != nil {
		s.logger.WarnContext(ctx, "embeddings active index lookup failed; falling back to FTS5",
			"error_summary", logging.SummarizeError(err.Error(), "embeddings index lookup failed"),
		)
		return QueryEmbedding{}, false
	}
	if !ok {
		return QueryEmbedding{}, false
	}

	client, err := s.currentClient()
	if err != nil {
		if !errors.Is(err, ErrHelperNotReady) {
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

func (s *Service) isHelperStartFailed() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.helperStartFailed
}

// WakeDirtyWorker enqueues (or deduplicates) the single dirty-item drain job on
// PoolMaintenance. No-op when embeddings are disabled or the built-in helper
// failed to start.
func (s *Service) WakeDirtyWorker(ctx context.Context) error {
	if !s.enabled || s.jobs == nil || s.isHelperStartFailed() {
		return nil
	}
	_, err := s.jobs.Enqueue(ctx, jobs.EnqueueInput{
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
	if !s.enabled || s.jobs == nil || s.isHelperStartFailed() {
		return false, nil
	}
	_, err := s.jobs.Enqueue(ctx, jobs.EnqueueInput{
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

// currentClient returns the live keep-alive embeddings Client for the active
// mode. In built-in mode, it caches a loopback Client per (BaseURL, APIKey) so
// connections are reused and rotated cleanly whenever the helper restarts.
func (s *Service) currentClient() (*Client, error) {
	switch s.mode {
	case config.AIEmbeddingsExternal:
		if s.externalClient == nil {
			return nil, errors.New("embeddings: external client not initialized")
		}
		return s.externalClient, nil

	case config.AIEmbeddingsBuiltIn:
		if s.supervisor == nil {
			return nil, ErrHelperNotReady
		}
		ep, ok := s.supervisor.Endpoint()
		if !ok {
			return nil, ErrHelperNotReady
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.helperClient != nil && s.helperClientURL == ep.BaseURL && s.helperClientKey == ep.APIKey {
			return s.helperClient, nil
		}
		profile := s.profile
		client, err := NewClient(ClientOptions{
			BaseURL:            ep.BaseURL,
			Model:              s.model,
			Profile:            &profile,
			APIKey:             ep.APIKey,
			InteractiveTimeout: s.interactiveTimeout,
			BatchTimeout:       s.batchTimeout,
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
	if s.mode != config.AIEmbeddingsBuiltIn || s.supervisor == nil {
		return false
	}
	_, ok := s.supervisor.Endpoint()
	return !ok
}

func (s *Service) onHelperReady() {
	if s.jobs == nil {
		return
	}
	ctx := context.Background()
	_ = s.jobs.RunNowByKind(ctx, "", JobKindDrainDirty)
	_ = s.jobs.RunNowByKind(ctx, "", JobKindBackfill)
}

func (s *Service) tryAcquireWorker() bool {
	return s.workerBusy.CompareAndSwap(false, true)
}

func (s *Service) releaseWorker(otherKind string) {
	s.workerBusy.Store(false)
	if s.jobs != nil && otherKind != "" {
		_ = s.jobs.RunNowByKind(context.Background(), "", otherKind)
	}
}

func (s *Service) isWorkerBusy() bool {
	return s.workerBusy.Load()
}

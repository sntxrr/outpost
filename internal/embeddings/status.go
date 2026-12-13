package embeddings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/aihelper"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const (
	// DefaultAIStatusThrottleInterval bounds high-frequency ai.status Admin SSE
	// progress emissions (for example backfill batch updates) to ~1/s.
	DefaultAIStatusThrottleInterval = 1 * time.Second

	aiStatusReadTimeout      = 3 * time.Second
	aiStatusEligibleCacheTTL = 30 * time.Second
	aiStatusStatsCacheTTL    = 5 * time.Second
)

// RuntimeStateKind summarizes the live operational state of semantic search
// embeddings for Admin status views and ai.status SSE events.
type RuntimeStateKind string

const (
	RuntimeStateOff           RuntimeStateKind = "off"
	RuntimeStateStarting      RuntimeStateKind = "starting"
	RuntimeStateRunning       RuntimeStateKind = "running"
	RuntimeStateExternal      RuntimeStateKind = "external"
	RuntimeStateUnhealthy     RuntimeStateKind = "unhealthy"
	RuntimeStateBackoff       RuntimeStateKind = "backoff"
	RuntimeStateMissingBinary RuntimeStateKind = "missing_binary"
	RuntimeStateError         RuntimeStateKind = "error"
)

// HelperRuntimeInfo reports host binary availability, CPU thread sizing, and
// live supervisor state for the built-in llama-server helper.
type HelperRuntimeInfo struct {
	LlamaServerFound  bool           `json:"llama_server_found"`
	PrlimitRequired   bool           `json:"prlimit_required"`
	PrlimitFound      bool           `json:"prlimit_found"`
	HostCores         int            `json:"host_cores"`
	ConfiguredThreads int            `json:"configured_threads"`
	EffectiveThreads  int            `json:"effective_threads"`
	State             aihelper.State `json:"state"`
	Restarts          int            `json:"restarts"`
	LastError         string         `json:"last_error,omitempty"`
}

// EligibleItemCounts holds privacy-safe aggregate counts of embeddable items
// across Notes, Drive, and Mail for model-switch estimates and backfill progress.
type EligibleItemCounts struct {
	Notes int64 `json:"notes"`
	Drive int64 `json:"drive"`
	Mail  int64 `json:"mail"`
	Total int64 `json:"total"`
}

// BackfillStatus summarizes an active embeddings.backfill job without exposing
// per-Workspace cursors, item IDs, or Workspace content.
type BackfillStatus struct {
	JobID          string     `json:"job_id,omitempty"`
	Status         string     `json:"status"`
	IndexID        int64      `json:"index_id,omitempty"`
	CurrentKind    ItemKind   `json:"current_kind,omitempty"`
	CompletedKinds []ItemKind `json:"completed_kinds,omitempty"`
	Processed      int64      `json:"processed"`
	Embedded       int64      `json:"embedded"`
	Skipped        int64      `json:"skipped"`
	Failed         int64      `json:"failed"`
	TotalEligible  int64      `json:"total_eligible,omitempty"`
}

// StatusSnapshot is a privacy-safe, thread-safe snapshot of embeddings runtime
// state, helper availability, index metadata, backfill status, and eligible
// item counts per App.
type StatusSnapshot struct {
	Mode              config.AIEmbeddingsMode `json:"mode"`
	Enabled           bool                    `json:"enabled"`
	Operational       bool                    `json:"operational"`
	Model             string                  `json:"model,omitempty"`
	State             RuntimeStateKind        `json:"state"`
	Error             string                  `json:"error,omitempty"`
	ErrorCode         string                  `json:"error_code,omitempty"`
	Helper            HelperRuntimeInfo       `json:"helper"`
	ActiveIndex       *IndexStats             `json:"active_index,omitempty"`
	BuildingIndex     *IndexStats             `json:"building_index,omitempty"`
	TotalChunkCount   int64                   `json:"total_chunk_count"`
	TotalVectorBytes  int64                   `json:"total_vector_bytes"`
	PendingDirtyCount int64                   `json:"pending_dirty_count"`
	Backfill          *BackfillStatus         `json:"backfill,omitempty"`
	Download          *DownloadStatus         `json:"download,omitempty"`
	EligibleItems     EligibleItemCounts      `json:"eligible_items"`
}

// EligibleItemCounts queries all registered providers for exact privacy-safe
// aggregate counts of eligible Notes, Drive files, and Mail messages.
func (s *Service) EligibleItemCounts(ctx context.Context) (EligibleItemCounts, error) {
	providers := s.orderedProviders()
	var counts EligibleItemCounts
	for _, p := range providers {
		n, err := p.CountEligibleItems(ctx)
		if err != nil {
			return EligibleItemCounts{}, fmt.Errorf("embeddings: count eligible %s items: %w", p.Kind(), err)
		}
		switch p.Kind() {
		case ItemKindNote:
			counts.Notes = n
		case ItemKindDrive:
			counts.Drive = n
		case ItemKindMail:
			counts.Mail = n
		}
	}
	counts.Total = counts.Notes + counts.Drive + counts.Mail
	return counts, nil
}

// Status returns a complete privacy-safe runtime status snapshot including
// helper availability, live state, index stats, active backfill progress, and
// per-App eligible item counts.
func (s *Service) Status(ctx context.Context) (StatusSnapshot, error) {
	snap := s.snapshot()
	storeStats, err := s.store.Stats(ctx)
	if err != nil {
		return StatusSnapshot{}, err
	}
	eligible, err := s.EligibleItemCounts(ctx)
	if err != nil {
		return StatusSnapshot{}, err
	}
	backfill, err := s.activeBackfillStatus(ctx, eligible.Total)
	if err != nil {
		return StatusSnapshot{}, err
	}
	download, err := s.activeDownloadStatus(ctx)
	if err != nil {
		return StatusSnapshot{}, err
	}

	helperInfo := s.helperRuntimeInfo(snap, true)
	runtimeState, errMsg, errCode := deriveRuntimeState(snap, helperInfo)

	return StatusSnapshot{
		Mode:              snap.mode,
		Enabled:           snap.enabled,
		Operational:       snap.enabled && !snap.helperStartFailed && !snap.closed,
		Model:             snap.model,
		State:             runtimeState,
		Error:             errMsg,
		ErrorCode:         errCode,
		Helper:            helperInfo,
		ActiveIndex:       storeStats.ActiveIndex,
		BuildingIndex:     storeStats.BuildingIndex,
		TotalChunkCount:   storeStats.TotalChunkCount,
		TotalVectorBytes:  storeStats.TotalVectorBytes,
		PendingDirtyCount: storeStats.PendingDirtyCount,
		Backfill:          backfill,
		Download:          download,
		EligibleItems:     eligible,
	}, nil
}

// BuiltInProbeResult reports built-in AI helper readiness and (when already
// running for the same model) live probe dimensions.
type BuiltInProbeResult struct {
	OK         bool
	Dimensions int
	ErrorCode  string
	Error      string
}

// ProbeBuiltIn checks host binary/prlimit availability, validates that
// modelPath names a readable GGUF file (".gguf" extension and "GGUF" magic
// header), and (when the live supervisor is already running the same model
// file) probes the running helper's /v1/embeddings endpoint.
func (s *Service) ProbeBuiltIn(ctx context.Context, modelPath string) BuiltInProbeResult {
	cleanPath := filepath.Clean(strings.TrimSpace(modelPath))
	if !strings.EqualFold(filepath.Ext(cleanPath), ".gguf") {
		return BuiltInProbeResult{
			OK:        false,
			ErrorCode: "invalid_model_file",
			Error:     "Configured embedding model file must have a .gguf extension.",
		}
	}
	avail := s.cachedOrFreshAvailability(true)
	if !avail.LlamaServerFound {
		return BuiltInProbeResult{
			OK:        false,
			ErrorCode: "missing_binary",
			Error:     "llama-server binary not found on PATH.",
		}
	}
	if avail.PrlimitRequired && !avail.PrlimitFound {
		return BuiltInProbeResult{
			OK:        false,
			ErrorCode: "missing_prlimit",
			Error:     "prlimit binary not found on PATH.",
		}
	}
	// Collapse missing, non-regular, empty, and unreadable states into a single
	// missing_model error code; readable .gguf files lacking the GGUF magic
	// header report invalid_model_file.
	info, err := os.Stat(cleanPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() < 4 {
		return BuiltInProbeResult{
			OK:        false,
			ErrorCode: "missing_model",
			Error:     "Configured embedding model file was not found or cannot be read.",
		}
	}
	f, openErr := os.Open(cleanPath)
	if openErr != nil {
		return BuiltInProbeResult{
			OK:        false,
			ErrorCode: "missing_model",
			Error:     "Configured embedding model file was not found or cannot be read.",
		}
	}
	var magic [4]byte
	n, readErr := f.Read(magic[:])
	_ = f.Close()
	if readErr != nil || n < 4 {
		return BuiltInProbeResult{
			OK:        false,
			ErrorCode: "missing_model",
			Error:     "Configured embedding model file was not found or cannot be read.",
		}
	}
	if string(magic[:]) != "GGUF" {
		return BuiltInProbeResult{
			OK:        false,
			ErrorCode: "invalid_model_file",
			Error:     "The selected file is not a valid GGUF model file.",
		}
	}

	snap := s.snapshot()
	if snap.mode == config.AIEmbeddingsBuiltIn && snap.modelPath == cleanPath {
		if snap.helperStartFailed {
			code := snap.statusErrorCode
			if code == "" {
				code = "helper_start_failed"
			}
			msg := snap.statusError
			if msg == "" {
				msg = "Built-in AI helper failed to start."
			}
			return BuiltInProbeResult{OK: false, ErrorCode: code, Error: msg}
		}
		if snap.supervisor != nil {
			st := snap.supervisor.Status()
			switch st.State {
			case aihelper.StateReady:
				client, cerr := s.currentClientForSnapshot(snap)
				if cerr != nil {
					return BuiltInProbeResult{
						OK:        false,
						ErrorCode: "helper_not_ready",
						Error:     "Built-in AI helper client is not ready.",
					}
				}
				dims, perr := client.Probe(ctx)
				if perr != nil {
					return BuiltInProbeResult{
						OK:        false,
						ErrorCode: "helper_probe_failed",
						Error:     logging.SummarizeError(perr.Error(), "Built-in AI helper probe failed."),
					}
				}
				return BuiltInProbeResult{OK: true, Dimensions: dims}
			case aihelper.StateStarting:
				return BuiltInProbeResult{
					OK:        false,
					ErrorCode: "helper_starting",
					Error:     "The built-in AI helper is still starting. Try again in a moment.",
				}
			case aihelper.StateUnhealthy, aihelper.StateBackoff:
				msg := st.LastError
				if msg == "" {
					msg = "The built-in AI helper is unhealthy."
				}
				return BuiltInProbeResult{
					OK:        false,
					ErrorCode: "helper_unhealthy",
					Error:     msg,
				}
			default:
				return BuiltInProbeResult{
					OK:        false,
					ErrorCode: "helper_not_ready",
					Error:     "The built-in AI helper is not running.",
				}
			}
		}
	}

	var dims int
	if m, ok := LookupCatalogModel(cleanPath); ok {
		dims = m.Dimensions
	}
	return BuiltInProbeResult{OK: true, Dimensions: dims}
}

// RequiresModelSwitchConfirmation reports whether applying nextCfg would replace
// an existing active embedding index (different model, similarity floor, or
// switching between built-in and external modes while an active index exists).
func (s *Service) RequiresModelSwitchConfirmation(ctx context.Context, nextCfg config.AIEmbeddingsSettings, nextModelPath string) (required bool, currentModel string, err error) {
	norm := normalizeSettings(nextCfg)
	nextMode := norm.Mode()
	if nextMode == config.AIEmbeddingsDisabled {
		return false, "", nil
	}
	activeIdx, hasActive, err := s.store.GetActiveIndex(ctx)
	if err != nil {
		return false, "", err
	}
	if !hasActive {
		return false, "", nil
	}
	snap := s.snapshot()
	nextModel := strings.TrimSpace(norm.EffectiveModel())
	resolvedPath := resolveModelPath(s.modelsDir, norm, nextModelPath)
	nextProfile := resolveProfileForMode(nextMode, resolvedPath, nextModel)

	modelOrProfileChanged := activeIdx.Model != nextModel ||
		activeIdx.Quantization != QuantizationFloat32 ||
		!similarityFloorsEqual(activeIdx.SimilarityFloor, nextProfile.SimilarityFloor)
	activeModeSwitched := snap.mode != config.AIEmbeddingsDisabled && snap.mode != nextMode
	if modelOrProfileChanged || activeModeSwitched {
		return true, activeIdx.Model, nil
	}
	return false, "", nil
}

func (s *Service) hostCores() int {
	fn := s.numCPU
	if fn == nil {
		fn = runtime.NumCPU
	}
	cores := fn()
	if cores < 1 {
		return 1
	}
	return cores
}

func (s *Service) invalidateStatusCaches() {
	s.statusEmitMu.Lock()
	s.cachedAvailSet = false
	s.cachedEligibleGen = 0
	s.cachedEligibleAt = time.Time{}
	s.cachedStatsGen = 0
	s.cachedStatsAt = time.Time{}
	s.statusEmitMu.Unlock()
}

func (s *Service) cachedOrFreshAvailability(refresh bool) aihelper.Availability {
	if !refresh {
		s.statusEmitMu.Lock()
		if s.cachedAvailSet {
			avail := s.cachedAvail
			s.statusEmitMu.Unlock()
			return avail
		}
		s.statusEmitMu.Unlock()
	}
	probeFn := s.probeAvailability
	if probeFn == nil {
		probeFn = aihelper.ProbeAvailability
	}
	avail := probeFn()
	s.statusEmitMu.Lock()
	s.cachedAvail = avail
	s.cachedAvailSet = true
	s.statusEmitMu.Unlock()
	return avail
}

func (s *Service) cachedTotalEligibleForSSE(ctx context.Context, gen uint64, now time.Time) int64 {
	s.statusEmitMu.Lock()
	if s.cachedEligibleGen == gen && !s.cachedEligibleAt.IsZero() && now.Sub(s.cachedEligibleAt) < aiStatusEligibleCacheTTL {
		total := s.cachedEligibleTotal
		s.statusEmitMu.Unlock()
		return total
	}
	s.statusEmitMu.Unlock()

	counts, err := s.EligibleItemCounts(ctx)
	if err != nil {
		return 0
	}
	s.statusEmitMu.Lock()
	s.cachedEligibleGen = gen
	s.cachedEligibleAt = now
	s.cachedEligibleTotal = counts.Total
	s.statusEmitMu.Unlock()
	return counts.Total
}

func (s *Service) storeStatsForSSE(ctx context.Context, gen uint64, now time.Time, force bool) (StoreStats, bool) {
	if !force {
		s.statusEmitMu.Lock()
		if s.cachedStatsGen == gen && !s.cachedStatsAt.IsZero() && now.Sub(s.cachedStatsAt) < aiStatusStatsCacheTTL {
			stats := s.cachedStats
			s.statusEmitMu.Unlock()
			return stats, true
		}
		s.statusEmitMu.Unlock()
	}
	stats, err := s.store.Stats(ctx)
	if err != nil {
		return StoreStats{}, false
	}
	s.statusEmitMu.Lock()
	s.cachedStatsGen = gen
	s.cachedStatsAt = now
	s.cachedStats = stats
	s.statusEmitMu.Unlock()
	return stats, true
}

func (s *Service) helperRuntimeInfo(snap runtimeSnapshot, refreshAvailability bool) HelperRuntimeInfo {
	avail := s.cachedOrFreshAvailability(refreshAvailability)
	cores := s.hostCores()
	effectiveThreads := aihelper.EffectiveThreads(snap.cfg.Threads, cores)

	helperState := aihelper.StateDisabled
	var restarts int
	var lastError string
	if snap.supervisor != nil {
		st := snap.supervisor.Status()
		helperState = st.State
		restarts = st.Restarts
		lastError = st.LastError
		if t := snap.supervisor.Threads(); t > 0 {
			effectiveThreads = t
		}
	} else if snap.mode == config.AIEmbeddingsBuiltIn && snap.helperStartFailed {
		helperState = aihelper.StateStopped
		lastError = snap.statusError
	}

	return HelperRuntimeInfo{
		LlamaServerFound:  avail.LlamaServerFound,
		PrlimitRequired:   avail.PrlimitRequired,
		PrlimitFound:      avail.PrlimitFound,
		HostCores:         cores,
		ConfiguredThreads: snap.cfg.Threads,
		EffectiveThreads:  effectiveThreads,
		State:             helperState,
		Restarts:          restarts,
		LastError:         lastError,
	}
}

func deriveRuntimeState(snap runtimeSnapshot, helperInfo HelperRuntimeInfo) (RuntimeStateKind, string, string) {
	if !snap.enabled || snap.mode == config.AIEmbeddingsDisabled {
		if snap.statusError != "" {
			return RuntimeStateError, snap.statusError, snap.statusErrorCode
		}
		return RuntimeStateOff, "", ""
	}
	if snap.mode == config.AIEmbeddingsExternal {
		if snap.statusError != "" {
			return RuntimeStateError, snap.statusError, snap.statusErrorCode
		}
		return RuntimeStateExternal, "", ""
	}
	if snap.helperStartFailed {
		if snap.statusErrorCode == "missing_binary" {
			return RuntimeStateMissingBinary, snap.statusError, snap.statusErrorCode
		}
		return RuntimeStateError, snap.statusError, snap.statusErrorCode
	}
	if snap.supervisor == nil {
		if snap.started {
			return RuntimeStateStarting, "", ""
		}
		return RuntimeStateOff, "", ""
	}
	switch helperInfo.State {
	case aihelper.StateReady:
		return RuntimeStateRunning, "", ""
	case aihelper.StateStarting:
		return RuntimeStateStarting, "", ""
	case aihelper.StateUnhealthy:
		return RuntimeStateUnhealthy, helperInfo.LastError, "helper_unhealthy"
	case aihelper.StateBackoff:
		return RuntimeStateBackoff, helperInfo.LastError, "helper_backoff"
	default:
		if snap.started {
			return RuntimeStateStarting, "", ""
		}
		return RuntimeStateOff, "", ""
	}
}

func classifyHelperStartError(err error) (code string, msg string) {
	switch {
	case errors.Is(err, aihelper.ErrModelNotFound):
		return "missing_model", "configured embedding model file is missing on disk"
	case errors.Is(err, aihelper.ErrBinaryNotFound):
		return "missing_binary", "llama-server binary not found on PATH"
	case errors.Is(err, aihelper.ErrPrlimitNotFound):
		return "missing_prlimit", "prlimit binary not found on PATH"
	default:
		return "helper_start_failed", logging.SummarizeError(err.Error(), "built-in AI helper failed to start")
	}
}

func (s *Service) activeBackfillStatus(ctx context.Context, totalEligible int64) (*BackfillStatus, error) {
	exists, err := tableExistsTx(ctx, s.db.Reader(), "jobs")
	if err != nil {
		return nil, err
	}
	if !exists {
		return nil, nil
	}
	var (
		jobID    string
		status   string
		progress string
	)
	err = s.db.Reader().QueryRowContext(ctx, `
		SELECT id, status, COALESCE(progress_json, '')
		FROM jobs
		WHERE kind = ?
		  AND status IN ('queued', 'running')
		ORDER BY created_at DESC, id DESC
		LIMIT 1
	`, JobKindBackfill).Scan(&jobID, &status, &progress)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("embeddings: query active backfill job: %w", err)
	}
	out := &BackfillStatus{
		JobID:         jobID,
		Status:        status,
		TotalEligible: totalEligible,
	}
	if progress != "" {
		var cp BackfillCheckpoint
		if uerr := json.Unmarshal([]byte(progress), &cp); uerr == nil {
			out.IndexID = cp.IndexID
			out.CurrentKind = cp.CurrentKind
			if len(cp.CompletedKinds) > 0 {
				out.CompletedKinds = append([]ItemKind(nil), cp.CompletedKinds...)
			}
			out.Processed = cp.Processed
			out.Embedded = cp.Embedded
			out.Skipped = cp.Skipped
			out.Failed = cp.Failed
		}
	}
	return out, nil
}

func indexStatsToSSE(in *IndexStats) *adminstream.AIIndexSummary {
	if in == nil {
		return nil
	}
	return &adminstream.AIIndexSummary{
		ID:                in.ID,
		Model:             in.Model,
		Dimensions:        in.Dimensions,
		Status:            string(in.Status),
		ChunkCount:        in.ChunkCount,
		ItemCount:         in.ItemCount,
		ApproxVectorBytes: in.ApproxVectorBytes,
	}
}

func backfillCheckpointToSSE(jobID, status string, cp BackfillCheckpoint, totalEligible int64) *adminstream.AIBackfillStatus {
	completed := make([]string, 0, len(cp.CompletedKinds))
	for _, k := range cp.CompletedKinds {
		completed = append(completed, string(k))
	}
	return &adminstream.AIBackfillStatus{
		JobID:          jobID,
		Status:         status,
		IndexID:        cp.IndexID,
		CurrentKind:    string(cp.CurrentKind),
		CompletedKinds: completed,
		Processed:      cp.Processed,
		Embedded:       cp.Embedded,
		Skipped:        cp.Skipped,
		Failed:         cp.Failed,
		TotalEligible:  totalEligible,
	}
}

// PublishDownloadStatus publishes a privacy-safe curated model download status
// update over EventAIStatus ("ai.status") on the Admin SSE stream.
func (s *Service) PublishDownloadStatus(status adminstream.AIDownloadStatus) {
	if s.adminStream == nil || s.adminStream.ActiveConnections() == 0 {
		return
	}
	snap := s.snapshot()
	helperInfo := s.helperRuntimeInfo(snap, false)
	runtimeState, errMsg, errCode := deriveRuntimeState(snap, helperInfo)
	dl := status
	s.adminStream.Publish(adminstream.EventAIStatus, "", adminstream.AIStatusEvent{
		Reason:    "download",
		Mode:      string(snap.mode),
		State:     string(runtimeState),
		Model:     snap.model,
		Error:     errMsg,
		ErrorCode: errCode,
		Download:  &dl,
		UpdatedAt: s.clock.Now().UTC(),
	})
}

func (s *Service) emitAIStatus(ctx context.Context, reason string, backfill *adminstream.AIBackfillStatus, force bool) {
	if s.adminStream == nil || s.adminStream.ActiveConnections() == 0 {
		return
	}
	now := s.clock.Now().UTC()
	s.statusEmitMu.Lock()
	if !force && !s.lastAIStatusEmit.IsZero() && now.Sub(s.lastAIStatusEmit) < s.aiStatusThrottle {
		s.statusEmitMu.Unlock()
		return
	}
	s.lastAIStatusEmit = now
	s.statusEmitMu.Unlock()

	readCtx, cancel := withBoundedTimeout(context.WithoutCancel(ctx), aiStatusReadTimeout)
	defer cancel()

	snap := s.snapshot()
	helperInfo := s.helperRuntimeInfo(snap, reason == "reconfigure")
	runtimeState, errMsg, errCode := deriveRuntimeState(snap, helperInfo)

	var activeSummary, buildingSummary *adminstream.AIIndexSummary
	if stats, ok := s.storeStatsForSSE(readCtx, snap.generation, now, force); ok {
		activeSummary = indexStatsToSSE(stats.ActiveIndex)
		buildingSummary = indexStatsToSSE(stats.BuildingIndex)
	}

	s.adminStream.Publish(adminstream.EventAIStatus, "", adminstream.AIStatusEvent{
		Reason:        reason,
		Mode:          string(snap.mode),
		State:         string(runtimeState),
		Model:         snap.model,
		Error:         errMsg,
		ErrorCode:     errCode,
		ActiveIndex:   activeSummary,
		BuildingIndex: buildingSummary,
		Backfill:      backfill,
		UpdatedAt:     now,
	})
}

func (s *Service) emitBackfillStatus(ctx context.Context, jobID, status string, cp BackfillCheckpoint, force bool) {
	if s.adminStream == nil || s.adminStream.ActiveConnections() == 0 {
		return
	}
	now := s.clock.Now().UTC()
	s.statusEmitMu.Lock()
	if !force && !s.lastAIStatusEmit.IsZero() && now.Sub(s.lastAIStatusEmit) < s.aiStatusThrottle {
		s.statusEmitMu.Unlock()
		return
	}
	s.lastAIStatusEmit = now
	s.statusEmitMu.Unlock()

	readCtx, cancel := withBoundedTimeout(context.WithoutCancel(ctx), aiStatusReadTimeout)
	defer cancel()

	snap := s.snapshot()
	totalEligible := s.cachedTotalEligibleForSSE(readCtx, snap.generation, now)
	bf := backfillCheckpointToSSE(jobID, status, cp, totalEligible)

	helperInfo := s.helperRuntimeInfo(snap, false)
	runtimeState, errMsg, errCode := deriveRuntimeState(snap, helperInfo)

	var activeSummary, buildingSummary *adminstream.AIIndexSummary
	if stats, ok := s.storeStatsForSSE(readCtx, snap.generation, now, force); ok {
		activeSummary = indexStatsToSSE(stats.ActiveIndex)
		buildingSummary = indexStatsToSSE(stats.BuildingIndex)
	}

	s.adminStream.Publish(adminstream.EventAIStatus, "", adminstream.AIStatusEvent{
		Reason:        "backfill",
		Mode:          string(snap.mode),
		State:         string(runtimeState),
		Model:         snap.model,
		Error:         errMsg,
		ErrorCode:     errCode,
		ActiveIndex:   activeSummary,
		BuildingIndex: buildingSummary,
		Backfill:      bf,
		UpdatedAt:     now,
	})
}

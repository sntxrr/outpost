package embeddings

import (
	"cmp"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	// JobKindDownloadModel downloads a curated GGUF model into <data.dir>/models
	// with streaming progress, SHA-256 verification, and atomic installation.
	JobKindDownloadModel = "maintenance.download_ai_model"

	// DownloadModelDedupeKey caps curated model downloads to one active job
	// Instance-wide so downloads never saturate the 2-worker maintenance pool.
	DownloadModelDedupeKey = JobKindDownloadModel

	DownloadStageQueued      = "queued"
	DownloadStageDownloading = "downloading"
	DownloadStageVerifying   = "verifying"
	DownloadStageReady       = "ready"
	DownloadStageFailed      = "failed"
	DownloadStageCancelled   = "cancelled"

	downloadCancelPollInterval = 25 * time.Millisecond
	downloadChunkBufferBytes   = 64 * 1024
	downloadMinSlackBytes      = 1024
	downloadMaxSlackBytes      = 1 << 20 // 1 MiB
	downloadProgressTimeout    = 5 * time.Second
)

var (
	// ErrUnknownModel indicates a requested model_id is not in the curated catalog.
	ErrUnknownModel = errors.New("unknown curated AI model")
	// ErrInvalidModelFilename indicates a filename failed strict basename / .gguf / symlink validation.
	ErrInvalidModelFilename = errors.New("invalid AI model filename")
	// ErrModelsDirNotWritable indicates <data.dir>/models cannot be created or written to.
	ErrModelsDirNotWritable = errors.New("models directory is not writable")
	// ErrModelNotFound indicates the requested .gguf file does not exist in <data.dir>/models.
	ErrModelNotFound = errors.New("model file not found")
	// ErrModelInUse indicates the target .gguf file is currently configured as the active built-in model.
	ErrModelInUse = errors.New("model file is currently active")
)

// ModelDownloadInProgressError is returned when another curated model download
// is already queued or running, or when deleting a model that is actively downloading.
type ModelDownloadInProgressError struct {
	ActiveJobID   string
	ActiveModelID string
	Detail        string
}

func (e *ModelDownloadInProgressError) Error() string {
	if e.Detail != "" {
		return e.Detail
	}
	return "another AI model download is already in progress"
}

// InstalledModel describes one regular .gguf file installed directly inside
// <data.dir>/models.
type InstalledModel struct {
	Filename       string `json:"filename" doc:"GGUF filename inside <data.dir>/models."`
	SizeBytes      int64  `json:"size_bytes" doc:"File size on disk in bytes."`
	CatalogModelID string `json:"catalog_model_id,omitempty" doc:"Curated catalog model ID if this filename matches a curated catalog entry."`
	Active         bool   `json:"active" doc:"True when this file is currently configured as the active built-in embedding model."`
}

// DownloadStatus summarizes an active or terminal maintenance.download_ai_model
// job using strictly privacy-safe metadata (never exposing URLs or host paths).
type DownloadStatus struct {
	JobID           string `json:"job_id,omitempty" doc:"Opaque background job ID for maintenance.download_ai_model."`
	ModelID         string `json:"model_id" doc:"Curated catalog model identifier."`
	Stage           string `json:"stage" doc:"Download stage (queued, downloading, verifying, ready, failed, cancelled)."`
	BytesDownloaded int64  `json:"bytes_downloaded" doc:"Bytes downloaded so far."`
	TotalBytes      int64  `json:"total_bytes" doc:"Expected total file size in bytes."`
	Error           string `json:"error,omitempty" doc:"Redacted error summary when stage is failed."`
}

type downloadModelPayload struct {
	ModelID string `json:"model_id"`
}

// DownloadEnqueueResult describes the result of enqueueing a curated model download.
type DownloadEnqueueResult struct {
	Job          jobs.Job
	Model        CatalogModel
	Deduplicated bool
}

// Catalog returns the curated built-in embedding catalog (or the test-only
// override configured on ServiceOptions).
func (s *Service) Catalog() []CatalogModel {
	if len(s.modelCatalogOverride) > 0 {
		out := make([]CatalogModel, len(s.modelCatalogOverride))
		copy(out, s.modelCatalogOverride)
		return out
	}
	return CuratedCatalog()
}

// CatalogModelByID looks up a curated model by canonical ID (case-insensitive),
// honoring any test-only catalog override on ServiceOptions.
func (s *Service) CatalogModelByID(id string) (CatalogModel, bool) {
	clean := strings.TrimSpace(id)
	if clean == "" {
		return CatalogModel{}, false
	}
	for _, m := range s.Catalog() {
		if strings.EqualFold(m.ID, clean) {
			return m, true
		}
	}
	return CatalogModel{}, false
}

// CatalogModelByFilename looks up a curated model by filename (case-insensitive),
// honoring any test-only catalog override on ServiceOptions.
func (s *Service) CatalogModelByFilename(filename string) (CatalogModel, bool) {
	base := cleanBaseName(filename)
	if base == "" {
		return CatalogModel{}, false
	}
	for _, m := range s.Catalog() {
		if strings.EqualFold(m.Filename, base) {
			return m, true
		}
	}
	return CatalogModel{}, false
}

// ModelsDir returns the configured <data.dir>/models directory path.
func (s *Service) ModelsDir() string {
	return s.modelsDir
}

// ValidateModelFilename enforces strict basename-only .gguf validation,
// rejecting path traversal ("..", "/", "\"), hidden dotfiles, temp files
// (".tmp-*"), control characters, and non-.gguf names.
func ValidateModelFilename(filename string) error {
	if filename == "" || len(filename) > 255 {
		return fmt.Errorf("%w: filename must be a non-empty .gguf basename", ErrInvalidModelFilename)
	}
	if strings.TrimSpace(filename) != filename || strings.ContainsFunc(filename, unicode.IsControl) || strings.ContainsRune(filename, 0) {
		return fmt.Errorf("%w: filename must not contain whitespace padding or control characters", ErrInvalidModelFilename)
	}
	if strings.ContainsAny(filename, "/\\") || strings.Contains(filename, "..") {
		return fmt.Errorf("%w: filename must not contain path separators or traversal segments", ErrInvalidModelFilename)
	}
	if strings.HasPrefix(filename, ".") {
		return fmt.Errorf("%w: hidden and temporary files are not valid model filenames", ErrInvalidModelFilename)
	}
	if filepath.Base(filename) != filename || filepath.Clean(filename) != filename {
		return fmt.Errorf("%w: filename must be a single basename", ErrInvalidModelFilename)
	}
	if !strings.EqualFold(filepath.Ext(filename), ".gguf") || len(filename) <= len(".gguf") {
		return fmt.Errorf("%w: filename must end with .gguf", ErrInvalidModelFilename)
	}
	return nil
}

// ResolveManagedModelPath validates that filename is a plain .gguf basename
// inside <data.dir>/models and, if a file or symlink already exists at that
// location, rejects symlinks escaping <data.dir>/models.
func (s *Service) ResolveManagedModelPath(filename string) (string, error) {
	if err := ValidateModelFilename(filename); err != nil {
		return "", err
	}
	if strings.TrimSpace(s.modelsDir) == "" {
		return "", fmt.Errorf("%w: models directory is not configured", ErrInvalidModelFilename)
	}
	fullPath := filepath.Join(s.modelsDir, filename)
	linfo, err := os.Lstat(fullPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return fullPath, nil
		}
		return "", fmt.Errorf("%w: model file cannot be inspected", ErrInvalidModelFilename)
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		realModelsDir, rerr := filepath.EvalSymlinks(s.modelsDir)
		if rerr != nil {
			return "", fmt.Errorf("%w: models directory cannot be resolved", ErrInvalidModelFilename)
		}
		resolved, rerr := filepath.EvalSymlinks(fullPath)
		if rerr != nil || !isPathWithinDir(realModelsDir, resolved) {
			return "", fmt.Errorf("%w: symlink escapes models directory", ErrInvalidModelFilename)
		}
	}
	return fullPath, nil
}

// CheckModelsDirWritable ensures <data.dir>/models exists (mode 0750) and is
// writable by creating and immediately removing a probe temp file.
func (s *Service) CheckModelsDirWritable() error {
	if strings.TrimSpace(s.modelsDir) == "" {
		return ErrModelsDirNotWritable
	}
	if err := os.MkdirAll(s.modelsDir, 0o750); err != nil {
		return fmt.Errorf("%w: could not prepare models directory", ErrModelsDirNotWritable)
	}
	f, err := os.CreateTemp(s.modelsDir, ".write-probe-*")
	if err != nil {
		return fmt.Errorf("%w: directory is not writable", ErrModelsDirNotWritable)
	}
	probePath := f.Name()
	_ = f.Close()
	_ = os.Remove(probePath)
	return nil
}

// ListInstalledModels lists all regular .gguf files directly inside
// <data.dir>/models, ignoring .tmp-* files, hidden dotfiles, directories,
// non-.gguf files, and symlinks escaping <data.dir>/models.
func (s *Service) ListInstalledModels(activeModelPath string) ([]InstalledModel, error) {
	result := []InstalledModel{}
	if strings.TrimSpace(s.modelsDir) == "" {
		return result, nil
	}

	entries, err := os.ReadDir(s.modelsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return result, nil
		}
		return nil, fmt.Errorf("embeddings: list models directory: %w", err)
	}

	realModelsDir, err := filepath.EvalSymlinks(s.modelsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return result, nil
		}
		return nil, fmt.Errorf("embeddings: resolve models directory: %w", err)
	}

	var activeInfo os.FileInfo
	cleanActivePath := ""
	if strings.TrimSpace(activeModelPath) != "" {
		cleanActivePath = filepath.Clean(activeModelPath)
		if st, serr := os.Stat(cleanActivePath); serr == nil {
			activeInfo = st
		}
	}

	for _, entry := range entries {
		name := entry.Name()
		if ValidateModelFilename(name) != nil {
			continue
		}
		fullPath := filepath.Join(s.modelsDir, name)
		fileInfo, ok := resolveContainedRegularModelFile(realModelsDir, fullPath)
		if !ok {
			continue
		}

		var catalogID string
		if m, matched := s.CatalogModelByFilename(name); matched {
			catalogID = m.ID
		}

		active := false
		if cleanActivePath != "" {
			if cleanActivePath == filepath.Clean(fullPath) {
				active = true
			} else if activeInfo != nil && os.SameFile(activeInfo, fileInfo) {
				active = true
			}
		}

		result = append(result, InstalledModel{
			Filename:       name,
			SizeBytes:      fileInfo.Size(),
			CatalogModelID: catalogID,
			Active:         active,
		})
	}

	slices.SortFunc(result, func(a, b InstalledModel) int {
		return cmp.Compare(a.Filename, b.Filename)
	})
	return result, nil
}

// EnqueueModelDownloadTx enqueues maintenance.download_ai_model inside an
// existing Store.WriteTx, enforcing the single Instance-wide active download cap.
// If the same model is already queued or running, it returns the active job with
// Deduplicated=true. If a different model is currently downloading, it returns
// *ModelDownloadInProgressError.
func (s *Service) EnqueueModelDownloadTx(ctx context.Context, q *sqlcgen.Queries, modelID string) (DownloadEnqueueResult, error) {
	s.mu.RLock()
	mgr := s.jobs
	s.mu.RUnlock()
	if mgr == nil {
		return DownloadEnqueueResult{}, errors.New("embeddings: jobs manager is unavailable")
	}

	model, ok := s.CatalogModelByID(modelID)
	if !ok {
		return DownloadEnqueueResult{}, fmt.Errorf("%w: %q", ErrUnknownModel, strings.TrimSpace(modelID))
	}
	if err := ValidateModelFilename(model.Filename); err != nil {
		return DownloadEnqueueResult{}, err
	}

	existing, err := q.GetActiveJobByDedupeKey(ctx, sqlcgen.GetActiveJobByDedupeKeyParams{
		Column1:   "",
		DedupeKey: sql.NullString{String: DownloadModelDedupeKey, Valid: true},
	})
	if err == nil {
		var existingPayload downloadModelPayload
		_ = json.Unmarshal([]byte(existing.PayloadJson), &existingPayload)
		if strings.EqualFold(existingPayload.ModelID, model.ID) {
			// Re-use EnqueueTx dedupe lookup to return the canonical jobs.Job.
			payloadBytes, merr := json.Marshal(downloadModelPayload{ModelID: model.ID})
			if merr != nil {
				return DownloadEnqueueResult{}, merr
			}
			job, eerr := mgr.EnqueueTx(ctx, q, jobs.EnqueueInput{
				Pool:        jobs.PoolMaintenance,
				Kind:        JobKindDownloadModel,
				DedupeKey:   DownloadModelDedupeKey,
				Payload:     payloadBytes,
				MaxAttempts: 1,
			})
			if eerr != nil {
				return DownloadEnqueueResult{}, eerr
			}
			return DownloadEnqueueResult{
				Job:          job,
				Model:        model,
				Deduplicated: true,
			}, nil
		}
		return DownloadEnqueueResult{}, &ModelDownloadInProgressError{
			ActiveJobID:   existing.ID,
			ActiveModelID: existingPayload.ModelID,
			Detail:        fmt.Sprintf("Model download %q is already in progress. Wait for it to finish or cancel it before starting another download.", existingPayload.ModelID),
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return DownloadEnqueueResult{}, fmt.Errorf("embeddings: check active model download: %w", err)
	}

	payloadBytes, err := json.Marshal(downloadModelPayload{ModelID: model.ID})
	if err != nil {
		return DownloadEnqueueResult{}, err
	}
	job, err := mgr.EnqueueTx(ctx, q, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        JobKindDownloadModel,
		DedupeKey:   DownloadModelDedupeKey,
		Payload:     payloadBytes,
		MaxAttempts: 1,
	})
	if err != nil {
		return DownloadEnqueueResult{}, err
	}
	return DownloadEnqueueResult{
		Job:          job,
		Model:        model,
		Deduplicated: false,
	}, nil
}

// ActiveDownloadTx reports any currently queued or running model download job
// inside an existing transaction, resolving its target filename via the catalog.
func (s *Service) ActiveDownloadTx(ctx context.Context, q *sqlcgen.Queries) (jobID, modelID, filename string, active bool, err error) {
	row, err := q.GetActiveJobByDedupeKey(ctx, sqlcgen.GetActiveJobByDedupeKeyParams{
		Column1:   "",
		DedupeKey: sql.NullString{String: DownloadModelDedupeKey, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", "", false, nil
	}
	if err != nil {
		return "", "", "", false, fmt.Errorf("embeddings: check active model download: %w", err)
	}
	var p downloadModelPayload
	_ = json.Unmarshal([]byte(row.PayloadJson), &p)
	if m, ok := s.CatalogModelByID(p.ModelID); ok {
		filename = m.Filename
	}
	return row.ID, p.ModelID, filename, true, nil
}

// IsActiveInstalledModel reports whether filename already exists as a regular
// file inside <data.dir>/models and matches configuredModelPath.
func (s *Service) IsActiveInstalledModel(filename, configuredModelPath string) bool {
	if strings.TrimSpace(configuredModelPath) == "" || strings.TrimSpace(s.modelsDir) == "" {
		return false
	}
	if ValidateModelFilename(filename) != nil {
		return false
	}
	targetPath := filepath.Join(s.modelsDir, filename)
	targetInfo, err := os.Stat(targetPath)
	if err != nil || !targetInfo.Mode().IsRegular() {
		return false
	}
	cleanConfigured := filepath.Clean(configuredModelPath)
	if cleanConfigured == filepath.Clean(targetPath) {
		return true
	}
	if activeStat, serr := os.Stat(cleanConfigured); serr == nil && os.SameFile(activeStat, targetInfo) {
		return true
	}
	return false
}

// InspectModelForRemoval validates filename and symlink containment inside
// <data.dir>/models, enforces configured-model and active-download conflicts,
// and returns the verified filesystem targetPath and metadata ready for removal.
func (s *Service) InspectModelForRemoval(filename, activeModelPath, activeDownloadJobID, activeDownloadModelID, activeDownloadFilename string) (targetPath string, sizeBytes int64, catalogModelID string, err error) {
	if err := ValidateModelFilename(filename); err != nil {
		return "", 0, "", err
	}
	if strings.TrimSpace(s.modelsDir) == "" {
		return "", 0, "", ErrModelNotFound
	}

	targetPath = filepath.Join(s.modelsDir, filename)
	linfo, lerr := os.Lstat(targetPath)
	var fileInfo os.FileInfo
	if lerr == nil {
		if linfo.Mode()&os.ModeSymlink != 0 {
			realModelsDir, rerr := filepath.EvalSymlinks(s.modelsDir)
			if rerr != nil {
				return "", 0, "", fmt.Errorf("%w: could not verify symlink containment", ErrInvalidModelFilename)
			}
			resolvedTarget, rerr := filepath.EvalSymlinks(targetPath)
			if rerr != nil || !isPathWithinDir(realModelsDir, resolvedTarget) {
				return "", 0, "", fmt.Errorf("%w: symlink points outside the Instance models directory", ErrInvalidModelFilename)
			}
			st, serr := os.Stat(resolvedTarget)
			if serr != nil || !st.Mode().IsRegular() {
				return "", 0, "", fmt.Errorf("%w: target must be a regular .gguf file", ErrInvalidModelFilename)
			}
			fileInfo = st
		} else if !linfo.Mode().IsRegular() {
			return "", 0, "", fmt.Errorf("%w: target must be a regular .gguf file", ErrInvalidModelFilename)
		} else {
			fileInfo = linfo
		}
	} else if !errors.Is(lerr, os.ErrNotExist) {
		return "", 0, "", fmt.Errorf("embeddings: inspect model file: %w", lerr)
	}

	// Reject deletion when this filename is currently configured as model_file.
	if strings.TrimSpace(activeModelPath) != "" {
		cleanActive := filepath.Clean(activeModelPath)
		if cleanActive == filepath.Clean(targetPath) {
			return "", 0, "", ErrModelInUse
		}
		if fileInfo != nil {
			if activeStat, serr := os.Stat(cleanActive); serr == nil && os.SameFile(activeStat, fileInfo) {
				return "", 0, "", ErrModelInUse
			}
		}
	}

	// Reject deletion when this model is currently being downloaded.
	if activeDownloadFilename != "" && strings.EqualFold(activeDownloadFilename, filename) {
		return "", 0, "", &ModelDownloadInProgressError{
			ActiveJobID:   activeDownloadJobID,
			ActiveModelID: activeDownloadModelID,
			Detail:        fmt.Sprintf("Cannot delete %q while it is currently being downloaded. Cancel the download first.", filename),
		}
	}

	if errors.Is(lerr, os.ErrNotExist) {
		return "", 0, "", ErrModelNotFound
	}

	if m, ok := s.CatalogModelByFilename(filename); ok {
		catalogModelID = m.ID
	}
	return targetPath, fileInfo.Size(), catalogModelID, nil
}

// RemoveInstalledModel validates filename and symlink containment inside
// <data.dir>/models, enforces active-model and active-download conflicts, and
// deletes the unused .gguf file. Callers should serialize against settings and
// download enqueueing.
func (s *Service) RemoveInstalledModel(filename, activeModelPath, activeDownloadJobID, activeDownloadModelID, activeDownloadFilename string) (sizeBytes int64, catalogModelID string, err error) {
	targetPath, sizeBytes, catalogModelID, err := s.InspectModelForRemoval(filename, activeModelPath, activeDownloadJobID, activeDownloadModelID, activeDownloadFilename)
	if err != nil {
		return 0, "", err
	}
	if err := os.Remove(targetPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, "", ErrModelNotFound
		}
		return 0, "", fmt.Errorf("embeddings: remove model file: %w", err)
	}
	return sizeBytes, catalogModelID, nil
}

func (s *Service) handleDownloadModelJob(ctx context.Context, rc jobs.RunContext) error {
	var payload downloadModelPayload
	if len(rc.Job.Payload) == 0 {
		return jobs.Permanent(errors.New("model download job missing payload"))
	}
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil {
		return jobs.Permanent(fmt.Errorf("invalid model download payload: %w", err))
	}

	model, ok := s.CatalogModelByID(payload.ModelID)
	if !ok {
		return jobs.Permanent(fmt.Errorf("%w: %q", ErrUnknownModel, payload.ModelID))
	}
	if err := ValidateModelFilename(model.Filename); err != nil {
		return jobs.Permanent(err)
	}

	var lastEmit time.Time
	persistProgress := func(pCtx context.Context, st DownloadStatus) {
		if rc.UpdateProgress == nil {
			return
		}
		raw, err := json.Marshal(st)
		if err != nil {
			return
		}
		_ = rc.UpdateProgress(pCtx, raw)
	}
	publishSSE := func(st DownloadStatus) {
		s.PublishDownloadStatus(adminstream.AIDownloadStatus{
			JobID:           st.JobID,
			ModelID:         st.ModelID,
			Stage:           st.Stage,
			BytesDownloaded: st.BytesDownloaded,
			TotalBytes:      st.TotalBytes,
			Error:           st.Error,
		})
	}
	emitProgress := func(stage string, downloaded, total int64, errSummary string, force bool) {
		now := s.clock.Now().UTC()
		if !force && !lastEmit.IsZero() && now.Sub(lastEmit) < s.aiStatusThrottle {
			return
		}
		lastEmit = now
		st := DownloadStatus{
			JobID:           rc.Job.ID,
			ModelID:         model.ID,
			Stage:           stage,
			BytesDownloaded: downloaded,
			TotalBytes:      total,
			Error:           errSummary,
		}
		if force {
			pCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), downloadProgressTimeout)
			persistProgress(pCtx, st)
			cancel()
		} else {
			persistProgress(ctx, st)
		}
		publishSSE(st)
	}

	totalBytes := model.SizeBytes
	hardCap := downloadByteCap(model.SizeBytes)

	if strings.TrimSpace(s.modelsDir) == "" {
		msg := "Instance models directory is not configured."
		emitProgress(DownloadStageFailed, 0, totalBytes, msg, true)
		return jobs.Permanent(ErrModelsDirNotWritable)
	}
	if err := os.MkdirAll(s.modelsDir, 0o750); err != nil {
		msg := "Failed to prepare the Instance models directory."
		emitProgress(DownloadStageFailed, 0, totalBytes, msg, true)
		return jobs.Permanent(fmt.Errorf("%w: %v", ErrModelsDirNotWritable, err))
	}
	// Only one model download can run Instance-wide, so sweep any orphaned
	// .tmp-* files left behind by a prior crash or forced shutdown.
	cleanupStaleDownloadTempFiles(s.modelsDir)

	dlCtx, dlCancel := context.WithCancel(ctx)
	defer dlCancel()

	stopWatch := make(chan struct{})
	var watchWG sync.WaitGroup
	if rc.CancelRequested != nil {
		if rc.CancelRequested() {
			emitProgress(DownloadStageCancelled, 0, totalBytes, "", true)
			return jobs.ErrJobCancelled
		}
		watchWG.Add(1)
		go func() {
			defer watchWG.Done()
			ticker := time.NewTicker(downloadCancelPollInterval)
			defer ticker.Stop()
			for {
				if rc.CancelRequested() {
					dlCancel()
					return
				}
				select {
				case <-stopWatch:
					return
				case <-dlCtx.Done():
					return
				case <-ticker.C:
				}
			}
		}()
	}
	defer func() {
		close(stopWatch)
		watchWG.Wait()
	}()

	isJobCancelled := func() bool {
		return rc.CancelRequested != nil && rc.CancelRequested()
	}

	emitProgress(DownloadStageDownloading, 0, totalBytes, "", true)

	client := s.modelDownloadClient
	if client == nil {
		client = outbound.Policy{Network: s.providerNetwork}.DownloadClient(outbound.DownloadClientOptions{})
	}

	req, err := http.NewRequestWithContext(dlCtx, http.MethodGet, model.DownloadURL, nil)
	if err != nil {
		msg := "Failed to construct model download request."
		emitProgress(DownloadStageFailed, 0, totalBytes, msg, true)
		return jobs.Permanent(fmt.Errorf("embeddings: build model download request: %w", err))
	}

	resp, err := client.Do(req)
	if err != nil {
		if isJobCancelled() {
			emitProgress(DownloadStageCancelled, 0, totalBytes, "", true)
			return jobs.ErrJobCancelled
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		msg := logging.SummarizeError(err.Error(), "Failed to start model download.")
		emitProgress(DownloadStageFailed, 0, totalBytes, msg, true)
		return fmt.Errorf("embeddings: download model %s: %w", model.ID, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		msg := fmt.Sprintf("Model download failed with HTTP status %d.", resp.StatusCode)
		emitProgress(DownloadStageFailed, 0, totalBytes, msg, true)
		err := fmt.Errorf("embeddings: download model %s: HTTP %d", model.ID, resp.StatusCode)
		if resp.StatusCode >= 400 && resp.StatusCode < 500 {
			return jobs.Permanent(err)
		}
		return err
	}

	if totalBytes <= 0 && resp.ContentLength > 0 {
		totalBytes = resp.ContentLength
	}
	if resp.ContentLength > hardCap {
		msg := fmt.Sprintf("Model download exceeds maximum allowed size (%d bytes).", hardCap)
		emitProgress(DownloadStageFailed, 0, totalBytes, msg, true)
		return jobs.Permanent(errors.New(msg))
	}

	tmpToken := sanitizeTempToken(rc.Job.ID)
	if tmpToken == "" {
		tmpToken = sanitizeTempToken(model.ID)
	}
	tmpFile, err := os.CreateTemp(s.modelsDir, ".tmp-"+tmpToken+"-*")
	if err != nil {
		msg := "Failed to create temporary model download file."
		emitProgress(DownloadStageFailed, 0, totalBytes, msg, true)
		return fmt.Errorf("embeddings: create model temp file: %w", err)
	}
	tmpPath := tmpFile.Name()
	renamed := false
	cleanupTemp := func() {
		if tmpFile != nil {
			_ = tmpFile.Close()
			tmpFile = nil
		}
		if !renamed && tmpPath != "" {
			_ = os.Remove(tmpPath)
			tmpPath = ""
		}
	}
	defer cleanupTemp()

	buf := make([]byte, downloadChunkBufferBytes)
	var downloaded int64
	for {
		if isJobCancelled() {
			cleanupTemp()
			emitProgress(DownloadStageCancelled, downloaded, totalBytes, "", true)
			return jobs.ErrJobCancelled
		}
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if downloaded+int64(n) > hardCap {
				cleanupTemp()
				msg := fmt.Sprintf("Model download exceeded maximum allowed size (%d bytes).", hardCap)
				emitProgress(DownloadStageFailed, downloaded, totalBytes, msg, true)
				return jobs.Permanent(errors.New(msg))
			}
			if _, werr := tmpFile.Write(buf[:n]); werr != nil {
				cleanupTemp()
				msg := logging.SummarizeError(werr.Error(), "Failed writing downloaded model file.")
				emitProgress(DownloadStageFailed, downloaded, totalBytes, msg, true)
				return fmt.Errorf("embeddings: write model temp file: %w", werr)
			}
			downloaded += int64(n)
			emitProgress(DownloadStageDownloading, downloaded, totalBytes, "", false)
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			cleanupTemp()
			if isJobCancelled() {
				emitProgress(DownloadStageCancelled, downloaded, totalBytes, "", true)
				return jobs.ErrJobCancelled
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			msg := logging.SummarizeError(readErr.Error(), "Model download interrupted.")
			emitProgress(DownloadStageFailed, downloaded, totalBytes, msg, true)
			return fmt.Errorf("embeddings: stream model %s: %w", model.ID, readErr)
		}
	}

	if isJobCancelled() {
		cleanupTemp()
		emitProgress(DownloadStageCancelled, downloaded, totalBytes, "", true)
		return jobs.ErrJobCancelled
	}

	if err := tmpFile.Sync(); err != nil {
		cleanupTemp()
		msg := logging.SummarizeError(err.Error(), "Failed to flush downloaded model file.")
		emitProgress(DownloadStageFailed, downloaded, totalBytes, msg, true)
		return fmt.Errorf("embeddings: sync model temp file: %w", err)
	}

	// Stage: verifying SHA-256 digest of the bytes written to disk.
	emitProgress(DownloadStageVerifying, downloaded, totalBytes, "", true)

	if _, err := tmpFile.Seek(0, io.SeekStart); err != nil {
		cleanupTemp()
		msg := "Failed to read temporary model file for verification."
		emitProgress(DownloadStageFailed, downloaded, totalBytes, msg, true)
		return fmt.Errorf("embeddings: seek model temp file: %w", err)
	}

	hasher := sha256.New()
	for {
		if isJobCancelled() {
			cleanupTemp()
			emitProgress(DownloadStageCancelled, downloaded, totalBytes, "", true)
			return jobs.ErrJobCancelled
		}
		n, readErr := tmpFile.Read(buf)
		if n > 0 {
			_, _ = hasher.Write(buf[:n])
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			cleanupTemp()
			msg := "Failed reading downloaded model file during verification."
			emitProgress(DownloadStageFailed, downloaded, totalBytes, msg, true)
			return fmt.Errorf("embeddings: verify read model temp file: %w", readErr)
		}
	}

	gotHash := hex.EncodeToString(hasher.Sum(nil))
	wantHash := strings.ToLower(strings.TrimSpace(model.SHA256))
	if wantHash == "" || gotHash != wantHash {
		cleanupTemp()
		msg := "Downloaded model SHA-256 checksum mismatch."
		emitProgress(DownloadStageFailed, downloaded, totalBytes, msg, true)
		return jobs.Permanent(errors.New(msg))
	}

	if err := tmpFile.Chmod(0o640); err != nil {
		cleanupTemp()
		msg := "Failed to set permissions on downloaded model file."
		emitProgress(DownloadStageFailed, downloaded, totalBytes, msg, true)
		return fmt.Errorf("embeddings: chmod model temp file: %w", err)
	}
	closeErr := tmpFile.Close()
	tmpFile = nil
	if closeErr != nil {
		cleanupTemp()
		msg := "Failed to close temporary model file."
		emitProgress(DownloadStageFailed, downloaded, totalBytes, msg, true)
		return fmt.Errorf("embeddings: close model temp file: %w", closeErr)
	}

	if isJobCancelled() {
		cleanupTemp()
		emitProgress(DownloadStageCancelled, downloaded, totalBytes, "", true)
		return jobs.ErrJobCancelled
	}

	finalPath := filepath.Join(s.modelsDir, model.Filename)
	_, statBeforeErr := os.Stat(finalPath)
	existedBefore := statBeforeErr == nil
	if err := os.Rename(tmpPath, finalPath); err != nil {
		cleanupTemp()
		msg := "Failed to install verified model file."
		emitProgress(DownloadStageFailed, downloaded, totalBytes, msg, true)
		return fmt.Errorf("embeddings: rename model file: %w", err)
	}
	renamed = true
	syncDirBestEffort(s.modelsDir)

	readyStatus := DownloadStatus{
		JobID:           rc.Job.ID,
		ModelID:         model.ID,
		Stage:           DownloadStageReady,
		BytesDownloaded: downloaded,
		TotalBytes:      totalBytes,
	}
	rawReady, merr := json.Marshal(readyStatus)
	if merr == nil && rc.CompleteTx != nil {
		completeCtx, cancelComplete := context.WithTimeout(context.WithoutCancel(ctx), downloadProgressTimeout)
		err := s.db.WriteTx(completeCtx, func(txCtx context.Context, q *sqlcgen.Queries) error {
			return rc.CompleteTx(txCtx, q, rawReady)
		})
		cancelComplete()
		if err != nil {
			if errors.Is(err, jobs.ErrJobCancelled) {
				if !existedBefore {
					_ = os.Remove(finalPath)
				}
				emitProgress(DownloadStageCancelled, downloaded, totalBytes, "", true)
				return jobs.ErrJobCancelled
			}
			msg := logging.SummarizeError(err.Error(), "Failed to finalize model download.")
			emitProgress(DownloadStageFailed, downloaded, totalBytes, msg, true)
			return err
		}
		publishSSE(readyStatus)
		return nil
	}

	emitProgress(DownloadStageReady, downloaded, totalBytes, "", true)
	return nil
}

func (s *Service) activeDownloadStatus(ctx context.Context) (*DownloadStatus, error) {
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
		payload  string
		progress string
		lastErr  string
	)
	err = s.db.Reader().QueryRowContext(ctx, `
		SELECT id, status, COALESCE(payload_json, ''), COALESCE(progress_json, ''), COALESCE(last_error, '')
		FROM jobs
		WHERE kind = ?
		  AND status IN ('queued', 'running')
		ORDER BY created_at DESC, id DESC
		LIMIT 1
	`, JobKindDownloadModel).Scan(&jobID, &status, &payload, &progress, &lastErr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("embeddings: query active model download job: %w", err)
	}

	out := &DownloadStatus{
		JobID: jobID,
	}
	if progress != "" {
		var cp DownloadStatus
		if uerr := json.Unmarshal([]byte(progress), &cp); uerr == nil {
			*out = cp
			out.JobID = jobID
		}
	}
	if out.ModelID == "" && payload != "" {
		var p downloadModelPayload
		if uerr := json.Unmarshal([]byte(payload), &p); uerr == nil {
			out.ModelID = p.ModelID
		}
	}
	if out.TotalBytes == 0 && out.ModelID != "" {
		if m, ok := s.CatalogModelByID(out.ModelID); ok {
			out.TotalBytes = m.SizeBytes
		}
	}
	if out.Stage == "" {
		if status == string(jobs.StatusRunning) {
			out.Stage = DownloadStageDownloading
		} else {
			out.Stage = DownloadStageQueued
		}
	}
	if out.Error == "" && lastErr != "" {
		out.Error = jobs.RedactErrorSummary(lastErr)
	}
	return out, nil
}

func downloadByteCap(expectedSize int64) int64 {
	if expectedSize <= 0 {
		return downloadMaxSlackBytes
	}
	slack := expectedSize / 20 // 5%
	if slack < downloadMinSlackBytes {
		slack = downloadMinSlackBytes
	}
	if slack > downloadMaxSlackBytes {
		slack = downloadMaxSlackBytes
	}
	if expectedSize > math.MaxInt64-slack {
		return math.MaxInt64
	}
	return expectedSize + slack
}

func sanitizeTempToken(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		}
	}
	out := b.String()
	if len(out) > 64 {
		return out[:64]
	}
	return out
}

func resolveContainedRegularModelFile(realModelsDir, fullPath string) (os.FileInfo, bool) {
	linfo, err := os.Lstat(fullPath)
	if err != nil {
		return nil, false
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		resolved, err := filepath.EvalSymlinks(fullPath)
		if err != nil || !isPathWithinDir(realModelsDir, resolved) {
			return nil, false
		}
		st, err := os.Stat(resolved)
		if err != nil || !st.Mode().IsRegular() {
			return nil, false
		}
		return st, true
	}
	if !linfo.Mode().IsRegular() {
		return nil, false
	}
	return linfo, true
}

func isPathWithinDir(baseDir, targetPath string) bool {
	rel, err := filepath.Rel(baseDir, targetPath)
	if err != nil {
		return false
	}
	if rel == "." || rel == ".." || filepath.IsAbs(rel) {
		return false
	}
	if strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return true
}

func cleanupStaleDownloadTempFiles(modelsDir string) {
	entries, err := os.ReadDir(modelsDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, ".tmp-") {
			continue
		}
		fullPath := filepath.Join(modelsDir, name)
		info, lerr := os.Lstat(fullPath)
		if lerr != nil || !info.Mode().IsRegular() {
			continue
		}
		_ = os.Remove(fullPath)
	}
}

func syncDirBestEffort(dir string) {
	f, err := os.Open(dir)
	if err != nil {
		return
	}
	_ = f.Sync()
	_ = f.Close()
}

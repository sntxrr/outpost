package settings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	aiEmbeddingsTestTimeout  = 10 * time.Second
	aiEmbeddingsApplyTimeout = 30 * time.Second
)

// ErrAIEmbeddingsNotConfigured indicates an embeddings connection test was
// requested while semantic search embeddings are disabled and no target mode
// or endpoint was supplied in the request.
var ErrAIEmbeddingsNotConfigured = errors.New("configure a built-in model or external embeddings endpoint before testing")

// ModelSwitchConfirmationError is returned when an Admin attempts to switch
// away from an existing active embedding index without passing
// confirm_model_switch: true.
type ModelSwitchConfirmationError struct {
	CurrentModel string
	TargetModel  string
}

func (e *ModelSwitchConfirmationError) Error() string {
	if e.CurrentModel == e.TargetModel && e.CurrentModel != "" {
		return fmt.Sprintf(
			"switching embeddings mode while active index %q exists requires confirm_model_switch=true; keyword search remains available while the new index builds",
			e.CurrentModel,
		)
	}
	return fmt.Sprintf(
		"switching from active embedding model %q to %q requires confirm_model_switch=true; keyword search remains available while the new index builds",
		e.CurrentModel,
		e.TargetModel,
	)
}

// AIEmbeddingsFieldMeta reports the precedence source and lock state for one
// ai.embeddings.* configuration field.
type AIEmbeddingsFieldMeta struct {
	Source config.Source `json:"source" enum:"env,toml,db,default" doc:"Precedence layer providing the effective value."`
	Locked bool          `json:"locked" doc:"True when overridden by an environment variable or outpost.toml and locked against live Admin edits."`
}

// AIEmbeddingsSources groups per-field config source and lock metadata for
// ai.embeddings.* settings.
type AIEmbeddingsSources struct {
	URL       AIEmbeddingsFieldMeta `json:"url"`
	ModelFile AIEmbeddingsFieldMeta `json:"model_file"`
	Model     AIEmbeddingsFieldMeta `json:"model"`
	APIKey    AIEmbeddingsFieldMeta `json:"api_key"`
	Threads   AIEmbeddingsFieldMeta `json:"threads"`
}

// AIEmbeddingsSettingsView is the Admin-visible view of effective semantic
// search embeddings settings. The API key itself is never returned.
type AIEmbeddingsSettingsView struct {
	Mode           config.AIEmbeddingsMode `json:"mode" enum:"disabled,built_in,external" doc:"Effective semantic search embeddings mode."`
	URL            string                  `json:"url" doc:"Effective external OpenAI-compatible embeddings base URL."`
	ModelFile      string                  `json:"model_file" doc:"Effective built-in GGUF model file path (relative to <data.dir>/models or absolute)."`
	Model          string                  `json:"model" doc:"Configured embedding model name (empty in built-in mode when derived from model_file)."`
	EffectiveModel string                  `json:"effective_model" doc:"Effective embedding model name sent to /v1/embeddings (derived from model_file stem in built-in mode when model is unset)."`
	Threads        int                     `json:"threads" doc:"Configured CPU thread cap for the built-in AI helper (0 = auto)."`
	APIKeySet      bool                    `json:"api_key_set" doc:"True when an external API key is configured. The plaintext key is never returned."`
	Sources        AIEmbeddingsSources     `json:"sources" doc:"Per-field configuration source and lock status."`
	ManagedFields  []string                `json:"managed_fields" doc:"Field names overridden by OUTPOST_AI_EMBEDDINGS_* environment variables or outpost.toml."`
}

// LicenseAcceptanceError is returned when downloading a curated model whose
// license requires explicit Admin acceptance without accept_license=true.
type LicenseAcceptanceError struct {
	ModelID          string
	LicenseName      string
	LicenseURL       string
	ProhibitedUseURL string
}

func (e *LicenseAcceptanceError) Error() string {
	return fmt.Sprintf("downloading %q requires accepting %s (set accept_license=true)", e.ModelID, e.LicenseName)
}

// AIEmbeddingsResource is the full Admin API representation of semantic search
// embeddings settings, live runtime status, curated built-in catalog, and
// locally installed .gguf model files.
type AIEmbeddingsResource struct {
	Settings        AIEmbeddingsSettingsView    `json:"settings" doc:"Effective semantic search embeddings settings and per-field config lock metadata."`
	Status          embeddings.StatusSnapshot   `json:"status" doc:"Live embeddings runtime status, helper availability, index metadata, backfill progress, active model download status, and aggregate eligible item counts."`
	Catalog         []embeddings.CatalogModel   `json:"catalog" doc:"Curated built-in GGUF embedding model catalog."`
	InstalledModels []embeddings.InstalledModel `json:"installed_models" doc:"Local .gguf model files currently installed directly inside <data.dir>/models."`
}

// AIModelDownloadRequest is the payload for POST /api/v1/admin/ai/models/download.
type AIModelDownloadRequest struct {
	ModelID       string `json:"model_id" maxLength:"128" doc:"Curated catalog model identifier to download."`
	AcceptLicense bool   `json:"accept_license,omitempty" doc:"Must be true for curated models that require explicit license acceptance (such as EmbeddingGemma)."`
}

// AIModelDownloadResponse is returned with 202 Accepted by POST /api/v1/admin/ai/models/download.
type AIModelDownloadResponse struct {
	JobID      string `json:"job_id" doc:"Background job ID for maintenance.download_ai_model."`
	ModelID    string `json:"model_id" doc:"Canonical curated catalog model identifier."`
	Filename   string `json:"filename" doc:"Target GGUF filename inside <data.dir>/models."`
	Status     string `json:"status" doc:"Background job status (queued or running)."`
	TotalBytes int64  `json:"total_bytes" doc:"Expected model file size in bytes."`
}

// AIEmbeddingsPatch is the partial update payload for PATCH /api/v1/admin/ai/embeddings.
type AIEmbeddingsPatch struct {
	Mode               *config.AIEmbeddingsMode `json:"mode,omitempty" enum:"disabled,built_in,external" doc:"Target semantic search mode. Omit to keep the current mode when updating fields such as threads or api_key."`
	URL                *string                  `json:"url,omitempty" maxLength:"2048" doc:"Base URL of an external OpenAI-compatible embeddings endpoint."`
	ModelFile          *string                  `json:"model_file,omitempty" maxLength:"1024" doc:"GGUF model file path for the built-in AI helper (relative to <data.dir>/models or absolute)."`
	Model              *string                  `json:"model,omitempty" maxLength:"256" doc:"Model name sent to /v1/embeddings (required for external endpoints; optional override in built-in mode)."`
	APIKey             *string                  `json:"api_key,omitempty" maxLength:"4096" writeOnly:"true" doc:"Optional Bearer API key for an external endpoint. Encrypted under the Instance key when saved."`
	ClearAPIKey        bool                     `json:"clear_api_key,omitempty" doc:"When true, removes any DB-stored external embeddings API key."`
	Threads            *int                     `json:"threads,omitempty" minimum:"0" maximum:"256" doc:"CPU thread cap for the built-in AI helper (0 = auto)."`
	ConfirmModelSwitch bool                     `json:"confirm_model_switch,omitempty" doc:"Must be true when switching away from an existing active indexed embedding model."`
	ClearVectors       bool                     `json:"clear_vectors,omitempty" doc:"When turning semantic search off, also delete all stored embedding indexes and vectors to reclaim space."`
}

// AIEmbeddingsTestRequest is the payload for POST /api/v1/admin/ai/embeddings/test.
type AIEmbeddingsTestRequest struct {
	Mode        *config.AIEmbeddingsMode `json:"mode,omitempty" enum:"built_in,external" doc:"Mode to test. Omit to infer from url/model_file or test the currently configured mode."`
	URL         *string                  `json:"url,omitempty" maxLength:"2048" doc:"External endpoint base URL to probe. Defaults to the saved URL when omitted."`
	ModelFile   *string                  `json:"model_file,omitempty" maxLength:"1024" doc:"Built-in GGUF model file path to validate. Defaults to the saved model_file when omitted."`
	Model       *string                  `json:"model,omitempty" maxLength:"256" doc:"Model name sent to /v1/embeddings. Defaults to the saved model when omitted."`
	APIKey      *string                  `json:"api_key,omitempty" maxLength:"4096" writeOnly:"true" doc:"Optional Bearer API key for this probe (never persisted)."`
	ClearAPIKey bool                     `json:"clear_api_key,omitempty" doc:"When true, probes without sending any saved API key."`
}

// AIEmbeddingsTestResult reports the outcome of POST /api/v1/admin/ai/embeddings/test.
type AIEmbeddingsTestResult struct {
	OK                   bool                    `json:"ok" doc:"True when the embeddings probe succeeded."`
	Mode                 config.AIEmbeddingsMode `json:"mode" enum:"built_in,external" doc:"Mode that was tested."`
	Model                string                  `json:"model,omitempty" doc:"Effective model name that was tested."`
	Dimensions           int                     `json:"dimensions,omitempty" doc:"Vector dimensions returned by the probe."`
	LatencyMS            int64                   `json:"latency_ms" doc:"Round-trip probe latency in milliseconds."`
	RemotePublicHost     bool                    `json:"remote_public_host" doc:"True when the target external URL sends Note, Drive, and Email text to a public remote host outside loopback and private networks."`
	Host                 string                  `json:"host,omitempty" doc:"Target hostname (used for privacy warnings and private-origin guidance)."`
	PrivateOrigin        string                  `json:"private_origin,omitempty" doc:"Normalized origin (scheme://host[:port]) to approve in Connected accounts -> Servers on your own network when private_origin_blocked is true."`
	PrivateOriginBlocked bool                    `json:"private_origin_blocked" doc:"True when Option B outbound policy blocked an unapproved private LAN or Docker origin."`
	ErrorCode            string                  `json:"error_code,omitempty" doc:"Machine-readable error code when ok is false."`
	Error                string                  `json:"error,omitempty" doc:"Plain-English failure summary when ok is false."`
}

// AIEmbeddingsSettings projects the effective semantic search embeddings
// configuration and per-field lock state without ever exposing the API key.
func AIEmbeddingsSettings(cfg *config.Config) AIEmbeddingsSettingsView {
	managed := []string{}
	fieldMeta := func(key string) AIEmbeddingsFieldMeta {
		if cfg == nil {
			return AIEmbeddingsFieldMeta{Source: config.SourceDefault, Locked: false}
		}
		s, ok := cfg.Setting(key)
		if !ok {
			return AIEmbeddingsFieldMeta{Source: config.SourceDefault, Locked: false}
		}
		if s.Locked {
			if name, cut := strings.CutPrefix(key, "ai.embeddings."); cut {
				managed = append(managed, name)
			}
		}
		return AIEmbeddingsFieldMeta{Source: s.Source, Locked: s.Locked}
	}

	sources := AIEmbeddingsSources{
		URL:       fieldMeta(config.AIEmbeddingsURLKey),
		ModelFile: fieldMeta(config.AIEmbeddingsModelFileKey),
		Model:     fieldMeta(config.AIEmbeddingsModelKey),
		APIKey:    fieldMeta(config.AIEmbeddingsAPIKeyKey),
		Threads:   fieldMeta(config.AIEmbeddingsThreadsKey),
	}

	if cfg == nil {
		return AIEmbeddingsSettingsView{
			Mode:          config.AIEmbeddingsDisabled,
			Sources:       sources,
			ManagedFields: managed,
		}
	}

	e := cfg.AI.Embeddings
	return AIEmbeddingsSettingsView{
		Mode:           e.Mode(),
		URL:            e.URL,
		ModelFile:      e.ModelFile,
		Model:          e.Model,
		EffectiveModel: e.EffectiveModel(),
		Threads:        e.Threads,
		APIKeySet:      e.APIKey != "",
		Sources:        sources,
		ManagedFields:  managed,
	}
}

func (s *Service) embeddingsService() (*embeddings.Service, error) {
	if s.embeddingsFn != nil {
		if svc := s.embeddingsFn(); svc != nil {
			return svc, nil
		}
	}
	return nil, fmt.Errorf("%w: embeddings service unavailable", ErrServiceUnavailable)
}

func activeConfiguredModelPath(cfg *config.Config) string {
	if cfg == nil || strings.TrimSpace(cfg.AI.Embeddings.ModelFile) == "" {
		return ""
	}
	return cfg.AIEmbeddingsModelPath()
}

// GetAIEmbeddings returns effective embeddings settings, live runtime status,
// the curated 4-model built-in catalog, and locally installed .gguf model files.
func (s *Service) GetAIEmbeddings(ctx context.Context) (AIEmbeddingsResource, error) {
	embSvc, err := s.embeddingsService()
	if err != nil {
		return AIEmbeddingsResource{}, err
	}
	cfg := s.cfgFn()
	status, err := embSvc.Status(ctx)
	if err != nil {
		return AIEmbeddingsResource{}, err
	}
	installed, err := embSvc.ListInstalledModels(activeConfiguredModelPath(cfg))
	if err != nil {
		return AIEmbeddingsResource{}, err
	}
	return AIEmbeddingsResource{
		Settings:        AIEmbeddingsSettings(cfg),
		Status:          status,
		Catalog:         embSvc.Catalog(),
		InstalledModels: installed,
	}, nil
}

// UpdateAIEmbeddings validates, encrypts (for ai.embeddings.api_key), persists,
// and atomically applies live semantic search embeddings settings under
// WithOperationalSettingsLock, writing an Admin audit log entry. Requires Admin
// role and fresh Step-up Re-authentication.
func (s *Service) UpdateAIEmbeddings(ctx context.Context, p *authctx.Principal, patch AIEmbeddingsPatch, clientIP string) (AIEmbeddingsResource, error) {
	if s.applyAIEmbeddingsConfig == nil {
		return AIEmbeddingsResource{}, errors.New("settings: runtime AI configuration updates are unavailable")
	}
	embSvc, err := s.embeddingsService()
	if err != nil {
		return AIEmbeddingsResource{}, err
	}

	if err := validateAIEmbeddingsPatchSyntax(patch); err != nil {
		return AIEmbeddingsResource{}, err
	}

	var result AIEmbeddingsResource
	err = s.WithOperationalSettingsLock(func() error {
		if err := s.authorizeMutation(ctx, s.store.Queries(), p, true, true); err != nil {
			return err
		}

		current := s.cfgFn()
		changes, apiKeyReplacedOrCleared, err := buildAIEmbeddingsChanges(current, patch)
		if err != nil {
			return err
		}

		// Reject any explicit or mode-switch edit targeting an env/toml-locked key.
		for key := range changes {
			if field, _ := current.Setting(key); field.Locked {
				return fmt.Errorf("%w: %s", config.ErrSettingLocked, key)
			}
		}

		// Encrypt a newly provided plaintext API key under the Instance DEK.
		if patch.APIKey != nil && *patch.APIKey != "" {
			enc, err := s.crypto.EncryptForInstance(
				ctx,
				config.AIEmbeddingsAPIKeyRecordID,
				config.AIEmbeddingsAPIKeyKey,
				[]byte(*patch.APIKey),
			)
			if err != nil {
				return err
			}
			changes[config.AIEmbeddingsAPIKeyKey] = enc
		}

		next, err := current.WithOperationalSettings(changes)
		if err != nil {
			if errors.Is(err, config.ErrSettingLocked) {
				return err
			}
			return fmt.Errorf("%w: %v", ErrValidation, err)
		}

		targetMode := next.AI.Embeddings.Mode()
		if patch.Mode != nil && *patch.Mode != targetMode {
			switch *patch.Mode {
			case config.AIEmbeddingsBuiltIn:
				return fmt.Errorf("%w: model_file is required for built-in embeddings mode", ErrValidation)
			case config.AIEmbeddingsExternal:
				return fmt.Errorf("%w: url and model are required for external embeddings mode", ErrValidation)
			case config.AIEmbeddingsDisabled:
				return fmt.Errorf("%w: cannot disable embeddings while a config-managed mode is active", ErrValidation)
			}
		}

		// clear_vectors is only allowed when turning semantic search off (or
		// explicitly purging while already off).
		if patch.ClearVectors && targetMode != config.AIEmbeddingsDisabled {
			return fmt.Errorf("%w: clear_vectors can only be set when turning semantic search off", ErrValidation)
		}

		// Never allow changing ai.embeddings.url to a non-empty URL while a
		// DB-stored api_key remains in place unless the request explicitly
		// supplies a new api_key or sets clear_api_key: true. This blocks both
		// direct URL changes and two-step swaps through disabled/built_in modes.
		apiKeyField, _ := current.Setting(config.AIEmbeddingsAPIKeyKey)
		if current.AI.Embeddings.APIKey != "" &&
			apiKeyField.Source == config.SourceDB &&
			!apiKeyReplacedOrCleared &&
			next.AI.Embeddings.URL != "" &&
			current.AI.Embeddings.URL != next.AI.Embeddings.URL {
			return fmt.Errorf("%w: explicitly provide a new api_key or set clear_api_key when changing ai.embeddings.url", ErrValidation)
		}

		nextModelPath := ""
		if targetMode == config.AIEmbeddingsBuiltIn {
			modelFileField, _ := next.Setting(config.AIEmbeddingsModelFileKey)
			if patch.ModelFile != nil && strings.TrimSpace(*patch.ModelFile) != "" {
				resolved, rerr := embSvc.ResolveManagedModelPath(strings.TrimSpace(*patch.ModelFile))
				if rerr != nil {
					return fmt.Errorf("%w: %v", ErrValidation, rerr)
				}
				nextModelPath = resolved
			} else if modelFileField.Source == config.SourceDB {
				resolved, rerr := embSvc.ResolveManagedModelPath(next.AI.Embeddings.ModelFile)
				if rerr != nil {
					return fmt.Errorf("%w: %v", ErrValidation, rerr)
				}
				nextModelPath = resolved
			} else {
				nextModelPath = next.AIEmbeddingsModelPath()
			}
		}

		// Verify any retained DB-stored API key decrypts cleanly BEFORE committing
		// to SQLite so live Reconfigure cannot fail post-commit on a corrupt envelope.
		if targetMode == config.AIEmbeddingsExternal && next.AI.Embeddings.APIKey != "" && !apiKeyReplacedOrCleared {
			if _, err := next.ResolveAIEmbeddingsAPIKey(func(recordID, purpose, encodedEnvelope string) ([]byte, error) {
				return s.crypto.DecryptForInstance(ctx, recordID, purpose, encodedEnvelope)
			}); err != nil {
				return fmt.Errorf("%w: stored ai.embeddings.api_key could not be decrypted; supply a new api_key or set clear_api_key", ErrValidation)
			}
		}

		// Enforce confirm_model_switch when replacing an existing active index.
		needsConfirm, currentModel, err := embSvc.RequiresModelSwitchConfirmation(ctx, next.AI.Embeddings, nextModelPath)
		if err != nil {
			return err
		}
		if needsConfirm && !patch.ConfirmModelSwitch {
			return &ModelSwitchConfirmationError{
				CurrentModel: currentModel,
				TargetModel:  next.AI.Embeddings.EffectiveModel(),
			}
		}

		changedFields := make([]string, 0, len(changes))
		for key := range changes {
			changedFields = append(changedFields, strings.TrimPrefix(key, "ai.embeddings."))
		}
		slices.Sort(changedFields)

		clearVectors := targetMode == config.AIEmbeddingsDisabled && patch.ClearVectors
		statusCtx := ctx
		if len(changes) > 0 || clearVectors {
			err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
					return err
				}
				now := db.FormatTime(s.clock.Now())
				for key, value := range changes {
					if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
						Key:       key,
						Value:     value,
						UpdatedAt: now,
					}); err != nil {
						return err
					}
				}
				return insertAuditLog(ctx, q, now, auditEntry{
					WorkspaceID: p.WorkspaceID,
					ActorType:   "user",
					ActorID:     p.UserID,
					ClientIP:    clientIP,
					Action:      "admin.ai_embeddings_settings_updated",
					TargetType:  "instance",
					Metadata: map[string]any{
						"mode":                 string(targetMode),
						"url":                  next.AI.Embeddings.URL,
						"model_file":           next.AI.Embeddings.ModelFile,
						"model":                next.AI.Embeddings.EffectiveModel(),
						"threads":              next.AI.Embeddings.Threads,
						"api_key_set":          next.AI.Embeddings.APIKey != "",
						"clear_vectors":        clearVectors,
						"confirm_model_switch": patch.ConfirmModelSwitch,
						"changed_fields":       changedFields,
					},
				})
			})
			if err != nil {
				return err
			}

			// Detach from caller cancellation once SQLite has committed so a
			// client disconnect or proxy timeout cannot leave the live
			// embeddings service out of sync with the saved config.
			applyCtx, cancelApply := context.WithTimeout(context.WithoutCancel(ctx), aiEmbeddingsApplyTimeout)
			defer cancelApply()
			statusCtx = applyCtx

			reconfigOpts := embeddings.ReconfigureOptions{
				ModelPath:    nextModelPath,
				ClearVectors: clearVectors,
			}
			if err := s.applyAIEmbeddingsConfig(applyCtx, next, reconfigOpts); err != nil {
				return err
			}
		}

		status, err := embSvc.Status(statusCtx)
		if err != nil {
			return err
		}
		installed, err := embSvc.ListInstalledModels(activeConfiguredModelPath(next))
		if err != nil {
			return err
		}
		result = AIEmbeddingsResource{
			Settings:        AIEmbeddingsSettings(next),
			Status:          status,
			Catalog:         embSvc.Catalog(),
			InstalledModels: installed,
		}
		return nil
	})
	if err != nil {
		return AIEmbeddingsResource{}, err
	}
	return result, nil
}

func validateAIEmbeddingsPatchSyntax(patch AIEmbeddingsPatch) error {
	if patch.Mode != nil {
		switch *patch.Mode {
		case config.AIEmbeddingsDisabled, config.AIEmbeddingsBuiltIn, config.AIEmbeddingsExternal:
		default:
			return fmt.Errorf("%w: unsupported mode %q", ErrValidation, *patch.Mode)
		}
	}
	if patch.ClearAPIKey && patch.APIKey != nil && *patch.APIKey != "" {
		return fmt.Errorf("%w: cannot both set api_key and clear_api_key", ErrValidation)
	}
	if patch.APIKey != nil && *patch.APIKey != "" {
		if len(*patch.APIKey) > 4096 {
			return fmt.Errorf("%w: api_key must be at most 4096 bytes", ErrValidation)
		}
		if strings.ContainsFunc(*patch.APIKey, unicode.IsControl) {
			return fmt.Errorf("%w: api_key must not contain control characters", ErrValidation)
		}
	}
	if patch.Threads != nil && (*patch.Threads < 0 || *patch.Threads > config.AIEmbeddingsMaxThreads) {
		return fmt.Errorf("%w: threads must be between 0 and %d", ErrValidation, config.AIEmbeddingsMaxThreads)
	}
	hasNonEmptyURL := patch.URL != nil && strings.TrimSpace(*patch.URL) != ""
	hasNonEmptyModelFile := patch.ModelFile != nil && strings.TrimSpace(*patch.ModelFile) != ""
	if hasNonEmptyURL && hasNonEmptyModelFile {
		return fmt.Errorf("%w: url and model_file cannot both be set", ErrValidation)
	}
	if hasNonEmptyModelFile {
		if err := embeddings.ValidateModelFilename(strings.TrimSpace(*patch.ModelFile)); err != nil {
			return fmt.Errorf("%w: %v", ErrValidation, err)
		}
	}
	return nil
}

func buildAIEmbeddingsChanges(current *config.Config, patch AIEmbeddingsPatch) (map[string]string, bool, error) {
	changes := make(map[string]string)

	hasNonEmptyURL := patch.URL != nil && strings.TrimSpace(*patch.URL) != ""
	hasNonEmptyModelFile := patch.ModelFile != nil && strings.TrimSpace(*patch.ModelFile) != ""
	hasNonEmptyModel := patch.Model != nil && strings.TrimSpace(*patch.Model) != ""
	hasNonEmptyAPIKey := patch.APIKey != nil && *patch.APIKey != ""
	clearAPIKey := patch.ClearAPIKey || (patch.APIKey != nil && *patch.APIKey == "")
	apiKeyReplacedOrCleared := hasNonEmptyAPIKey || clearAPIKey

	currentMode := current.AI.Embeddings.Mode()
	targetMode := currentMode

	if patch.Mode != nil {
		targetMode = *patch.Mode
	} else {
		switch {
		case hasNonEmptyURL:
			targetMode = config.AIEmbeddingsExternal
		case hasNonEmptyModelFile:
			targetMode = config.AIEmbeddingsBuiltIn
		case patch.URL != nil && strings.TrimSpace(*patch.URL) == "" && currentMode == config.AIEmbeddingsExternal:
			targetMode = config.AIEmbeddingsDisabled
		case patch.ModelFile != nil && strings.TrimSpace(*patch.ModelFile) == "" && currentMode == config.AIEmbeddingsBuiltIn:
			targetMode = config.AIEmbeddingsDisabled
		}
	}

	isLocked := func(key string) bool {
		f, _ := current.Setting(key)
		return f.Locked
	}

	switch targetMode {
	case config.AIEmbeddingsDisabled:
		if hasNonEmptyURL || hasNonEmptyModelFile || hasNonEmptyModel || hasNonEmptyAPIKey {
			return nil, false, fmt.Errorf("%w: cannot set url, model_file, model, or api_key when disabling embeddings", ErrValidation)
		}
		if patch.URL != nil || current.AI.Embeddings.URL != "" {
			changes[config.AIEmbeddingsURLKey] = ""
		}
		if patch.ModelFile != nil || current.AI.Embeddings.ModelFile != "" {
			changes[config.AIEmbeddingsModelFileKey] = ""
		}
		if patch.Model != nil || (current.AI.Embeddings.Model != "" && !isLocked(config.AIEmbeddingsModelKey)) {
			changes[config.AIEmbeddingsModelKey] = ""
		}

	case config.AIEmbeddingsBuiltIn:
		if hasNonEmptyURL {
			return nil, false, fmt.Errorf("%w: cannot set url when mode is built_in", ErrValidation)
		}
		if hasNonEmptyAPIKey {
			return nil, false, fmt.Errorf("%w: cannot set api_key when mode is built_in", ErrValidation)
		}
		if patch.URL != nil || current.AI.Embeddings.URL != "" {
			changes[config.AIEmbeddingsURLKey] = ""
		}
		// Switching External -> Built-in clears ai.embeddings.model (unless the
		// caller explicitly provides one or the model key is config-locked) so
		// EffectiveModel() derives from model_file.
		if patch.Model != nil {
			changes[config.AIEmbeddingsModelKey] = *patch.Model
		} else if currentMode == config.AIEmbeddingsExternal && current.AI.Embeddings.Model != "" && !isLocked(config.AIEmbeddingsModelKey) {
			changes[config.AIEmbeddingsModelKey] = ""
		}
		if patch.ModelFile != nil {
			changes[config.AIEmbeddingsModelFileKey] = *patch.ModelFile
		}

	case config.AIEmbeddingsExternal:
		if hasNonEmptyModelFile {
			return nil, false, fmt.Errorf("%w: cannot set model_file when mode is external", ErrValidation)
		}
		// Switching Built-in -> External clears ai.embeddings.model_file.
		if patch.ModelFile != nil || current.AI.Embeddings.ModelFile != "" {
			changes[config.AIEmbeddingsModelFileKey] = ""
		}
		if patch.URL != nil {
			changes[config.AIEmbeddingsURLKey] = *patch.URL
		}
		if patch.Model != nil {
			changes[config.AIEmbeddingsModelKey] = *patch.Model
		}
	}

	if patch.Threads != nil {
		changes[config.AIEmbeddingsThreadsKey] = strconv.Itoa(*patch.Threads)
	}
	if apiKeyReplacedOrCleared {
		// Reserve key for lock checking; caller overwrites with ciphertext when non-empty.
		changes[config.AIEmbeddingsAPIKeyKey] = ""
	}

	return changes, apiKeyReplacedOrCleared, nil
}

// TestAIEmbeddings probes submitted (or saved) external credentials or built-in
// helper readiness under Option B outbound rules without persisting any changes.
// Never sends a saved API key to a different URL. Requires Admin role and fresh
// Step-up Re-authentication.
func (s *Service) TestAIEmbeddings(ctx context.Context, p *authctx.Principal, req AIEmbeddingsTestRequest, clientIP string) (AIEmbeddingsTestResult, error) {
	embSvc, err := s.embeddingsService()
	if err != nil {
		return AIEmbeddingsTestResult{}, err
	}
	if err := s.authorizeMutation(ctx, s.store.Queries(), p, true, true); err != nil {
		return AIEmbeddingsTestResult{}, err
	}

	if req.Mode != nil && *req.Mode != config.AIEmbeddingsBuiltIn && *req.Mode != config.AIEmbeddingsExternal {
		return AIEmbeddingsTestResult{}, fmt.Errorf("%w: unsupported test mode %q", ErrValidation, *req.Mode)
	}
	if req.ClearAPIKey && req.APIKey != nil && *req.APIKey != "" {
		return AIEmbeddingsTestResult{}, fmt.Errorf("%w: cannot both set api_key and clear_api_key", ErrValidation)
	}
	if req.APIKey != nil && *req.APIKey != "" {
		if len(*req.APIKey) > 4096 {
			return AIEmbeddingsTestResult{}, fmt.Errorf("%w: api_key must be at most 4096 bytes", ErrValidation)
		}
		if strings.ContainsFunc(*req.APIKey, unicode.IsControl) {
			return AIEmbeddingsTestResult{}, fmt.Errorf("%w: api_key must not contain control characters", ErrValidation)
		}
	}
	hasReqURL := req.URL != nil && strings.TrimSpace(*req.URL) != ""
	hasReqModelFile := req.ModelFile != nil && strings.TrimSpace(*req.ModelFile) != ""
	if hasReqURL && hasReqModelFile {
		return AIEmbeddingsTestResult{}, fmt.Errorf("%w: url and model_file cannot both be set", ErrValidation)
	}

	current := s.cfgFn()
	targetMode := current.AI.Embeddings.Mode()
	if req.Mode != nil {
		targetMode = *req.Mode
	} else if hasReqURL {
		targetMode = config.AIEmbeddingsExternal
	} else if hasReqModelFile {
		targetMode = config.AIEmbeddingsBuiltIn
	}

	if targetMode == config.AIEmbeddingsDisabled {
		return AIEmbeddingsTestResult{}, ErrAIEmbeddingsNotConfigured
	}

	var result AIEmbeddingsTestResult
	start := time.Now()

	switch targetMode {
	case config.AIEmbeddingsBuiltIn:
		if hasReqURL {
			return AIEmbeddingsTestResult{}, fmt.Errorf("%w: cannot provide url when testing built_in mode", ErrValidation)
		}
		modelFile := current.AI.Embeddings.ModelFile
		modelFileField, _ := current.Setting(config.AIEmbeddingsModelFileKey)
		var resolvedPath string
		if req.ModelFile != nil {
			modelFile = strings.TrimSpace(*req.ModelFile)
			if modelFile == "" {
				return AIEmbeddingsTestResult{}, fmt.Errorf("%w: model_file is required when testing built_in mode", ErrValidation)
			}
			var rerr error
			resolvedPath, rerr = embSvc.ResolveManagedModelPath(modelFile)
			if rerr != nil {
				return AIEmbeddingsTestResult{}, fmt.Errorf("%w: %v", ErrValidation, rerr)
			}
		} else {
			if modelFile == "" {
				return AIEmbeddingsTestResult{}, fmt.Errorf("%w: model_file is required when testing built_in mode", ErrValidation)
			}
			var rerr error
			if modelFileField.Source == config.SourceDB {
				resolvedPath, rerr = embSvc.ResolveManagedModelPath(modelFile)
			} else {
				resolvedPath, rerr = config.ResolveAIModelPath(current.DataDir, modelFile)
			}
			if rerr != nil {
				return AIEmbeddingsTestResult{}, fmt.Errorf("%w: %v", ErrValidation, rerr)
			}
		}
		effectiveModel := config.AIEmbeddingsSettings{ModelFile: modelFile}.EffectiveModel()
		if req.Model != nil && strings.TrimSpace(*req.Model) != "" {
			effectiveModel = strings.TrimSpace(*req.Model)
		} else if req.ModelFile == nil && current.AI.Embeddings.Mode() == config.AIEmbeddingsBuiltIn {
			effectiveModel = current.AI.Embeddings.EffectiveModel()
		}
		probe := embSvc.ProbeBuiltIn(ctx, resolvedPath)
		result = AIEmbeddingsTestResult{
			OK:         probe.OK,
			Mode:       config.AIEmbeddingsBuiltIn,
			Model:      effectiveModel,
			Dimensions: probe.Dimensions,
			LatencyMS:  time.Since(start).Milliseconds(),
			ErrorCode:  probe.ErrorCode,
			Error:      probe.Error,
		}

	case config.AIEmbeddingsExternal:
		if hasReqModelFile {
			return AIEmbeddingsTestResult{}, fmt.Errorf("%w: cannot provide model_file when testing external mode", ErrValidation)
		}
		rawURL := current.AI.Embeddings.URL
		if req.URL != nil {
			rawURL = strings.TrimSpace(*req.URL)
		}
		if rawURL == "" {
			return AIEmbeddingsTestResult{}, fmt.Errorf("%w: url is required when testing external mode", ErrValidation)
		}
		targetModel := current.AI.Embeddings.Model
		if req.Model != nil {
			targetModel = strings.TrimSpace(*req.Model)
		}
		if targetModel == "" || strings.ContainsFunc(targetModel, unicode.IsControl) {
			return AIEmbeddingsTestResult{}, fmt.Errorf("%w: model is required and must not contain control characters", ErrValidation)
		}

		parsedURL, urlErr := outbound.AIURL(rawURL)
		if urlErr != nil {
			if errors.Is(urlErr, outbound.ErrDestination) {
				result = AIEmbeddingsTestResult{
					OK:        false,
					Mode:      config.AIEmbeddingsExternal,
					Model:     targetModel,
					LatencyMS: time.Since(start).Milliseconds(),
					ErrorCode: "destination_blocked",
					Error:     outbound.ErrDestination.Error(),
				}
				break
			}
			return AIEmbeddingsTestResult{}, fmt.Errorf("%w: %v", ErrValidation, urlErr)
		}
		normalizedURL := strings.TrimRight(parsedURL.String(), "/")
		host := parsedURL.Hostname()

		apiKey, keyErr := s.resolveTestExternalAPIKey(ctx, current, req, normalizedURL)
		if keyErr != nil {
			return AIEmbeddingsTestResult{}, keyErr
		}

		origins, origErr := s.loadPrivateOrigins(ctx)
		if origErr != nil {
			return AIEmbeddingsTestResult{}, origErr
		}
		policy := outbound.Policy{
			PrivateOrigins: origins,
			Network:        s.providerNetwork,
		}
		remotePublic, _ := outbound.DetectRemotePublicAIHost(ctx, normalizedURL, policy)

		client, clientErr := embeddings.NewClient(embeddings.ClientOptions{
			BaseURL:            normalizedURL,
			Model:              targetModel,
			APIKey:             apiKey,
			InteractiveTimeout: aiEmbeddingsTestTimeout,
			PrivateOrigins:     origins,
			Network:            s.providerNetwork,
		})
		if clientErr != nil {
			return AIEmbeddingsTestResult{}, fmt.Errorf("%w: %v", ErrValidation, clientErr)
		}
		defer client.CloseIdleConnections()

		dims, probeErr := client.Probe(ctx)
		latencyMS := time.Since(start).Milliseconds()

		result = AIEmbeddingsTestResult{
			OK:               probeErr == nil,
			Mode:             config.AIEmbeddingsExternal,
			Model:            targetModel,
			Dimensions:       dims,
			LatencyMS:        latencyMS,
			RemotePublicHost: remotePublic,
			Host:             host,
		}
		if probeErr != nil {
			classifyExternalProbeError(ctx, &result, probeErr, normalizedURL, apiKey != "", policy)
		}
	}

	// Write a privacy-safe Admin audit entry for the test action.
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		now := db.FormatTime(s.clock.Now())
		return insertAuditLog(ctx, q, now, auditEntry{
			WorkspaceID: p.WorkspaceID,
			ActorType:   "user",
			ActorID:     p.UserID,
			ClientIP:    clientIP,
			Action:      "admin.ai_embeddings_tested",
			TargetType:  "instance",
			Metadata: map[string]any{
				"mode":                   string(result.Mode),
				"model":                  result.Model,
				"host":                   result.Host,
				"ok":                     result.OK,
				"dimensions":             result.Dimensions,
				"remote_public_host":     result.RemotePublicHost,
				"private_origin_blocked": result.PrivateOriginBlocked,
				"error_code":             result.ErrorCode,
			},
		})
	}); err != nil {
		return AIEmbeddingsTestResult{}, err
	}

	return result, nil
}

// resolveTestExternalAPIKey resolves the Bearer token for POST /test.
// A saved API key (whether DB-stored or config-managed) is ONLY reused when
// normalizedTargetURL matches the currently saved URL and neither clear_api_key
// nor a replacement api_key was provided.
func (s *Service) resolveTestExternalAPIKey(ctx context.Context, current *config.Config, req AIEmbeddingsTestRequest, normalizedTargetURL string) (string, error) {
	if req.ClearAPIKey || (req.APIKey != nil && *req.APIKey == "") {
		return "", nil
	}
	if req.APIKey != nil {
		return *req.APIKey, nil
	}
	if current == nil || current.AI.Embeddings.APIKey == "" {
		return "", nil
	}
	if current.AI.Embeddings.URL == "" || normalizedTargetURL != current.AI.Embeddings.URL {
		return "", nil
	}
	return current.ResolveAIEmbeddingsAPIKey(func(recordID, purpose, encodedEnvelope string) ([]byte, error) {
		return s.crypto.DecryptForInstance(ctx, recordID, purpose, encodedEnvelope)
	})
}

func (s *Service) loadPrivateOrigins(ctx context.Context) ([]string, error) {
	row, err := s.store.Queries().GetSyncProviderSettings(ctx)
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

func classifyExternalProbeError(ctx context.Context, result *AIEmbeddingsTestResult, probeErr error, normalizedURL string, hasAPIKey bool, policy outbound.Policy) {
	switch {
	case errors.Is(probeErr, outbound.ErrDestination):
		privBlocked, insecureHTTPKey, privOrigin := outbound.ClassifyAIDestinationBlock(ctx, normalizedURL, hasAPIKey, policy)
		if privBlocked {
			result.RemotePublicHost = false
			result.PrivateOriginBlocked = true
			result.PrivateOrigin = privOrigin
			result.ErrorCode = "private_origin_blocked"
			result.Error = fmt.Sprintf(
				"This private or Docker origin (%s) is blocked by the outbound policy. Approve it in Connected accounts -> Servers on your own network.",
				privOrigin,
			)
		} else if insecureHTTPKey {
			result.ErrorCode = "insecure_http_api_key"
			result.Error = "Refusing to send an API key over unencrypted HTTP to a public remote host. Use HTTPS instead."
		} else {
			result.ErrorCode = "destination_blocked"
			result.Error = outbound.ErrDestination.Error()
		}
	case errors.Is(probeErr, embeddings.ErrUnauthorized):
		result.ErrorCode = "unauthorized"
		result.Error = "The embeddings endpoint rejected the API key (HTTP 401/403)."
	case errors.Is(probeErr, embeddings.ErrRateLimited):
		result.ErrorCode = "rate_limited"
		result.Error = "The embeddings endpoint rate-limited the probe request (HTTP 429)."
	case errors.Is(probeErr, embeddings.ErrEndpointStatus):
		result.ErrorCode = "endpoint_error"
		result.Error = logging.SummarizeError(probeErr.Error(), "The embeddings endpoint returned an error status.")
	case errors.Is(probeErr, embeddings.ErrInvalidResponse):
		result.ErrorCode = "invalid_response"
		result.Error = "The embeddings endpoint returned an unexpected response format."
	case errors.Is(probeErr, context.DeadlineExceeded):
		result.ErrorCode = "timeout"
		result.Error = "The embeddings endpoint timed out before responding."
	default:
		result.ErrorCode = "connection_failed"
		result.Error = logging.SummarizeError(probeErr.Error(), "Could not connect to the embeddings endpoint.")
	}
}

// StartAIModelDownload validates a curated catalog model download request,
// enforces license acceptance and <data.dir>/models writability, enqueues
// maintenance.download_ai_model under the single Instance-wide dedupe cap, and
// writes an Admin audit log entry. Requires Admin role and fresh Step-up.
func (s *Service) StartAIModelDownload(ctx context.Context, p *authctx.Principal, req AIModelDownloadRequest, clientIP string) (AIModelDownloadResponse, error) {
	embSvc, err := s.embeddingsService()
	if err != nil {
		return AIModelDownloadResponse{}, err
	}
	if err := s.authorizeMutation(ctx, s.store.Queries(), p, true, true); err != nil {
		return AIModelDownloadResponse{}, err
	}

	model, ok := embSvc.CatalogModelByID(req.ModelID)
	if !ok {
		return AIModelDownloadResponse{}, fmt.Errorf("%w: %q", embeddings.ErrUnknownModel, strings.TrimSpace(req.ModelID))
	}
	if model.RequiresLicenseAcceptance && !req.AcceptLicense {
		return AIModelDownloadResponse{}, &LicenseAcceptanceError{
			ModelID:          model.ID,
			LicenseName:      model.LicenseName,
			LicenseURL:       model.LicenseURL,
			ProhibitedUseURL: model.ProhibitedUseURL,
		}
	}
	if err := embSvc.CheckModelsDirWritable(); err != nil {
		return AIModelDownloadResponse{}, err
	}
	// Refuse to silently replace a model file that is already installed on disk
	// and currently configured as model_file. (If model_file is configured but
	// missing on disk, downloading it is allowed.)
	if embSvc.IsActiveInstalledModel(model.Filename, activeConfiguredModelPath(s.cfgFn())) {
		return AIModelDownloadResponse{}, fmt.Errorf("%w: %q is already installed and currently active", embeddings.ErrModelInUse, model.Filename)
	}

	var enqueued embeddings.DownloadEnqueueResult
	err = s.store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(txCtx, q, p, true, true); err != nil {
			return err
		}
		res, err := embSvc.EnqueueModelDownloadTx(txCtx, q, model.ID)
		if err != nil {
			return err
		}
		enqueued = res
		if res.Deduplicated {
			return nil
		}
		now := db.FormatTime(s.clock.Now())
		if err := insertAuditLog(txCtx, q, now, auditEntry{
			WorkspaceID: p.WorkspaceID,
			ActorType:   "user",
			ActorID:     p.UserID,
			ClientIP:    clientIP,
			Action:      "admin.ai_model_download_started",
			TargetType:  "ai_model",
			TargetID:    model.ID,
			Metadata: map[string]any{
				"model_id":       model.ID,
				"filename":       model.Filename,
				"job_id":         res.Job.ID,
				"accept_license": req.AcceptLicense,
			},
		}); err != nil {
			return err
		}
		jobID := res.Job.ID
		db.AfterCommit(txCtx, func() {
			embSvc.PublishDownloadStatus(adminstream.AIDownloadStatus{
				JobID:           jobID,
				ModelID:         model.ID,
				Stage:           embeddings.DownloadStageQueued,
				BytesDownloaded: 0,
				TotalBytes:      model.SizeBytes,
			})
		})
		return nil
	})
	if err != nil {
		return AIModelDownloadResponse{}, err
	}

	return AIModelDownloadResponse{
		JobID:      enqueued.Job.ID,
		ModelID:    enqueued.Model.ID,
		Filename:   enqueued.Model.Filename,
		Status:     string(enqueued.Job.Status),
		TotalBytes: enqueued.Model.SizeBytes,
	}, nil
}

// DeleteAIModel removes an unused local .gguf model file from <data.dir>/models
// and records an Admin audit log entry. Validates basename-only filename and
// symlink containment, rejecting active configured models and actively
// downloading models with conflict errors. Requires Admin role and fresh Step-up.
func (s *Service) DeleteAIModel(ctx context.Context, p *authctx.Principal, filename, clientIP string) error {
	embSvc, err := s.embeddingsService()
	if err != nil {
		return err
	}

	return s.WithOperationalSettingsLock(func() error {
		removed := false
		txErr := s.store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
			if err := s.authorizeMutation(txCtx, q, p, true, true); err != nil {
				return err
			}
			if err := embeddings.ValidateModelFilename(filename); err != nil {
				return err
			}

			current := s.cfgFn()
			activePath := activeConfiguredModelPath(current)

			dlJobID, dlModelID, dlFilename, _, err := embSvc.ActiveDownloadTx(txCtx, q)
			if err != nil {
				return err
			}

			targetPath, sizeBytes, catalogModelID, err := embSvc.InspectModelForRemoval(filename, activePath, dlJobID, dlModelID, dlFilename)
			if err != nil {
				return err
			}

			now := db.FormatTime(s.clock.Now())
			meta := map[string]any{
				"filename":   filename,
				"size_bytes": sizeBytes,
			}
			if catalogModelID != "" {
				meta["catalog_model_id"] = catalogModelID
			}
			// Insert the audit entry before removing the file so a SQLite insert
			// failure never leaves an unaudited deletion; if os.Remove fails the
			// transaction rolls back.
			if err := insertAuditLog(txCtx, q, now, auditEntry{
				WorkspaceID: p.WorkspaceID,
				ActorType:   "user",
				ActorID:     p.UserID,
				ClientIP:    clientIP,
				Action:      "admin.ai_model_deleted",
				TargetType:  "ai_model",
				TargetID:    filename,
				Metadata:    meta,
			}); err != nil {
				return err
			}
			if err := os.Remove(targetPath); err != nil {
				if errors.Is(err, os.ErrNotExist) {
					return embeddings.ErrModelNotFound
				}
				return fmt.Errorf("settings: remove model file: %w", err)
			}
			removed = true
			return nil
		})
		if txErr != nil && removed {
			s.logger.ErrorContext(ctx, "audit transaction commit failed after removing AI model file",
				"filename", filename,
				"error", txErr,
			)
		}
		return txErr
	})
}

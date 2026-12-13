package config

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// ErrAIEmbeddingsCryptoUnavailable reports that a DB-stored ai.embeddings.api_key
// cannot be decrypted because no crypto decryptor is available.
var ErrAIEmbeddingsCryptoUnavailable = errors.New("crypto service unavailable to decrypt ai.embeddings.api_key")

const (
	AIEmbeddingsURLKey       = "ai.embeddings.url"
	AIEmbeddingsModelFileKey = "ai.embeddings.model_file"
	AIEmbeddingsModelKey     = "ai.embeddings.model"
	AIEmbeddingsAPIKeyKey    = "ai.embeddings.api_key"
	AIEmbeddingsThreadsKey   = "ai.embeddings.threads"

	// AIEmbeddingsAPIKeyRecordID is the Instance DEK encryption record ID for ai.embeddings.api_key.
	AIEmbeddingsAPIKeyRecordID = "instance_ai_embeddings"

	// AIEmbeddingsMaxThreads is the maximum configurable CPU thread cap for the built-in AI helper.
	AIEmbeddingsMaxThreads = 256
)

// AIEmbeddingsMode identifies how the Instance computes text embeddings.
type AIEmbeddingsMode string

const (
	AIEmbeddingsDisabled AIEmbeddingsMode = "disabled"
	AIEmbeddingsBuiltIn  AIEmbeddingsMode = "built_in"
	AIEmbeddingsExternal AIEmbeddingsMode = "external"
)

// AISettings groups role-scoped AI model configuration (embeddings today,
// with room for future chat and background roles without renaming keys).
type AISettings struct {
	Embeddings AIEmbeddingsSettings
}

// AIEmbeddingsSettings holds operational runtime settings for semantic
// search embeddings.
type AIEmbeddingsSettings struct {
	URL       string
	ModelFile string
	Model     string
	APIKey    string
	Threads   int
}

// Mode reports whether embeddings are disabled, using the built-in AI helper,
// or targeting an external OpenAI-compatible endpoint.
func (s AIEmbeddingsSettings) Mode() AIEmbeddingsMode {
	switch {
	case s.URL != "":
		return AIEmbeddingsExternal
	case s.ModelFile != "":
		return AIEmbeddingsBuiltIn
	default:
		return AIEmbeddingsDisabled
	}
}

// Enabled reports whether semantic search embeddings are configured.
func (s AIEmbeddingsSettings) Enabled() bool {
	return s.Mode() != AIEmbeddingsDisabled
}

// EffectiveModel returns the configured model name, or the filename stem of
// ModelFile when using the built-in helper without an explicit model name.
func (s AIEmbeddingsSettings) EffectiveModel() string {
	if s.Model != "" {
		return s.Model
	}
	if s.ModelFile == "" {
		return ""
	}
	base := filepath.Base(s.ModelFile)
	return strings.TrimSuffix(base, filepath.Ext(base))
}

// AIModelsDir returns the dedicated models directory under the Instance data directory.
func (c *Config) AIModelsDir() string {
	return filepath.Join(c.DataDir, "models")
}

// AIEmbeddingsModelPath returns the resolved filesystem path for
// ai.embeddings.model_file, resolving relative paths inside AIModelsDir.
func (c *Config) AIEmbeddingsModelPath() string {
	if c.AI.Embeddings.ModelFile == "" {
		return ""
	}
	if filepath.IsAbs(c.AI.Embeddings.ModelFile) {
		return filepath.Clean(c.AI.Embeddings.ModelFile)
	}
	return filepath.Join(c.AIModelsDir(), filepath.Clean(c.AI.Embeddings.ModelFile))
}

func aiFields() []FieldSpec {
	return []FieldSpec{
		{
			Key:             AIEmbeddingsURLKey,
			EnvVar:          "OUTPOST_AI_EMBEDDINGS_URL",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Base URL of an external OpenAI-compatible embeddings endpoint (for example http://127.0.0.1:11434, http://ollama:11434, or https://api.openai.com). Empty selects the built-in AI helper when ai.embeddings.model_file is set. Private LAN and Docker short-name origins (such as http://ollama:11434) must be approved in Admin under Connected Accounts -> Servers on your own network. Privacy warning: configuring a remote public API sends Note, Drive, and Email text outside your Instance.",
		},
		{
			Key:             AIEmbeddingsModelFileKey,
			EnvVar:          "OUTPOST_AI_EMBEDDINGS_MODEL_FILE",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Path to a GGUF embedding model file for the built-in AI helper. Relative paths resolve inside <data.dir>/models and reject path traversal. Leave empty when using an external URL or keeping embeddings disabled.",
		},
		{
			Key:             AIEmbeddingsModelKey,
			EnvVar:          "OUTPOST_AI_EMBEDDINGS_MODEL",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Model name sent to /v1/embeddings for external endpoints (required when ai.embeddings.url is set; defaults to the ai.embeddings.model_file filename stem for the built-in helper).",
		},
		{
			Key:             AIEmbeddingsAPIKeyKey,
			EnvVar:          "OUTPOST_AI_EMBEDDINGS_API_KEY",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Sensitive:       true,
			Description:     "Optional Bearer API key sent to an external OpenAI-compatible embeddings endpoint, encrypted under the Instance key when stored in SQLite.",
		},
		{
			Key:             AIEmbeddingsThreadsKey,
			EnvVar:          "OUTPOST_AI_EMBEDDINGS_THREADS",
			Type:            TypeInt,
			Default:         0,
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "CPU thread cap for the built-in AI helper (0 to 256). Zero uses automatic sizing (half of available CPU cores, minimum 1). Positive values are clamped to available cores at runtime.",
		},
	}
}

func (a *AISettings) assign(key string, val any) bool {
	switch key {
	case AIEmbeddingsURLKey:
		a.Embeddings.URL = val.(string)
	case AIEmbeddingsModelFileKey:
		a.Embeddings.ModelFile = val.(string)
	case AIEmbeddingsModelKey:
		a.Embeddings.Model = val.(string)
	case AIEmbeddingsAPIKeyKey:
		a.Embeddings.APIKey = val.(string)
	case AIEmbeddingsThreadsKey:
		a.Embeddings.Threads = val.(int)
	default:
		return false
	}
	return true
}

func (a *AISettings) validate(dataDir string, apiKeyFromDB bool) error {
	return a.Embeddings.validate(dataDir, apiKeyFromDB)
}

func (s *AIEmbeddingsSettings) validate(dataDir string, apiKeyFromDB bool) error {
	if s.Threads < 0 || s.Threads > AIEmbeddingsMaxThreads {
		return fmt.Errorf("config %s must be between 0 and %d", AIEmbeddingsThreadsKey, AIEmbeddingsMaxThreads)
	}
	if strings.ContainsFunc(s.URL, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", AIEmbeddingsURLKey)
	}
	if strings.ContainsFunc(s.ModelFile, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", AIEmbeddingsModelFileKey)
	}
	if strings.ContainsFunc(s.Model, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", AIEmbeddingsModelKey)
	}
	// Encrypted DB values include JSON envelope and base64 overhead; plaintext
	// control-character and length checks apply to env/TOML inputs here
	// (decrypted DB keys are validated when constructing the embeddings client).
	if !apiKeyFromDB {
		if strings.ContainsFunc(s.APIKey, unicode.IsControl) {
			return fmt.Errorf("config %s must not contain control characters", AIEmbeddingsAPIKeyKey)
		}
		if len(s.APIKey) > 4096 {
			return fmt.Errorf("config %s must be at most 4096 bytes", AIEmbeddingsAPIKeyKey)
		}
	}

	s.URL = strings.TrimSpace(s.URL)
	s.ModelFile = strings.TrimSpace(s.ModelFile)
	s.Model = strings.TrimSpace(s.Model)

	if s.URL != "" && s.ModelFile != "" {
		return fmt.Errorf("config %s and %s cannot both be set; choose either an external URL or a built-in model file", AIEmbeddingsURLKey, AIEmbeddingsModelFileKey)
	}

	if s.URL != "" {
		u, err := outbound.AIURL(s.URL)
		if err != nil {
			return fmt.Errorf("config %s: %w", AIEmbeddingsURLKey, err)
		}
		s.URL = strings.TrimRight(u.String(), "/")
		if s.Model == "" {
			return fmt.Errorf("config %s is required when %s is set", AIEmbeddingsModelKey, AIEmbeddingsURLKey)
		}
	}

	if s.ModelFile != "" {
		cleaned, err := validateAIModelFile(dataDir, s.ModelFile)
		if err != nil {
			return fmt.Errorf("config %s: %w", AIEmbeddingsModelFileKey, err)
		}
		s.ModelFile = cleaned
	}

	return nil
}

// ResolveAIEmbeddingsAPIKey returns the effective Bearer API key for external
// embeddings. It invokes decrypt only when ai.embeddings.api_key comes from
// SQLite (SourceDB) and ai.embeddings.url is not overridden by env or
// outpost.toml; env/TOML keys are returned untouched without calling decrypt.
func (c *Config) ResolveAIEmbeddingsAPIKey(decrypt func(recordID, purpose, encodedEnvelope string) ([]byte, error)) (string, error) {
	raw := c.AI.Embeddings.APIKey
	if raw == "" {
		return "", nil
	}
	apiKeySetting, _ := c.Setting(AIEmbeddingsAPIKeyKey)
	if apiKeySetting.Source != SourceDB {
		return raw, nil
	}
	urlSetting, _ := c.Setting(AIEmbeddingsURLKey)
	if urlSetting.Source == SourceEnv || urlSetting.Source == SourceTOML || c.AI.Embeddings.Mode() != AIEmbeddingsExternal {
		return "", nil
	}
	if decrypt == nil {
		return "", ErrAIEmbeddingsCryptoUnavailable
	}
	plain, err := decrypt(AIEmbeddingsAPIKeyRecordID, AIEmbeddingsAPIKeyKey, raw)
	if err != nil {
		return "", fmt.Errorf("decrypt %s: %w", AIEmbeddingsAPIKeyKey, err)
	}
	return string(plain), nil
}

// reconcileAIEmbeddings resolves cross-layer mode precedence and ensures a
// DB-stored ai.embeddings.api_key is never applied when ai.embeddings.url is
// overridden by env or outpost.toml.
func (c *Config) reconcileAIEmbeddings() {
	urlSetting := c.resolved[AIEmbeddingsURLKey]
	modelFileSetting := c.resolved[AIEmbeddingsModelFileKey]
	modelSetting := c.resolved[AIEmbeddingsModelKey]
	apiKeySetting := c.resolved[AIEmbeddingsAPIKeyKey]

	hasURL := strings.TrimSpace(c.AI.Embeddings.URL) != ""
	hasModelFile := strings.TrimSpace(c.AI.Embeddings.ModelFile) != ""

	if hasURL && hasModelFile {
		urlRank := sourceRank(urlSetting.Source)
		modelFileRank := sourceRank(modelFileSetting.Source)
		switch {
		case urlRank > modelFileRank:
			// Higher-precedence env/toml external URL overrides a lower-precedence model_file
			// and any model name at or below the overridden layer.
			c.AI.Embeddings.ModelFile = ""
			modelFileSetting.Value = ""
			if modelFileSetting.Source == SourceDB {
				modelFileSetting.Source = SourceDefault
			}
			c.resolved[AIEmbeddingsModelFileKey] = modelFileSetting

			if sourceRank(modelSetting.Source) <= modelFileRank {
				c.AI.Embeddings.Model = ""
				modelSetting.Value = ""
				if modelSetting.Source == SourceDB {
					modelSetting.Source = SourceDefault
				}
				c.resolved[AIEmbeddingsModelKey] = modelSetting
			}
		case modelFileRank > urlRank:
			// Higher-precedence env/toml built-in model_file overrides a lower-precedence URL
			// and any external model name at or below the overridden layer / DB API key.
			c.AI.Embeddings.URL = ""
			urlSetting.Value = ""
			if urlSetting.Source == SourceDB {
				urlSetting.Source = SourceDefault
			}
			c.resolved[AIEmbeddingsURLKey] = urlSetting

			if sourceRank(modelSetting.Source) <= urlRank {
				c.AI.Embeddings.Model = ""
				modelSetting.Value = ""
				if modelSetting.Source == SourceDB {
					modelSetting.Source = SourceDefault
				}
				c.resolved[AIEmbeddingsModelKey] = modelSetting
			}
			if apiKeySetting.Source == SourceDB {
				c.AI.Embeddings.APIKey = ""
				apiKeySetting.Value = ""
				apiKeySetting.Source = SourceDefault
				c.resolved[AIEmbeddingsAPIKeyKey] = apiKeySetting
			}
		}
	}

	// Never apply a DB-stored API key when ai.embeddings.url is overridden by env or outpost.toml.
	if apiKeySetting.Source == SourceDB && (urlSetting.Source == SourceEnv || urlSetting.Source == SourceTOML) {
		c.AI.Embeddings.APIKey = ""
		apiKeySetting.Value = ""
		apiKeySetting.Source = SourceDefault
		c.resolved[AIEmbeddingsAPIKeyKey] = apiKeySetting
	}
}

func sourceRank(src Source) int {
	switch src {
	case SourceEnv:
		return 3
	case SourceTOML:
		return 2
	case SourceDB:
		return 1
	default:
		return 0
	}
}

// ResolveAIModelPath validates raw and resolves it to a clean filesystem path.
// Relative paths resolve inside <dataDir>/models and reject path traversal.
func ResolveAIModelPath(dataDir, raw string) (string, error) {
	if strings.ContainsFunc(raw, unicode.IsControl) {
		return "", fmt.Errorf("config %s must not contain control characters", AIEmbeddingsModelFileKey)
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("config %s is required", AIEmbeddingsModelFileKey)
	}
	cleaned, err := validateAIModelFile(dataDir, trimmed)
	if err != nil {
		return "", fmt.Errorf("config %s: %w", AIEmbeddingsModelFileKey, err)
	}
	if filepath.IsAbs(cleaned) {
		return cleaned, nil
	}
	return filepath.Join(dataDir, "models", cleaned), nil
}

func validateAIModelFile(dataDir, raw string) (string, error) {
	if strings.ContainsRune(raw, 0) || strings.ContainsRune(raw, '\\') {
		return "", fmt.Errorf("invalid model file path %q", raw)
	}
	if strings.HasSuffix(raw, "/") {
		return "", fmt.Errorf("model file path %q must name a file, not a directory", raw)
	}
	for _, seg := range strings.Split(raw, "/") {
		if seg == ".." {
			return "", fmt.Errorf("model file path %q must not contain path traversal", raw)
		}
	}
	if filepath.IsAbs(raw) {
		cleaned := filepath.Clean(raw)
		if cleaned == string(filepath.Separator) || cleaned == "." || cleaned == ".." {
			return "", fmt.Errorf("model file path %q must name a file", raw)
		}
		return cleaned, nil
	}

	cleaned := filepath.Clean(raw)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(filepath.Separator)) || filepath.IsAbs(cleaned) {
		return "", fmt.Errorf("model file path %q must stay inside the Instance models directory", raw)
	}
	modelsDir := filepath.Clean(filepath.Join(dataDir, "models"))
	resolved := filepath.Join(modelsDir, cleaned)
	rel, err := filepath.Rel(modelsDir, resolved)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("model file path %q must stay inside the Instance models directory", raw)
	}
	return cleaned, nil
}

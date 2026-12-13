package config

import (
	"fmt"
	"path/filepath"
	"strings"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	AIEmbeddingsURLKey       = "ai.embeddings.url"
	AIEmbeddingsModelFileKey = "ai.embeddings.model_file"
	AIEmbeddingsModelKey     = "ai.embeddings.model"
	AIEmbeddingsAPIKeyKey    = "ai.embeddings.api_key"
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

// AIEmbeddingsSettings holds boot-time infrastructure settings for semantic
// search embeddings.
type AIEmbeddingsSettings struct {
	URL       string
	ModelFile string
	Model     string
	APIKey    string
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
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Base URL of an external OpenAI-compatible embeddings endpoint (for example http://127.0.0.1:11434, http://ollama:11434, or https://api.openai.com). Empty selects the built-in AI helper when ai.embeddings.model_file is set. Private LAN and Docker short-name origins (such as http://ollama:11434) must be approved in Admin under Connected Accounts -> Servers on your own network. Privacy warning: configuring a remote public API sends Note, Drive, and Email text outside your Instance.",
		},
		{
			Key:             AIEmbeddingsModelFileKey,
			EnvVar:          "OUTPOST_AI_EMBEDDINGS_MODEL_FILE",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Path to a GGUF embedding model file for the built-in AI helper. Relative paths resolve inside <data.dir>/models and reject path traversal. Leave empty when using an external URL or keeping embeddings disabled.",
		},
		{
			Key:             AIEmbeddingsModelKey,
			EnvVar:          "OUTPOST_AI_EMBEDDINGS_MODEL",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Model name sent to /v1/embeddings for external endpoints (required when ai.embeddings.url is set; defaults to the ai.embeddings.model_file filename stem for the built-in helper).",
		},
		{
			Key:             AIEmbeddingsAPIKeyKey,
			EnvVar:          "OUTPOST_AI_EMBEDDINGS_API_KEY",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Sensitive:       true,
			Description:     "Optional Bearer API key sent to an external OpenAI-compatible embeddings endpoint.",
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
	default:
		return false
	}
	return true
}

func (a *AISettings) validate(dataDir string) error {
	return a.Embeddings.validate(dataDir)
}

func (s *AIEmbeddingsSettings) validate(dataDir string) error {
	if strings.ContainsFunc(s.URL, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", AIEmbeddingsURLKey)
	}
	if strings.ContainsFunc(s.ModelFile, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", AIEmbeddingsModelFileKey)
	}
	if strings.ContainsFunc(s.Model, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", AIEmbeddingsModelKey)
	}
	if strings.ContainsFunc(s.APIKey, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", AIEmbeddingsAPIKeyKey)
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

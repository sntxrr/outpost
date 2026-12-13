package config_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestAIEmbeddingsSchemaMetadataAndDocsSync(t *testing.T) {
	t.Parallel()

	wantKeys := map[string]struct {
		env       string
		sensitive bool
	}{
		config.AIEmbeddingsURLKey:       {env: "OUTPOST_AI_EMBEDDINGS_URL", sensitive: false},
		config.AIEmbeddingsModelFileKey: {env: "OUTPOST_AI_EMBEDDINGS_MODEL_FILE", sensitive: false},
		config.AIEmbeddingsModelKey:     {env: "OUTPOST_AI_EMBEDDINGS_MODEL", sensitive: false},
		config.AIEmbeddingsAPIKeyKey:    {env: "OUTPOST_AI_EMBEDDINGS_API_KEY", sensitive: true},
	}

	found := map[string]bool{}
	for _, spec := range config.Schema() {
		want, ok := wantKeys[spec.Key]
		if !ok {
			continue
		}
		found[spec.Key] = true
		if spec.EnvVar != want.env {
			t.Errorf("%s EnvVar = %q, want %q", spec.Key, spec.EnvVar, want.env)
		}
		if spec.Type != config.TypeString {
			t.Errorf("%s Type = %q, want %q", spec.Key, spec.Type, config.TypeString)
		}
		if spec.Scope != config.ScopeInfra {
			t.Errorf("%s Scope = %q, want %q", spec.Key, spec.Scope, config.ScopeInfra)
		}
		if !spec.RestartRequired {
			t.Errorf("%s RestartRequired = false, want true", spec.Key)
		}
		if spec.Sensitive != want.sensitive {
			t.Errorf("%s Sensitive = %v, want %v", spec.Key, spec.Sensitive, want.sensitive)
		}
		if spec.Default != "" {
			t.Errorf("%s Default = %#v, want empty string", spec.Key, spec.Default)
		}
	}
	for key := range wantKeys {
		if !found[key] {
			t.Errorf("Schema() missing %q", key)
		}
	}

	// Generated docs must match docs/configuration.md and include both the
	// remote-API privacy warning and Docker short-name private-origins guidance.
	rendered := config.RenderDocsMarkdown()
	if !strings.Contains(rendered, "Privacy warning") || !strings.Contains(rendered, "http://ollama:11434") {
		t.Fatalf("RenderDocsMarkdown() missing remote-API privacy warning or Docker short-name guidance")
	}
	diskDocs, err := os.ReadFile(filepath.Join("..", "..", "docs", "configuration.md"))
	if err != nil {
		t.Fatalf("read docs/configuration.md: %v", err)
	}
	if string(diskDocs) != rendered {
		t.Fatalf("docs/configuration.md is out of sync with config.RenderDocsMarkdown(); run `make generate-config-docs`")
	}
}

func TestAIEmbeddingsModesAndModelPathResolution(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()

	// Default disabled state.
	disabled, err := config.Resolve(config.Input{
		Env: map[string]string{"OUTPOST_DATA_DIR": dataDir},
	})
	if err != nil {
		t.Fatalf("Resolve(default) error = %v", err)
	}
	if disabled.AI.Embeddings.Enabled() || disabled.AI.Embeddings.Mode() != config.AIEmbeddingsDisabled {
		t.Fatalf("default AI.Embeddings = %+v (mode=%s), want disabled", disabled.AI.Embeddings, disabled.AI.Embeddings.Mode())
	}
	if disabled.AIEmbeddingsModelPath() != "" || disabled.AI.Embeddings.EffectiveModel() != "" {
		t.Fatalf("disabled model path/name = (%q, %q), want empty", disabled.AIEmbeddingsModelPath(), disabled.AI.Embeddings.EffectiveModel())
	}

	// Infra scope must ignore DB overrides.
	ignoredDB, err := config.Resolve(config.Input{
		Env: map[string]string{"OUTPOST_DATA_DIR": dataDir},
		DBSettings: map[string]string{
			config.AIEmbeddingsURLKey:       "https://api.openai.com",
			config.AIEmbeddingsModelKey:     "text-embedding-3-small",
			config.AIEmbeddingsModelFileKey: "embeddinggemma.gguf",
			config.AIEmbeddingsAPIKeyKey:    "sk-should-be-ignored",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(db-only) error = %v", err)
	}
	if ignoredDB.AI.Embeddings.Enabled() || ignoredDB.AI.Embeddings.APIKey != "" {
		t.Fatalf("infra ai.embeddings.* accepted DB overrides: %+v", ignoredDB.AI.Embeddings)
	}

	// Built-in mode with relative model_file resolves inside <data.dir>/models.
	builtInRel, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":                 dataDir,
			"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": "gemma/embeddinggemma-300M-Q8_0.gguf",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(built-in relative) error = %v", err)
	}
	if builtInRel.AI.Embeddings.Mode() != config.AIEmbeddingsBuiltIn || !builtInRel.AI.Embeddings.Enabled() {
		t.Fatalf("mode = %s, want built_in", builtInRel.AI.Embeddings.Mode())
	}
	wantPath := filepath.Join(dataDir, "models", "gemma", "embeddinggemma-300M-Q8_0.gguf")
	if got := builtInRel.AIEmbeddingsModelPath(); got != wantPath {
		t.Fatalf("AIEmbeddingsModelPath() = %q, want %q", got, wantPath)
	}
	if got := builtInRel.AI.Embeddings.EffectiveModel(); got != "embeddinggemma-300M-Q8_0" {
		t.Fatalf("EffectiveModel() = %q, want embeddinggemma-300M-Q8_0", got)
	}

	// Built-in mode with clean absolute model_file path.
	absPath := filepath.Join(dataDir, "custom-models", "embed.gguf")
	builtInAbs, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":                 dataDir,
			"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": absPath,
			"OUTPOST_AI_EMBEDDINGS_MODEL":      "custom-name",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(built-in abs) error = %v", err)
	}
	if got := builtInAbs.AIEmbeddingsModelPath(); got != absPath {
		t.Fatalf("abs AIEmbeddingsModelPath() = %q, want %q", got, absPath)
	}
	if got := builtInAbs.AI.Embeddings.EffectiveModel(); got != "custom-name" {
		t.Fatalf("EffectiveModel() = %q, want custom-name", got)
	}

	// External mode via TOML with loopback, Docker short name, and public URL.
	for _, tc := range []struct {
		rawURL  string
		wantURL string
	}{
		{"http://127.0.0.1:11434/", "http://127.0.0.1:11434"},
		{"http://localhost:11434", "http://localhost:11434"},
		{"http://ollama:11434/", "http://ollama:11434"},
		{"https://api.openai.com/v1/", "https://api.openai.com/v1"},
	} {
		cfg, err := config.Resolve(config.Input{
			TOMLBytes: []byte(
				"[ai.embeddings]\n" +
					`url = "` + tc.rawURL + `"` + "\n" +
					`model = "nomic-embed-text"` + "\n" +
					`api_key = "sk-secret-value"` + "\n",
			),
		})
		if err != nil {
			t.Fatalf("Resolve(external %q) error = %v", tc.rawURL, err)
		}
		if cfg.AI.Embeddings.Mode() != config.AIEmbeddingsExternal {
			t.Fatalf("external %q mode = %s, want external", tc.rawURL, cfg.AI.Embeddings.Mode())
		}
		if cfg.AI.Embeddings.URL != tc.wantURL {
			t.Fatalf("external %q URL = %q, want %q", tc.rawURL, cfg.AI.Embeddings.URL, tc.wantURL)
		}
		if cfg.AI.Embeddings.EffectiveModel() != "nomic-embed-text" {
			t.Fatalf("external %q model = %q", tc.rawURL, cfg.AI.Embeddings.EffectiveModel())
		}
	}
}

func TestAIEmbeddingsAPIKeyRedaction(t *testing.T) {
	t.Parallel()

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":     "https://api.openai.com/v1/",
			"OUTPOST_AI_EMBEDDINGS_MODEL":   "text-embedding-3-small",
			"OUTPOST_AI_EMBEDDINGS_API_KEY": "sk-live-embeddings-secret-123",
		},
	})
	if err != nil {
		t.Fatalf("Resolve() error = %v", err)
	}

	s, ok := cfg.Setting(config.AIEmbeddingsAPIKeyKey)
	if !ok {
		t.Fatalf("missing setting %q", config.AIEmbeddingsAPIKeyKey)
	}
	redacted, didRedact := s.Redacted()
	if !didRedact || redacted.Value != config.RedactedValue {
		t.Fatalf("api_key Redacted() = (%#v, %v), want (%q, true)", redacted.Value, didRedact, config.RedactedValue)
	}

	// EffectiveSettings (used by `outpost config dump --redacted`) must redact
	// api_key and expose normalized URL/model values.
	var sawKey, sawURL bool
	for _, eff := range cfg.EffectiveSettings() {
		red, _ := eff.Redacted()
		switch eff.Key {
		case config.AIEmbeddingsAPIKeyKey:
			sawKey = true
			if red.Value != config.RedactedValue {
				t.Fatalf("EffectiveSettings redacted api_key = %#v, want %q", red.Value, config.RedactedValue)
			}
		case config.AIEmbeddingsURLKey:
			sawURL = true
			if eff.Value != "https://api.openai.com/v1" {
				t.Fatalf("EffectiveSettings url = %#v, want https://api.openai.com/v1", eff.Value)
			}
		}
	}
	if !sawKey || !sawURL {
		t.Fatalf("EffectiveSettings missing ai.embeddings keys (sawKey=%v, sawURL=%v)", sawKey, sawURL)
	}
}

func TestAIEmbeddingsValidationRejectsInvalidPathsAndURLs(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	cases := []struct {
		name string
		env  map[string]string
	}{
		{
			name: "both url and model_file set",
			env: map[string]string{
				"OUTPOST_AI_EMBEDDINGS_URL":        "http://127.0.0.1:11434",
				"OUTPOST_AI_EMBEDDINGS_MODEL":      "nomic-embed-text",
				"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": "model.gguf",
			},
		},
		{
			name: "url without model",
			env: map[string]string{
				"OUTPOST_AI_EMBEDDINGS_URL": "http://127.0.0.1:11434",
			},
		},
		{
			name: "url with raw private LAN IP",
			env: map[string]string{
				"OUTPOST_AI_EMBEDDINGS_URL":   "http://192.168.1.25:11434",
				"OUTPOST_AI_EMBEDDINGS_MODEL": "nomic-embed-text",
			},
		},
		{
			name: "url with cloud metadata IP",
			env: map[string]string{
				"OUTPOST_AI_EMBEDDINGS_URL":   "http://169.254.169.254/latest",
				"OUTPOST_AI_EMBEDDINGS_MODEL": "nomic-embed-text",
			},
		},
		{
			name: "url with cloud metadata short host",
			env: map[string]string{
				"OUTPOST_AI_EMBEDDINGS_URL":   "http://metadata:80",
				"OUTPOST_AI_EMBEDDINGS_MODEL": "nomic-embed-text",
			},
		},
		{
			name: "url with embedded userinfo",
			env: map[string]string{
				"OUTPOST_AI_EMBEDDINGS_URL":   "https://user:pass@api.openai.com",
				"OUTPOST_AI_EMBEDDINGS_MODEL": "text-embedding-3-small",
			},
		},
		{
			name: "url with query string",
			env: map[string]string{
				"OUTPOST_AI_EMBEDDINGS_URL":   "https://api.openai.com/v1?key=1",
				"OUTPOST_AI_EMBEDDINGS_MODEL": "text-embedding-3-small",
			},
		},
		{
			name: "relative path traversal parent",
			env: map[string]string{
				"OUTPOST_DATA_DIR":                 dataDir,
				"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": "../outpost.db",
			},
		},
		{
			name: "nested relative path traversal",
			env: map[string]string{
				"OUTPOST_DATA_DIR":                 dataDir,
				"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": "gemma/../../outpost.db",
			},
		},
		{
			name: "absolute path traversal",
			env: map[string]string{
				"OUTPOST_DATA_DIR":                 dataDir,
				"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": "/var/lib/outpost/models/../outpost.db",
			},
		},
		{
			name: "dot model_file",
			env: map[string]string{
				"OUTPOST_DATA_DIR":                 dataDir,
				"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": ".",
			},
		},
		{
			name: "trailing slash directory model_file",
			env: map[string]string{
				"OUTPOST_DATA_DIR":                 dataDir,
				"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": "gemma/",
			},
		},
		{
			name: "backslash traversal model_file",
			env: map[string]string{
				"OUTPOST_DATA_DIR":                 dataDir,
				"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": `..\outpost.db`,
			},
		},
		{
			name: "newline in api_key",
			env: map[string]string{
				"OUTPOST_AI_EMBEDDINGS_API_KEY": "sk-bad\r\nX-Injected: 1",
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := config.Resolve(config.Input{Env: tc.env}); err == nil {
				t.Fatalf("Resolve(%s) succeeded, want validation error", tc.name)
			}
		})
	}
}

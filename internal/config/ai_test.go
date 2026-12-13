package config_test

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestAIEmbeddingsSchemaMetadataAndDocsSync(t *testing.T) {
	t.Parallel()

	if config.AIEmbeddingsAPIKeyRecordID != "instance_ai_embeddings" {
		t.Fatalf("AIEmbeddingsAPIKeyRecordID = %q, want %q", config.AIEmbeddingsAPIKeyRecordID, "instance_ai_embeddings")
	}

	wantKeys := map[string]struct {
		env       string
		typ       config.ValueType
		def       any
		sensitive bool
	}{
		config.AIEmbeddingsURLKey:       {env: "OUTPOST_AI_EMBEDDINGS_URL", typ: config.TypeString, def: "", sensitive: false},
		config.AIEmbeddingsModelFileKey: {env: "OUTPOST_AI_EMBEDDINGS_MODEL_FILE", typ: config.TypeString, def: "", sensitive: false},
		config.AIEmbeddingsModelKey:     {env: "OUTPOST_AI_EMBEDDINGS_MODEL", typ: config.TypeString, def: "", sensitive: false},
		config.AIEmbeddingsAPIKeyKey:    {env: "OUTPOST_AI_EMBEDDINGS_API_KEY", typ: config.TypeString, def: "", sensitive: true},
		config.AIEmbeddingsThreadsKey:   {env: "OUTPOST_AI_EMBEDDINGS_THREADS", typ: config.TypeInt, def: 0, sensitive: false},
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
		if spec.Type != want.typ {
			t.Errorf("%s Type = %q, want %q", spec.Key, spec.Type, want.typ)
		}
		if spec.Scope != config.ScopeRuntime {
			t.Errorf("%s Scope = %q, want %q", spec.Key, spec.Scope, config.ScopeRuntime)
		}
		if spec.RestartRequired {
			t.Errorf("%s RestartRequired = true, want false", spec.Key)
		}
		if spec.Sensitive != want.sensitive {
			t.Errorf("%s Sensitive = %v, want %v", spec.Key, spec.Sensitive, want.sensitive)
		}
		if spec.Default != want.def {
			t.Errorf("%s Default = %#v, want %#v", spec.Key, spec.Default, want.def)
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

	// Runtime scope reads DB overrides and keeps them unlocked.
	fromDB, err := config.Resolve(config.Input{
		Env: map[string]string{"OUTPOST_DATA_DIR": dataDir},
		DBSettings: map[string]string{
			config.AIEmbeddingsURLKey:     "https://api.openai.com/",
			config.AIEmbeddingsModelKey:   "text-embedding-3-small",
			config.AIEmbeddingsAPIKeyKey:  `{"version":1,"alg":"xchacha20poly1305","key_id":"dek","nonce":"abc","ciphertext":"def"}`,
			config.AIEmbeddingsThreadsKey: "4",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(db-only) error = %v", err)
	}
	if fromDB.AI.Embeddings.Mode() != config.AIEmbeddingsExternal ||
		fromDB.AI.Embeddings.URL != "https://api.openai.com" ||
		fromDB.AI.Embeddings.Model != "text-embedding-3-small" ||
		fromDB.AI.Embeddings.Threads != 4 {
		t.Fatalf("runtime DB ai.embeddings.* = %+v, want external with threads=4", fromDB.AI.Embeddings)
	}
	for _, key := range []string{
		config.AIEmbeddingsURLKey,
		config.AIEmbeddingsModelKey,
		config.AIEmbeddingsAPIKeyKey,
		config.AIEmbeddingsThreadsKey,
	} {
		if s, ok := fromDB.Setting(key); !ok || s.Source != config.SourceDB || s.Locked {
			t.Fatalf("db setting %s = %+v (ok=%v), want source=db locked=false", key, s, ok)
		}
	}
	if s, ok := fromDB.Setting(config.AIEmbeddingsModelFileKey); !ok || s.Source != config.SourceDefault || s.Locked {
		t.Fatalf("default setting %s = %+v (ok=%v), want source=default locked=false", config.AIEmbeddingsModelFileKey, s, ok)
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

	// DB-sourced encrypted api_key must also redact to [REDACTED] with source=db.
	dbCipher := `{"version":1,"alg":"xchacha20poly1305","key_id":"dek","nonce":"AAAA","ciphertext":"BBBB"}`
	dbCfg, err := config.Resolve(config.Input{
		DBSettings: map[string]string{
			config.AIEmbeddingsURLKey:    "https://api.openai.com/v1/",
			config.AIEmbeddingsModelKey:  "text-embedding-3-small",
			config.AIEmbeddingsAPIKeyKey: dbCipher,
		},
	})
	if err != nil {
		t.Fatalf("Resolve(db api_key) error = %v", err)
	}
	for _, eff := range dbCfg.EffectiveSettings() {
		if eff.Key != config.AIEmbeddingsAPIKeyKey {
			continue
		}
		red, did := eff.Redacted()
		if !did || red.Value != config.RedactedValue || eff.Source != config.SourceDB {
			t.Fatalf("db EffectiveSettings api_key = (%+v, did=%v), want [REDACTED] from db", red, did)
		}
	}
}

func TestAIEmbeddingsPrecedenceAndLocks(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":            dataDir,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "env-model",
		},
		TOMLBytes: []byte(`
[ai.embeddings]
url = "http://127.0.0.1:11434/"
model = "toml-model"
api_key = "sk-toml-key"
`),
		DBSettings: map[string]string{
			config.AIEmbeddingsURLKey:     "https://api.openai.com/v1",
			config.AIEmbeddingsModelKey:   "db-model",
			config.AIEmbeddingsAPIKeyKey:  "db-ciphertext",
			config.AIEmbeddingsThreadsKey: "6",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(precedence) error = %v", err)
	}
	if cfg.AI.Embeddings.URL != "http://127.0.0.1:11434" ||
		cfg.AI.Embeddings.Model != "env-model" ||
		cfg.AI.Embeddings.APIKey != "sk-toml-key" ||
		cfg.AI.Embeddings.Threads != 6 {
		t.Fatalf("unexpected resolved embeddings: %+v", cfg.AI.Embeddings)
	}

	want := map[string]struct {
		src    config.Source
		locked bool
	}{
		config.AIEmbeddingsModelKey:     {src: config.SourceEnv, locked: true},
		config.AIEmbeddingsURLKey:       {src: config.SourceTOML, locked: true},
		config.AIEmbeddingsAPIKeyKey:    {src: config.SourceTOML, locked: true},
		config.AIEmbeddingsThreadsKey:   {src: config.SourceDB, locked: false},
		config.AIEmbeddingsModelFileKey: {src: config.SourceDefault, locked: false},
	}
	for key, w := range want {
		s, ok := cfg.Setting(key)
		if !ok || s.Source != w.src || s.Locked != w.locked {
			t.Errorf("%s = %+v (ok=%v), want source=%s locked=%v", key, s, ok, w.src, w.locked)
		}
	}
}

func TestAIEmbeddingsModeOverrideAndAPIKeySafety(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()

	t.Run("env url overrides stale DB model_file and suppresses DB api_key", func(t *testing.T) {
		t.Parallel()
		cfg, err := config.Resolve(config.Input{
			Env: map[string]string{
				"OUTPOST_DATA_DIR":            dataDir,
				"OUTPOST_AI_EMBEDDINGS_URL":   "http://127.0.0.1:11434/",
				"OUTPOST_AI_EMBEDDINGS_MODEL": "nomic-embed-text",
			},
			DBSettings: map[string]string{
				config.AIEmbeddingsModelFileKey: "../stale-invalid.gguf",
				config.AIEmbeddingsAPIKeyKey:    "db-encrypted-secret",
			},
		})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if cfg.AI.Embeddings.Mode() != config.AIEmbeddingsExternal || cfg.AI.Embeddings.ModelFile != "" {
			t.Fatalf("got %+v, want external mode with empty model_file", cfg.AI.Embeddings)
		}
		if cfg.AI.Embeddings.APIKey != "" {
			t.Fatalf("DB api_key leaked into env-overridden url: %q", cfg.AI.Embeddings.APIKey)
		}
		if s, _ := cfg.Setting(config.AIEmbeddingsModelFileKey); s.Source != config.SourceDefault || s.Value != "" {
			t.Fatalf("stale model_file setting = %+v, want default empty", s)
		}
		if s, _ := cfg.Setting(config.AIEmbeddingsAPIKeyKey); s.Source != config.SourceDefault || s.Value != "" {
			t.Fatalf("suppressed api_key setting = %+v, want default empty", s)
		}
	})

	t.Run("toml url overrides stale DB model_file and suppresses DB api_key", func(t *testing.T) {
		t.Parallel()
		cfg, err := config.Resolve(config.Input{
			Env: map[string]string{"OUTPOST_DATA_DIR": dataDir},
			TOMLBytes: []byte(`
[ai.embeddings]
url = "http://127.0.0.1:11434"
model = "nomic-embed-text"
`),
			DBSettings: map[string]string{
				config.AIEmbeddingsModelFileKey: "embeddinggemma-300M-Q8_0.gguf",
				config.AIEmbeddingsAPIKeyKey:    "db-encrypted-secret",
			},
		})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if cfg.AI.Embeddings.Mode() != config.AIEmbeddingsExternal || cfg.AI.Embeddings.ModelFile != "" || cfg.AI.Embeddings.APIKey != "" {
			t.Fatalf("got %+v, want external mode with empty model_file and empty api_key", cfg.AI.Embeddings)
		}
	})

	t.Run("env url overriding DB url suppresses DB api_key while preserving DB model", func(t *testing.T) {
		t.Parallel()
		cfg, err := config.Resolve(config.Input{
			Env: map[string]string{
				"OUTPOST_DATA_DIR":          dataDir,
				"OUTPOST_AI_EMBEDDINGS_URL": "http://127.0.0.1:11434",
			},
			DBSettings: map[string]string{
				config.AIEmbeddingsURLKey:    "https://api.openai.com/v1",
				config.AIEmbeddingsModelKey:  "nomic-embed-text",
				config.AIEmbeddingsAPIKeyKey: "db-encrypted-openai-key",
			},
		})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if cfg.AI.Embeddings.URL != "http://127.0.0.1:11434" || cfg.AI.Embeddings.Model != "nomic-embed-text" {
			t.Fatalf("got %+v, want env url + db model", cfg.AI.Embeddings)
		}
		if cfg.AI.Embeddings.APIKey != "" {
			t.Fatalf("DB api_key must never apply when url is overridden by env, got %q", cfg.AI.Embeddings.APIKey)
		}
	})

	t.Run("env model_file overrides stale DB url, model, and api_key", func(t *testing.T) {
		t.Parallel()
		cfg, err := config.Resolve(config.Input{
			Env: map[string]string{
				"OUTPOST_DATA_DIR":                 dataDir,
				"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": "embeddinggemma-300M-Q8_0.gguf",
			},
			DBSettings: map[string]string{
				config.AIEmbeddingsURLKey:    "ftp://stale-invalid.example",
				config.AIEmbeddingsModelKey:  "text-embedding-3-small",
				config.AIEmbeddingsAPIKeyKey: "db-encrypted-secret",
			},
		})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if cfg.AI.Embeddings.Mode() != config.AIEmbeddingsBuiltIn ||
			cfg.AI.Embeddings.URL != "" ||
			cfg.AI.Embeddings.Model != "" ||
			cfg.AI.Embeddings.APIKey != "" ||
			cfg.AI.Embeddings.EffectiveModel() != "embeddinggemma-300M-Q8_0" {
			t.Fatalf("got %+v (effective=%q), want built-in derived from model_file", cfg.AI.Embeddings, cfg.AI.Embeddings.EffectiveModel())
		}
	})

	t.Run("toml model_file overrides stale DB url", func(t *testing.T) {
		t.Parallel()
		cfg, err := config.Resolve(config.Input{
			Env: map[string]string{"OUTPOST_DATA_DIR": dataDir},
			TOMLBytes: []byte(`
[ai.embeddings]
model_file = "nomic-embed-text-v1.5.Q8_0.gguf"
`),
			DBSettings: map[string]string{
				config.AIEmbeddingsURLKey:    "https://api.openai.com/v1",
				config.AIEmbeddingsModelKey:  "text-embedding-3-small",
				config.AIEmbeddingsAPIKeyKey: "db-encrypted-secret",
			},
		})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if cfg.AI.Embeddings.Mode() != config.AIEmbeddingsBuiltIn ||
			cfg.AI.Embeddings.URL != "" ||
			cfg.AI.Embeddings.EffectiveModel() != "nomic-embed-text-v1.5.Q8_0" {
			t.Fatalf("got %+v, want toml built-in mode", cfg.AI.Embeddings)
		}
	})

	t.Run("env mode overrides conflicting toml mode while keeping toml source lock", func(t *testing.T) {
		t.Parallel()
		cfg, err := config.Resolve(config.Input{
			Env: map[string]string{
				"OUTPOST_DATA_DIR":            dataDir,
				"OUTPOST_AI_EMBEDDINGS_URL":   "http://127.0.0.1:11434",
				"OUTPOST_AI_EMBEDDINGS_MODEL": "nomic-embed-text",
			},
			TOMLBytes: []byte(`
[ai.embeddings]
model_file = "embeddinggemma-300M-Q8_0.gguf"
`),
		})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if cfg.AI.Embeddings.Mode() != config.AIEmbeddingsExternal || cfg.AI.Embeddings.ModelFile != "" {
			t.Fatalf("got %+v, want env external mode over toml model_file", cfg.AI.Embeddings)
		}
		if s, _ := cfg.Setting(config.AIEmbeddingsModelFileKey); s.Source != config.SourceTOML || !s.Locked || s.Value != "" {
			t.Fatalf("overridden toml model_file setting = %+v, want source=toml locked=true value=\"\"", s)
		}
	})

	t.Run("env url with toml model and stale DB model_file preserves toml model", func(t *testing.T) {
		t.Parallel()
		cfg, err := config.Resolve(config.Input{
			Env: map[string]string{
				"OUTPOST_DATA_DIR":          dataDir,
				"OUTPOST_AI_EMBEDDINGS_URL": "http://127.0.0.1:11434",
			},
			TOMLBytes: []byte(`
[ai.embeddings]
model = "nomic-embed-text"
`),
			DBSettings: map[string]string{
				config.AIEmbeddingsModelFileKey: "embeddinggemma-300M-Q8_0.gguf",
			},
		})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if cfg.AI.Embeddings.Mode() != config.AIEmbeddingsExternal ||
			cfg.AI.Embeddings.URL != "http://127.0.0.1:11434" ||
			cfg.AI.Embeddings.Model != "nomic-embed-text" ||
			cfg.AI.Embeddings.ModelFile != "" {
			t.Fatalf("got %+v, want env url + toml model + cleared db model_file", cfg.AI.Embeddings)
		}
		if s, _ := cfg.Setting(config.AIEmbeddingsModelKey); s.Source != config.SourceTOML || !s.Locked {
			t.Fatalf("toml model setting = %+v, want source=toml locked=true", s)
		}
	})

	t.Run("same-layer conflicts remain validation errors", func(t *testing.T) {
		t.Parallel()
		sameLayerCases := []struct {
			name string
			in   config.Input
		}{
			{
				name: "toml sets both url and model_file",
				in: config.Input{
					Env: map[string]string{"OUTPOST_DATA_DIR": dataDir},
					TOMLBytes: []byte(`
[ai.embeddings]
url = "http://127.0.0.1:11434"
model = "nomic-embed-text"
model_file = "embed.gguf"
`),
				},
			},
			{
				name: "db sets both url and model_file",
				in: config.Input{
					Env: map[string]string{"OUTPOST_DATA_DIR": dataDir},
					DBSettings: map[string]string{
						config.AIEmbeddingsURLKey:       "http://127.0.0.1:11434",
						config.AIEmbeddingsModelKey:     "nomic-embed-text",
						config.AIEmbeddingsModelFileKey: "embed.gguf",
					},
				},
			},
		}
		for _, tc := range sameLayerCases {
			if _, err := config.Resolve(tc.in); err == nil {
				t.Errorf("%s: Resolve() succeeded, want validation error", tc.name)
			}
		}
	})

	t.Run("WithOperationalSettings rejects storing DB api_key when url is env-managed", func(t *testing.T) {
		t.Parallel()
		cfg, err := config.Resolve(config.Input{
			Env: map[string]string{
				"OUTPOST_DATA_DIR":            dataDir,
				"OUTPOST_AI_EMBEDDINGS_URL":   "http://127.0.0.1:11434",
				"OUTPOST_AI_EMBEDDINGS_MODEL": "nomic-embed-text",
			},
		})
		if err != nil {
			t.Fatalf("Resolve() error = %v", err)
		}
		if _, err := cfg.WithOperationalSettings(map[string]string{
			config.AIEmbeddingsAPIKeyKey: "encrypted-envelope",
		}); err == nil {
			t.Fatal("WithOperationalSettings allowed non-empty DB api_key with env-managed url, want error")
		}
		// Clearing api_key and updating threads remain allowed.
		next, err := cfg.WithOperationalSettings(map[string]string{
			config.AIEmbeddingsAPIKeyKey:  "",
			config.AIEmbeddingsThreadsKey: "4",
		})
		if err != nil {
			t.Fatalf("WithOperationalSettings(clear key + threads) error = %v", err)
		}
		if next.AI.Embeddings.Threads != 4 || next.AI.Embeddings.APIKey != "" {
			t.Fatalf("unexpected next embeddings: %+v", next.AI.Embeddings)
		}
	})

	t.Run("DB ciphertext envelopes tolerate envelope overhead and newlines while env rejects them", func(t *testing.T) {
		t.Parallel()
		largeEnvelope := "{\n\"version\":1,\n\"ciphertext\":\"" + strings.Repeat("A", 5000) + "\"\n}"
		cfg, err := config.Resolve(config.Input{
			Env: map[string]string{"OUTPOST_DATA_DIR": dataDir},
			DBSettings: map[string]string{
				config.AIEmbeddingsURLKey:    "https://api.openai.com/v1",
				config.AIEmbeddingsModelKey:  "text-embedding-3-small",
				config.AIEmbeddingsAPIKeyKey: largeEnvelope,
			},
		})
		if err != nil {
			t.Fatalf("Resolve(large DB ciphertext envelope) error = %v", err)
		}
		if cfg.AI.Embeddings.APIKey != largeEnvelope {
			t.Fatalf("DB ciphertext envelope was altered during Resolve")
		}
		if _, err := config.Resolve(config.Input{
			Env: map[string]string{
				"OUTPOST_DATA_DIR":              dataDir,
				"OUTPOST_AI_EMBEDDINGS_URL":     "https://api.openai.com/v1",
				"OUTPOST_AI_EMBEDDINGS_MODEL":   "text-embedding-3-small",
				"OUTPOST_AI_EMBEDDINGS_API_KEY": strings.Repeat("a", 4097),
			},
		}); err == nil {
			t.Fatal("Resolve(4097-byte env api_key) succeeded, want validation error")
		}
	})
}

func TestAIEmbeddingsThreadsValidation(t *testing.T) {
	t.Parallel()

	for _, valid := range []int{0, 1, 8, config.AIEmbeddingsMaxThreads} {
		cfg, err := config.Resolve(config.Input{
			DBSettings: map[string]string{
				config.AIEmbeddingsThreadsKey: strconv.Itoa(valid),
			},
		})
		if err != nil {
			t.Fatalf("Resolve(threads=%d) error = %v", valid, err)
		}
		if cfg.AI.Embeddings.Threads != valid {
			t.Fatalf("Threads = %d, want %d", cfg.AI.Embeddings.Threads, valid)
		}
	}

	for _, tc := range []struct {
		name string
		in   config.Input
	}{
		{
			name: "negative env threads",
			in:   config.Input{Env: map[string]string{"OUTPOST_AI_EMBEDDINGS_THREADS": "-1"}},
		},
		{
			name: "above max env threads",
			in:   config.Input{Env: map[string]string{"OUTPOST_AI_EMBEDDINGS_THREADS": "257"}},
		},
		{
			name: "non-integer env threads",
			in:   config.Input{Env: map[string]string{"OUTPOST_AI_EMBEDDINGS_THREADS": "auto"}},
		},
		{
			name: "above max toml threads",
			in:   config.Input{TOMLBytes: []byte("[ai.embeddings]\nthreads = 300\n")},
		},
		{
			name: "negative db threads",
			in:   config.Input{DBSettings: map[string]string{config.AIEmbeddingsThreadsKey: "-5"}},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := config.Resolve(tc.in); err == nil {
				t.Fatalf("Resolve(%s) succeeded, want validation error", tc.name)
			}
		})
	}
}

func TestResolveAIEmbeddingsAPIKey(t *testing.T) {
	t.Parallel()

	// DB-sourced key invokes decrypt with the canonical record ID and key name.
	dbCfg, err := config.Resolve(config.Input{
		DBSettings: map[string]string{
			config.AIEmbeddingsURLKey:    "http://127.0.0.1:11434",
			config.AIEmbeddingsModelKey:  "nomic-embed-text",
			config.AIEmbeddingsAPIKeyKey: "encrypted-envelope",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(db) error = %v", err)
	}
	if _, err := dbCfg.ResolveAIEmbeddingsAPIKey(nil); !errors.Is(err, config.ErrAIEmbeddingsCryptoUnavailable) {
		t.Fatalf("ResolveAIEmbeddingsAPIKey(nil) = %v, want ErrAIEmbeddingsCryptoUnavailable", err)
	}
	var gotRecordID, gotPurpose, gotCipher string
	gotKey, err := dbCfg.ResolveAIEmbeddingsAPIKey(func(recordID, purpose, encodedEnvelope string) ([]byte, error) {
		gotRecordID, gotPurpose, gotCipher = recordID, purpose, encodedEnvelope
		return []byte("sk-decrypted"), nil
	})
	if err != nil || gotKey != "sk-decrypted" {
		t.Fatalf("ResolveAIEmbeddingsAPIKey(db) = (%q, %v), want (sk-decrypted, nil)", gotKey, err)
	}
	if gotRecordID != config.AIEmbeddingsAPIKeyRecordID || gotPurpose != config.AIEmbeddingsAPIKeyKey || gotCipher != "encrypted-envelope" {
		t.Fatalf("decrypt args = (%q, %q, %q)", gotRecordID, gotPurpose, gotCipher)
	}

	// Env-sourced key is returned untouched without invoking decrypt.
	envCfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":     "http://127.0.0.1:11434",
			"OUTPOST_AI_EMBEDDINGS_MODEL":   "nomic-embed-text",
			"OUTPOST_AI_EMBEDDINGS_API_KEY": "sk-env-literal",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(env) error = %v", err)
	}
	called := false
	gotEnvKey, err := envCfg.ResolveAIEmbeddingsAPIKey(func(_, _, _ string) ([]byte, error) {
		called = true
		return nil, errors.New("should not decrypt env key")
	})
	if err != nil || gotEnvKey != "sk-env-literal" || called {
		t.Fatalf("ResolveAIEmbeddingsAPIKey(env) = (%q, %v, called=%v), want (sk-env-literal, nil, false)", gotEnvKey, err, called)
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

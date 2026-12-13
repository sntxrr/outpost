package doctor_test

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/doctor"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

type sizedFakeFileInfo struct {
	fakeFileInfo
	size int64
}

func (f sizedFakeFileInfo) Size() int64 { return f.size }

func setPrivateOrigins(t *testing.T, dataDir string, origins []string) {
	t.Helper()
	raw, err := json.Marshal(origins)
	if err != nil {
		t.Fatal(err)
	}
	setRawPrivateOriginsJSON(t, dataDir, string(raw))
}

func setRawPrivateOriginsJSON(t *testing.T, dataDir, rawJSON string) {
	t.Helper()
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	if _, err := store.Writer().ExecContext(
		t.Context(),
		`UPDATE sync_provider_settings SET private_origins_json = ? WHERE singleton = 1`,
		rawJSON,
	); err != nil {
		t.Fatal(err)
	}
}

func startEmbeddingTestServer(t *testing.T, tlsHost string, handler http.HandlerFunc) (*httptest.Server, *x509.CertPool) {
	t.Helper()
	if tlsHost == "" {
		srv := httptest.NewServer(handler)
		t.Cleanup(srv.Close)
		return srv, nil
	}
	srv := httptest.NewUnstartedServer(handler)
	cert := selfSignedCert(t, tlsHost, time.Now().Add(24*time.Hour))
	srv.TLS = &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{cert},
	}
	srv.StartTLS()
	t.Cleanup(srv.Close)

	pool := x509.NewCertPool()
	pool.AddCert(cert.Leaf)
	return srv, pool
}

func TestEmbeddingsCheckUnconfigured(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		goos     string
		lookPath func(string) (string, error)
		wantOK   bool
	}{
		{
			name: "linux without llama-server passes disabled check",
			goos: "linux",
			lookPath: func(name string) (string, error) {
				if name == "llama-server" {
					return "", errors.New("not found")
				}
				return "/usr/bin/" + name, nil
			},
			wantOK: true,
		},
		{
			name: "darwin with no optional binaries passes disabled check and never fails doctor",
			goos: "darwin",
			lookPath: func(string) (string, error) {
				return "", errors.New("not found")
			},
			wantOK: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fix := newHealthyFixture(t)
			opts := fix.baseOpts
			opts.GOOS = tc.goos
			opts.LookPath = tc.lookPath

			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "embeddings")
			if c.Status != doctor.StatusPass || c.Fix != "" {
				t.Fatalf("embeddings = %+v, want pass with no fix", c)
			}
			if !strings.Contains(strings.ToLower(c.Message), "disabled") {
				t.Errorf("embeddings message = %q, want mention of disabled", c.Message)
			}
			if report.OK != tc.wantOK {
				t.Fatalf("report.OK = %v, want %v (report=%+v)", report.OK, tc.wantOK, report)
			}
		})
	}
}

func TestEmbeddingsCheckBuiltInMode(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name           string
		goos           string
		modelFile      string
		directModelRaw string // bypasses config.Resolve when non-empty
		directURLRaw   string // bypasses config.Resolve when non-empty
		lookPath       func(string) (string, error)
		stat           func(modelPath string) func(string) (fs.FileInfo, error)
		access         func(modelPath string) func(string, doctor.AccessMode) error
		wantStatus     doctor.Status
		wantOK         bool
		wantMsgParts   []string
		wantFixParts   []string
	}{
		{
			name:      "linux with llama-server prlimit and readable relative model passes",
			goos:      "linux",
			modelFile: "embeddinggemma-300M-Q8_0.gguf",
			lookPath: func(name string) (string, error) {
				return "/usr/bin/" + name, nil
			},
			stat: func(modelPath string) func(string) (fs.FileInfo, error) {
				return func(path string) (fs.FileInfo, error) {
					if path == modelPath {
						return fakeFileInfo{name: "embeddinggemma-300M-Q8_0.gguf", mode: 0o644}, nil
					}
					return os.Stat(path)
				}
			},
			access: func(string) func(string, doctor.AccessMode) error {
				return func(string, doctor.AccessMode) error { return nil }
			},
			wantStatus:   doctor.StatusPass,
			wantOK:       true,
			wantMsgParts: []string{"llama-server", "prlimit", "embeddinggemma-300M-Q8_0", "static check only"},
		},
		{
			name:      "darwin without prlimit passes built-in static checks",
			goos:      "darwin",
			modelFile: "gemma/embeddinggemma-300M-Q8_0.gguf",
			lookPath: func(name string) (string, error) {
				if name == "prlimit" {
					return "", errors.New("not found")
				}
				return "/opt/homebrew/bin/" + name, nil
			},
			stat: func(modelPath string) func(string) (fs.FileInfo, error) {
				return func(path string) (fs.FileInfo, error) {
					if path == modelPath {
						return fakeFileInfo{name: "embeddinggemma-300M-Q8_0.gguf", mode: 0o644}, nil
					}
					return os.Stat(path)
				}
			},
			access: func(string) func(string, doctor.AccessMode) error {
				return func(string, doctor.AccessMode) error { return nil }
			},
			wantStatus:   doctor.StatusPass,
			wantOK:       true,
			wantMsgParts: []string{"llama-server", "embeddinggemma-300M-Q8_0", "static check only"},
		},
		{
			name:      "missing llama-server on PATH fails with actionable fix",
			goos:      "linux",
			modelFile: "embeddinggemma-300M-Q8_0.gguf",
			lookPath: func(name string) (string, error) {
				if name == "llama-server" {
					return "", errors.New("executable file not found in $PATH")
				}
				return "/usr/bin/" + name, nil
			},
			stat: func(modelPath string) func(string) (fs.FileInfo, error) {
				return func(path string) (fs.FileInfo, error) {
					if path == modelPath {
						return fakeFileInfo{name: "embeddinggemma-300M-Q8_0.gguf", mode: 0o644}, nil
					}
					return os.Stat(path)
				}
			},
			access: func(string) func(string, doctor.AccessMode) error {
				return func(string, doctor.AccessMode) error { return nil }
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"llama-server", "not found"},
			wantFixParts: []string{"llama-server", "OUTPOST_AI_EMBEDDINGS_URL"},
		},
		{
			name:      "linux missing prlimit fails with actionable fix",
			goos:      "linux",
			modelFile: "embeddinggemma-300M-Q8_0.gguf",
			lookPath: func(name string) (string, error) {
				if name == "prlimit" {
					return "", errors.New("not found")
				}
				return "/usr/bin/" + name, nil
			},
			stat: func(modelPath string) func(string) (fs.FileInfo, error) {
				return func(path string) (fs.FileInfo, error) {
					if path == modelPath {
						return fakeFileInfo{name: "embeddinggemma-300M-Q8_0.gguf", mode: 0o644}, nil
					}
					return os.Stat(path)
				}
			},
			access: func(string) func(string, doctor.AccessMode) error {
				return func(string, doctor.AccessMode) error { return nil }
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"prlimit", "not found"},
			wantFixParts: []string{"util-linux", "prlimit"},
		},
		{
			name:      "missing model file fails without creating it",
			goos:      "linux",
			modelFile: "missing.gguf",
			lookPath: func(name string) (string, error) {
				return "/usr/bin/" + name, nil
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"does not exist", "missing.gguf"},
			wantFixParts: []string{"OUTPOST_AI_EMBEDDINGS_MODEL_FILE"},
		},
		{
			name:      "model path pointing to directory fails",
			goos:      "linux",
			modelFile: "subdir-not-file",
			lookPath: func(name string) (string, error) {
				return "/usr/bin/" + name, nil
			},
			stat: func(modelPath string) func(string) (fs.FileInfo, error) {
				return func(path string) (fs.FileInfo, error) {
					if path == modelPath {
						return fakeFileInfo{name: "subdir-not-file", mode: fs.ModeDir | 0o755, dir: true}, nil
					}
					return os.Stat(path)
				}
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"not a regular file"},
			wantFixParts: []string{"regular GGUF file"},
		},
		{
			name:      "empty 0-byte model file fails",
			goos:      "linux",
			modelFile: "empty.gguf",
			lookPath: func(name string) (string, error) {
				return "/usr/bin/" + name, nil
			},
			stat: func(modelPath string) func(string) (fs.FileInfo, error) {
				return func(path string) (fs.FileInfo, error) {
					if path == modelPath {
						return sizedFakeFileInfo{
							fakeFileInfo: fakeFileInfo{name: "empty.gguf", mode: 0o644},
							size:         0,
						}, nil
					}
					return os.Stat(path)
				}
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"empty (0 bytes)"},
			wantFixParts: []string{"Re-download"},
		},
		{
			name:      "unreadable model file fails",
			goos:      "linux",
			modelFile: "locked.gguf",
			lookPath: func(name string) (string, error) {
				return "/usr/bin/" + name, nil
			},
			stat: func(modelPath string) func(string) (fs.FileInfo, error) {
				return func(path string) (fs.FileInfo, error) {
					if path == modelPath {
						return fakeFileInfo{name: "locked.gguf", mode: 0o000}, nil
					}
					return os.Stat(path)
				}
			},
			access: func(modelPath string) func(string, doctor.AccessMode) error {
				return func(path string, _ doctor.AccessMode) error {
					if path == modelPath {
						return os.ErrPermission
					}
					return nil
				}
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"not readable"},
			wantFixParts: []string{"chmod 0644"},
		},
		{
			name:      "multiple missing prerequisites are all reported together",
			goos:      "linux",
			modelFile: "absent.gguf",
			lookPath: func(string) (string, error) {
				return "", errors.New("not found")
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"llama-server", "prlimit", "does not exist"},
			wantFixParts: []string{"llama-server", "prlimit", "OUTPOST_AI_EMBEDDINGS_MODEL_FILE"},
		},
		{
			name:           "traversal model path bypassing config.Resolve fails",
			goos:           "linux",
			directModelRaw: "../outpost.db",
			lookPath: func(name string) (string, error) {
				return "/usr/bin/" + name, nil
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"invalid or escapes"},
			wantFixParts: []string{"OUTPOST_AI_EMBEDDINGS_MODEL_FILE"},
		},
		{
			name:           "conflicting url and model_file bypassing config.Resolve fails",
			goos:           "linux",
			directModelRaw: "model.gguf",
			directURLRaw:   "http://127.0.0.1:11434",
			lookPath: func(name string) (string, error) {
				return "/usr/bin/" + name, nil
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{config.AIEmbeddingsURLKey, config.AIEmbeddingsModelFileKey},
			wantFixParts: []string{"OUTPOST_AI_EMBEDDINGS_URL", "OUTPOST_AI_EMBEDDINGS_MODEL_FILE"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fix := newHealthyFixture(t)

			var opts doctor.Options
			if tc.directModelRaw != "" || tc.directURLRaw != "" {
				opts = fix.baseOpts
				cfgCopy := *fix.baseOpts.Config
				cfgCopy.AI.Embeddings.ModelFile = tc.directModelRaw
				cfgCopy.AI.Embeddings.URL = tc.directURLRaw
				opts.Config = &cfgCopy
			} else {
				opts = fix.withEnv(t, map[string]string{
					"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": tc.modelFile,
				})
			}

			modelPath := opts.Config.AIEmbeddingsModelPath()
			opts.GOOS = tc.goos
			opts.LookPath = tc.lookPath
			if tc.stat != nil {
				opts.Stat = tc.stat(modelPath)
			}
			if tc.access != nil {
				opts.Access = tc.access(modelPath)
			}

			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "embeddings")
			if c.Status != tc.wantStatus {
				t.Fatalf("embeddings = %+v, want %s", c, tc.wantStatus)
			}
			if report.OK != tc.wantOK {
				t.Fatalf("report.OK = %v, want %v (report=%+v)", report.OK, tc.wantOK, report)
			}
			for _, part := range tc.wantMsgParts {
				if !strings.Contains(c.Message, part) {
					t.Errorf("message %q missing %q", c.Message, part)
				}
			}
			if tc.wantStatus == doctor.StatusPass {
				if c.Fix != "" {
					t.Errorf("unexpected fix on pass: %q", c.Fix)
				}
			} else {
				if c.Fix == "" {
					t.Errorf("expected actionable fix for %s", tc.name)
				}
				for _, part := range tc.wantFixParts {
					if !strings.Contains(c.Fix, part) {
						t.Errorf("fix %q missing %q", c.Fix, part)
					}
				}
			}

			// Verify doctor never created a missing model file on disk.
			if tc.name == "missing model file fails without creating it" {
				if _, err := os.Stat(modelPath); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("doctor created missing model file %s: err=%v", modelPath, err)
				}
			}
		})
	}
}

func TestEmbeddingsCheckBuiltInRealDiskModelFile(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)

	modelDir := filepath.Join(fix.dataDir, "models")
	if err := os.MkdirAll(modelDir, 0o750); err != nil {
		t.Fatal(err)
	}
	modelPath := filepath.Join(modelDir, "embeddinggemma-300M-Q8_0.gguf")
	if err := os.WriteFile(modelPath, []byte("GGUF-model-header"), 0o640); err != nil {
		t.Fatal(err)
	}

	opts := fix.withEnv(t, map[string]string{
		"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": "embeddinggemma-300M-Q8_0.gguf",
	})
	report := doctor.Run(t.Context(), opts)
	c := findCheck(t, report, "embeddings")
	if c.Status != doctor.StatusPass || c.Fix != "" {
		t.Fatalf("embeddings = %+v, want pass with real file on disk", c)
	}
	if !report.OK {
		t.Fatalf("report.OK = false, want true: %+v", report)
	}

	// Clean absolute model path outside <data.dir>/models is also supported.
	absModelPath := filepath.Join(t.TempDir(), "custom-embed.gguf")
	if err := os.WriteFile(absModelPath, []byte("GGUF-abs-header"), 0o640); err != nil {
		t.Fatal(err)
	}
	absOpts := fix.withEnv(t, map[string]string{
		"OUTPOST_AI_EMBEDDINGS_MODEL_FILE": absModelPath,
	})
	absReport := doctor.Run(t.Context(), absOpts)
	ac := findCheck(t, absReport, "embeddings")
	if ac.Status != doctor.StatusPass || ac.Fix != "" || !strings.Contains(ac.Message, absModelPath) {
		t.Fatalf("absolute model embeddings = %+v, want pass naming %q", ac, absModelPath)
	}
}

func TestEmbeddingsCheckExternalMode(t *testing.T) {
	t.Parallel()

	const secretAPIKey = "sk-doctor-embeddings-secret-987654"

	validHandler := func(dims int, wantAuth string, wantModel string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/v1/embeddings") {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if wantAuth != "" && r.Header.Get("Authorization") != wantAuth {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = io.WriteString(w, "bad token "+secretAPIKey)
				return
			}
			var req struct {
				Model string   `json:"model"`
				Input []string `json:"input"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Model != wantModel || len(req.Input) != 1 {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			vec := make([]float32, dims)
			vec[0] = 1
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{
					{"index": 0, "embedding": vec},
				},
			})
		}
	}

	type externalCase struct {
		name            string
		tlsHost         string
		handler         http.HandlerFunc
		urlForServer    func(srv *httptest.Server) string
		model           string
		apiKey          string
		privateOrigins  []string
		rawOriginsJSON  string
		removeDB        bool
		lookupIP        func(ctx context.Context, network, host string) ([]netip.Addr, error)
		dialErr         error
		wantStatus      doctor.Status
		wantOK          bool
		wantNoDial      bool
		wantMsgParts    []string
		forbidMsgParts  []string
		wantFixParts    []string
	}

	cases := []externalCase{
		{
			name:    "loopback 127.0.0.1 reachable passes",
			handler: validHandler(3, "Bearer "+secretAPIKey, "nomic-embed-text"),
			urlForServer: func(srv *httptest.Server) string {
				return srv.URL
			},
			model:        "nomic-embed-text",
			apiKey:       secretAPIKey,
			wantStatus:   doctor.StatusPass,
			wantOK:       true,
			wantMsgParts: []string{"loopback", "3 dimensions", "nomic-embed-text"},
		},
		{
			name:    "loopback localhost reachable passes",
			handler: validHandler(4, "", "embeddinggemma-300M-Q8_0"),
			urlForServer: func(srv *httptest.Server) string {
				_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
				return "http://localhost:" + port
			},
			model: "embeddinggemma-300M-Q8_0",
			lookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				if host == "localhost" {
					return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
				}
				return nil, errors.New("unexpected host: " + host)
			},
			wantStatus:   doctor.StatusPass,
			wantOK:       true,
			wantMsgParts: []string{"loopback", "4 dimensions"},
		},
		{
			name:    "loopback unreachable fails",
			handler: validHandler(3, "", "nomic-embed-text"),
			urlForServer: func(srv *httptest.Server) string {
				return srv.URL
			},
			model:        "nomic-embed-text",
			dialErr:      errors.New("connection refused"),
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"probe failed", "connection refused"},
			wantFixParts: []string{"local embeddings server"},
		},
		{
			name:    "loopback hostname resolving to non-loopback IP is blocked",
			handler: validHandler(3, "", "nomic-embed-text"),
			urlForServer: func(_ *httptest.Server) string {
				return "http://embed.localhost:11434"
			},
			model: "nomic-embed-text",
			lookupIP: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("192.168.1.50")}, nil
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantNoDial:   true,
			wantMsgParts: []string{"loopback policy"},
			wantFixParts: []string{"127.0.0.0/8"},
		},
		{
			name:    "unapproved single-label docker host with api key fails with approval fix",
			handler: validHandler(3, "", "nomic-embed-text"),
			urlForServer: func(_ *httptest.Server) string {
				return "http://ollama:11434"
			},
			model:  "nomic-embed-text",
			apiKey: secretAPIKey,
			lookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("172.18.0.5")}, nil
			},
			wantStatus:     doctor.StatusFail,
			wantOK:         false,
			wantNoDial:     true,
			wantMsgParts:   []string{"blocked by the Instance outbound policy", "http://ollama:11434"},
			forbidMsgParts: []string{"leaves the Instance", "plaintext http://"},
			wantFixParts:   []string{"Approve http://ollama:11434", "Servers on your own network"},
		},
		{
			name:    "approved single-label docker host in SQLite passes",
			handler: validHandler(5, "", "embeddinggemma-300M-Q8_0"),
			urlForServer: func(_ *httptest.Server) string {
				return "http://ollama:11434"
			},
			model:          "embeddinggemma-300M-Q8_0",
			privateOrigins: []string{"http://ollama:11434"},
			lookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				if host == "ollama" {
					return []netip.Addr{netip.MustParseAddr("172.18.0.5")}, nil
				}
				return nil, errors.New("unexpected host: " + host)
			},
			wantStatus:     doctor.StatusPass,
			wantOK:         true,
			wantMsgParts:   []string{"private embeddings endpoint", "5 dimensions", "http://ollama:11434"},
			forbidMsgParts: []string{"leaves the Instance"},
		},
		{
			name:    "unapproved LAN multi-label hostname fails with approval fix",
			tlsHost: "embed.home.lan",
			handler: validHandler(3, "", "nomic-embed-text"),
			urlForServer: func(_ *httptest.Server) string {
				return "https://embed.home.lan:11434"
			},
			model: "nomic-embed-text",
			lookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				if host == "embed.home.lan." {
					return []netip.Addr{netip.MustParseAddr("192.168.1.50")}, nil
				}
				return nil, errors.New("unexpected host: " + host)
			},
			wantStatus:     doctor.StatusFail,
			wantOK:         false,
			wantNoDial:     true,
			wantMsgParts:   []string{"blocked by the Instance outbound policy"},
			forbidMsgParts: []string{"leaves the Instance"},
			wantFixParts:   []string{"https://embed.home.lan:11434", "Servers on your own network"},
		},
		{
			name:    "approved LAN multi-label hostname in SQLite passes",
			tlsHost: "embed.home.lan",
			handler: validHandler(6, "Bearer "+secretAPIKey, "nomic-embed-text"),
			urlForServer: func(_ *httptest.Server) string {
				return "https://embed.home.lan:11434"
			},
			model:          "nomic-embed-text",
			apiKey:         secretAPIKey,
			privateOrigins: []string{"https://embed.home.lan:11434"},
			lookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				if host == "embed.home.lan." {
					return []netip.Addr{netip.MustParseAddr("192.168.1.50")}, nil
				}
				return nil, errors.New("unexpected host: " + host)
			},
			wantStatus:     doctor.StatusPass,
			wantOK:         true,
			wantMsgParts:   []string{"private embeddings endpoint", "6 dimensions", "https://embed.home.lan:11434"},
			forbidMsgParts: []string{"leaves the Instance"},
		},
		{
			name:    "approved private origin resolving to public IP still emits remote privacy warning",
			tlsHost: "accidental-public.example.com",
			handler: validHandler(7, "", "text-embedding-3-small"),
			urlForServer: func(_ *httptest.Server) string {
				return "https://accidental-public.example.com"
			},
			model:          "text-embedding-3-small",
			privateOrigins: []string{"https://accidental-public.example.com"},
			lookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				if host == "accidental-public.example.com." {
					return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
				}
				return nil, errors.New("unexpected host: " + host)
			},
			wantStatus:   doctor.StatusWarning,
			wantOK:       true,
			wantMsgParts: []string{"7 dimensions", "public remote host", "Note, Drive, and Email text leaves the Instance"},
			wantFixParts: []string{"ai.embeddings.model_file"},
		},
		{
			name:    "approved private origin with DNS resolution failure fails",
			handler: validHandler(3, "", "nomic-embed-text"),
			urlForServer: func(_ *httptest.Server) string {
				return "https://unresolvable.home.lan:11434"
			},
			model:          "nomic-embed-text",
			privateOrigins: []string{"https://unresolvable.home.lan:11434"},
			lookupIP: func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
				if _, ok := ctx.Deadline(); !ok {
					t.Errorf("expected deadline on DNS lookup context")
				}
				return nil, errors.New("dns lookup failed")
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantNoDial:   true,
			wantMsgParts: []string{"Cannot resolve external embeddings host", "unresolvable.home.lan"},
			wantFixParts: []string{"DNS resolution"},
		},
		{
			name:    "approved private origin resolving to cloud metadata stays blocked",
			handler: validHandler(3, "", "nomic-embed-text"),
			urlForServer: func(_ *httptest.Server) string {
				return "https://meta.home.lan:11434"
			},
			model:          "nomic-embed-text",
			privateOrigins: []string{"https://meta.home.lan:11434"},
			lookupIP: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantNoDial:   true,
			wantMsgParts: []string{"blocked by the Instance outbound policy"},
			wantFixParts: []string{"cloud metadata"},
		},
		{
			name:    "public remote HTTPS endpoint reachable emits warning that Note Drive and Email text leaves Instance",
			tlsHost: "api.openai.com",
			handler: validHandler(8, "Bearer "+secretAPIKey, "text-embedding-3-small"),
			urlForServer: func(_ *httptest.Server) string {
				return "https://api.openai.com/v1"
			},
			model:  "text-embedding-3-small",
			apiKey: secretAPIKey,
			lookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				if host == "api.openai.com." {
					return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
				}
				return nil, errors.New("unexpected host: " + host)
			},
			wantStatus:   doctor.StatusWarning,
			wantOK:       true,
			wantMsgParts: []string{"https://api.openai.com/v1/embeddings", "8 dimensions", "Note, Drive, and Email text leaves the Instance"},
			wantFixParts: []string{"ai.embeddings.model_file"},
		},
		{
			name:    "public remote plaintext HTTP with API key blocked without dialing",
			handler: validHandler(3, "", "text-embedding-3-small"),
			urlForServer: func(_ *httptest.Server) string {
				return "http://api.openai.com/v1"
			},
			model:  "text-embedding-3-small",
			apiKey: secretAPIKey,
			lookupIP: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantNoDial:   true,
			wantMsgParts: []string{"plaintext http://"},
			wantFixParts: []string{"https://"},
		},
		{
			name:    "probe HTTP 401 unauthorized fails without leaking API key",
			tlsHost: "api.openai.com",
			handler: func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = io.WriteString(w, "invalid bearer token: "+secretAPIKey)
			},
			urlForServer: func(_ *httptest.Server) string {
				return "https://api.openai.com/v1"
			},
			model:  "text-embedding-3-small",
			apiKey: secretAPIKey,
			lookupIP: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"rejected authentication", "Note, Drive, and Email text leaves the Instance"},
			wantFixParts: []string{"OUTPOST_AI_EMBEDDINGS_API_KEY"},
		},
		{
			name:    "probe HTTP 429 rate limited fails",
			tlsHost: "api.openai.com",
			handler: func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = io.WriteString(w, "slow down")
			},
			urlForServer: func(_ *httptest.Server) string {
				return "https://api.openai.com/v1"
			},
			model: "text-embedding-3-small",
			lookupIP: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			},
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"rate-limited"},
			wantFixParts: []string{"rate limits"},
		},
		{
			name:    "probe HTTP 500 server error fails",
			handler: func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = io.WriteString(w, "model not found")
			},
			urlForServer: func(srv *httptest.Server) string {
				return srv.URL
			},
			model:        "missing-model",
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"returned an error", "missing-model"},
			wantFixParts: []string{"missing-model"},
		},
		{
			name: "probe malformed JSON fails",
			handler: func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, "not-valid-json")
			},
			urlForServer: func(srv *httptest.Server) string {
				return srv.URL
			},
			model:        "nomic-embed-text",
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantMsgParts: []string{"invalid /v1/embeddings response"},
			wantFixParts: []string{"OpenAI /v1/embeddings"},
		},
		{
			name:     "non-loopback external URL with missing database fails without creating DB",
			handler:  validHandler(3, "", "nomic-embed-text"),
			removeDB: true,
			urlForServer: func(_ *httptest.Server) string {
				return "http://ollama:11434"
			},
			model:        "nomic-embed-text",
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantNoDial:   true,
			wantMsgParts: []string{"database could not be opened"},
			wantFixParts: []string{"database_integrity"},
		},
		{
			name:           "non-loopback external URL with corrupt private_origins_json fails cleanly",
			handler:        validHandler(3, "", "nomic-embed-text"),
			rawOriginsJSON: "{corrupt",
			urlForServer: func(_ *httptest.Server) string {
				return "http://ollama:11434"
			},
			model:        "nomic-embed-text",
			wantStatus:   doctor.StatusFail,
			wantOK:       false,
			wantNoDial:   true,
			wantMsgParts: []string{"Failed to read Admin-approved private origins"},
			wantFixParts: []string{"Re-save", "Servers on your own network"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fix := newHealthyFixture(t)

			if tc.rawOriginsJSON != "" {
				setRawPrivateOriginsJSON(t, fix.dataDir, tc.rawOriginsJSON)
			} else if len(tc.privateOrigins) > 0 {
				setPrivateOrigins(t, fix.dataDir, tc.privateOrigins)
			}
			dbPath := filepath.Join(fix.dataDir, "outpost.db")
			if tc.removeDB {
				if err := os.Remove(dbPath); err != nil {
					t.Fatal(err)
				}
			}

			srv, rootCAs := startEmbeddingTestServer(t, tc.tlsHost, tc.handler)
			var dials atomic.Int32
			netHook := outbound.Network{
				LookupIP: tc.lookupIP,
				RootCAs:  rootCAs,
				Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
					dials.Add(1)
					if tc.dialErr != nil {
						return nil, tc.dialErr
					}
					return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
				},
			}

			env := map[string]string{
				"OUTPOST_AI_EMBEDDINGS_URL":   tc.urlForServer(srv),
				"OUTPOST_AI_EMBEDDINGS_MODEL": tc.model,
			}
			if tc.apiKey != "" {
				env["OUTPOST_AI_EMBEDDINGS_API_KEY"] = tc.apiKey
			}
			opts := fix.withEnv(t, env)
			opts.EmbeddingsNetwork = netHook

			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "embeddings")
			if c.Status != tc.wantStatus {
				t.Fatalf("embeddings = %+v, want %s", c, tc.wantStatus)
			}
			if report.OK != tc.wantOK {
				t.Fatalf("report.OK = %v, want %v (report=%+v)", report.OK, tc.wantOK, report)
			}
			if tc.wantNoDial && dials.Load() != 0 {
				t.Fatalf("dials = %d, want 0", dials.Load())
			}
			for _, part := range tc.wantMsgParts {
				if !strings.Contains(c.Message, part) {
					t.Errorf("message %q missing %q", c.Message, part)
				}
			}
			for _, bad := range tc.forbidMsgParts {
				if strings.Contains(c.Message, bad) {
					t.Errorf("message %q unexpectedly contained %q", c.Message, bad)
				}
			}
			if tc.wantStatus == doctor.StatusPass {
				if c.Fix != "" {
					t.Errorf("unexpected fix on pass: %q", c.Fix)
				}
			} else {
				if c.Fix == "" {
					t.Errorf("expected actionable fix for %s", tc.name)
				}
				for _, part := range tc.wantFixParts {
					if !strings.Contains(c.Fix, part) {
						t.Errorf("fix %q missing %q", c.Fix, part)
					}
				}
			}

			// Verify API key never leaks into JSON or text output.
			if tc.apiKey != "" {
				var jsonBuf bytes.Buffer
				if err := report.WriteJSON(&jsonBuf); err != nil {
					t.Fatal(err)
				}
				if strings.Contains(jsonBuf.String(), tc.apiKey) {
					t.Fatalf("doctor JSON leaked API key: %s", jsonBuf.String())
				}
			}

			if tc.removeDB {
				if _, err := os.Stat(dbPath); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("doctor created missing outpost.db: err=%v", err)
				}
			}
		})
	}
}

func encryptAIKeyInDB(t *testing.T, fix healthyFixture, plaintext string, extraSettings map[string]string) string {
	t.Helper()
	ctx := t.Context()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: fix.dataDir, Clock: clock.NewFake(fix.now)})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	ring, err := crypto.LoadKeyRingWithAutoGenerate("", fix.keyFile, fix.dataDir, false)
	if err != nil {
		t.Fatal(err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clock.NewFake(fix.now))
	if err != nil {
		ring.Zeroize()
		t.Fatal(err)
	}
	defer cryptoSvc.Close()

	var ciphertext string
	if plaintext != "" {
		ciphertext, err = cryptoSvc.EncryptForInstance(ctx, config.AIEmbeddingsAPIKeyRecordID, config.AIEmbeddingsAPIKeyKey, []byte(plaintext))
		if err != nil {
			t.Fatal(err)
		}
		if err := store.SetOperationalSetting(ctx, config.AIEmbeddingsAPIKeyKey, ciphertext); err != nil {
			t.Fatal(err)
		}
	}
	for k, v := range extraSettings {
		if err := store.SetOperationalSetting(ctx, k, v); err != nil {
			t.Fatal(err)
		}
	}
	return ciphertext
}

func TestEmbeddingsCheckExternalDBEncryptedAPIKey(t *testing.T) {
	t.Parallel()

	const (
		dbPlainKey   = "sk-db-encrypted-doctor-key-42"
		jsonShapedKey = `{"version":1,"alg":"xchacha20poly1305","literal":"env-or-toml"}`
	)

	makeServer := func(t *testing.T, wantAuth string, gotAuth *atomic.Value) *httptest.Server {
		t.Helper()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			auth := r.Header.Get("Authorization")
			gotAuth.Store(auth)
			if auth != wantAuth {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = io.WriteString(w, "unexpected authorization header")
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{{"index": 0, "embedding": []float32{1, 0, 0}}},
			})
		}))
		t.Cleanup(srv.Close)
		return srv
	}

	baseEnv := func(fix healthyFixture) map[string]string {
		return map[string]string{
			"OUTPOST_DATA_DIR":        fix.dataDir,
			"OUTPOST_MASTER_KEY_FILE": fix.keyFile,
			"OUTPOST_PUBLIC_URL":      "https://outpost.example.test",
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
		}
	}

	t.Run("decrypts DB-sourced encrypted api_key before probing without leaking secrets", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		var gotAuth atomic.Value
		srv := makeServer(t, "Bearer "+dbPlainKey, &gotAuth)

		cipher := encryptAIKeyInDB(t, fix, dbPlainKey, map[string]string{
			config.AIEmbeddingsURLKey:   srv.URL,
			config.AIEmbeddingsModelKey: "db-embed-model",
		})

		opts := fix.baseOpts
		opts.Config = nil
		opts.ConfigInput = config.Input{Env: baseEnv(fix)}

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "embeddings")
		if c.Status != doctor.StatusPass || !report.OK {
			t.Fatalf("embeddings = %+v (report.OK=%v), want pass", c, report.OK)
		}
		if got := gotAuth.Load(); got != "Bearer "+dbPlainKey {
			t.Fatalf("server Authorization = %v, want %q", got, "Bearer "+dbPlainKey)
		}

		var jsonBuf, textBuf bytes.Buffer
		if err := report.WriteJSON(&jsonBuf); err != nil {
			t.Fatal(err)
		}
		if err := report.WriteText(&textBuf); err != nil {
			t.Fatal(err)
		}
		for _, leaked := range []string{dbPlainKey, cipher} {
			if strings.Contains(jsonBuf.String(), leaked) || strings.Contains(textBuf.String(), leaked) {
				t.Fatalf("doctor output leaked secret %q", leaked)
			}
		}
	})

	t.Run("never sends DB-stored api_key to env-overridden URL", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		var gotAuth atomic.Value
		overrideSrv := makeServer(t, "", &gotAuth)

		encryptAIKeyInDB(t, fix, dbPlainKey, map[string]string{
			config.AIEmbeddingsURLKey:   "https://db-only.example.test",
			config.AIEmbeddingsModelKey: "db-embed-model",
		})

		env := baseEnv(fix)
		env["OUTPOST_AI_EMBEDDINGS_URL"] = overrideSrv.URL
		env["OUTPOST_AI_EMBEDDINGS_MODEL"] = "env-embed-model"

		opts := fix.baseOpts
		opts.Config = nil
		opts.ConfigInput = config.Input{Env: env}

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "embeddings")
		if c.Status != doctor.StatusPass || !report.OK {
			t.Fatalf("embeddings = %+v (report.OK=%v), want pass", c, report.OK)
		}
		if got := gotAuth.Load(); got != "" {
			t.Fatalf("env-overridden URL received Authorization = %q, want empty (DB api_key must never be sent)", got)
		}
	})

	t.Run("never sends DB-stored api_key to toml-overridden URL", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		var gotAuth atomic.Value
		overrideSrv := makeServer(t, "", &gotAuth)

		encryptAIKeyInDB(t, fix, dbPlainKey, map[string]string{
			config.AIEmbeddingsURLKey:   "https://db-only.example.test",
			config.AIEmbeddingsModelKey: "db-embed-model",
		})

		opts := fix.baseOpts
		opts.Config = nil
		opts.ConfigInput = config.Input{
			Env: baseEnv(fix),
			TOMLBytes: []byte(
				"[ai.embeddings]\n" +
					`url = "` + overrideSrv.URL + `"` + "\n" +
					`model = "toml-embed-model"` + "\n",
			),
		}

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "embeddings")
		if c.Status != doctor.StatusPass || !report.OK {
			t.Fatalf("embeddings = %+v (report.OK=%v), want pass", c, report.OK)
		}
		if got := gotAuth.Load(); got != "" {
			t.Fatalf("toml-overridden URL received Authorization = %q, want empty (DB api_key must never be sent)", got)
		}
	})

	t.Run("leaves env and toml api_key untouched even when envelope-shaped", func(t *testing.T) {
		t.Parallel()
		for _, mode := range []string{"env", "toml"} {
			t.Run(mode, func(t *testing.T) {
				t.Parallel()
				fix := newHealthyFixture(t)
				var gotAuth atomic.Value
				srv := makeServer(t, "Bearer "+jsonShapedKey, &gotAuth)

				opts := fix.baseOpts
				opts.Config = nil
				if mode == "env" {
					env := baseEnv(fix)
					env["OUTPOST_AI_EMBEDDINGS_URL"] = srv.URL
					env["OUTPOST_AI_EMBEDDINGS_MODEL"] = "literal-model"
					env["OUTPOST_AI_EMBEDDINGS_API_KEY"] = jsonShapedKey
					opts.ConfigInput = config.Input{Env: env}
				} else {
					opts.ConfigInput = config.Input{
						Env: baseEnv(fix),
						TOMLBytes: []byte(
							"[ai.embeddings]\n" +
								`url = "` + srv.URL + `"` + "\n" +
								`model = "literal-model"` + "\n" +
								`api_key = '` + jsonShapedKey + `'` + "\n",
						),
					}
				}

				report := doctor.Run(t.Context(), opts)
				c := findCheck(t, report, "embeddings")
				if c.Status != doctor.StatusPass || !report.OK {
					t.Fatalf("embeddings = %+v (report.OK=%v), want pass", c, report.OK)
				}
				if got := gotAuth.Load(); got != "Bearer "+jsonShapedKey {
					t.Fatalf("%s Authorization = %v, want %q", mode, got, "Bearer "+jsonShapedKey)
				}
			})
		}
	})

	t.Run("corrupt DB api_key ciphertext fails check without dialing", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		var dials atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			dials.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(srv.Close)

		encryptAIKeyInDB(t, fix, "", map[string]string{
			config.AIEmbeddingsURLKey:    srv.URL,
			config.AIEmbeddingsModelKey:  "db-embed-model",
			config.AIEmbeddingsAPIKeyKey: "not-a-valid-envelope",
		})

		opts := fix.baseOpts
		opts.Config = nil
		opts.ConfigInput = config.Input{Env: baseEnv(fix)}

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "embeddings")
		if c.Status != doctor.StatusFail || report.OK {
			t.Fatalf("embeddings = %+v (report.OK=%v), want fail", c, report.OK)
		}
		if !strings.Contains(c.Message, "Failed to decrypt") {
			t.Errorf("message = %q, want decrypt failure", c.Message)
		}
		if dials.Load() != 0 {
			t.Fatalf("endpoint dialed %d times on decrypt failure, want 0", dials.Load())
		}
	})

	t.Run("missing Master Key fails DB api_key decryption without dialing", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		var dials atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			dials.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(srv.Close)

		encryptAIKeyInDB(t, fix, dbPlainKey, map[string]string{
			config.AIEmbeddingsURLKey:   srv.URL,
			config.AIEmbeddingsModelKey: "db-embed-model",
		})

		env := baseEnv(fix)
		env["OUTPOST_MASTER_KEY_FILE"] = filepath.Join(t.TempDir(), "missing-master.key")
		opts := fix.baseOpts
		opts.Config = nil
		opts.ConfigInput = config.Input{Env: env}

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "embeddings")
		if c.Status != doctor.StatusFail || report.OK {
			t.Fatalf("embeddings = %+v (report.OK=%v), want fail", c, report.OK)
		}
		if !strings.Contains(c.Message, "Cannot decrypt") {
			t.Errorf("message = %q, want unavailable decrypt message", c.Message)
		}
		if dials.Load() != 0 {
			t.Fatalf("endpoint dialed %d times when Master Key missing, want 0", dials.Load())
		}
	})
}

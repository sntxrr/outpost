package aihelper

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

// fakeHelperSpec is serialized into the test's temporary model file (-m) so
// the TestMain re-exec fake llama-server receives its test behavior without
// requiring any environment variable to bypass the supervisor's sanitized env.
type fakeHelperSpec struct {
	Mode             string `json:"mode"`
	ControlDir       string `json:"control_dir"`
	LoadingResponses int    `json:"loading_responses,omitempty"`
	CrashCount       int    `json:"crash_count,omitempty"`
	NotifyURL        string `json:"notify_url,omitempty"`
	SpawnGrandchild  bool   `json:"spawn_grandchild,omitempty"`
	MaxCtxSize       int    `json:"max_ctx_size,omitempty"`
}

type fakeHelperReport struct {
	Attempt        int      `json:"attempt"`
	PID            int      `json:"pid"`
	Args           []string `json:"args"`
	Env            []string `json:"env"`
	Host           string   `json:"host"`
	Port           string   `json:"port"`
	APIKeyFile     string   `json:"api_key_file"`
	APIKeyFileMode uint32   `json:"api_key_file_mode"`
	APIKey         string   `json:"api_key"`
	Nice           int      `json:"nice"`
}

type fakePrlimitReport struct {
	Args []string `json:"args"`
}

func TestMain(m *testing.M) {
	switch filepath.Base(os.Args[0]) {
	case "llama-server":
		if slices.Contains(os.Args[1:], "--fake-grandchild") {
			os.Exit(runFakeGrandchild(os.Args[1:]))
		}
		os.Exit(runFakeLlamaServer(os.Args[1:]))
	case "prlimit":
		os.Exit(runFakePrlimit(os.Args[1:]))
	default:
		os.Exit(m.Run())
	}
}

func runFakeGrandchild(args []string) int {
	flags := parseFakeFlags(args)
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	if notifyURL := flags["--notify-url"]; notifyURL != "" {
		client := &http.Client{Transport: &http.Transport{Proxy: nil}}
		resp, err := client.Post(notifyURL+"/grandchild-ready", "text/plain", strings.NewReader(strconv.Itoa(os.Getpid())))
		if err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
		}
	}
	<-sigCh
	return 0
}

func runFakePrlimit(args []string) int {
	sep := slices.Index(args, "--")
	if sep < 0 || sep+1 >= len(args) {
		fmt.Fprintln(os.Stderr, "fake prlimit: missing -- separator")
		return 2
	}
	prlimitArgs := args[:sep]
	targetArgs := args[sep+1:]

	// Record prlimit flags beside the model file (-m) so the test can assert them.
	if mIdx := slices.Index(targetArgs, "-m"); mIdx >= 0 && mIdx+1 < len(targetArgs) {
		raw, err := os.ReadFile(targetArgs[mIdx+1])
		if err == nil {
			var spec fakeHelperSpec
			if json.Unmarshal(raw, &spec) == nil && spec.ControlDir != "" {
				writeJSONAtomic(filepath.Join(spec.ControlDir, "prlimit.json"), fakePrlimitReport{
					Args: prlimitArgs,
				})
			}
		}
	}

	if err := syscall.Exec(targetArgs[0], targetArgs, os.Environ()); err != nil {
		fmt.Fprintf(os.Stderr, "fake prlimit: exec %s: %v\n", targetArgs[0], err)
		return 127
	}
	return 0
}

func runFakeLlamaServer(args []string) int {
	flags := parseFakeFlags(args)
	modelPath := flags["-m"]
	host := flags["--host"]
	port := flags["--port"]
	apiKeyFile := flags["--api-key-file"]

	var spec fakeHelperSpec
	rawSpec, err := os.ReadFile(modelPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "fake llama-server: read spec: %v\n", err)
		return 2
	}
	if err := json.Unmarshal(rawSpec, &spec); err != nil {
		fmt.Fprintf(os.Stderr, "fake llama-server: decode spec: %v\n", err)
		return 2
	}

	keyInfo, err := os.Stat(apiKeyFile)
	if err != nil {
		fmt.Fprintf(os.Stderr, "fake llama-server: stat key file: %v\n", err)
		return 2
	}
	rawKey, err := os.ReadFile(apiKeyFile)
	if err != nil {
		fmt.Fprintf(os.Stderr, "fake llama-server: read key file: %v\n", err)
		return 2
	}
	apiKey := strings.TrimSpace(string(rawKey))

	attempt := nextAttemptNumber(spec.ControlDir)
	prio, _ := syscall.Getpriority(syscall.PRIO_PROCESS, 0)

	if spec.ControlDir != "" {
		report := fakeHelperReport{
			Attempt:        attempt,
			PID:            os.Getpid(),
			Args:           append([]string(nil), os.Args...),
			Env:            append([]string(nil), os.Environ()...),
			Host:           host,
			Port:           port,
			APIKeyFile:     apiKeyFile,
			APIKeyFileMode: uint32(keyInfo.Mode().Perm()),
			APIKey:         apiKey,
			Nice:           prio,
		}
		writeJSONAtomic(filepath.Join(spec.ControlDir, fmt.Sprintf("attempt-%d.json", attempt)), report)
	}

	switch spec.Mode {
	case "crash_always":
		return 42
	case "crash_n_times":
		if attempt <= spec.CrashCount {
			return 42
		}
	}

	if spec.MaxCtxSize > 0 {
		for _, flag := range []string{"--ctx-size", "--batch-size", "--ubatch-size"} {
			v, err := strconv.Atoi(flags[flag])
			if err != nil || v <= 0 || v > spec.MaxCtxSize {
				fmt.Fprintf(os.Stderr, "fake llama-server: %s=%q exceeds max_ctx_size=%d\n", flag, flags[flag], spec.MaxCtxSize)
				return 5
			}
		}
	}

	ln, err := net.Listen("tcp4", net.JoinHostPort(host, port))
	if err != nil {
		fmt.Fprintf(os.Stderr, "fake llama-server: listen: %v\n", err)
		return 3
	}

	var healthCalls atomic.Int32
	crashCh := make(chan int, 1)

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" && spec.ControlDir != "" {
			_ = os.WriteFile(filepath.Join(spec.ControlDir, "health-got-auth"), []byte("1"), 0o600)
		}
		n := int(healthCalls.Add(1))
		if spec.Mode == "hang_startup" {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":503,"message":"Loading model"}}`))
			return
		}
		if spec.Mode == "loading_then_ready" && n <= spec.LoadingResponses {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":503,"message":"Loading model"}}`))
			return
		}
		if spec.Mode == "fail_health_after_file" && spec.ControlDir != "" {
			if _, err := os.Stat(filepath.Join(spec.ControlDir, "unhealthy")); err == nil {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":{"code":500,"message":"unhealthy"}}`))
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})

	requireAuth := func(w http.ResponseWriter, r *http.Request) bool {
		if r.Header.Get("Authorization") != "Bearer "+apiKey {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":401,"message":"Invalid API Key"}}`))
			return false
		}
		return true
	}

	mux.HandleFunc("/v1/models", func(w http.ResponseWriter, r *http.Request) {
		if spec.Mode == "imposter_unauth" {
			if r.Header.Get("Authorization") != "" && spec.ControlDir != "" {
				_ = os.WriteFile(filepath.Join(spec.ControlDir, "imposter-got-auth"), []byte("1"), 0o600)
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"object":"list","data":[]}`))
			return
		}
		if !requireAuth(w, r) {
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"test-model"}]}`))
	})

	mux.HandleFunc("/v1/embeddings", func(w http.ResponseWriter, r *http.Request) {
		if !requireAuth(w, r) {
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.25,0.5,0.75]}],"model":"test-model"}`))
	})

	mux.HandleFunc("/_test/crash", func(w http.ResponseWriter, r *http.Request) {
		if !requireAuth(w, r) {
			return
		}
		code := 17
		if q := r.URL.Query().Get("code"); q != "" {
			if parsed, err := strconv.Atoi(q); err == nil {
				code = parsed
			}
		}
		if msg := r.URL.Query().Get("stderr"); msg != "" {
			fmt.Fprintln(os.Stderr, strings.ReplaceAll(msg, "__API_KEY__", apiKey))
		}
		w.WriteHeader(http.StatusAccepted)
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		select {
		case crashCh <- code:
		default:
		}
	})

	// Register signal handlers before serving /health so the supervisor cannot
	// observe readiness and send SIGTERM before the fake helper traps it.
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)

	srv := &http.Server{Handler: mux}
	go func() {
		_ = srv.Serve(ln)
	}()

	var grandchildCmd *exec.Cmd
	if spec.SpawnGrandchild {
		grandchildCmd = exec.Command(os.Args[0], "--fake-grandchild", "--notify-url", spec.NotifyURL)
		if err := grandchildCmd.Start(); err != nil {
			fmt.Fprintf(os.Stderr, "fake llama-server: start grandchild: %v\n", err)
			return 4
		}
	}

	for {
		select {
		case code := <-crashCh:
			_ = ln.Close()
			return code
		case <-sigCh:
			if spec.Mode == "ignore_sigterm" {
				if spec.NotifyURL != "" {
					// Notify the test over direct loopback (no proxy) that
					// SIGTERM was observed, then stay alive until SIGKILL.
					client := &http.Client{Transport: &http.Transport{Proxy: nil}}
					resp, err := client.Post(spec.NotifyURL+"/sigterm", "text/plain", strings.NewReader("ok"))
					if err != nil {
						fmt.Fprintf(os.Stderr, "fake llama-server: notify sigterm: %v\n", err)
						return 5
					}
					_, _ = io.Copy(io.Discard, resp.Body)
					_ = resp.Body.Close()
				}
				continue
			}
			_ = srv.Close()
			if grandchildCmd != nil {
				// Deliberately wait without forwarding SIGTERM so this only
				// finishes if the supervisor signaled the entire process group.
				_ = grandchildCmd.Wait()
			}
			return 0
		}
	}
}

func parseFakeFlags(args []string) map[string]string {
	out := make(map[string]string)
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		if k, v, ok := strings.Cut(arg, "="); ok {
			out[k] = v
			continue
		}
		if i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
			out[arg] = args[i+1]
			i++
		} else {
			out[arg] = "true"
		}
	}
	return out
}

func nextAttemptNumber(controlDir string) int {
	if controlDir == "" {
		return 1
	}
	for n := 1; n < 1000; n++ {
		marker := filepath.Join(controlDir, fmt.Sprintf(".claim-%d", n))
		f, err := os.OpenFile(marker, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			_ = f.Close()
			return n
		}
	}
	return 1
}

func writeJSONAtomic(path string, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		return
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, path)
}

func setupFakeHelperEnv(t *testing.T, spec fakeHelperSpec) (binDir, modelPath string, lookPath func(string) (string, error)) {
	t.Helper()

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("resolve test executable: %v", err)
	}

	root := t.TempDir()
	binDir = filepath.Join(root, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir binDir: %v", err)
	}
	if spec.ControlDir == "" {
		spec.ControlDir = filepath.Join(root, "control")
	}
	if err := os.MkdirAll(spec.ControlDir, 0o700); err != nil {
		t.Fatalf("mkdir controlDir: %v", err)
	}

	llamaLink := filepath.Join(binDir, DefaultBinaryName)
	if err := os.Symlink(exe, llamaLink); err != nil {
		t.Fatalf("symlink llama-server: %v", err)
	}
	prlimitLink := filepath.Join(binDir, "prlimit")
	if err := os.Symlink(exe, prlimitLink); err != nil {
		t.Fatalf("symlink prlimit: %v", err)
	}

	modelPath = filepath.Join(root, "embeddinggemma-300M-Q8_0.gguf")
	raw, err := json.Marshal(spec)
	if err != nil {
		t.Fatalf("marshal spec: %v", err)
	}
	if err := os.WriteFile(modelPath, raw, 0o600); err != nil {
		t.Fatalf("write fake model file: %v", err)
	}

	lookPath = func(name string) (string, error) {
		switch name {
		case DefaultBinaryName:
			return llamaLink, nil
		case "prlimit":
			return prlimitLink, nil
		default:
			return exec.LookPath(name)
		}
	}
	return binDir, modelPath, lookPath
}

func waitEvent(t *testing.T, ch <-chan Event, match func(Event) bool, desc string) Event {
	t.Helper()
	ctx := t.Context()
	for {
		select {
		case ev := <-ch:
			if match(ev) {
				return ev
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for event (%s): %v", desc, ctx.Err())
		}
	}
}

func readHelperReport(t *testing.T, controlDir string, attempt int) fakeHelperReport {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(controlDir, fmt.Sprintf("attempt-%d.json", attempt)))
	if err != nil {
		t.Fatalf("read helper report for attempt %d: %v", attempt, err)
	}
	var report fakeHelperReport
	if err := json.Unmarshal(raw, &report); err != nil {
		t.Fatalf("decode helper report: %v", err)
	}
	return report
}

func TestDefaultThreads(t *testing.T) {
	t.Parallel()
	cases := []struct {
		cpus int
		want int
	}{
		{0, 1},
		{1, 1},
		{2, 1},
		{3, 1},
		{4, 2},
		{8, 4},
		{16, 8},
	}
	for _, tc := range cases {
		if got := DefaultThreads(tc.cpus); got != tc.want {
			t.Errorf("DefaultThreads(%d) = %d, want %d", tc.cpus, got, tc.want)
		}
	}
}

func TestBuildCommandSpec(t *testing.T) {
	t.Parallel()

	fakeEnv := map[string]string{
		"OUTPOST_MASTER_KEY":         "super-secret",
		"HTTP_PROXY":                 "http://proxy.internal:8080",
		"HTTPS_PROXY":                "http://proxy.internal:8443",
		"LD_LIBRARY_PATH":            "/opt/llama/lib",
		"DYLD_LIBRARY_PATH":          "/opt/homebrew/lib",
		"DYLD_FALLBACK_LIBRARY_PATH": "/usr/local/lib",
	}
	getenv := func(k string) string { return fakeEnv[k] }

	t.Run("linux full flags and sanitized env", func(t *testing.T) {
		t.Parallel()
		spec, err := BuildCommandSpec(CommandParams{
			GOOS:             "linux",
			BinaryPath:       "/usr/local/bin/llama-server",
			PrlimitPath:      "/usr/bin/prlimit",
			NicePath:         "/usr/bin/nice",
			ModelFile:        "/var/lib/outpost/models/embeddinggemma-300M-Q8_0.gguf",
			Port:             41234,
			Threads:          4,
			APIKeyFile:       "/tmp/outpost-aihelper-1/api-key",
			Nice:             DefaultNice,
			MemoryLimitBytes: DefaultMemoryLimitBytes,
			RunDir:           "/tmp/outpost-aihelper-1",
			Getenv:           getenv,
		})
		if err != nil {
			t.Fatalf("BuildCommandSpec(linux): %v", err)
		}
		if spec.Path != "/usr/bin/nice" {
			t.Fatalf("spec.Path = %q, want /usr/bin/nice", spec.Path)
		}
		wantArgs := []string{
			"-n", "10",
			"/usr/bin/prlimit", "--as=4294967296", "--core=0", "--",
			"/usr/local/bin/llama-server",
			"-m", "/var/lib/outpost/models/embeddinggemma-300M-Q8_0.gguf",
			"--embeddings",
			"--host", "127.0.0.1",
			"--port", "41234",
			"--threads", "4",
			"--threads-http", "4",
			"--ctx-size", "2048",
			"--batch-size", "2048",
			"--ubatch-size", "2048",
			"--api-key-file", "/tmp/outpost-aihelper-1/api-key",
		}
		if !slices.Equal(spec.Args, wantArgs) {
			t.Fatalf("spec.Args =\n%v\nwant:\n%v", spec.Args, wantArgs)
		}
		if !slices.Contains(spec.Env, "LD_LIBRARY_PATH=/opt/llama/lib") {
			t.Errorf("expected LD_LIBRARY_PATH to be preserved, got %v", spec.Env)
		}
		if !slices.Contains(spec.Env, "MALLOC_ARENA_MAX=2") {
			t.Errorf("expected MALLOC_ARENA_MAX=2 on linux, got %v", spec.Env)
		}
		for _, kv := range spec.Env {
			if strings.HasPrefix(kv, "OUTPOST_") || strings.Contains(kv, "PROXY") {
				t.Errorf("unexpected secret/proxy env var leaked: %q", kv)
			}
		}
	})

	t.Run("linux without prlimit fails", func(t *testing.T) {
		t.Parallel()
		_, err := BuildCommandSpec(CommandParams{
			GOOS:       "linux",
			BinaryPath: "/usr/local/bin/llama-server",
			ModelFile:  "/var/lib/outpost/models/model.gguf",
			Port:       41234,
			Threads:    2,
			APIKeyFile: "/tmp/key",
			Getenv:     getenv,
		})
		if !errors.Is(err, ErrPrlimitNotFound) {
			t.Fatalf("err = %v, want ErrPrlimitNotFound", err)
		}
	})

	t.Run("darwin runs unwrapped without prlimit", func(t *testing.T) {
		t.Parallel()
		spec, err := BuildCommandSpec(CommandParams{
			GOOS:       "darwin",
			BinaryPath: "/opt/homebrew/bin/llama-server",
			NicePath:   "/usr/bin/nice",
			ModelFile:  "/tmp/model.gguf",
			Port:       41235,
			Threads:    4,
			APIKeyFile: "/tmp/outpost-aihelper-2/api-key",
			Nice:       DefaultNice,
			RunDir:     "/tmp/outpost-aihelper-2",
			Getenv:     getenv,
		})
		if err != nil {
			t.Fatalf("BuildCommandSpec(darwin): %v", err)
		}
		if spec.Path != "/usr/bin/nice" {
			t.Fatalf("spec.Path = %q, want /usr/bin/nice", spec.Path)
		}
		if slices.Contains(spec.Args, "prlimit") || slices.Contains(spec.Args, "--core=0") {
			t.Fatalf("darwin command should not invoke prlimit: %v", spec.Args)
		}
		if !slices.Contains(spec.Env, "DYLD_LIBRARY_PATH=/opt/homebrew/lib") {
			t.Errorf("expected DYLD_LIBRARY_PATH to be preserved, got %v", spec.Env)
		}
		for _, kv := range spec.Env {
			if strings.HasPrefix(kv, "OUTPOST_") || strings.Contains(kv, "PROXY") {
				t.Errorf("unexpected secret/proxy env var leaked: %q", kv)
			}
		}
	})
}

func TestSupervisorDisabledMode(t *testing.T) {
	t.Parallel()

	lookCalled := false
	sup, err := New(Config{
		Enabled: false,
		LookPath: func(string) (string, error) {
			lookCalled = true
			return "", errors.New("should not be called")
		},
	})
	if err != nil {
		t.Fatalf("New(disabled): %v", err)
	}
	if err := sup.Start(t.Context()); err != nil {
		t.Fatalf("Start(disabled): %v", err)
	}
	if lookCalled {
		t.Fatal("LookPath was called when built-in mode is disabled")
	}
	if st := sup.Status(); st.State != StateDisabled {
		t.Fatalf("Status().State = %q, want %q", st.State, StateDisabled)
	}
	if _, ok := sup.Endpoint(); ok {
		t.Fatal("Endpoint() returned ok=true when disabled")
	}
	if _, err := sup.WaitReady(t.Context()); !errors.Is(err, ErrDisabled) {
		t.Fatalf("WaitReady() err = %v, want ErrDisabled", err)
	}
	if err := sup.Stop(t.Context()); err != nil {
		t.Fatalf("Stop(disabled): %v", err)
	}
}

func TestSupervisorPrerequisiteValidation(t *testing.T) {
	t.Parallel()

	if _, err := New(Config{Enabled: true}); err == nil {
		t.Fatal("New(Enabled: true, empty ModelFile) succeeded, want error")
	}

	modelFile := filepath.Join(t.TempDir(), "model.gguf")
	if err := os.WriteFile(modelFile, []byte("gguf"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("missing model file", func(t *testing.T) {
		t.Parallel()
		sup, err := New(Config{
			Enabled:   true,
			ModelFile: filepath.Join(t.TempDir(), "missing.gguf"),
			LookPath:  func(string) (string, error) { return "/usr/local/bin/llama-server", nil },
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := sup.Start(t.Context()); !errors.Is(err, ErrModelNotFound) {
			t.Fatalf("Start err = %v, want ErrModelNotFound", err)
		}
	})

	t.Run("missing llama-server on PATH", func(t *testing.T) {
		t.Parallel()
		sup, err := New(Config{
			Enabled:   true,
			ModelFile: modelFile,
			LookPath:  func(string) (string, error) { return "", exec.ErrNotFound },
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := sup.Start(t.Context()); !errors.Is(err, ErrBinaryNotFound) {
			t.Fatalf("Start err = %v, want ErrBinaryNotFound", err)
		}
	})

	t.Run("linux missing prlimit on PATH", func(t *testing.T) {
		t.Parallel()
		sup, err := New(Config{
			Enabled:   true,
			GOOS:      "linux",
			ModelFile: modelFile,
			LookPath: func(name string) (string, error) {
				if name == DefaultBinaryName {
					return "/usr/local/bin/llama-server", nil
				}
				return "", exec.ErrNotFound
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := sup.Start(t.Context()); !errors.Is(err, ErrPrlimitNotFound) {
			t.Fatalf("Start err = %v, want ErrPrlimitNotFound", err)
		}
	})
}

func TestSupervisorStartupAuthSanitizedEnvAndShutdown(t *testing.T) {
	// Uses t.Setenv to verify real os.Environ secrets and proxy vars never leak.
	t.Setenv("OUTPOST_MASTER_KEY", "do-not-leak-master-key")
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:9")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:9")
	t.Setenv("ALL_PROXY", "socks5://127.0.0.1:9")
	t.Setenv("NO_PROXY", "example.com")

	controlDir := filepath.Join(t.TempDir(), "control")
	_, modelPath, lookPath := setupFakeHelperEnv(t, fakeHelperSpec{
		Mode:             "loading_then_ready",
		ControlDir:       controlDir,
		LoadingResponses: 2,
	})

	events := make(chan Event, 32)
	fc := clock.NewFake(time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC))

	sup, err := New(Config{
		Enabled:             true,
		ModelFile:           modelPath,
		TempDir:             t.TempDir(),
		Clock:               fc,
		NumCPU:              func() int { return 8 },
		LookPath:            lookPath,
		StartupPollInterval: 10 * time.Millisecond,
		OnEvent:             func(ev Event) { events <- ev },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = sup.Stop(context.Background()) })

	if err := sup.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if err := sup.Start(t.Context()); !errors.Is(err, ErrAlreadyStarted) {
		t.Fatalf("second Start err = %v, want ErrAlreadyStarted", err)
	}

	ep, err := sup.WaitReady(t.Context())
	if err != nil {
		t.Fatalf("WaitReady: %v", err)
	}
	waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventReady }, "EventReady")

	if !strings.HasPrefix(ep.BaseURL, "http://127.0.0.1:") {
		t.Fatalf("BaseURL = %q, want http://127.0.0.1:<port>", ep.BaseURL)
	}
	if len(ep.APIKey) != 64 {
		t.Fatalf("APIKey length = %d, want 64 hex chars", len(ep.APIKey))
	}

	report := readHelperReport(t, controlDir, 1)
	if report.Host != "127.0.0.1" {
		t.Errorf("helper host = %q, want 127.0.0.1", report.Host)
	}
	if report.Port != strconv.Itoa(ep.Port) {
		t.Errorf("helper port = %q, want %d", report.Port, ep.Port)
	}
	if report.APIKey != ep.APIKey {
		t.Errorf("helper read key mismatch")
	}
	if report.APIKeyFileMode != 0o600 {
		t.Errorf("api key file mode = %#o, want 0600", report.APIKeyFileMode)
	}
	for _, arg := range report.Args {
		if strings.Contains(arg, ep.APIKey) {
			t.Fatalf("API key leaked into child command line args: %v", report.Args)
		}
	}
	for _, wantPair := range [][2]string{
		{"-m", modelPath},
		{"--host", "127.0.0.1"},
		{"--threads", "4"},
		{"--threads-http", "4"},
		{"--ctx-size", "2048"},
		{"--batch-size", "2048"},
		{"--ubatch-size", "2048"},
		{"--api-key-file", report.APIKeyFile},
	} {
		idx := slices.Index(report.Args, wantPair[0])
		if idx < 0 || idx+1 >= len(report.Args) || report.Args[idx+1] != wantPair[1] {
			t.Errorf("missing expected flag %s %s in args: %v", wantPair[0], wantPair[1], report.Args)
		}
	}
	if !slices.Contains(report.Args, "--embeddings") {
		t.Errorf("missing --embeddings flag in args: %v", report.Args)
	}
	if report.Nice < DefaultNice {
		t.Errorf("helper nice priority = %d, want >= %d", report.Nice, DefaultNice)
	}
	for _, kv := range report.Env {
		if strings.HasPrefix(kv, "OUTPOST_") || strings.Contains(kv, "PROXY") {
			t.Errorf("secret or proxy env leaked to child: %q", kv)
		}
	}

	if _, err := os.Stat(filepath.Join(controlDir, "health-got-auth")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("expected /health probe not to send Authorization header, got err=%v", err)
	}

	// Verify API-key authentication on /v1/embeddings.
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	defer client.CloseIdleConnections()
	checkStatus := func(authHeader string, wantCode int) {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, ep.BaseURL+"/v1/embeddings", strings.NewReader(`{"input":"hello"}`))
		if err != nil {
			t.Fatal(err)
		}
		if authHeader != "" {
			req.Header.Set("Authorization", authHeader)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST /v1/embeddings: %v", err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != wantCode {
			t.Errorf("auth=%q: HTTP status = %d, want %d", authHeader, resp.StatusCode, wantCode)
		}
	}
	checkStatus("", http.StatusUnauthorized)
	checkStatus("Bearer wrong-key", http.StatusUnauthorized)
	checkStatus("Bearer "+ep.APIKey, http.StatusOK)

	// Clean shutdown: process exits and API key file is removed.
	if err := sup.Stop(t.Context()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventStopped }, "EventStopped")

	if _, ok := sup.Endpoint(); ok {
		t.Fatal("Endpoint() still ok after Stop")
	}
	if st := sup.Status(); st.State != StateStopped {
		t.Fatalf("Status().State = %q, want %q", st.State, StateStopped)
	}
	if err := syscall.Kill(report.PID, 0); !errors.Is(err, syscall.ESRCH) {
		t.Errorf("expected helper PID %d to have exited (ESRCH), got err=%v", report.PID, err)
	}
	if _, err := os.Stat(report.APIKeyFile); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("expected api key file %s to be cleaned up, got err=%v", report.APIKeyFile, err)
	}
}

func TestSupervisorLinuxPrlimitWrapperEndToEnd(t *testing.T) {
	t.Parallel()

	controlDir := filepath.Join(t.TempDir(), "control")
	_, modelPath, lookPath := setupFakeHelperEnv(t, fakeHelperSpec{
		Mode:       "healthy",
		ControlDir: controlDir,
	})

	fc := clock.NewFake(time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC))
	sup, err := New(Config{
		Enabled:             true,
		GOOS:                "linux",
		ModelFile:           modelPath,
		TempDir:             t.TempDir(),
		Clock:               fc,
		LookPath:            lookPath,
		StartupPollInterval: 10 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = sup.Stop(context.Background()) })

	if err := sup.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if _, err := sup.WaitReady(t.Context()); err != nil {
		t.Fatalf("WaitReady: %v", err)
	}

	raw, err := os.ReadFile(filepath.Join(controlDir, "prlimit.json"))
	if err != nil {
		t.Fatalf("read prlimit report: %v", err)
	}
	var pr fakePrlimitReport
	if err := json.Unmarshal(raw, &pr); err != nil {
		t.Fatalf("decode prlimit report: %v", err)
	}
	want := []string{"--as=4294967296", "--core=0"}
	if !slices.Equal(pr.Args, want) {
		t.Fatalf("prlimit args = %v, want %v", pr.Args, want)
	}

	if err := sup.Stop(t.Context()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
}

func TestSupervisorCrashRestartBoundedBackoff(t *testing.T) {
	t.Parallel()

	controlDir := filepath.Join(t.TempDir(), "control")
	_, modelPath, lookPath := setupFakeHelperEnv(t, fakeHelperSpec{
		Mode:       "crash_always",
		ControlDir: controlDir,
	})

	events := make(chan Event, 64)
	fc := clock.NewFake(time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC))

	sup, err := New(Config{
		Enabled:             true,
		ModelFile:           modelPath,
		TempDir:             t.TempDir(),
		Clock:               fc,
		LookPath:            lookPath,
		StartupPollInterval: 10 * time.Millisecond,
		BackoffInitial:      1 * time.Second,
		BackoffMax:          4 * time.Second,
		OnEvent:             func(ev Event) { events <- ev },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = sup.Stop(context.Background()) })

	if err := sup.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}

	wantBackoffs := []time.Duration{
		1 * time.Second,
		2 * time.Second,
		4 * time.Second,
		4 * time.Second, // bounded at BackoffMax
	}
	for i, want := range wantBackoffs {
		ev := waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventBackoff }, fmt.Sprintf("backoff #%d", i+1))
		if ev.Backoff != want {
			t.Fatalf("backoff #%d = %v, want %v", i+1, ev.Backoff, want)
		}
		if st := sup.Status(); st.State != StateBackoff || st.Restarts != i+1 || st.Backoff != want {
			t.Fatalf("status at backoff #%d = %+v, want state=backoff restarts=%d backoff=%v", i+1, st, i+1, want)
		}
		fc.Advance(ev.Backoff)
	}

	if err := sup.Stop(t.Context()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventStopped }, "EventStopped")
}

func TestSupervisorCrashRecoveryBackoffResetAndKeyRotation(t *testing.T) {
	t.Parallel()

	controlDir := filepath.Join(t.TempDir(), "control")
	_, modelPath, lookPath := setupFakeHelperEnv(t, fakeHelperSpec{
		Mode:       "crash_n_times",
		ControlDir: controlDir,
		CrashCount: 2,
	})

	events := make(chan Event, 64)
	fc := clock.NewFake(time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC))

	sup, err := New(Config{
		Enabled:             true,
		ModelFile:           modelPath,
		TempDir:             t.TempDir(),
		Clock:               fc,
		LookPath:            lookPath,
		StartupPollInterval: 10 * time.Millisecond,
		HealthInterval:      10 * time.Second,
		HealthTimeout:       time.Hour,
		BackoffInitial:      1 * time.Second,
		BackoffMax:          8 * time.Second,
		StableResetDuration: 60 * time.Second,
		OnEvent:             func(ev Event) { events <- ev },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = sup.Stop(context.Background()) })

	if err := sup.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}

	// First two attempts crash: 1s then 2s backoff.
	ev1 := waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventBackoff }, "backoff 1")
	if ev1.Backoff != 1*time.Second {
		t.Fatalf("first backoff = %v, want 1s", ev1.Backoff)
	}
	fc.Advance(ev1.Backoff)

	ev2 := waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventBackoff }, "backoff 2")
	if ev2.Backoff != 2*time.Second {
		t.Fatalf("second backoff = %v, want 2s", ev2.Backoff)
	}
	fc.Advance(ev2.Backoff)

	// Third attempt succeeds.
	waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventReady }, "attempt 3 ready")
	ep1, ok := sup.Endpoint()
	if !ok {
		t.Fatal("expected ready endpoint after recovery")
	}
	report1 := readHelperReport(t, controlDir, 1)
	if _, err := os.Stat(report1.APIKeyFile); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("expected crashed attempt 1 key file to be removed, got err=%v", err)
	}

	// Advance clock past StableResetDuration, confirming periodic health passes.
	fc.Advance(10 * time.Second)
	waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventHealthOK }, "health ok")
	fc.Advance(60 * time.Second)
	waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventHealthOK }, "health ok after stable window")

	// Crash the running healthy helper and verify backoff resets to BackoffInitial (1s).
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, ep1.BaseURL+"/_test/crash", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+ep1.APIKey)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST /_test/crash: %v", err)
	}
	_ = resp.Body.Close()

	evReset := waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventBackoff }, "backoff after stable crash")
	if evReset.Backoff != 1*time.Second {
		t.Fatalf("backoff after stable uptime = %v, want reset to 1s", evReset.Backoff)
	}
	fc.Advance(evReset.Backoff)

	// Fourth attempt starts with a fresh per-start random API key.
	waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventReady }, "attempt 4 ready")
	ep2, ok := sup.Endpoint()
	if !ok {
		t.Fatal("expected ready endpoint after restart")
	}
	if ep2.APIKey == ep1.APIKey {
		t.Fatal("expected fresh random API key after restart, got identical key")
	}

	if err := sup.Stop(t.Context()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
}

func TestSupervisorPeriodicHealthFailureRestarts(t *testing.T) {
	t.Parallel()

	controlDir := filepath.Join(t.TempDir(), "control")
	_, modelPath, lookPath := setupFakeHelperEnv(t, fakeHelperSpec{
		Mode:       "fail_health_after_file",
		ControlDir: controlDir,
	})

	events := make(chan Event, 64)
	fc := clock.NewFake(time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC))

	sup, err := New(Config{
		Enabled:                true,
		ModelFile:              modelPath,
		TempDir:                t.TempDir(),
		Clock:                  fc,
		LookPath:               lookPath,
		StartupPollInterval:    10 * time.Millisecond,
		HealthInterval:         10 * time.Second,
		HealthTimeout:          time.Hour,
		HealthFailureThreshold: 3,
		BackoffInitial:         1 * time.Second,
		OnEvent:                func(ev Event) { events <- ev },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = sup.Stop(context.Background()) })

	if err := sup.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}

	evReady1 := waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventReady }, "initial ready")
	firstPID := evReady1.PID

	fc.Advance(10 * time.Second)
	waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventHealthOK }, "initial health ok")

	// Flip fake helper to unhealthy and trigger 3 consecutive failed health checks.
	unhealthyFlag := filepath.Join(controlDir, "unhealthy")
	if err := os.WriteFile(unhealthyFlag, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 3; i++ {
		fc.Advance(10 * time.Second)
		waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventHealthFailed }, fmt.Sprintf("health fail #%d", i))
	}

	evBackoff := waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventBackoff }, "backoff after health failures")
	if _, ok := sup.Endpoint(); ok {
		t.Fatal("expected Endpoint() to be unavailable during backoff")
	}

	// Restore health and let restart succeed.
	if err := os.Remove(unhealthyFlag); err != nil {
		t.Fatal(err)
	}
	fc.Advance(evBackoff.Backoff)

	evReady2 := waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventReady }, "ready after restart")
	if evReady2.PID == firstPID {
		t.Fatalf("expected new PID after health-failure restart, got same PID %d", firstPID)
	}

	if err := sup.Stop(t.Context()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
}

func TestSupervisorStartupTimeoutRestarts(t *testing.T) {
	t.Parallel()

	controlDir := filepath.Join(t.TempDir(), "control")
	_, modelPath, lookPath := setupFakeHelperEnv(t, fakeHelperSpec{
		Mode:       "hang_startup",
		ControlDir: controlDir,
	})

	events := make(chan Event, 32)
	fc := clock.NewFake(time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC))

	sup, err := New(Config{
		Enabled:             true,
		ModelFile:           modelPath,
		TempDir:             t.TempDir(),
		Clock:               fc,
		LookPath:            lookPath,
		StartupTimeout:      30 * time.Second,
		StartupPollInterval: 10 * time.Millisecond,
		BackoffInitial:      1 * time.Second,
		OnEvent:             func(ev Event) { events <- ev },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = sup.Stop(context.Background()) })

	if err := sup.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}

	evStarted := waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventStarted }, "EventStarted")
	fc.Advance(30 * time.Second)

	evExited := waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventExited }, "EventExited on startup timeout")
	if !errors.Is(evExited.Err, ErrStartupTimeout) {
		t.Fatalf("EventExited.Err = %v, want ErrStartupTimeout", evExited.Err)
	}
	waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventBackoff }, "EventBackoff after startup timeout")

	if err := syscall.Kill(evStarted.PID, 0); !errors.Is(err, syscall.ESRCH) {
		t.Errorf("expected hung startup PID %d to be terminated, got err=%v", evStarted.PID, err)
	}

	if err := sup.Stop(t.Context()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
}

func TestSupervisorForceKillWhenSIGTERMIsIgnored(t *testing.T) {
	t.Parallel()

	sigtermSeen := make(chan struct{}, 1)
	notifySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/sigterm" {
			select {
			case sigtermSeen <- struct{}{}:
			default:
			}
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(notifySrv.Close)

	controlDir := filepath.Join(t.TempDir(), "control")
	_, modelPath, lookPath := setupFakeHelperEnv(t, fakeHelperSpec{
		Mode:       "ignore_sigterm",
		ControlDir: controlDir,
		NotifyURL:  notifySrv.URL,
	})

	events := make(chan Event, 32)
	fc := clock.NewFake(time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC))

	sup, err := New(Config{
		Enabled:             true,
		ModelFile:           modelPath,
		TempDir:             t.TempDir(),
		Clock:               fc,
		LookPath:            lookPath,
		StartupPollInterval: 10 * time.Millisecond,
		ShutdownTimeout:     5 * time.Second,
		OnEvent:             func(ev Event) { events <- ev },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = sup.Stop(context.Background()) })

	if err := sup.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventReady }, "EventReady")
	report := readHelperReport(t, controlDir, 1)

	stopDone := make(chan error, 1)
	go func() {
		stopDone <- sup.Stop(t.Context())
	}()

	// Wait for the child to observe SIGTERM (shutdown grace timer is already registered).
	// Also watch stopDone so an unexpected early child exit fails immediately instead
	// of blocking until the suite timeout.
	select {
	case <-sigtermSeen:
	case err := <-stopDone:
		t.Fatalf("Stop finished before fake helper reported SIGTERM (err=%v)", err)
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for fake helper to receive SIGTERM: %v", t.Context().Err())
	}

	// Advance FakeClock past ShutdownTimeout to trigger SIGKILL escalation.
	fc.Advance(5 * time.Second)

	select {
	case err := <-stopDone:
		if err != nil {
			t.Fatalf("Stop: %v", err)
		}
	case <-t.Context().Done():
		t.Fatalf("Stop did not finish after SIGKILL escalation: %v", t.Context().Err())
	}

	if err := syscall.Kill(report.PID, 0); !errors.Is(err, syscall.ESRCH) {
		t.Errorf("expected force-killed PID %d to be dead (ESRCH), got err=%v", report.PID, err)
	}
	if _, err := os.Stat(report.APIKeyFile); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("expected api key file %s to be deleted after SIGKILL, got err=%v", report.APIKeyFile, err)
	}
}

func TestSupervisorProcessGroupTermination(t *testing.T) {
	t.Parallel()

	grandchildPIDCh := make(chan int, 1)
	notifySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/grandchild-ready" {
			body, _ := io.ReadAll(r.Body)
			if pid, err := strconv.Atoi(strings.TrimSpace(string(body))); err == nil {
				select {
				case grandchildPIDCh <- pid:
				default:
				}
			}
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(notifySrv.Close)

	controlDir := filepath.Join(t.TempDir(), "control")
	_, modelPath, lookPath := setupFakeHelperEnv(t, fakeHelperSpec{
		Mode:            "healthy",
		ControlDir:      controlDir,
		NotifyURL:       notifySrv.URL,
		SpawnGrandchild: true,
	})

	// Use FakeClock without advancing ShutdownTimeout: if SIGTERM were only
	// sent to the direct child (not the process group), the helper's Wait() on
	// the grandchild would hang instead of exiting cleanly.
	fc := clock.NewFake(time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC))
	sup, err := New(Config{
		Enabled:             true,
		ModelFile:           modelPath,
		TempDir:             t.TempDir(),
		Clock:               fc,
		LookPath:            lookPath,
		StartupPollInterval: 10 * time.Millisecond,
		ShutdownTimeout:     5 * time.Second,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = sup.Stop(context.Background()) })

	if err := sup.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if _, err := sup.WaitReady(t.Context()); err != nil {
		t.Fatalf("WaitReady: %v", err)
	}

	var grandchildPID int
	select {
	case grandchildPID = <-grandchildPIDCh:
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for grandchild ready: %v", t.Context().Err())
	}

	if err := sup.Stop(t.Context()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if err := syscall.Kill(grandchildPID, 0); !errors.Is(err, syscall.ESRCH) {
		t.Errorf("expected grandchild PID %d to be terminated with process group (ESRCH), got err=%v", grandchildPID, err)
	}
}

func TestSupervisorRejectsUnauthenticatedListenerWithoutLeakingKey(t *testing.T) {
	t.Parallel()

	controlDir := filepath.Join(t.TempDir(), "control")
	_, modelPath, lookPath := setupFakeHelperEnv(t, fakeHelperSpec{
		Mode:       "imposter_unauth",
		ControlDir: controlDir,
	})

	events := make(chan Event, 32)
	fc := clock.NewFake(time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC))

	sup, err := New(Config{
		Enabled:             true,
		ModelFile:           modelPath,
		TempDir:             t.TempDir(),
		Clock:               fc,
		LookPath:            lookPath,
		StartupPollInterval: 10 * time.Millisecond,
		HealthTimeout:       time.Hour,
		BackoffInitial:      1 * time.Second,
		OnEvent:             func(ev Event) { events <- ev },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = sup.Stop(context.Background()) })

	if err := sup.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}

	evExited := waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventExited }, "EventExited on imposter auth failure")
	if !errors.Is(evExited.Err, ErrEndpointAuth) {
		t.Fatalf("EventExited.Err = %v, want ErrEndpointAuth", evExited.Err)
	}
	waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventBackoff }, "EventBackoff after auth failure")

	if _, ok := sup.Endpoint(); ok {
		t.Fatal("imposter endpoint must not be advertised as ready")
	}
	if _, err := os.Stat(filepath.Join(controlDir, "health-got-auth")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("/health received Authorization header on imposter: err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(controlDir, "imposter-got-auth")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("imposter /v1/models received Authorization header despite returning 200 unauthenticated: err=%v", err)
	}

	if err := sup.Stop(t.Context()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
}

func TestSupervisorUnexpectedCleanExitAndStderrLogging(t *testing.T) {
	t.Parallel()

	controlDir := filepath.Join(t.TempDir(), "control")
	_, modelPath, lookPath := setupFakeHelperEnv(t, fakeHelperSpec{
		Mode:       "healthy",
		ControlDir: controlDir,
	})

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))

	events := make(chan Event, 32)
	fc := clock.NewFake(time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC))

	sup, err := New(Config{
		Enabled:             true,
		ModelFile:           modelPath,
		TempDir:             t.TempDir(),
		Logger:              logger,
		Clock:               fc,
		LookPath:            lookPath,
		StartupPollInterval: 10 * time.Millisecond,
		HealthTimeout:       time.Hour,
		BackoffInitial:      1 * time.Second,
		OnEvent:             func(ev Event) { events <- ev },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = sup.Stop(context.Background()) })

	if err := sup.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	ep, err := sup.WaitReady(t.Context())
	if err != nil {
		t.Fatalf("WaitReady: %v", err)
	}

	// Trigger an unexpected clean exit (status 0) with a stderr line containing
	// the API key sentinel to verify both status-0 error reporting and key redaction.
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	defer client.CloseIdleConnections()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, ep.BaseURL+"/_test/crash?code=0&stderr=fatal+model+load+error+__API_KEY__", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+ep.APIKey)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST /_test/crash: %v", err)
	}
	_ = resp.Body.Close()

	evExited := waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventExited }, "EventExited on status 0")
	if evExited.Err == nil {
		t.Fatal("expected non-nil EventExited.Err for unexpected status 0 exit")
	}
	waitEvent(t, events, func(ev Event) bool { return ev.Kind == EventBackoff }, "EventBackoff after status 0")

	if st := sup.Status(); st.LastError == "" {
		t.Fatal("expected non-empty Status.LastError after unexpected status 0 exit")
	}

	if err := sup.Stop(t.Context()); err != nil {
		t.Fatalf("Stop: %v", err)
	}

	logged := logBuf.String()
	if !strings.Contains(logged, "fatal model load error") {
		t.Errorf("expected sanitized stderr tail in warning logs, got: %s", logged)
	}
	if strings.Contains(logged, ep.APIKey) {
		t.Errorf("API key leaked into warning logs: %s", logged)
	}
}

func TestEffectiveThreads(t *testing.T) {
	t.Parallel()

	cases := []struct {
		configured int
		numCPU     int
		want       int
	}{
		{configured: 0, numCPU: 8, want: 4},
		{configured: -2, numCPU: 8, want: 4},
		{configured: 0, numCPU: 1, want: 1},
		{configured: 0, numCPU: 0, want: 1},
		{configured: 1, numCPU: 8, want: 1},
		{configured: 3, numCPU: 8, want: 3},
		{configured: 8, numCPU: 8, want: 8},
		{configured: 16, numCPU: 8, want: 8},
		{configured: 64, numCPU: 2, want: 2},
		{configured: 4, numCPU: 0, want: 1},
	}

	for _, tc := range cases {
		if got := EffectiveThreads(tc.configured, tc.numCPU); got != tc.want {
			t.Errorf("EffectiveThreads(%d, %d) = %d, want %d", tc.configured, tc.numCPU, got, tc.want)
		}
	}
}

func TestCheckAvailability(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	binFile := filepath.Join(tmpDir, "llama-server")
	if err := os.WriteFile(binFile, []byte("bin"), 0o700); err != nil {
		t.Fatal(err)
	}

	linuxBoth := CheckAvailability(ProbeOptions{
		GOOS: "linux",
		LookPath: func(name string) (string, error) {
			switch name {
			case DefaultBinaryName:
				return "/usr/local/bin/llama-server", nil
			case "prlimit":
				return "/usr/bin/prlimit", nil
			default:
				return "", exec.ErrNotFound
			}
		},
	})
	if !linuxBoth.LlamaServerFound || !linuxBoth.PrlimitRequired || !linuxBoth.PrlimitFound || !linuxBoth.Ready() {
		t.Fatalf("linuxBoth = %+v, want all found and Ready", linuxBoth)
	}

	linuxMissingPrlimit := CheckAvailability(ProbeOptions{
		GOOS: "linux",
		LookPath: func(name string) (string, error) {
			if name == DefaultBinaryName {
				return "/usr/local/bin/llama-server", nil
			}
			return "", exec.ErrNotFound
		},
	})
	if !linuxMissingPrlimit.LlamaServerFound || !linuxMissingPrlimit.PrlimitRequired || linuxMissingPrlimit.PrlimitFound || linuxMissingPrlimit.Ready() {
		t.Fatalf("linuxMissingPrlimit = %+v, want LlamaServerFound=true PrlimitFound=false Ready=false", linuxMissingPrlimit)
	}

	darwinNoPrlimit := CheckAvailability(ProbeOptions{
		GOOS: "darwin",
		LookPath: func(name string) (string, error) {
			if name == DefaultBinaryName {
				return "/opt/homebrew/bin/llama-server", nil
			}
			return "", exec.ErrNotFound
		},
	})
	if !darwinNoPrlimit.LlamaServerFound || darwinNoPrlimit.PrlimitRequired || darwinNoPrlimit.PrlimitFound || !darwinNoPrlimit.Ready() {
		t.Fatalf("darwinNoPrlimit = %+v, want Ready=true without prlimit on darwin", darwinNoPrlimit)
	}

	explicitFile := CheckAvailability(ProbeOptions{
		GOOS:       "darwin",
		BinaryPath: binFile,
		LookPath:   func(string) (string, error) { return "", exec.ErrNotFound },
	})
	if !explicitFile.LlamaServerFound || explicitFile.LlamaServerPath != binFile || !explicitFile.Ready() {
		t.Fatalf("explicitFile = %+v, want found at %q", explicitFile, binFile)
	}

	explicitDir := CheckAvailability(ProbeOptions{
		GOOS:       "darwin",
		BinaryPath: tmpDir,
		LookPath:   func(string) (string, error) { return "", exec.ErrNotFound },
	})
	if explicitDir.LlamaServerFound || explicitDir.Ready() {
		t.Fatalf("explicitDir = %+v, want LlamaServerFound=false for directory", explicitDir)
	}
}

func TestBuildCommandSpecContextNormalization(t *testing.T) {
	t.Parallel()

	// Providing only CtxSize=512 must align BatchSize and UBatchSize to 512.
	spec512, err := BuildCommandSpec(CommandParams{
		GOOS:       "darwin",
		BinaryPath: "/usr/local/bin/llama-server",
		ModelFile:  "/var/lib/outpost/models/bge-small-en-v1.5-q8_0.gguf",
		Port:       41236,
		Threads:    2,
		CtxSize:    512,
		APIKeyFile: "/tmp/key",
	})
	if err != nil {
		t.Fatalf("BuildCommandSpec(512): %v", err)
	}
	flags512 := parseFakeFlags(spec512.Args)
	if flags512["--ctx-size"] != "512" || flags512["--batch-size"] != "512" || flags512["--ubatch-size"] != "512" {
		t.Fatalf("512 flags = %v, want ctx/batch/ubatch=512", flags512)
	}

	// Oversized BatchSize/UBatchSize are clamped to CtxSize/BatchSize.
	specClamped, err := BuildCommandSpec(CommandParams{
		GOOS:       "darwin",
		BinaryPath: "/usr/local/bin/llama-server",
		ModelFile:  "/var/lib/outpost/models/all-MiniLM-L6-v2-Q8_0.gguf",
		Port:       41237,
		Threads:    2,
		CtxSize:    512,
		BatchSize:  2048,
		UBatchSize: 2048,
		APIKeyFile: "/tmp/key",
	})
	if err != nil {
		t.Fatalf("BuildCommandSpec(clamped): %v", err)
	}
	flagsClamped := parseFakeFlags(specClamped.Args)
	if flagsClamped["--ctx-size"] != "512" || flagsClamped["--batch-size"] != "512" || flagsClamped["--ubatch-size"] != "512" {
		t.Fatalf("clamped flags = %v, want ctx/batch/ubatch=512", flagsClamped)
	}
}

func TestSupervisorStartupWith512And2048ContextModelsAndThreadClamping(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name           string
		numCPU         int
		configThreads  int
		wantThreads    int
		ctxSize        int
		batchSize      int
		ubatchSize     int
		maxCtxSize     int
		wantCtxSize    string
		wantBatchSize  string
		wantUBatchSize string
	}{
		{
			name:           "512-context model with clamped threads",
			numCPU:         4,
			configThreads:  32,
			wantThreads:    4,
			ctxSize:        512,
			batchSize:      0, // auto-matches CtxSize
			ubatchSize:     0, // auto-matches BatchSize
			maxCtxSize:     512,
			wantCtxSize:    "512",
			wantBatchSize:  "512",
			wantUBatchSize: "512",
		},
		{
			name:           "2048-context model with auto threads",
			numCPU:         6,
			configThreads:  0,
			wantThreads:    3,
			ctxSize:        2048,
			batchSize:      2048,
			ubatchSize:     2048,
			maxCtxSize:     2048,
			wantCtxSize:    "2048",
			wantBatchSize:  "2048",
			wantUBatchSize: "2048",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			controlDir := filepath.Join(t.TempDir(), "control")
			_, modelPath, lookPath := setupFakeHelperEnv(t, fakeHelperSpec{
				Mode:       "healthy",
				ControlDir: controlDir,
				MaxCtxSize: tc.maxCtxSize,
			})

			sup, err := New(Config{
				Enabled:             true,
				ModelFile:           modelPath,
				TempDir:             t.TempDir(),
				GOOS:                "darwin",
				DisableNice:         true,
				NumCPU:              func() int { return tc.numCPU },
				Threads:             tc.configThreads,
				CtxSize:             tc.ctxSize,
				BatchSize:           tc.batchSize,
				UBatchSize:          tc.ubatchSize,
				LookPath:            lookPath,
				StartupPollInterval: 10 * time.Millisecond,
			})
			if err != nil {
				t.Fatalf("New: %v", err)
			}
			t.Cleanup(func() { _ = sup.Stop(context.Background()) })

			if sup.Threads() != tc.wantThreads {
				t.Fatalf("sup.Threads() = %d, want %d", sup.Threads(), tc.wantThreads)
			}

			if err := sup.Start(t.Context()); err != nil {
				t.Fatalf("Start: %v", err)
			}
			ep, err := sup.WaitReady(t.Context())
			if err != nil {
				t.Fatalf("WaitReady: %v", err)
			}

			report := readHelperReport(t, controlDir, 1)
			flags := parseFakeFlags(report.Args[1:])
			if flags["--threads"] != strconv.Itoa(tc.wantThreads) {
				t.Errorf("--threads = %q, want %d", flags["--threads"], tc.wantThreads)
			}
			if flags["--ctx-size"] != tc.wantCtxSize || flags["--batch-size"] != tc.wantBatchSize || flags["--ubatch-size"] != tc.wantUBatchSize {
				t.Errorf("ctx/batch/ubatch = (%q, %q, %q), want (%q, %q, %q)",
					flags["--ctx-size"], flags["--batch-size"], flags["--ubatch-size"],
					tc.wantCtxSize, tc.wantBatchSize, tc.wantUBatchSize)
			}

			// Verify /v1/embeddings responds cleanly with auth.
			client := &http.Client{Transport: &http.Transport{Proxy: nil}}
			defer client.CloseIdleConnections()
			req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, ep.BaseURL+"/v1/embeddings", strings.NewReader(`{"input":["hello"]}`))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Authorization", "Bearer "+ep.APIKey)
			req.Header.Set("Content-Type", "application/json")
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("POST /v1/embeddings: %v", err)
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("POST /v1/embeddings status = %d, want 200", resp.StatusCode)
			}

			if err := sup.Stop(t.Context()); err != nil {
				t.Fatalf("Stop: %v", err)
			}
		})
	}
}

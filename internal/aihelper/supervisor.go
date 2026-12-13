package aihelper

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

// Settled Stage 1 (#806) defaults for supervising local llama-server.
const (
	DefaultBinaryName             = "llama-server"
	DefaultNice                   = 10
	DefaultThreadsHTTP            = 4
	DefaultCtxSize                = 2048
	DefaultBatchSize              = 2048
	DefaultUBatchSize             = 2048
	DefaultMemoryLimitBytes       = uint64(4) << 30 // 4 GiB virtual address space (prlimit --as)
	DefaultStartupTimeout         = 60 * time.Second
	DefaultStartupPollInterval    = 100 * time.Millisecond
	DefaultHealthInterval         = 15 * time.Second
	DefaultHealthTimeout          = 3 * time.Second
	DefaultHealthFailureThreshold = 3
	DefaultShutdownTimeout        = 5 * time.Second
	DefaultBackoffInitial         = 1 * time.Second
	DefaultBackoffMax             = 60 * time.Second
	DefaultStableResetDuration    = 60 * time.Second

	apiKeyBytes         = 32
	maxCapturedLogBytes = 4096
	maxLoggedTailRunes  = 512
)

var (
	ErrDisabled        = errors.New("ai helper is disabled")
	ErrAlreadyStarted  = errors.New("ai helper supervisor already started")
	ErrStopped         = errors.New("ai helper supervisor stopped")
	ErrBinaryNotFound  = errors.New("llama-server binary not found on PATH")
	ErrPrlimitNotFound = errors.New("prlimit not found on PATH")
	ErrModelNotFound   = errors.New("embedding model file not found")
	ErrStartupTimeout  = errors.New("ai helper did not become ready before startup timeout")
	ErrEndpointAuth    = errors.New("ai helper endpoint failed API key verification")
)

// State describes the lifecycle state of the supervised llama-server process.
type State string

const (
	StateDisabled  State = "disabled"
	StateStopped   State = "stopped"
	StateStarting  State = "starting"
	StateReady     State = "ready"
	StateUnhealthy State = "unhealthy"
	StateBackoff   State = "backoff"
)

func (s State) String() string { return string(s) }

// EventKind identifies an observable lifecycle or health transition emitted by
// the supervisor.
type EventKind string

const (
	EventStarted      EventKind = "started"
	EventReady        EventKind = "ready"
	EventHealthOK     EventKind = "health_ok"
	EventHealthFailed EventKind = "health_failed"
	EventExited       EventKind = "exited"
	EventBackoff      EventKind = "backoff"
	EventStopped      EventKind = "stopped"
)

func (k EventKind) String() string { return string(k) }

// Event captures a single supervisor lifecycle or health transition.
type Event struct {
	Kind    EventKind
	State   State
	Attempt int
	PID     int
	Port    int
	Backoff time.Duration
	Err     error
}

// Endpoint describes the active loopback endpoint and per-start API key of a
// ready llama-server instance.
type Endpoint struct {
	BaseURL string
	APIKey  string
	Port    int
}

// Status is a thread-safe snapshot of the supervisor's current state.
type Status struct {
	State     State
	PID       int
	Port      int
	Restarts  int
	Backoff   time.Duration
	LastError string
}

// CommandSpec is the fully resolved command and sanitized environment used to
// launch llama-server.
type CommandSpec struct {
	Path string
	Args []string
	Env  []string
}

// CommandParams configures BuildCommandSpec.
type CommandParams struct {
	GOOS             string
	BinaryPath       string
	PrlimitPath      string
	NicePath         string
	ModelFile        string
	Port             int
	Threads          int
	ThreadsHTTP      int
	CtxSize          int
	BatchSize        int
	UBatchSize       int
	APIKeyFile       string
	Nice             int
	MemoryLimitBytes uint64
	RunDir           string
	Getenv           func(string) string
}

// Config configures a llama-server Supervisor.
type Config struct {
	// Enabled must be true to start llama-server (built-in embeddings mode).
	// When false, Start is a no-op and the supervisor stays in StateDisabled.
	Enabled bool

	// ModelFile is the path to the GGUF model file passed via -m. Required when
	// Enabled is true.
	ModelFile string

	// BinaryPath optionally overrides PATH lookup for llama-server.
	BinaryPath string

	// TempDir is the parent directory for per-start private runtime directories
	// holding the 0600 API key file and helper HOME/TMPDIR. Defaults to
	// os.TempDir().
	TempDir string

	// Threads caps llama-server CPU threads (--threads). Defaults to
	// DefaultThreads(NumCPU()).
	Threads int

	// ThreadsHTTP caps llama-server HTTP worker threads (--threads-http,
	// default 4) so many-core Linux hosts do not reserve excessive thread
	// stack address space under prlimit --as.
	ThreadsHTTP int

	// Nice sets the priority increment passed to nice -n (default 10).
	// Set DisableNice to true to omit nice wrapping.
	Nice        int
	DisableNice bool

	// Context and batch sizes passed to llama-server. All default to 2048 so
	// chunks larger than 512 tokens never trigger llama-server's default ubatch
	// HTTP 500 failure.
	CtxSize    int
	BatchSize  int
	UBatchSize int

	// MemoryLimitBytes sets Linux prlimit --as=<bytes> (default 4 GiB).
	MemoryLimitBytes uint64

	StartupTimeout         time.Duration
	StartupPollInterval    time.Duration
	HealthInterval         time.Duration
	HealthTimeout          time.Duration
	HealthFailureThreshold int
	ShutdownTimeout        time.Duration
	BackoffInitial         time.Duration
	BackoffMax             time.Duration
	StableResetDuration    time.Duration

	Logger   *slog.Logger
	Clock    clock.Clock
	GOOS     string
	NumCPU   func() int
	LookPath func(string) (string, error)
	Getenv   func(string) string

	// OnEvent is invoked synchronously (without holding internal locks) on
	// every lifecycle and health transition.
	OnEvent func(Event)
}

// DefaultThreads returns roughly half of available CPU cores, with a minimum
// of 1, so background embedding never starves interactive requests or sync.
func DefaultThreads(numCPU int) int {
	if numCPU < 2 {
		return 1
	}
	return numCPU / 2
}

// EffectiveThreads resolves a configured CPU thread cap against numCPU:
// values <= 0 select DefaultThreads(numCPU) (max(1, numCPU/2)), and positive
// values are clamped to [1, max(1, numCPU)].
func EffectiveThreads(configured, numCPU int) int {
	if numCPU < 1 {
		numCPU = 1
	}
	if configured <= 0 {
		return DefaultThreads(numCPU)
	}
	if configured > numCPU {
		return numCPU
	}
	return configured
}

// normalizeContextSizes ensures CtxSize, BatchSize, and UBatchSize are positive
// and consistent (BatchSize <= CtxSize, UBatchSize <= BatchSize) so both
// 512-token and 2048-token models start cleanly without ubatch mismatch errors.
func normalizeContextSizes(ctxSize, batchSize, ubatchSize int) (int, int, int) {
	if ctxSize <= 0 {
		ctxSize = DefaultCtxSize
	}
	if batchSize <= 0 {
		batchSize = ctxSize
	}
	if batchSize > ctxSize {
		batchSize = ctxSize
	}
	if ubatchSize <= 0 {
		ubatchSize = batchSize
	}
	if ubatchSize > batchSize {
		ubatchSize = batchSize
	}
	return ctxSize, batchSize, ubatchSize
}

// BuildCommandSpec constructs the wrapped command line and sanitized minimal
// environment for launching llama-server.
func BuildCommandSpec(p CommandParams) (CommandSpec, error) {
	if strings.TrimSpace(p.BinaryPath) == "" {
		return CommandSpec{}, ErrBinaryNotFound
	}
	if strings.TrimSpace(p.ModelFile) == "" {
		return CommandSpec{}, fmt.Errorf("aihelper: model file is required")
	}
	if p.Port <= 0 || p.Port > 65535 {
		return CommandSpec{}, fmt.Errorf("aihelper: invalid port %d", p.Port)
	}
	if strings.TrimSpace(p.APIKeyFile) == "" {
		return CommandSpec{}, fmt.Errorf("aihelper: api key file is required")
	}
	if p.Threads <= 0 {
		p.Threads = 1
	}
	if p.ThreadsHTTP <= 0 {
		p.ThreadsHTTP = DefaultThreadsHTTP
	}
	p.CtxSize, p.BatchSize, p.UBatchSize = normalizeContextSizes(p.CtxSize, p.BatchSize, p.UBatchSize)
	if p.MemoryLimitBytes == 0 {
		p.MemoryLimitBytes = DefaultMemoryLimitBytes
	}
	if p.GOOS == "" {
		p.GOOS = runtime.GOOS
	}
	if p.Getenv == nil {
		p.Getenv = os.Getenv
	}

	// Mandatory llama-server flags settled in Stage 1 (#806):
	// --ubatch-size 2048 prevents HTTP 500 on chunks exceeding llama-server's
	// 512-token default; --api-key-file keeps the secret out of /proc/cmdline;
	// --threads-http caps HTTP worker stacks under prlimit --as on many-core hosts.
	llamaArgs := []string{
		"-m", p.ModelFile,
		"--embeddings",
		"--host", "127.0.0.1",
		"--port", strconv.Itoa(p.Port),
		"--threads", strconv.Itoa(p.Threads),
		"--threads-http", strconv.Itoa(p.ThreadsHTTP),
		"--ctx-size", strconv.Itoa(p.CtxSize),
		"--batch-size", strconv.Itoa(p.BatchSize),
		"--ubatch-size", strconv.Itoa(p.UBatchSize),
		"--api-key-file", p.APIKeyFile,
	}

	execPath := p.BinaryPath
	execArgs := llamaArgs

	// On Linux, enforce memory ceiling and disable core dumps via prlimit.
	// On macOS local development, run unwrapped (no prlimit).
	if p.GOOS == "linux" {
		if strings.TrimSpace(p.PrlimitPath) == "" {
			return CommandSpec{}, ErrPrlimitNotFound
		}
		wrapped := make([]string, 0, 4+len(execArgs))
		wrapped = append(wrapped,
			fmt.Sprintf("--as=%d", p.MemoryLimitBytes),
			"--core=0",
			"--",
			execPath,
		)
		wrapped = append(wrapped, execArgs...)
		execPath = p.PrlimitPath
		execArgs = wrapped
	}

	// Lower CPU scheduling priority via nice when available.
	if p.Nice > 0 && strings.TrimSpace(p.NicePath) != "" {
		wrapped := make([]string, 0, 3+len(execArgs))
		wrapped = append(wrapped, "-n", strconv.Itoa(p.Nice), execPath)
		wrapped = append(wrapped, execArgs...)
		execPath = p.NicePath
		execArgs = wrapped
	}

	return CommandSpec{
		Path: execPath,
		Args: execArgs,
		Env:  buildSanitizedEnv(p.GOOS, p.RunDir, p.Getenv),
	}, nil
}

// buildSanitizedEnv constructs a minimal environment containing no Instance
// secrets or proxy variables, preserving only PATH, locale, private HOME/TMPDIR,
// and dynamic library search paths if explicitly set in the host environment.
func buildSanitizedEnv(goos, runDir string, getenv func(string) string) []string {
	env := []string{
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"LANG=C",
		"LC_ALL=C",
	}
	if runDir != "" {
		env = append(env, "HOME="+runDir, "TMPDIR="+runDir)
	}
	// Limit glibc per-thread malloc arenas on Linux so many-core hosts do not
	// exhaust prlimit --as virtual address space with idle arenas.
	if goos == "linux" {
		env = append(env, "MALLOC_ARENA_MAX=2")
	}
	if getenv != nil {
		switch goos {
		case "linux":
			if v := getenv("LD_LIBRARY_PATH"); v != "" {
				env = append(env, "LD_LIBRARY_PATH="+v)
			}
		case "darwin":
			if v := getenv("DYLD_LIBRARY_PATH"); v != "" {
				env = append(env, "DYLD_LIBRARY_PATH="+v)
			}
			if v := getenv("DYLD_FALLBACK_LIBRARY_PATH"); v != "" {
				env = append(env, "DYLD_FALLBACK_LIBRARY_PATH="+v)
			}
		}
	}
	return env
}

// Supervisor manages the lifecycle of a local llama-server helper process.
type Supervisor struct {
	cfg        Config
	logger     *slog.Logger
	clock      clock.Clock
	httpClient *http.Client

	mu        sync.Mutex
	started   bool
	stopped   bool
	state     State
	endpoint  Endpoint
	pid       int
	restarts  int
	backoff   time.Duration
	lastError string
	changed   chan struct{}
	cancel    context.CancelFunc
	done      chan struct{}
}

// New creates a new Supervisor with defaults applied. It does not start any
// subprocess until Start is called.
func New(cfg Config) (*Supervisor, error) {
	if cfg.Enabled && strings.TrimSpace(cfg.ModelFile) == "" {
		return nil, fmt.Errorf("aihelper: model file is required when built-in mode is enabled")
	}
	if cfg.Nice < 0 {
		return nil, fmt.Errorf("aihelper: nice increment must be non-negative (got %d)", cfg.Nice)
	}
	if cfg.Clock == nil {
		cfg.Clock = clock.RealClock{}
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.GOOS == "" {
		cfg.GOOS = runtime.GOOS
	}
	if cfg.NumCPU == nil {
		cfg.NumCPU = runtime.NumCPU
	}
	if cfg.LookPath == nil {
		cfg.LookPath = exec.LookPath
	}
	if cfg.Getenv == nil {
		cfg.Getenv = os.Getenv
	}
	cfg.Threads = EffectiveThreads(cfg.Threads, cfg.NumCPU())
	if cfg.ThreadsHTTP <= 0 {
		cfg.ThreadsHTTP = DefaultThreadsHTTP
	}
	if !cfg.DisableNice && cfg.Nice == 0 {
		cfg.Nice = DefaultNice
	}
	cfg.CtxSize, cfg.BatchSize, cfg.UBatchSize = normalizeContextSizes(cfg.CtxSize, cfg.BatchSize, cfg.UBatchSize)
	if cfg.MemoryLimitBytes == 0 {
		cfg.MemoryLimitBytes = DefaultMemoryLimitBytes
	}
	if cfg.StartupTimeout <= 0 {
		cfg.StartupTimeout = DefaultStartupTimeout
	}
	if cfg.StartupPollInterval <= 0 {
		cfg.StartupPollInterval = DefaultStartupPollInterval
	}
	if cfg.HealthInterval <= 0 {
		cfg.HealthInterval = DefaultHealthInterval
	}
	if cfg.HealthTimeout <= 0 {
		cfg.HealthTimeout = DefaultHealthTimeout
	}
	if cfg.HealthFailureThreshold <= 0 {
		cfg.HealthFailureThreshold = DefaultHealthFailureThreshold
	}
	if cfg.ShutdownTimeout <= 0 {
		cfg.ShutdownTimeout = DefaultShutdownTimeout
	}
	if cfg.BackoffInitial <= 0 {
		cfg.BackoffInitial = DefaultBackoffInitial
	}
	if cfg.BackoffMax <= 0 {
		cfg.BackoffMax = DefaultBackoffMax
	}
	if cfg.BackoffMax < cfg.BackoffInitial {
		cfg.BackoffMax = cfg.BackoffInitial
	}
	if cfg.StableResetDuration <= 0 {
		cfg.StableResetDuration = DefaultStableResetDuration
	}

	initialState := StateStopped
	if !cfg.Enabled {
		initialState = StateDisabled
	}

	// Dedicated loopback transport: Proxy is explicitly nil so proxy env vars
	// can never intercept health probes to 127.0.0.1.
	transport := &http.Transport{
		Proxy: nil,
		DialContext: (&net.Dialer{
			Timeout:   2 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		DisableCompression:  true,
		MaxIdleConns:        2,
		MaxIdleConnsPerHost: 2,
		IdleConnTimeout:     30 * time.Second,
	}

	return &Supervisor{
		cfg:    cfg,
		logger: cfg.Logger,
		clock:  cfg.Clock,
		httpClient: &http.Client{
			Transport: transport,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		state:   initialState,
		changed: make(chan struct{}),
	}, nil
}

// Start discovers required binaries, validates the model file, and launches the
// background supervision loop. The provided ctx governs the lifetime of the
// supervised helper: canceling ctx triggers graceful shutdown of the helper
// process group, so callers must pass a long-lived service context rather than
// a short startup-timeout context. When built-in mode is disabled, Start is a
// no-op and returns nil without touching PATH or spawning any process.
func (s *Supervisor) Start(ctx context.Context) error {
	if !s.cfg.Enabled {
		s.mu.Lock()
		s.state = StateDisabled
		s.broadcastLocked()
		s.mu.Unlock()
		return nil
	}

	binaryPath, prlimitPath, nicePath, err := s.resolvePrerequisites()
	if err != nil {
		return err
	}

	s.mu.Lock()
	if s.started {
		s.mu.Unlock()
		return ErrAlreadyStarted
	}
	if s.stopped {
		s.mu.Unlock()
		return ErrStopped
	}
	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	s.started = true
	s.cancel = cancel
	s.done = done
	s.state = StateStarting
	s.broadcastLocked()
	s.mu.Unlock()

	go s.run(runCtx, binaryPath, prlimitPath, nicePath, done)
	return nil
}

// Stop requests graceful shutdown of the supervised llama-server process group
// and waits until the supervisor loop and child process have exited or ctx
// expires. Stop is safe to call multiple times or on a disabled/unstarted
// supervisor.
func (s *Supervisor) Stop(ctx context.Context) error {
	s.mu.Lock()
	if !s.cfg.Enabled {
		s.stopped = true
		s.broadcastLocked()
		s.mu.Unlock()
		return nil
	}
	if !s.started {
		s.stopped = true
		s.state = StateStopped
		s.broadcastLocked()
		s.mu.Unlock()
		return nil
	}
	cancel := s.cancel
	done := s.done
	s.mu.Unlock()

	cancel()

	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Endpoint returns the current loopback endpoint and per-start API key when
// llama-server is ready, or (Endpoint{}, false) otherwise.
func (s *Supervisor) Endpoint() (Endpoint, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state != StateReady {
		return Endpoint{}, false
	}
	return s.endpoint, true
}

// Threads returns the resolved, clamped CPU thread count configured for
// llama-server (--threads).
func (s *Supervisor) Threads() int {
	return s.cfg.Threads
}

// Status returns a snapshot of the supervisor's current state.
func (s *Supervisor) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Status{
		State:     s.state,
		PID:       s.pid,
		Port:      s.endpoint.Port,
		Restarts:  s.restarts,
		Backoff:   s.backoff,
		LastError: s.lastError,
	}
}

// WaitReady blocks until the supervised llama-server reaches StateReady and
// returns its active Endpoint, or until the supervisor is disabled/stopped or
// ctx is canceled.
func (s *Supervisor) WaitReady(ctx context.Context) (Endpoint, error) {
	for {
		s.mu.Lock()
		if !s.cfg.Enabled || s.state == StateDisabled {
			s.mu.Unlock()
			return Endpoint{}, ErrDisabled
		}
		if s.state == StateReady {
			ep := s.endpoint
			s.mu.Unlock()
			return ep, nil
		}
		if s.stopped {
			s.mu.Unlock()
			return Endpoint{}, ErrStopped
		}
		ch := s.changed
		s.mu.Unlock()

		select {
		case <-ch:
		case <-ctx.Done():
			return Endpoint{}, ctx.Err()
		}
	}
}

func (s *Supervisor) resolvePrerequisites() (binaryPath, prlimitPath, nicePath string, err error) {
	if err := validateModelFile(s.cfg.ModelFile); err != nil {
		return "", "", "", err
	}

	binaryPath, err = resolveBinaryPath(s.cfg.BinaryPath, s.cfg.LookPath)
	if err != nil {
		return "", "", "", err
	}

	if s.cfg.GOOS == "linux" {
		p, lookErr := s.cfg.LookPath("prlimit")
		if lookErr != nil {
			return "", "", "", fmt.Errorf("%w: %w", ErrPrlimitNotFound, lookErr)
		}
		prlimitPath = p
	}

	if !s.cfg.DisableNice && s.cfg.Nice > 0 {
		if p, lookErr := s.cfg.LookPath("nice"); lookErr == nil {
			nicePath = p
		}
	}

	return binaryPath, prlimitPath, nicePath, nil
}

func validateModelFile(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrModelNotFound, err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return fmt.Errorf("%w: %w", ErrModelNotFound, err)
	}
	if info.IsDir() {
		return fmt.Errorf("%w: path is a directory", ErrModelNotFound)
	}
	return nil
}

func (s *Supervisor) run(ctx context.Context, binaryPath, prlimitPath, nicePath string, done chan struct{}) {
	defer func() {
		s.httpClient.CloseIdleConnections()
		s.mu.Lock()
		s.state = StateStopped
		s.endpoint = Endpoint{}
		s.pid = 0
		s.backoff = 0
		s.stopped = true
		s.broadcastLocked()
		s.mu.Unlock()
		s.emit(Event{Kind: EventStopped, State: StateStopped})
		close(done)
	}()

	backoff := s.cfg.BackoffInitial
	attempt := 0

	for {
		if ctx.Err() != nil {
			return
		}
		attempt++
		wasStable, runErr := s.runAttempt(ctx, attempt, binaryPath, prlimitPath, nicePath)
		if ctx.Err() != nil {
			return
		}

		if wasStable {
			backoff = s.cfg.BackoffInitial
		}

		waitDur := backoff
		s.mu.Lock()
		s.restarts++
		s.state = StateBackoff
		s.endpoint = Endpoint{}
		s.pid = 0
		s.backoff = waitDur
		if runErr != nil {
			s.lastError = logging.SummarizeError(runErr.Error(), "ai helper exited unexpectedly")
		}
		restarts := s.restarts
		s.broadcastLocked()
		s.mu.Unlock()

		s.logger.Warn("ai helper exited; scheduling restart",
			"attempt", attempt,
			"restarts", restarts,
			"backoff_ms", waitDur.Milliseconds(),
		)

		// Register the backoff timer before emitting EventBackoff so tests
		// advancing a FakeClock on receipt of EventBackoff never race.
		timer := s.clock.NewTimer(waitDur)
		s.emit(Event{
			Kind:    EventBackoff,
			State:   StateBackoff,
			Attempt: attempt,
			Backoff: waitDur,
			Err:     runErr,
		})

		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C():
			timer.Stop()
		}

		if backoff >= s.cfg.BackoffMax/2 {
			backoff = s.cfg.BackoffMax
		} else {
			backoff *= 2
		}
	}
}

func (s *Supervisor) runAttempt(ctx context.Context, attempt int, binaryPath, prlimitPath, nicePath string) (wasStable bool, retErr error) {
	port, err := allocateLoopbackPort()
	if err != nil {
		return false, fmt.Errorf("allocate loopback port: %w", err)
	}

	runDir, apiKeyPath, apiKey, err := createRuntimeDirAndKey(s.cfg.TempDir)
	if err != nil {
		return false, fmt.Errorf("prepare helper runtime dir: %w", err)
	}
	defer func() {
		_ = os.RemoveAll(runDir)
	}()

	niceLevel := s.cfg.Nice
	if s.cfg.DisableNice {
		niceLevel = 0
	}

	spec, err := BuildCommandSpec(CommandParams{
		GOOS:             s.cfg.GOOS,
		BinaryPath:       binaryPath,
		PrlimitPath:      prlimitPath,
		NicePath:         nicePath,
		ModelFile:        s.cfg.ModelFile,
		Port:             port,
		Threads:          s.cfg.Threads,
		ThreadsHTTP:      s.cfg.ThreadsHTTP,
		CtxSize:          s.cfg.CtxSize,
		BatchSize:        s.cfg.BatchSize,
		UBatchSize:       s.cfg.UBatchSize,
		APIKeyFile:       apiKeyPath,
		Nice:             niceLevel,
		MemoryLimitBytes: s.cfg.MemoryLimitBytes,
		RunDir:           runDir,
		Getenv:           s.cfg.Getenv,
	})
	if err != nil {
		return false, err
	}

	cmd := exec.Command(spec.Path, spec.Args...)
	cmd.Env = spec.Env
	cmd.Dir = runDir
	setProcessGroup(cmd)
	var logBuf boundedTailBuffer
	cmd.Stdout = &logBuf
	cmd.Stderr = &logBuf

	// Start and Wait on a single OS-thread-locked goroutine so Linux
	// Pdeathsig (which tracks the parent OS thread, not process) never
	// triggers spuriously when Go parks or retires an unrelated thread.
	startCh := make(chan error, 1)
	exitCh := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		if err := cmd.Start(); err != nil {
			startCh <- err
			return
		}
		startCh <- nil
		exitCh <- cmd.Wait()
	}()
	if err := <-startCh; err != nil {
		return false, fmt.Errorf("start llama-server: %w", err)
	}

	pid := cmd.Process.Pid
	exited := false
	var exitErr error

	logFailureOutput := func(reason string, err error) {
		attrs := []any{
			"attempt", attempt,
			"pid", pid,
			"port", port,
			"reason", reason,
		}
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			attrs = append(attrs, "exit_code", ee.ExitCode())
		}
		if tail := sanitizeCapturedOutput(logBuf.String(), apiKey); tail != "" {
			attrs = append(attrs, "stderr_tail", tail)
		}
		s.logger.Warn("ai helper failure details", attrs...)
	}

	normalizeUnexpectedExit := func(err error) error {
		if err != nil {
			return err
		}
		return errors.New("ai helper exited unexpectedly with status 0")
	}

	terminate := func() {
		if exited {
			return
		}
		// Check whether the process already exited before signaling.
		select {
		case exitErr = <-exitCh:
			exited = true
			return
		default:
		}

		// Register the shutdown grace timer before sending SIGTERM so tests
		// advancing a FakeClock once the child observes SIGTERM never race.
		graceTimer := s.clock.NewTimer(s.cfg.ShutdownTimeout)
		defer graceTimer.Stop()

		s.httpClient.CloseIdleConnections()
		_ = terminateProcessGroup(pid)

		select {
		case exitErr = <-exitCh:
			exited = true
			return
		case <-graceTimer.C():
			s.logger.Warn("ai helper did not exit after SIGTERM; sending SIGKILL", "pid", pid)
			_ = killProcessGroup(pid)
			exitErr = <-exitCh
			exited = true
		}
	}

	s.mu.Lock()
	s.state = StateStarting
	s.pid = pid
	s.endpoint = Endpoint{}
	s.backoff = 0
	s.broadcastLocked()
	s.mu.Unlock()

	s.logger.Info("ai helper starting", "attempt", attempt, "pid", pid, "port", port, "threads", s.cfg.Threads)

	// Register startup deadline before emitting EventStarted so tests advancing
	// a FakeClock on receipt of EventStarted never race.
	startupDeadline := s.clock.NewTimer(s.cfg.StartupTimeout)
	defer startupDeadline.Stop()

	s.emit(Event{
		Kind:    EventStarted,
		State:   StateStarting,
		Attempt: attempt,
		PID:     pid,
		Port:    port,
	})

	ready, startErr, procExited := s.waitForStartupReady(ctx, port, apiKey, exitCh, startupDeadline)
	if procExited {
		exited = true
		exitErr = startErr
	}
	if !ready || ctx.Err() != nil {
		terminate()
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
		if startErr == nil {
			startErr = normalizeUnexpectedExit(exitErr)
		}
		logFailureOutput("startup_failed", startErr)
		s.emit(Event{
			Kind:    EventExited,
			State:   StateUnhealthy,
			Attempt: attempt,
			PID:     pid,
			Port:    port,
			Err:     startErr,
		})
		return false, startErr
	}

	readyAt := s.clock.Now()
	ep := Endpoint{
		BaseURL: fmt.Sprintf("http://127.0.0.1:%d", port),
		APIKey:  apiKey,
		Port:    port,
	}

	// Register periodic health ticker before emitting EventReady so tests
	// advancing a FakeClock on receipt of EventReady never race.
	healthTicker := s.clock.NewTicker(s.cfg.HealthInterval)
	defer healthTicker.Stop()

	s.mu.Lock()
	s.state = StateReady
	s.endpoint = ep
	s.lastError = ""
	s.broadcastLocked()
	s.mu.Unlock()

	s.logger.Info("ai helper ready", "attempt", attempt, "pid", pid, "port", port)
	s.emit(Event{
		Kind:    EventReady,
		State:   StateReady,
		Attempt: attempt,
		PID:     pid,
		Port:    port,
	})

	consecutiveFailures := 0
	for {
		select {
		case <-ctx.Done():
			s.clearEndpoint()
			terminate()
			return s.clock.Now().Sub(readyAt) >= s.cfg.StableResetDuration, ctx.Err()

		case err := <-exitCh:
			exited = true
			exitErr = normalizeUnexpectedExit(err)
			s.clearEndpoint()
			logFailureOutput("unexpected_exit", exitErr)
			s.emit(Event{
				Kind:    EventExited,
				State:   StateUnhealthy,
				Attempt: attempt,
				PID:     pid,
				Port:    port,
				Err:     exitErr,
			})
			return s.clock.Now().Sub(readyAt) >= s.cfg.StableResetDuration, exitErr

		case <-healthTicker.C():
			probeErr := s.probeHealth(ctx, port)
			if probeErr == nil {
				consecutiveFailures = 0
				s.emit(Event{
					Kind:    EventHealthOK,
					State:   StateReady,
					Attempt: attempt,
					PID:     pid,
					Port:    port,
				})
				continue
			}

			// If shutdown was triggered or the process exited during the probe,
			// prefer reporting that cleanly over treating it as a hang.
			if ctx.Err() != nil {
				s.clearEndpoint()
				terminate()
				return s.clock.Now().Sub(readyAt) >= s.cfg.StableResetDuration, ctx.Err()
			}
			select {
			case err := <-exitCh:
				exited = true
				exitErr = normalizeUnexpectedExit(err)
				s.clearEndpoint()
				logFailureOutput("unexpected_exit", exitErr)
				s.emit(Event{
					Kind:    EventExited,
					State:   StateUnhealthy,
					Attempt: attempt,
					PID:     pid,
					Port:    port,
					Err:     exitErr,
				})
				return s.clock.Now().Sub(readyAt) >= s.cfg.StableResetDuration, exitErr
			default:
			}

			consecutiveFailures++
			s.emit(Event{
				Kind:    EventHealthFailed,
				State:   StateReady,
				Attempt: attempt,
				PID:     pid,
				Port:    port,
				Err:     probeErr,
			})
			if consecutiveFailures >= s.cfg.HealthFailureThreshold {
				s.logger.Warn("ai helper failed consecutive health checks; restarting",
					"pid", pid,
					"port", port,
					"failures", consecutiveFailures,
				)
				s.clearEndpoint()
				terminate()
				logFailureOutput("health_check_failed", probeErr)
				s.emit(Event{
					Kind:    EventExited,
					State:   StateUnhealthy,
					Attempt: attempt,
					PID:     pid,
					Port:    port,
					Err:     probeErr,
				})
				return s.clock.Now().Sub(readyAt) >= s.cfg.StableResetDuration, probeErr
			}
		}
	}
}

func (s *Supervisor) waitForStartupReady(
	ctx context.Context,
	port int,
	apiKey string,
	exitCh <-chan error,
	deadline clock.Timer,
) (ready bool, err error, procExited bool) {
	var pollTimer *time.Timer
	defer func() {
		if pollTimer != nil {
			pollTimer.Stop()
		}
	}()

	for {
		// Check cancellation / premature process exit before probing.
		select {
		case <-ctx.Done():
			return false, ctx.Err(), false
		case exitErr := <-exitCh:
			if exitErr == nil {
				exitErr = errors.New("ai helper exited during startup")
			}
			return false, exitErr, true
		case <-deadline.C():
			return false, ErrStartupTimeout, false
		default:
		}

		if probeErr := s.probeHealth(ctx, port); probeErr == nil {
			if authErr := s.verifyEndpointAuth(ctx, port, apiKey); authErr != nil {
				if errors.Is(authErr, ErrEndpointAuth) {
					return false, authErr, false
				}
			} else {
				return true, nil, false
			}
		}

		if pollTimer == nil {
			pollTimer = time.NewTimer(s.cfg.StartupPollInterval)
		} else {
			if !pollTimer.Stop() {
				select {
				case <-pollTimer.C:
				default:
				}
			}
			pollTimer.Reset(s.cfg.StartupPollInterval)
		}

		select {
		case <-ctx.Done():
			return false, ctx.Err(), false
		case exitErr := <-exitCh:
			if exitErr == nil {
				exitErr = errors.New("ai helper exited during startup")
			}
			return false, exitErr, true
		case <-deadline.C():
			return false, ErrStartupTimeout, false
		case <-pollTimer.C:
		}
	}
}

// probeHealth checks llama-server's public /health endpoint without attaching
// the API key so an unrelated local listener on a raced port never receives it.
func (s *Supervisor) probeHealth(ctx context.Context, port int) error {
	probeCtx, cancel := context.WithTimeout(ctx, s.cfg.HealthTimeout)
	defer cancel()

	url := fmt.Sprintf("http://127.0.0.1:%d/health", port)
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("health check failed: HTTP %d", resp.StatusCode)
	}
	return nil
}

// verifyEndpointAuth confirms the listener on 127.0.0.1:<port> is our
// auth-gated llama-server before advertising the endpoint. It first sends an
// unauthenticated request to /v1/models and requires HTTP 401 before sending
// the Bearer key, so an imposter listener that accepts unauthenticated
// requests is rejected without ever seeing the API key.
func (s *Supervisor) verifyEndpointAuth(ctx context.Context, port int, apiKey string) error {
	probeCtx, cancel := context.WithTimeout(ctx, s.cfg.HealthTimeout)
	defer cancel()

	url := fmt.Sprintf("http://127.0.0.1:%d/v1/models", port)

	unauthReq, err := http.NewRequestWithContext(probeCtx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	unauthResp, err := s.httpClient.Do(unauthReq)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(unauthResp.Body, 4096))
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		return fmt.Errorf("%w: unauthenticated /v1/models returned HTTP %d (expected 401)", ErrEndpointAuth, unauthResp.StatusCode)
	}

	authReq, err := http.NewRequestWithContext(probeCtx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	authReq.Header.Set("Authorization", "Bearer "+apiKey)
	authResp, err := s.httpClient.Do(authReq)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(authResp.Body, 4096))
	_ = authResp.Body.Close()
	if authResp.StatusCode != http.StatusOK {
		return fmt.Errorf("%w: authenticated /v1/models returned HTTP %d (expected 200)", ErrEndpointAuth, authResp.StatusCode)
	}
	return nil
}

func (s *Supervisor) clearEndpoint() {
	s.mu.Lock()
	s.state = StateUnhealthy
	s.endpoint = Endpoint{}
	s.broadcastLocked()
	s.mu.Unlock()
}

func (s *Supervisor) broadcastLocked() {
	close(s.changed)
	s.changed = make(chan struct{})
}

func (s *Supervisor) emit(ev Event) {
	if s.cfg.OnEvent != nil {
		s.cfg.OnEvent(ev)
	}
}

func allocateLoopbackPort() (int, error) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if err := ln.Close(); err != nil {
		return 0, err
	}
	return port, nil
}

func createRuntimeDirAndKey(tempBase string) (runDir, keyPath, apiKey string, err error) {
	runDir, err = os.MkdirTemp(tempBase, "outpost-aihelper-")
	if err != nil {
		return "", "", "", err
	}
	if err := os.Chmod(runDir, 0o700); err != nil {
		_ = os.RemoveAll(runDir)
		return "", "", "", err
	}

	raw := make([]byte, apiKeyBytes)
	if _, err := rand.Read(raw); err != nil {
		_ = os.RemoveAll(runDir)
		return "", "", "", err
	}
	apiKey = hex.EncodeToString(raw)

	keyPath = filepath.Join(runDir, "api-key")
	f, err := os.OpenFile(keyPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		_ = os.RemoveAll(runDir)
		return "", "", "", err
	}
	if _, err := f.WriteString(apiKey + "\n"); err != nil {
		_ = f.Close()
		_ = os.RemoveAll(runDir)
		return "", "", "", err
	}
	if err := f.Close(); err != nil {
		_ = os.RemoveAll(runDir)
		return "", "", "", err
	}
	return runDir, keyPath, apiKey, nil
}

// boundedTailBuffer retains only the last maxCapturedLogBytes written by the
// child process so verbose helper logs cannot block pipes or grow memory.
type boundedTailBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *boundedTailBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(p) >= maxCapturedLogBytes {
		b.buf.Reset()
		b.buf.Write(p[len(p)-maxCapturedLogBytes:])
		return len(p), nil
	}
	if excess := b.buf.Len() + len(p) - maxCapturedLogBytes; excess > 0 {
		b.buf.Next(excess)
	}
	b.buf.Write(p)
	return len(p), nil
}

func (b *boundedTailBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// sanitizeCapturedOutput redacts the per-start API key if it ever appears,
// collapses control characters/whitespace, and keeps the trailing
// maxLoggedTailRunes so helper crash diagnostics stay readable and bounded.
func sanitizeCapturedOutput(raw, apiKey string) string {
	if apiKey != "" {
		raw = strings.ReplaceAll(raw, apiKey, logging.RedactedValue)
	}
	cleaned := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, strings.ToValidUTF8(raw, ""))
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	runes := []rune(cleaned)
	if len(runes) > maxLoggedTailRunes {
		cleaned = "…" + strings.TrimSpace(string(runes[len(runes)-(maxLoggedTailRunes-1):]))
	}
	return cleaned
}

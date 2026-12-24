package jobs

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// Pool names the isolated concurrency-capped worker pools.
type Pool string

const (
	PoolIO          Pool = "io"
	PoolMaintenance Pool = "maintenance"
)

// Status represents the lifecycle state of a durable job.
type Status string

const (
	StatusQueued    Status = "queued"
	StatusRunning   Status = "running"
	StatusSucceeded Status = "succeeded"
	StatusFailed    Status = "failed"
	StatusCancelled Status = "cancelled"
)

const (
	// TimestampFormat matches db.TimestampFormat (fixed-width UTC RFC 3339
	// microsecond layout) so SQLite lexicographical timestamp comparisons are exact.
	TimestampFormat = db.TimestampFormat

	DefaultIOConcurrency          = 4
	DefaultMaintenanceConcurrency = 2
	DefaultLeaseDuration          = 30 * time.Second
	DefaultBaseBackoff            = 5 * time.Second
	DefaultMaxBackoff             = 1 * time.Hour
	DefaultMaxAttempts            = 5

	// notifyReadTimeout bounds the SQLite read made while holding notifyMu.
	notifyReadTimeout = 5 * time.Second
)

// IsDriveJobKind reports whether kind belongs to the Drive pillar (drive.*).
func IsDriveJobKind(kind string) bool {
	return strings.HasPrefix(kind, "drive.")
}

var (
	// ErrJobNotFound is returned when a job does not exist or is not accessible
	// to the requesting Workspace.
	ErrJobNotFound = errors.New("jobs: not found")
	// ErrInvalidPool is returned when an unknown worker pool is specified.
	ErrInvalidPool = errors.New("jobs: invalid pool")
	// ErrLeaseLost is returned when a worker attempts to update a job whose lease
	// has expired or been reclaimed by another worker.
	ErrLeaseLost = errors.New("jobs: lease lost")
	// ErrLeaseExpired is passed to an OnFailedFunc when a job reaches
	// max_attempts through expired leases rather than a handler error.
	ErrLeaseExpired = errors.New("jobs: lease expired after max attempts")
	// ErrJobNotRetryable is returned when Admin retry is requested for a job
	// that is not currently in StatusFailed.
	ErrJobNotRetryable = errors.New("jobs: only failed jobs can be retried")
	// ErrJobCleared is returned when Admin retry is requested for a failed job
	// that has already been cleared (acknowledged).
	ErrJobCleared = errors.New("jobs: cleared jobs cannot be retried")
	// ErrJobNotClearable is returned when Admin clear is requested for a job
	// that is not an uncleared failed job.
	ErrJobNotClearable = errors.New("jobs: only uncleared failed jobs can be cleared")
	// ErrJobNotCancellable is returned when Admin cancel is requested for a job
	// that is neither queued nor running.
	ErrJobNotCancellable = errors.New("jobs: only queued or running jobs can be cancelled")
	// ErrJobCancelled is returned to a running job at its next cooperative
	// checkpoint after an Admin requests cancellation.
	ErrJobCancelled = errors.New("jobs: cancelled")
)

// Job is the public representation of a row in the durable SQLite jobs table.
type Job struct {
	ID                string          `json:"id"`
	WorkspaceID       string          `json:"-"`
	Pool              Pool            `json:"pool"`
	Kind              string          `json:"kind"`
	DedupeKey         string          `json:"-"`
	Payload           json.RawMessage `json:"-"`
	Status            Status          `json:"status"`
	Attempts          int64           `json:"attempts"`
	MaxAttempts       int64           `json:"max_attempts"`
	RunAt             time.Time       `json:"run_at"`
	LeaseOwner        string          `json:"-"`
	LeaseExpiresAt    *time.Time      `json:"-"`
	Progress          json.RawMessage `json:"progress,omitempty"`
	LastError         *string         `json:"last_error,omitempty"`
	CancelRequestedAt *time.Time      `json:"-"`
	ClearedAt         *time.Time      `json:"-"`
	CreatedAt         time.Time       `json:"created_at"`
	UpdatedAt         time.Time       `json:"updated_at"`
}

// EnqueueInput specifies parameters for creating a durable job.
type EnqueueInput struct {
	WorkspaceID string
	Pool        Pool
	Kind        string
	DedupeKey   string
	Payload     json.RawMessage
	MaxAttempts int
	RunAt       time.Time
}

// RunContext supplies job metadata and progress reporting to a job handler.
type RunContext struct {
	Job            Job
	UpdateProgress func(ctx context.Context, progress json.RawMessage) error
	// UpdateProgressTx checkpoints progress alongside a job mutation in Store.WriteTx.
	UpdateProgressTx func(ctx context.Context, q *sqlcgen.Queries, progress json.RawMessage) error
	// CompleteTx marks the job succeeded and clears its input payload in the
	// same Store.WriteTx that commits the operation. Call it last in that transaction.
	CompleteTx func(ctx context.Context, q *sqlcgen.Queries, progress json.RawMessage) error
	// CancelRequested reports whether an Admin has requested cancellation for
	// this running attempt so cooperative handlers can stop at their next checkpoint.
	CancelRequested func() bool
	// RenewLease extends this running attempt's lease immediately during slow
	// batches, returning ErrJobCancelled if an Admin requested cancellation or
	// ErrLeaseLost if the lease was reclaimed.
	RenewLease func(ctx context.Context) error
}

// Permanent marks a handler error that another automatic attempt cannot fix.
func Permanent(err error) error {
	return permanentError{err}
}

// RetryAfter marks a retryable handler error with a minimum wait duration
// (for example, an upstream HTTP 429 Retry-After header). The manager still
// counts the attempt against MaxAttempts and caps the delay at MaxBackoff.
func RetryAfter(delay time.Duration, err error) error {
	if err == nil || delay <= 0 {
		return err
	}
	return retryAfterError{err: err, delay: delay}
}

// Defer returns a handler result that releases the worker slot and puts the
// job back in StatusQueued for later execution without counting an attempt or
// recording an error. Prior failure attempts and last_error are preserved so
// wait-only defers do not reset retry budgets. If stillWaiting is non-nil and
// returns false after the defer has been committed, the job is moved forward
// to run immediately so a concurrent wake signal cannot be lost.
func Defer(delay time.Duration, stillWaiting func() bool) error {
	if delay <= 0 {
		delay = DefaultBaseBackoff
	}
	return deferError{delay: delay, stillWaiting: stillWaiting}
}

// DeferWithProgress returns a handler result that releases the worker slot and
// puts the job back in StatusQueued after a slice made forward progress,
// resetting attempts to 0 and clearing last_error so subsequent slices get a
// fresh retry budget. If stillWaiting is non-nil and returns false after the
// defer has been committed, the job is moved forward to run immediately so a
// concurrent wake signal cannot be lost.
func DeferWithProgress(delay time.Duration, stillWaiting func() bool) error {
	if delay <= 0 {
		delay = DefaultBaseBackoff
	}
	return deferError{delay: delay, stillWaiting: stillWaiting, resetAttempts: true}
}

// ErrJobBusy indicates a competing active job for an exclusive operation.
var ErrJobBusy = errors.New("jobs: operation is already active")

type permanentError struct{ error }

func (e permanentError) Unwrap() error { return e.error }

type retryAfterError struct {
	err   error
	delay time.Duration
}

func (e retryAfterError) Error() string { return e.err.Error() }
func (e retryAfterError) Unwrap() error { return e.err }

type deferError struct {
	delay         time.Duration
	stillWaiting  func() bool
	resetAttempts bool
}

func (e deferError) Error() string { return "jobs: deferred" }

// HandlerFunc executes a single claimed job attempt.
type HandlerFunc func(ctx context.Context, rc RunContext) error

// OnFailedFunc runs inside the same database write transaction that transitions
// a job to StatusFailed — whether the handler returned a final or permanent
// error, panicked, or ran out of attempts through expired leases (in which case
// cause is ErrLeaseExpired). Callbacks must use q rather than starting a nested
// Store.WriteTx, and may register db.AfterCommit callbacks for notifications.
//
// If the callback returns an error on a final-attempt failure (attempts >=
// max_attempts) in finishFailed, the transaction rolls back so lease recovery
// retries it once more. On lease recovery itself, or on a permanent failure
// with attempts remaining, a non-cancellation error is logged and does not roll
// back the job failure, so one broken hook never stalls the pool or turns a
// permanent error into a retry.
type OnFailedFunc func(ctx context.Context, q *sqlcgen.Queries, job Job, cause error) error

// PeriodicSpec configures a clock-driven recurring job enqueued into a pool.
type PeriodicSpec struct {
	Kind        string
	Pool        Pool
	Interval    time.Duration
	DedupeKey   string
	Payload     json.RawMessage
	MaxAttempts int
}

// Options configures a durable job Manager.
type Options struct {
	Store                  *db.Store
	Clock                  clock.Clock
	Logger                 *slog.Logger
	IOConcurrency          int
	MaintenanceConcurrency int
	LeaseDuration          time.Duration
	BaseBackoff            time.Duration
	MaxBackoff             time.Duration
	OwnerPrefix            string
}

type handlerEntry struct {
	pool Pool
	fn   HandlerFunc
}

type poolState struct {
	pool        Pool
	concurrency int
	wakeCh      chan struct{}
}

type runningCancelFlag struct {
	leaseOwner string
	requested  atomic.Bool
	done       chan struct{}
}

// Manager owns the SQLite durable jobs queue, isolated worker pools, lease
// recovery, retry backoff, and clock-driven periodic schedulers.
type Manager struct {
	store         *db.Store
	clock         clock.Clock
	logger        *slog.Logger
	leaseDuration time.Duration
	baseBackoff   time.Duration
	maxBackoff    time.Duration
	ownerPrefix   string

	mu                 sync.RWMutex
	handlers           map[string]handlerEntry
	onFailed           map[string]OnFailedFunc
	periodics          []PeriodicSpec
	periodicsByDedupe  map[string]PeriodicSpec
	onJobUpdated       func(Job)
	onAdminJobUpdated  func(Job)
	onAdminJobsCleared func(Job, int64, time.Time)
	onTasksDAVSyncTx   func(ctx context.Context, q *sqlcgen.Queries, workspaceID string, taskIDs ...string) error
	runningCancelFlags map[string]*runningCancelFlag
	started            bool
	pools              map[Pool]*poolState

	// notifyMu orders job update callbacks. Each delivery reads the stored row
	// while holding it so a late notification (for example a queued event whose
	// AfterCommit ran after a worker already failed or finished the job) never
	// delivers older state than one already sent.
	notifyMu sync.Mutex

	stopClaimCh chan struct{}
	execCtx     context.Context
	execCancel  context.CancelFunc

	dispatcherWG sync.WaitGroup
	jobWG        sync.WaitGroup
}

// NewManager constructs a Manager without starting background goroutines yet.
// Register handlers and periodic jobs, then call Start(ctx).
func NewManager(opts Options) (*Manager, error) {
	if opts.Store == nil {
		return nil, errors.New("jobs: db store is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	ioConc := opts.IOConcurrency
	if ioConc <= 0 {
		ioConc = DefaultIOConcurrency
	}
	maintConc := opts.MaintenanceConcurrency
	if maintConc <= 0 {
		maintConc = DefaultMaintenanceConcurrency
	}
	leaseDur := opts.LeaseDuration
	if leaseDur <= 0 {
		leaseDur = DefaultLeaseDuration
	}
	baseBackoff := opts.BaseBackoff
	if baseBackoff <= 0 {
		baseBackoff = DefaultBaseBackoff
	}
	maxBackoff := opts.MaxBackoff
	if maxBackoff <= 0 {
		maxBackoff = DefaultMaxBackoff
	}
	ownerPrefix := opts.OwnerPrefix
	if ownerPrefix == "" {
		ownerPrefix = id.MustNew(id.PrefixJob)
	}

	return &Manager{
		store:              opts.Store,
		clock:              clk,
		logger:             logger,
		leaseDuration:      leaseDur,
		baseBackoff:        baseBackoff,
		maxBackoff:         maxBackoff,
		ownerPrefix:        ownerPrefix,
		handlers:           make(map[string]handlerEntry),
		onFailed:           make(map[string]OnFailedFunc),
		periodicsByDedupe:  make(map[string]PeriodicSpec),
		runningCancelFlags: make(map[string]*runningCancelFlag),
		pools: map[Pool]*poolState{
			PoolIO: {
				pool:        PoolIO,
				concurrency: ioConc,
				wakeCh:      make(chan struct{}, 1),
			},
			PoolMaintenance: {
				pool:        PoolMaintenance,
				concurrency: maintConc,
				wakeCh:      make(chan struct{}, 1),
			},
		},
	}, nil
}

// SetOnJobUpdated registers a callback invoked whenever a Workspace-scoped job
// changes state or progress (used to emit SSE job.updated events).
func (m *Manager) SetOnJobUpdated(fn func(Job)) {
	m.mu.Lock()
	m.onJobUpdated = fn
	m.mu.Unlock()
}

// SetOnAdminJobUpdated registers a callback invoked whenever any job (Workspace
// or Instance-wide) changes lifecycle state (used to publish Admin stream
// job.updated events).
func (m *Manager) SetOnAdminJobUpdated(fn func(Job)) {
	m.mu.Lock()
	m.onAdminJobUpdated = fn
	m.mu.Unlock()
}

// SetOnAdminJobsCleared registers a callback invoked after an Admin clears all
// failed jobs in bulk (used to publish Admin stream job.updated events).
func (m *Manager) SetOnAdminJobsCleared(fn func(sample Job, clearedCount int64, clearedAt time.Time)) {
	m.mu.Lock()
	m.onAdminJobsCleared = fn
	m.mu.Unlock()
}

// Register binds a job kind to its default worker pool and handler function.
func (m *Manager) Register(kind string, pool Pool, fn HandlerFunc) error {
	if kind == "" {
		return errors.New("jobs: kind is required")
	}
	if fn == nil {
		return errors.New("jobs: handler function is required")
	}
	if _, ok := m.pools[pool]; !ok {
		return fmt.Errorf("%w: %q", ErrInvalidPool, pool)
	}
	m.mu.Lock()
	m.handlers[kind] = handlerEntry{pool: pool, fn: fn}
	m.mu.Unlock()
	return nil
}

// RegisterOnFailed binds a transactional callback invoked in the same write
// transaction that marks a job of kind failed (after a final/permanent error,
// panic, missing handler, or expired lease at max_attempts).
func (m *Manager) RegisterOnFailed(kind string, fn OnFailedFunc) error {
	if kind == "" {
		return errors.New("jobs: kind is required")
	}
	if fn == nil {
		return errors.New("jobs: on-failed callback is required")
	}
	m.mu.Lock()
	m.onFailed[kind] = fn
	m.mu.Unlock()
	return nil
}

func (m *Manager) onFailedFor(kind string) OnFailedFunc {
	m.mu.RLock()
	fn := m.onFailed[kind]
	m.mu.RUnlock()
	return fn
}

// SchedulePeriodic registers a durable recurring job. On Start (and after each
// terminal execution), the Manager ensures a durable SQLite row exists with
// RunAt = now + Interval under spec.DedupeKey so restarts or host suspends never
// reset the countdown or starve periodic work.
func (m *Manager) SchedulePeriodic(spec PeriodicSpec) error {
	if spec.Kind == "" {
		return errors.New("jobs: periodic kind is required")
	}
	if spec.Interval <= 0 {
		return errors.New("jobs: periodic interval must be > 0")
	}
	if spec.Pool == "" {
		spec.Pool = PoolMaintenance
	}
	if _, ok := m.pools[spec.Pool]; !ok {
		return fmt.Errorf("%w: %q", ErrInvalidPool, spec.Pool)
	}
	if spec.DedupeKey == "" {
		spec.DedupeKey = "periodic:" + spec.Kind
	}

	m.mu.Lock()
	started := m.started
	m.periodics = append(m.periodics, spec)
	m.periodicsByDedupe[spec.DedupeKey] = spec
	m.mu.Unlock()

	if started {
		if err := m.ensurePeriodicScheduled(context.Background(), spec); err != nil {
			return fmt.Errorf("jobs: schedule periodic %q: %w", spec.Kind, err)
		}
	}
	return nil
}

// Start ensures durable rows exist for all registered periodic jobs and launches
// the isolated worker pool dispatchers.
func (m *Manager) Start(ctx context.Context) error {
	m.mu.Lock()
	if m.started {
		m.mu.Unlock()
		return nil
	}
	m.started = true
	m.stopClaimCh = make(chan struct{})
	m.execCtx, m.execCancel = context.WithCancel(context.Background())
	periodics := append([]PeriodicSpec(nil), m.periodics...)
	m.mu.Unlock()

	schedCtx := ctx
	if schedCtx == nil {
		schedCtx = context.Background()
	}
	for _, spec := range periodics {
		if err := m.ensurePeriodicScheduled(schedCtx, spec); err != nil {
			m.stopClaiming()
			m.execCancel()
			m.mu.Lock()
			m.started = false
			m.mu.Unlock()
			return fmt.Errorf("jobs: schedule periodic %q: %w", spec.Kind, err)
		}
	}

	for _, ps := range m.pools {
		m.dispatcherWG.Add(1)
		go m.runPoolDispatcher(ps)
	}

	// If caller cancels the Start context, stop claiming new work cleanly.
	if ctx != nil && ctx.Done() != nil {
		go func() {
			select {
			case <-ctx.Done():
				m.stopClaiming()
			case <-m.stopClaimCh:
			}
		}()
	}

	return nil
}

// Shutdown stops claiming new jobs and waits for in-flight jobs to drain until
// ctx expires. If ctx expires before all jobs finish, running handlers are
// canceled without mutating their DB status so their leases expire and recover
// cleanly after a restart.
func (m *Manager) Shutdown(ctx context.Context) error {
	m.mu.Lock()
	if !m.started {
		m.mu.Unlock()
		return nil
	}
	m.mu.Unlock()

	m.stopClaiming()

	drained := make(chan struct{})
	go func() {
		m.dispatcherWG.Wait()
		m.jobWG.Wait()
		close(drained)
	}()

	var err error
	select {
	case <-drained:
		m.execCancel()
	case <-ctx.Done():
		err = ctx.Err()
		// Abort running handlers cleanly so no goroutines leak under -race,
		// while leaving their SQLite leases intact for crash recovery.
		m.execCancel()
		<-drained
	}

	m.mu.Lock()
	m.started = false
	m.mu.Unlock()
	return err
}

// Abort simulates an abrupt worker crash during shutdown: stops dispatchers and
// cancels in-flight handlers immediately without draining or releasing leases.
func (m *Manager) Abort() {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_ = m.Shutdown(ctx)
}

// Enqueue persists a durable job in SQLite and wakes its worker pool.
// If DedupeKey is non-empty and an active (queued or running) job with that
// key already exists, the existing job is returned without creating a duplicate.
func (m *Manager) Enqueue(ctx context.Context, in EnqueueInput) (Job, error) {
	var job Job
	err := m.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		job, err = m.EnqueueTx(ctx, q, in)
		return err
	})
	if err != nil {
		return Job{}, err
	}
	return job, nil
}

// EnqueueTx persists a job alongside its source mutation in a Store.WriteTx.
// Workers and event subscribers are notified only after a successful commit.
func (m *Manager) EnqueueTx(ctx context.Context, q *sqlcgen.Queries, in EnqueueInput) (Job, error) {
	if in.Kind == "" {
		return Job{}, errors.New("jobs: kind is required")
	}

	pool := in.Pool
	if pool == "" {
		m.mu.RLock()
		if h, ok := m.handlers[in.Kind]; ok {
			pool = h.pool
		}
		m.mu.RUnlock()
		if pool == "" {
			pool = PoolIO
		}
	}
	if _, ok := m.pools[pool]; !ok {
		return Job{}, fmt.Errorf("%w: %q", ErrInvalidPool, pool)
	}

	maxAttempts := in.MaxAttempts
	if maxAttempts <= 0 {
		maxAttempts = DefaultMaxAttempts
	}
	payload := "{}"
	if len(in.Payload) > 0 {
		payload = string(in.Payload)
	}

	now := m.clock.Now().UTC()
	runAt := in.RunAt.UTC()
	if in.RunAt.IsZero() {
		runAt = now
	}

	if in.DedupeKey != "" {
		existing, err := q.GetActiveJobByDedupeKey(ctx, sqlcgen.GetActiveJobByDedupeKeyParams{
			Column1:   in.WorkspaceID,
			DedupeKey: sql.NullString{String: in.DedupeKey, Valid: true},
		})
		if err == nil {
			j, perr := jobFromRow(existing)
			if perr != nil {
				return Job{}, perr
			}
			return j, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return Job{}, fmt.Errorf("jobs: check active dedupe_key: %w", err)
		}
	}

	jobID, err := id.New(id.PrefixJob)
	if err != nil {
		return Job{}, fmt.Errorf("jobs: generate id: %w", err)
	}
	nowStr := now.Format(TimestampFormat)
	row, err := q.InsertJob(ctx, sqlcgen.InsertJobParams{
		ID:          jobID,
		WorkspaceID: nullString(in.WorkspaceID),
		Pool:        string(pool),
		Kind:        in.Kind,
		DedupeKey:   nullString(in.DedupeKey),
		PayloadJson: payload,
		Status:      string(StatusQueued),
		Attempts:    0,
		MaxAttempts: int64(maxAttempts),
		RunAt:       runAt.Format(TimestampFormat),
		CreatedAt:   nowStr,
		UpdatedAt:   nowStr,
	})
	if err != nil {
		return Job{}, fmt.Errorf("jobs: insert job: %w", err)
	}
	j, err := jobFromRow(row)
	if err != nil {
		return Job{}, err
	}
	db.AfterCommit(ctx, func() {
		m.notifyUpdated(j)
		m.wakePool(pool)
	})
	return j, nil
}

// GetJob returns a job by ID without workspace filtering (internal/admin use).
func (m *Manager) GetJob(ctx context.Context, jobID string) (Job, error) {
	if !id.IsValid(id.PrefixJob, jobID) {
		return Job{}, ErrJobNotFound
	}
	row, err := m.store.Queries().GetJobByID(ctx, jobID)
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, ErrJobNotFound
	}
	if err != nil {
		return Job{}, fmt.Errorf("jobs: get job: %w", err)
	}
	return jobFromRow(row)
}

// GetJobForWorkspace returns a job strictly scoped to workspaceID.
// Invalid IDs, unknown jobs, Instance-wide jobs, and jobs belonging to other
// Workspaces all return ErrJobNotFound (HTTP 404).
func (m *Manager) GetJobForWorkspace(ctx context.Context, jobID, workspaceID string) (Job, error) {
	if workspaceID == "" || !id.IsValid(id.PrefixJob, jobID) {
		return Job{}, ErrJobNotFound
	}
	row, err := m.store.Queries().GetJobByIDAndWorkspace(ctx, sqlcgen.GetJobByIDAndWorkspaceParams{
		ID:          jobID,
		WorkspaceID: sql.NullString{String: workspaceID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, ErrJobNotFound
	}
	if err != nil {
		return Job{}, fmt.Errorf("jobs: get workspace job: %w", err)
	}
	return jobFromRow(row)
}

// Wake signals all worker pools to re-check for due jobs or expired leases.
func (m *Manager) Wake() {
	for p := range m.pools {
		m.wakePool(p)
	}
}

func (m *Manager) wakePool(p Pool) {
	ps, ok := m.pools[p]
	if !ok {
		return
	}
	select {
	case ps.wakeCh <- struct{}{}:
	default:
	}
}

func (m *Manager) stopClaiming() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.stopClaimCh == nil {
		return
	}
	select {
	case <-m.stopClaimCh:
	default:
		close(m.stopClaimCh)
	}
}

func (m *Manager) ensurePeriodicScheduled(ctx context.Context, spec PeriodicSpec) error {
	_, err := m.Enqueue(ctx, EnqueueInput{
		Pool:        spec.Pool,
		Kind:        spec.Kind,
		DedupeKey:   spec.DedupeKey,
		Payload:     spec.Payload,
		MaxAttempts: spec.MaxAttempts,
		RunAt:       m.clock.Now().UTC().Add(spec.Interval),
	})
	return err
}

func (m *Manager) reschedulePeriodicTx(ctx context.Context, q *sqlcgen.Queries, job Job, now time.Time) {
	if job.WorkspaceID != "" || job.DedupeKey == "" {
		return
	}
	m.mu.RLock()
	spec, ok := m.periodicsByDedupe[job.DedupeKey]
	m.mu.RUnlock()
	if !ok {
		return
	}
	if _, err := m.EnqueueTx(ctx, q, EnqueueInput{
		Pool:        spec.Pool,
		Kind:        spec.Kind,
		DedupeKey:   spec.DedupeKey,
		Payload:     spec.Payload,
		MaxAttempts: spec.MaxAttempts,
		RunAt:       now.UTC().Add(spec.Interval),
	}); err != nil {
		m.logger.Error("reschedule periodic job failed", "kind", spec.Kind, "error", err)
	}
}

func (m *Manager) runPoolDispatcher(ps *poolState) {
	defer m.dispatcherWG.Done()

	sem := make(chan struct{}, ps.concurrency)
	slotFreedCh := make(chan struct{}, 1)

	for {
		select {
		case <-m.stopClaimCh:
			return
		default:
		}

		// Acquire a concurrency slot before claiming a job from SQLite.
		select {
		case <-m.stopClaimCh:
			return
		case sem <- struct{}{}:
		}

		claimed, cancelFlag, ok, recovered, err := m.claimNextJob(context.Background(), ps.pool)
		if err != nil {
			<-sem
			m.logger.Error("job claim failed", "pool", ps.pool, "error", err)
			if !m.waitErrorBackoff(ps, slotFreedCh) {
				return
			}
			continue
		}

		if ok {
			m.notifyUpdated(claimed)
			m.jobWG.Add(1)
			go func(job Job, flag *runningCancelFlag) {
				defer m.jobWG.Done()
				defer func() {
					<-sem
					select {
					case slotFreedCh <- struct{}{}:
					default:
					}
					m.wakePool(ps.pool)
				}()
				m.executeJob(job, flag)
			}(claimed, cancelFlag)
			continue
		}

		// No job claimable right now; release slot. If expired leases were just
		// requeued and announced, loop immediately to claim them rather than
		// sleeping.
		<-sem
		if recovered {
			continue
		}

		nextAt, hasNext, err := m.nextWakeTime(context.Background(), ps.pool)
		if err != nil {
			m.logger.Error("query next job wake time failed", "pool", ps.pool, "error", err)
			if !m.waitErrorBackoff(ps, slotFreedCh) {
				return
			}
			continue
		}

		if !hasNext {
			select {
			case <-m.stopClaimCh:
				return
			case <-ps.wakeCh:
			case <-slotFreedCh:
			}
			continue
		}

		delay := nextAt.Sub(m.clock.Now().UTC())
		if delay <= 0 {
			continue
		}

		timer := m.clock.NewTimer(delay)
		// Guard against FakeClock advancing between delay calculation and timer registration.
		if !m.clock.Now().UTC().Before(nextAt) {
			timer.Stop()
			continue
		}

		select {
		case <-m.stopClaimCh:
			timer.Stop()
			return
		case <-ps.wakeCh:
			timer.Stop()
		case <-slotFreedCh:
			timer.Stop()
		case <-timer.C():
		}
	}
}

func (m *Manager) waitErrorBackoff(ps *poolState, slotFreedCh <-chan struct{}) bool {
	timer := m.clock.NewTimer(time.Second)
	select {
	case <-m.stopClaimCh:
		timer.Stop()
		return false
	case <-ps.wakeCh:
		timer.Stop()
		return true
	case <-slotFreedCh:
		timer.Stop()
		return true
	case <-timer.C():
		return true
	}
}

func (m *Manager) claimNextJob(ctx context.Context, pool Pool) (Job, *runningCancelFlag, bool, bool, error) {
	now := m.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	leaseToken, err := id.New(id.PrefixJob)
	if err != nil {
		return Job{}, nil, false, false, fmt.Errorf("jobs: generate lease token: %w", err)
	}
	leaseOwner := fmt.Sprintf("%s:%s:%s", m.ownerPrefix, pool, leaseToken)
	leaseExpStr := db.FormatTime(now.Add(m.leaseDuration))

	var claimed Job
	var cancelFlag *runningCancelFlag
	var found bool
	var expiredRequeued []Job

	err = m.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if cancelFlag != nil {
			m.unregisterRunningCancelFlag(claimed.ID, claimed.LeaseOwner)
			cancelFlag = nil
		}
		claimed = Job{}
		found = false
		expiredRequeued = expiredRequeued[:0]

		// 1. Recover any expired leases in this pool atomically before claiming.
		// Jobs whose cancellation was requested while running transition straight
		// to cancelled rather than failing or requeuing.
		cancelledRows, err := q.CancelExpiredLeasedJobs(ctx, sqlcgen.CancelExpiredLeasedJobsParams{
			UpdatedAt:      nowStr,
			Pool:           string(pool),
			LeaseExpiresAt: sql.NullString{String: nowStr, Valid: true},
		})
		if err != nil {
			return fmt.Errorf("cancel expired leased jobs: %w", err)
		}
		for _, r := range cancelledRows {
			j, perr := jobFromRow(r)
			if perr != nil {
				m.logger.Warn("parse expired cancelled job row failed", "job_id", r.ID, "kind", r.Kind, "error", perr)
				continue
			}
			db.AfterCommit(ctx, func() {
				m.notifyUpdated(j)
			})
			m.reschedulePeriodicTx(ctx, q, j, now)
			if onFail := m.onFailedFor(j.Kind); onFail != nil {
				if hookErr := onFail(ctx, q, j, ErrJobCancelled); hookErr != nil {
					if ctx.Err() != nil {
						return fmt.Errorf("on-failed hook for cancelled job %s (%s): %w", j.ID, j.Kind, hookErr)
					}
					m.logger.Error("on-failed hook failed during cancelled lease recovery", "job_id", j.ID, "kind", j.Kind, "error", hookErr)
				}
			}
		}

		failedRows, err := q.FailExpiredLeasedJobsAtMaxAttempts(ctx, sqlcgen.FailExpiredLeasedJobsAtMaxAttemptsParams{
			UpdatedAt:      nowStr,
			Pool:           string(pool),
			LeaseExpiresAt: sql.NullString{String: nowStr, Valid: true},
		})
		if err != nil {
			return fmt.Errorf("fail expired max-attempt jobs: %w", err)
		}
		for _, r := range failedRows {
			j, perr := jobFromRow(r)
			if perr != nil {
				m.logger.Warn("parse expired failed job row failed", "job_id", r.ID, "kind", r.Kind, "error", perr)
				continue
			}
			db.AfterCommit(ctx, func() {
				m.notifyUpdated(j)
			})
			m.reschedulePeriodicTx(ctx, q, j, now)
			if onFail := m.onFailedFor(j.Kind); onFail != nil {
				if hookErr := onFail(ctx, q, j, ErrLeaseExpired); hookErr != nil {
					if ctx.Err() != nil {
						return fmt.Errorf("on-failed hook for job %s (%s): %w", j.ID, j.Kind, hookErr)
					}
					m.logger.Error("on-failed hook failed during lease recovery", "job_id", j.ID, "kind", j.Kind, "error", hookErr)
				}
			}
		}

		requeuedRows, err := q.RequeueExpiredLeasedJobs(ctx, sqlcgen.RequeueExpiredLeasedJobsParams{
			RunAt:          nowStr,
			UpdatedAt:      nowStr,
			Pool:           string(pool),
			LeaseExpiresAt: sql.NullString{String: nowStr, Valid: true},
		})
		if err != nil {
			return fmt.Errorf("requeue expired leased jobs: %w", err)
		}
		for _, r := range requeuedRows {
			if j, perr := jobFromRow(r); perr == nil {
				expiredRequeued = append(expiredRequeued, j)
			}
		}
		// Commit lease-expiry requeues before claiming so subscribers observe
		// the stored queued transition before the next dispatcher iteration
		// claims the job as running.
		if len(expiredRequeued) > 0 {
			return nil
		}

		// 2. Find oldest due queued job in this pool.
		candidate, err := q.FindNextClaimableJob(ctx, sqlcgen.FindNextClaimableJobParams{
			Pool:  string(pool),
			RunAt: nowStr,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("find next claimable job: %w", err)
		}

		// 3. Atomically transition queued -> running with unique per-claim lease token.
		row, err := q.ClaimJob(ctx, sqlcgen.ClaimJobParams{
			LeaseOwner:     sql.NullString{String: leaseOwner, Valid: true},
			LeaseExpiresAt: sql.NullString{String: leaseExpStr, Valid: true},
			UpdatedAt:      nowStr,
			ID:             candidate.ID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("claim job %s: %w", candidate.ID, err)
		}

		j, err := jobFromRow(row)
		if err != nil {
			return err
		}
		claimed = j
		found = true
		cancelFlag = m.registerRunningCancelFlag(claimed.ID, claimed.LeaseOwner)
		return nil
	})
	if err != nil {
		if cancelFlag != nil {
			m.unregisterRunningCancelFlag(claimed.ID, claimed.LeaseOwner)
		}
		return Job{}, nil, false, false, err
	}

	for _, j := range expiredRequeued {
		m.notifyUpdated(j)
	}
	return claimed, cancelFlag, found, len(expiredRequeued) > 0, nil
}

func (m *Manager) nextWakeTime(ctx context.Context, pool Pool) (time.Time, bool, error) {
	q := m.store.Queries()
	nextQueued, err := q.GetNextQueuedRunAt(ctx, string(pool))
	if err != nil {
		return time.Time{}, false, err
	}
	nextLease, err := q.GetNextLeaseExpiryAt(ctx, string(pool))
	if err != nil {
		return time.Time{}, false, err
	}

	var earliest time.Time
	var hasEarliest bool
	for _, raw := range []string{nextQueued, nextLease} {
		if raw == "" {
			continue
		}
		ts, err := time.Parse(time.RFC3339Nano, raw)
		if err != nil {
			continue
		}
		ts = ts.UTC()
		if !hasEarliest || ts.Before(earliest) {
			earliest = ts
			hasEarliest = true
		}
	}
	return earliest, hasEarliest, nil
}

func (m *Manager) executeJob(job Job, cancelFlag *runningCancelFlag) {
	if cancelFlag == nil {
		cancelFlag = m.registerRunningCancelFlag(job.ID, job.LeaseOwner)
	}
	defer m.unregisterRunningCancelFlag(job.ID, job.LeaseOwner)

	if m.execCtx.Err() != nil {
		return
	}
	m.mu.RLock()
	entry, ok := m.handlers[job.Kind]
	m.mu.RUnlock()

	if !ok {
		m.finishFailed(job, fmt.Errorf("no registered handler for job kind %q", job.Kind))
		return
	}

	// If an Admin requested cancellation between ClaimJob committing and this
	// goroutine starting, stop before invoking the handler.
	if cancelFlag.requested.Load() || m.isJobCancelRequested(m.execCtx, m.store.Queries(), job) {
		cancelFlag.requested.Store(true)
		m.finishCancelled(job)
		return
	}

	// Renew lease periodically while this job is actively executing.
	hbDone := make(chan struct{})
	var hbWG sync.WaitGroup
	hbInterval := m.leaseDuration / 3
	if hbInterval > 0 {
		hbWG.Add(1)
		go func() {
			defer hbWG.Done()
			ticker := m.clock.NewTicker(hbInterval)
			defer ticker.Stop()
			for {
				select {
				case <-hbDone:
					return
				case <-m.execCtx.Done():
					return
				case <-ticker.C():
					if m.execCtx.Err() != nil {
						return
					}
					if cancelFlag.requested.Load() {
						return
					}
					now := m.clock.Now().UTC()
					affected, err := m.store.WriteQueries().RenewJobLease(m.execCtx, sqlcgen.RenewJobLeaseParams{
						LeaseExpiresAt: sql.NullString{String: now.Add(m.leaseDuration).Format(TimestampFormat), Valid: true},
						UpdatedAt:      now.Format(TimestampFormat),
						ID:             job.ID,
						LeaseOwner:     sql.NullString{String: job.LeaseOwner, Valid: true},
					})
					if err == nil && affected == 0 && m.isJobCancelRequested(m.execCtx, m.store.Queries(), job) {
						cancelFlag.requested.Store(true)
						return
					}
				}
			}
		}()
	}

	var completedInTx bool
	latestProgress := job.Progress
	updateProgress := func(ctx context.Context, q *sqlcgen.Queries, progress json.RawMessage) (Job, error) {
		if m.execCtx.Err() != nil {
			return Job{}, m.execCtx.Err()
		}
		if cancelFlag.requested.Load() {
			return Job{}, ErrJobCancelled
		}
		now := m.clock.Now().UTC()
		affected, err := q.UpdateJobProgress(ctx, sqlcgen.UpdateJobProgressParams{
			ProgressJson: sql.NullString{String: string(progress), Valid: len(progress) > 0},
			UpdatedAt:    db.FormatTime(now),
			ID:           job.ID,
			LeaseOwner:   sql.NullString{String: job.LeaseOwner, Valid: true},
		})
		if err != nil {
			return Job{}, err
		}
		if affected == 0 {
			if m.isJobCancelRequested(ctx, q, job) {
				cancelFlag.requested.Store(true)
				return Job{}, ErrJobCancelled
			}
			return Job{}, ErrLeaseLost
		}
		updated := job
		updated.Progress = progress
		updated.UpdatedAt = now
		return updated, nil
	}
	rc := RunContext{
		Job:             job,
		CancelRequested: cancelFlag.requested.Load,
		RenewLease: func(ctx context.Context) error {
			if m.execCtx.Err() != nil {
				return m.execCtx.Err()
			}
			if cancelFlag.requested.Load() {
				return ErrJobCancelled
			}
			now := m.clock.Now().UTC()
			affected, err := m.store.WriteQueries().RenewJobLease(ctx, sqlcgen.RenewJobLeaseParams{
				LeaseExpiresAt: sql.NullString{String: now.Add(m.leaseDuration).Format(TimestampFormat), Valid: true},
				UpdatedAt:      now.Format(TimestampFormat),
				ID:             job.ID,
				LeaseOwner:     sql.NullString{String: job.LeaseOwner, Valid: true},
			})
			if err != nil {
				return err
			}
			if affected == 0 {
				if m.isJobCancelRequested(ctx, m.store.Queries(), job) {
					cancelFlag.requested.Store(true)
					return ErrJobCancelled
				}
				return ErrLeaseLost
			}
			return nil
		},
		UpdateProgress: func(ctx context.Context, progress json.RawMessage) error {
			updated, err := updateProgress(ctx, m.store.WriteQueries(), progress)
			if err == nil {
				latestProgress = append(json.RawMessage(nil), updated.Progress...)
				m.notifyProgress(updated)
			}
			return err
		},
		UpdateProgressTx: func(ctx context.Context, q *sqlcgen.Queries, progress json.RawMessage) error {
			updated, err := updateProgress(ctx, q, progress)
			if err == nil {
				db.AfterCommit(ctx, func() {
					latestProgress = append(json.RawMessage(nil), updated.Progress...)
					m.notifyProgress(updated)
				})
			}
			return err
		},
		CompleteTx: func(ctx context.Context, q *sqlcgen.Queries, progress json.RawMessage) error {
			if cancelFlag.requested.Load() {
				return ErrJobCancelled
			}
			now := m.clock.Now().UTC()
			affected, err := q.CompleteJobAndClearPayload(ctx, sqlcgen.CompleteJobAndClearPayloadParams{
				UpdatedAt: db.FormatTime(now), ID: job.ID,
				LeaseOwner:   sql.NullString{String: job.LeaseOwner, Valid: true},
				ProgressJson: sql.NullString{String: string(progress), Valid: len(progress) > 0},
			})
			if err != nil {
				return err
			}
			if affected == 0 {
				if m.isJobCancelRequested(ctx, q, job) {
					cancelFlag.requested.Store(true)
					return ErrJobCancelled
				}
				return ErrLeaseLost
			}
			completed := job
			completed.Status = StatusSucceeded
			completed.Progress = progress
			completed.Payload = nil
			completed.LastError = nil
			completed.LeaseOwner = ""
			completed.LeaseExpiresAt = nil
			completed.UpdatedAt = now
			db.AfterCommit(ctx, func() {
				completedInTx = true
				m.notifyUpdated(completed)
			})
			m.reschedulePeriodicTx(ctx, q, completed, now)
			return nil
		},
	}

	// Pass m.execCtx rather than a per-job cancelled context so uninterruptible
	// hand-offs (such as an active SMTP DATA transfer) finish safely while
	// cooperative checkpoints (CancelRequested, UpdateProgress, CompleteTx, and
	// attempt completion) honour cancellation cleanly.
	runErr := m.invokeHandlerSafely(m.execCtx, entry.fn, rc)
	close(hbDone)
	hbWG.Wait()
	job.Progress = latestProgress
	if completedInTx {
		return
	}

	// If the Manager was forcibly aborted (shutdown drain timed out / simulated
	// crash), exit without updating the DB row so the lease remains for recovery.
	if m.execCtx.Err() != nil {
		return
	}

	// If an Admin requested cancellation for this running job, transition it to
	// cancelled now instead of completing, retrying, or failing.
	if cancelFlag.requested.Load() {
		if m.finishCancelled(job) {
			return
		}
		m.logger.Warn("job lease lost before cancel", "job_id", job.ID, "kind", job.Kind)
		return
	}

	if runErr == nil {
		now := m.clock.Now().UTC()
		completed := job
		completed.Status = StatusSucceeded
		completed.LastError = nil
		completed.LeaseOwner = ""
		completed.LeaseExpiresAt = nil
		completed.UpdatedAt = now
		var affected int64
		err := m.store.WriteTx(m.execCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			affected, err = q.CompleteJob(ctx, sqlcgen.CompleteJobParams{
				UpdatedAt:  db.FormatTime(now),
				ID:         job.ID,
				LeaseOwner: sql.NullString{String: job.LeaseOwner, Valid: true},
			})
			if err != nil || affected == 0 {
				return err
			}
			db.AfterCommit(ctx, func() {
				m.notifyUpdated(completed)
			})
			m.reschedulePeriodicTx(ctx, q, completed, now)
			return nil
		})
		if err != nil {
			m.logger.Error("complete job failed", "job_id", job.ID, "error", err)
			return
		}
		if affected == 0 {
			if m.finishCancelled(job) {
				return
			}
			m.logger.Warn("job lease lost before completion", "job_id", job.ID, "kind", job.Kind)
			return
		}
		return
	}

	var deferred deferError
	if errors.As(runErr, &deferred) {
		m.deferJob(job, deferred)
		return
	}

	var permanent permanentError
	if job.Attempts < job.MaxAttempts && !errors.As(runErr, &permanent) {
		backoff := m.computeBackoff(job.Attempts)
		var retryAfter retryAfterError
		if errors.As(runErr, &retryAfter) && retryAfter.delay > 0 {
			delay := min(retryAfter.delay, m.maxBackoff)
			if delay > backoff {
				backoff = delay
			}
		}
		now := m.clock.Now().UTC()
		nextRun := now.Add(backoff)
		errMsg := runErr.Error()
		affected, err := m.store.WriteQueries().RetryJob(m.execCtx, sqlcgen.RetryJobParams{
			RunAt:      db.FormatTime(nextRun),
			LastError:  sql.NullString{String: errMsg, Valid: true},
			UpdatedAt:  db.FormatTime(now),
			ID:         job.ID,
			LeaseOwner: sql.NullString{String: job.LeaseOwner, Valid: true},
		})
		if err != nil {
			m.logger.Error("retry job update failed", "job_id", job.ID, "error", err)
			return
		}
		if affected == 0 {
			if m.finishCancelled(job) {
				return
			}
			m.logger.Warn("job lease lost before retry", "job_id", job.ID, "kind", job.Kind)
			return
		}
		job.Status = StatusQueued
		job.RunAt = nextRun
		job.LastError = &errMsg
		job.LeaseOwner = ""
		job.LeaseExpiresAt = nil
		job.UpdatedAt = now
		m.notifyUpdated(job)
		m.wakePool(job.Pool)
		return
	}

	m.finishFailed(job, runErr)
}

func (m *Manager) deferJob(job Job, deferred deferError) {
	now := m.clock.Now().UTC()
	nextRun := now.Add(deferred.delay)
	query := `UPDATE jobs
		SET status = 'queued',
		    attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
		    run_at = ?,
		    lease_owner = NULL,
		    lease_expires_at = NULL,
		    updated_at = ?
		WHERE id = ? AND status = 'running' AND lease_owner = ? AND cancel_requested_at IS NULL`
	if deferred.resetAttempts {
		query = `UPDATE jobs
		SET status = 'queued',
		    attempts = 0,
		    last_error = NULL,
		    run_at = ?,
		    lease_owner = NULL,
		    lease_expires_at = NULL,
		    updated_at = ?
		WHERE id = ? AND status = 'running' AND lease_owner = ? AND cancel_requested_at IS NULL`
	}
	res, err := m.store.Writer().ExecContext(m.execCtx, query,
		db.FormatTime(nextRun), db.FormatTime(now), job.ID, job.LeaseOwner,
	)
	if err != nil {
		m.logger.Error("defer job update failed", "job_id", job.ID, "error", err)
		return
	}
	affected, err := res.RowsAffected()
	if err != nil {
		m.logger.Error("defer job rows affected failed", "job_id", job.ID, "error", err)
		return
	}
	if affected == 0 {
		if m.finishCancelled(job) {
			return
		}
		m.logger.Warn("job lease lost before defer", "job_id", job.ID, "kind", job.Kind)
		return
	}
	if deferred.stillWaiting != nil && !deferred.stillWaiting() {
		now = m.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		nextRun = now
		if _, err := m.store.Writer().ExecContext(m.execCtx, `UPDATE jobs
			SET run_at = ?, updated_at = ?
			WHERE id = ? AND status = 'queued' AND run_at > ?`,
			nowStr, nowStr, job.ID, nowStr,
		); err != nil {
			m.logger.Error("resume deferred job failed", "job_id", job.ID, "error", err)
		}
	}
	if deferred.resetAttempts {
		job.Attempts = 0
		job.LastError = nil
	} else if job.Attempts > 0 {
		job.Attempts--
	}
	job.Status = StatusQueued
	job.RunAt = nextRun
	job.LeaseOwner = ""
	job.LeaseExpiresAt = nil
	job.UpdatedAt = now
	m.notifyUpdated(job)
	m.wakePool(job.Pool)
}

func (m *Manager) finishCancelled(job Job) bool {
	now := m.clock.Now().UTC()
	onFail := m.onFailedFor(job.Kind)
	var (
		cancelled Job
		found     bool
	)
	err := m.store.WriteTx(m.execCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.FinishCancelledJob(ctx, sqlcgen.FinishCancelledJobParams{
			UpdatedAt:  db.FormatTime(now),
			ID:         job.ID,
			LeaseOwner: sql.NullString{String: job.LeaseOwner, Valid: true},
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		j, err := jobFromRow(row)
		if err != nil {
			return err
		}
		cancelled = j
		found = true
		db.AfterCommit(ctx, func() {
			m.notifyUpdated(cancelled)
		})
		m.reschedulePeriodicTx(ctx, q, cancelled, now)
		if onFail != nil {
			if hookErr := onFail(ctx, q, cancelled, ErrJobCancelled); hookErr != nil {
				if ctx.Err() != nil {
					return hookErr
				}
				m.logger.Error("on-failed hook failed during job cancel", "job_id", cancelled.ID, "kind", cancelled.Kind, "error", hookErr)
			}
		}
		return nil
	})
	if err != nil {
		m.logger.Error("finish cancelled job failed", "job_id", job.ID, "error", err)
		return false
	}
	if !found {
		return false
	}
	return true
}

func (m *Manager) isJobCancelRequested(ctx context.Context, q *sqlcgen.Queries, job Job) bool {
	v, err := q.IsJobCancelRequested(ctx, sqlcgen.IsJobCancelRequestedParams{
		ID:         job.ID,
		LeaseOwner: sql.NullString{String: job.LeaseOwner, Valid: true},
	})
	return err == nil && v == 1
}

func (m *Manager) registerRunningCancelFlag(jobID, leaseOwner string) *runningCancelFlag {
	flag := &runningCancelFlag{
		leaseOwner: leaseOwner,
		done:       make(chan struct{}),
	}
	m.mu.Lock()
	m.runningCancelFlags[jobID] = flag
	m.mu.Unlock()
	return flag
}

func (m *Manager) unregisterRunningCancelFlag(jobID, leaseOwner string) {
	m.mu.Lock()
	cur, ok := m.runningCancelFlags[jobID]
	if ok && cur.leaseOwner == leaseOwner {
		delete(m.runningCancelFlags, jobID)
	} else {
		cur = nil
	}
	m.mu.Unlock()
	if cur != nil {
		close(cur.done)
	}
}

func (m *Manager) markRunningCancelRequested(jobID string) {
	m.mu.RLock()
	cur, ok := m.runningCancelFlags[jobID]
	m.mu.RUnlock()
	if ok && cur != nil {
		cur.requested.Store(true)
	}
}

func (m *Manager) finishFailed(job Job, runErr error) {
	now := m.clock.Now().UTC()
	errMsg := runErr.Error()
	// A failed job is otherwise only visible in the jobs table. Redact the
	// logged summary so Admin log tails never receive secrets or Workspace content.
	m.logger.Warn("job failed", "job_id", job.ID, "kind", job.Kind, "attempts", job.Attempts, "error", RedactErrorSummary(errMsg))

	failedJob := job
	failedJob.Status = StatusFailed
	failedJob.LastError = &errMsg
	failedJob.LeaseOwner = ""
	failedJob.LeaseExpiresAt = nil
	failedJob.UpdatedAt = now

	onFail := m.onFailedFor(job.Kind)
	var affected int64
	err := m.store.WriteTx(m.execCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		affected, err = q.FailJob(ctx, sqlcgen.FailJobParams{
			LastError:  sql.NullString{String: errMsg, Valid: true},
			UpdatedAt:  db.FormatTime(now),
			ID:         job.ID,
			LeaseOwner: sql.NullString{String: job.LeaseOwner, Valid: true},
		})
		if err != nil || affected == 0 {
			return err
		}
		db.AfterCommit(ctx, func() {
			m.notifyUpdated(failedJob)
		})
		m.reschedulePeriodicTx(ctx, q, failedJob, now)
		if onFail != nil {
			if hookErr := onFail(ctx, q, failedJob, runErr); hookErr != nil {
				// On a final-attempt failure (or context cancellation), roll back so
				// lease recovery retries the failure transition. On a permanent error
				// with attempts left, commit FailJob and log so the job is never requeued.
				if ctx.Err() != nil || job.Attempts >= job.MaxAttempts {
					return hookErr
				}
				m.logger.Error("on-failed hook failed on permanent error", "job_id", job.ID, "kind", job.Kind, "error", hookErr)
			}
		}
		return nil
	})
	if err != nil {
		m.logger.Error("fail job update failed", "job_id", job.ID, "error", err)
		return
	}
	if affected == 0 {
		if m.finishCancelled(job) {
			return
		}
		m.logger.Warn("job lease lost before fail", "job_id", job.ID, "kind", job.Kind)
		return
	}
}

func (m *Manager) invokeHandlerSafely(ctx context.Context, fn HandlerFunc, rc RunContext) (err error) {
	defer func() {
		if rec := recover(); rec != nil {
			err = fmt.Errorf("job handler panicked: %v", rec)
		}
	}()
	return fn(ctx, rc)
}

func (m *Manager) computeBackoff(attempt int64) time.Duration {
	d := m.baseBackoff
	if attempt > 1 {
		shift := attempt - 1
		if shift > 20 {
			shift = 20
		}
		d = m.baseBackoff << shift
		if d <= 0 || d > m.maxBackoff {
			d = m.maxBackoff
		}
	}
	// Apply +/-20% jitter so many failing jobs do not retry in lockstep.
	jittered := time.Duration(float64(d) * (0.8 + rand.Float64()*0.4))
	if jittered > m.maxBackoff {
		jittered = m.maxBackoff
	}
	if jittered <= 0 {
		return d
	}
	return jittered
}

func (m *Manager) currentJobForNotify(job Job) (Job, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), notifyReadTimeout)
	defer cancel()
	current, err := m.GetJob(ctx, job.ID)
	if err != nil {
		if !errors.Is(err, ErrJobNotFound) {
			m.logger.Warn("job update not delivered: reading stored job failed", "job_id", job.ID, "error", err)
		}
		return Job{}, false
	}
	return current, true
}

func (m *Manager) notifyUpdated(job Job) {
	m.mu.RLock()
	wsFn := m.onJobUpdated
	adminFn := m.onAdminJobUpdated
	m.mu.RUnlock()
	if (job.WorkspaceID == "" || wsFn == nil) && adminFn == nil {
		return
	}
	m.notifyMu.Lock()
	defer m.notifyMu.Unlock()
	current, ok := m.currentJobForNotify(job)
	if !ok {
		return
	}
	if current.WorkspaceID != "" && wsFn != nil {
		wsFn(current)
	}
	if adminFn != nil {
		adminFn(current)
	}
}

func (m *Manager) notifyAdminUpdated(job Job) {
	m.mu.RLock()
	adminFn := m.onAdminJobUpdated
	m.mu.RUnlock()
	if adminFn == nil {
		return
	}
	m.notifyMu.Lock()
	defer m.notifyMu.Unlock()
	current, ok := m.currentJobForNotify(job)
	if !ok {
		return
	}
	adminFn(current)
}

func (m *Manager) notifyAdminJobsCleared(sample Job, count int64, clearedAt time.Time) {
	m.mu.RLock()
	fn := m.onAdminJobsCleared
	m.mu.RUnlock()
	if fn == nil {
		return
	}
	m.notifyMu.Lock()
	defer m.notifyMu.Unlock()
	fn(sample, count, clearedAt)
}

func (m *Manager) notifyProgress(job Job) {
	if job.WorkspaceID == "" {
		return
	}
	m.mu.RLock()
	wsFn := m.onJobUpdated
	m.mu.RUnlock()
	if wsFn == nil {
		return
	}
	m.notifyMu.Lock()
	defer m.notifyMu.Unlock()
	current, ok := m.currentJobForNotify(job)
	if !ok || current.WorkspaceID == "" {
		return
	}
	wsFn(current)
}

func jobFromRow(r sqlcgen.Job) (Job, error) {
	runAt, err := time.Parse(time.RFC3339Nano, r.RunAt)
	if err != nil {
		return Job{}, fmt.Errorf("jobs: parse run_at %q: %w", r.RunAt, err)
	}
	createdAt, err := time.Parse(time.RFC3339Nano, r.CreatedAt)
	if err != nil {
		return Job{}, fmt.Errorf("jobs: parse created_at %q: %w", r.CreatedAt, err)
	}
	updatedAt, err := time.Parse(time.RFC3339Nano, r.UpdatedAt)
	if err != nil {
		return Job{}, fmt.Errorf("jobs: parse updated_at %q: %w", r.UpdatedAt, err)
	}
	var leaseExp *time.Time
	if r.LeaseExpiresAt.Valid && r.LeaseExpiresAt.String != "" {
		ts, err := time.Parse(time.RFC3339Nano, r.LeaseExpiresAt.String)
		if err != nil {
			return Job{}, fmt.Errorf("jobs: parse lease_expires_at %q: %w", r.LeaseExpiresAt.String, err)
		}
		utc := ts.UTC()
		leaseExp = &utc
	}
	var cancelReq *time.Time
	if r.CancelRequestedAt.Valid && r.CancelRequestedAt.String != "" {
		ts, err := time.Parse(time.RFC3339Nano, r.CancelRequestedAt.String)
		if err != nil {
			return Job{}, fmt.Errorf("jobs: parse cancel_requested_at %q: %w", r.CancelRequestedAt.String, err)
		}
		utc := ts.UTC()
		cancelReq = &utc
	}
	var clearedAt *time.Time
	if r.ClearedAt.Valid && r.ClearedAt.String != "" {
		ts, err := time.Parse(time.RFC3339Nano, r.ClearedAt.String)
		if err != nil {
			return Job{}, fmt.Errorf("jobs: parse cleared_at %q: %w", r.ClearedAt.String, err)
		}
		utc := ts.UTC()
		clearedAt = &utc
	}
	var progress json.RawMessage
	if r.ProgressJson.Valid && r.ProgressJson.String != "" {
		progress = json.RawMessage(r.ProgressJson.String)
	}
	var lastErr *string
	if r.LastError.Valid {
		s := r.LastError.String
		lastErr = &s
	}
	return Job{
		ID:                r.ID,
		WorkspaceID:       r.WorkspaceID.String,
		Pool:              Pool(r.Pool),
		Kind:              r.Kind,
		DedupeKey:         r.DedupeKey.String,
		Payload:           json.RawMessage(r.PayloadJson),
		Status:            Status(r.Status),
		Attempts:          r.Attempts,
		MaxAttempts:       r.MaxAttempts,
		RunAt:             runAt.UTC(),
		LeaseOwner:        r.LeaseOwner.String,
		LeaseExpiresAt:    leaseExp,
		Progress:          progress,
		LastError:         lastErr,
		CancelRequestedAt: cancelReq,
		ClearedAt:         clearedAt,
		CreatedAt:         createdAt.UTC(),
		UpdatedAt:         updatedAt.UTC(),
	}, nil
}

func nullString(s string) sql.NullString {
	if s == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}

// RequeueDriveS3Job retries a failed folder operation without dropping its
// durable checkpoint. The caller validates the Workspace and storage binding.
func (m *Manager) RequeueDriveS3Job(ctx context.Context, job Job) error {
	now := m.clock.Now().UTC()
	next := db.FormatTime(now)
	updated, err := m.store.WriteQueries().RequeueFailedDriveS3Job(ctx, sqlcgen.RequeueFailedDriveS3JobParams{
		ID: job.ID, WorkspaceID: nullString(job.WorkspaceID),
		ExtraAttempts: DefaultMaxAttempts, RunAt: next, UpdatedAt: next,
	})
	if err != nil {
		return err
	}
	if updated != 1 {
		return ErrJobBusy
	}
	job.Status, job.LastError, job.ClearedAt, job.RunAt, job.UpdatedAt = StatusQueued, nil, nil, now, now
	job.MaxAttempts = job.Attempts + DefaultMaxAttempts
	m.notifyUpdated(job)
	m.wakePool(job.Pool)
	return nil
}

// RunNowTx moves a queued job with this dedupe key forward to run at once,
// for a job that was scheduled for later or is waiting out a retry backoff.
// A job that is already running, or none at all, is left as it is. Its pool
// wakes after the transaction commits.
func (m *Manager) RunNowTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, dedupeKey string) error {
	now := db.FormatTime(m.clock.Now().UTC())
	rows, err := q.RunQueuedJobNowByDedupeKey(ctx, sqlcgen.RunQueuedJobNowByDedupeKeyParams{
		RunAt: now, UpdatedAt: now, WorkspaceID: nullString(workspaceID), DedupeKey: nullString(dedupeKey),
	})
	if err != nil {
		return fmt.Errorf("jobs: run now: %w", err)
	}
	m.afterCommitNotify(ctx, rows)
	return nil
}

// RunNowByKind moves any future-scheduled queued jobs for workspaceID and kind
// forward to run at once and wakes their pools after the transaction commits.
func (m *Manager) RunNowByKind(ctx context.Context, workspaceID, kind string) error {
	nowStr := db.FormatTime(m.clock.Now().UTC())
	err := m.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		sqlRows, err := q.DB().QueryContext(ctx, `UPDATE jobs
			SET run_at = ?, updated_at = ?
			WHERE COALESCE(workspace_id, '') = ? AND kind = ?
			  AND status = 'queued' AND run_at > ?
			RETURNING id, workspace_id, pool, kind, dedupe_key, payload_json,
			    status, attempts, max_attempts, run_at,
			    lease_owner, lease_expires_at, progress_json, last_error,
			    created_at, updated_at, cancel_requested_at, cleared_at`,
			nowStr, nowStr, workspaceID, kind, nowStr,
		)
		if err != nil {
			return err
		}
		var rows []sqlcgen.Job
		for sqlRows.Next() {
			var r sqlcgen.Job
			if err := sqlRows.Scan(
				&r.ID, &r.WorkspaceID, &r.Pool, &r.Kind, &r.DedupeKey, &r.PayloadJson,
				&r.Status, &r.Attempts, &r.MaxAttempts, &r.RunAt,
				&r.LeaseOwner, &r.LeaseExpiresAt, &r.ProgressJson, &r.LastError,
				&r.CreatedAt, &r.UpdatedAt, &r.CancelRequestedAt, &r.ClearedAt,
			); err != nil {
				_ = sqlRows.Close()
				return err
			}
			rows = append(rows, r)
		}
		if err := sqlRows.Err(); err != nil {
			_ = sqlRows.Close()
			return err
		}
		if err := sqlRows.Close(); err != nil {
			return err
		}
		m.afterCommitNotify(ctx, rows)
		return nil
	})
	if err != nil {
		return fmt.Errorf("jobs: run now by kind: %w", err)
	}
	return nil
}

// CancelQueuedTx cancels the queued jobs with this dedupe key. A job already
// running is left to finish; its handler must notice the work is gone.
func (m *Manager) CancelQueuedTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, dedupeKey string) error {
	rows, err := q.CancelQueuedJobsByDedupeKey(ctx, sqlcgen.CancelQueuedJobsByDedupeKeyParams{
		UpdatedAt: db.FormatTime(m.clock.Now().UTC()), WorkspaceID: nullString(workspaceID), DedupeKey: nullString(dedupeKey),
	})
	if err != nil {
		return fmt.Errorf("jobs: cancel queued: %w", err)
	}
	m.afterCommitNotify(ctx, rows)
	return nil
}

// DelayQueuedTx pushes a queued job's run_at forward for trailing-edge
// debouncing. Running jobs and jobs already scheduled at or after runAt are
// left untouched.
func (m *Manager) DelayQueuedTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, dedupeKey string, runAt time.Time) error {
	now := db.FormatTime(m.clock.Now().UTC())
	rows, err := q.DelayQueuedJobByDedupeKey(ctx, sqlcgen.DelayQueuedJobByDedupeKeyParams{
		RunAt:       db.FormatTime(runAt.UTC()),
		UpdatedAt:   now,
		WorkspaceID: nullString(workspaceID),
		DedupeKey:   nullString(dedupeKey),
	})
	if err != nil {
		return fmt.Errorf("jobs: delay queued: %w", err)
	}
	m.afterCommitNotify(ctx, rows)
	return nil
}

// RescheduleQueuedTx moves a queued job with this dedupe key to runAt (earlier
// or later). If a matching job is currently running, it returns ErrJobBusy so
// the caller can roll back cleanly without racing the active attempt. Returns
// found=false when no active job exists for the key.
func (m *Manager) RescheduleQueuedTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, dedupeKey string, runAt time.Time) (bool, error) {
	existing, err := q.GetActiveJobByDedupeKey(ctx, sqlcgen.GetActiveJobByDedupeKeyParams{
		Column1:   workspaceID,
		DedupeKey: sql.NullString{String: dedupeKey, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("jobs: check active dedupe_key: %w", err)
	}
	if Status(existing.Status) == StatusRunning {
		return true, ErrJobBusy
	}
	now := db.FormatTime(m.clock.Now().UTC())
	rows, err := q.RescheduleQueuedJobByDedupeKey(ctx, sqlcgen.RescheduleQueuedJobByDedupeKeyParams{
		RunAt:       db.FormatTime(runAt.UTC()),
		UpdatedAt:   now,
		WorkspaceID: nullString(workspaceID),
		DedupeKey:   nullString(dedupeKey),
	})
	if err != nil {
		return false, fmt.Errorf("jobs: reschedule queued: %w", err)
	}
	m.afterCommitNotify(ctx, rows)
	return len(rows) > 0, nil
}

func (m *Manager) afterCommitNotify(ctx context.Context, rows []sqlcgen.Job) {
	jobs := make([]Job, 0, len(rows))
	for _, row := range rows {
		if j, err := jobFromRow(row); err == nil {
			jobs = append(jobs, j)
		}
	}
	if len(jobs) == 0 {
		return
	}
	db.AfterCommit(ctx, func() {
		for _, j := range jobs {
			m.notifyUpdated(j)
			m.wakePool(j.Pool)
		}
	})
}

// RequestCancelActiveByKinds cancels all queued jobs and requests cooperative
// cancellation for all running jobs whose kind matches any of kinds. It returns
// wait channels that close once each currently running job in this Manager has
// finished executing and committed its terminal state to SQLite.
func (m *Manager) RequestCancelActiveByKinds(ctx context.Context, kinds ...string) ([]<-chan struct{}, error) {
	if m == nil || len(kinds) == 0 {
		return nil, nil
	}
	args := make([]any, 0, len(kinds))
	placeholders := make([]string, 0, len(kinds))
	for _, k := range kinds {
		if k == "" {
			continue
		}
		args = append(args, k)
		placeholders = append(placeholders, "?")
	}
	if len(args) == 0 {
		return nil, nil
	}

	var runningIDs []string
	query := fmt.Sprintf(
		"SELECT id FROM jobs WHERE status IN ('queued', 'running') AND kind IN (%s) ORDER BY created_at ASC, id ASC",
		strings.Join(placeholders, ", "),
	)
	err := m.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		runningIDs = runningIDs[:0]
		rows, err := q.DB().QueryContext(ctx, query, args...)
		if err != nil {
			return fmt.Errorf("jobs: list active jobs by kind for cancel: %w", err)
		}
		var jobIDs []string
		for rows.Next() {
			var jobID string
			if err := rows.Scan(&jobID); err != nil {
				_ = rows.Close()
				return fmt.Errorf("jobs: scan active job id for cancel: %w", err)
			}
			jobIDs = append(jobIDs, jobID)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return fmt.Errorf("jobs: iterate active jobs for cancel: %w", err)
		}
		if err := rows.Close(); err != nil {
			return fmt.Errorf("jobs: close active jobs for cancel: %w", err)
		}

		for _, jobID := range jobIDs {
			_, prevStatus, err := m.CancelJobTx(ctx, q, jobID)
			if errors.Is(err, ErrJobNotCancellable) || errors.Is(err, ErrJobNotFound) {
				continue
			}
			if err != nil {
				return err
			}
			if prevStatus == StatusRunning {
				runningIDs = append(runningIDs, jobID)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if len(runningIDs) == 0 {
		return nil, nil
	}

	waiters := make([]<-chan struct{}, 0, len(runningIDs))
	m.mu.RLock()
	for _, jobID := range runningIDs {
		if cur, ok := m.runningCancelFlags[jobID]; ok && cur != nil {
			waiters = append(waiters, cur.done)
		}
	}
	m.mu.RUnlock()
	return waiters, nil
}

// WaitDone blocks until every wait channel returned by RequestCancelActiveByKinds
// has closed or ctx is cancelled.
func WaitDone(ctx context.Context, waiters []<-chan struct{}) error {
	for _, ch := range waiters {
		if ch == nil {
			continue
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

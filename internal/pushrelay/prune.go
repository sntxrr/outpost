package pushrelay

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

const (
	// DefaultDeviceMaxAge is the inactivity duration after which mobile device
	// bindings are automatically pruned (90 days).
	DefaultDeviceMaxAge = 90 * 24 * time.Hour

	// DefaultInstanceMaxAge is the inactivity duration after which quiet
	// Instances (and their bindings) are automatically pruned (30 days).
	// Revoked Instance tombstones are preserved so revoked keys cannot re-enroll.
	DefaultInstanceMaxAge = 30 * 24 * time.Hour

	// DefaultPruneInterval is the default cadence for background pruning.
	DefaultPruneInterval = time.Hour
)

// PrunerConfig configures the deterministic Push Relay background pruner.
type PrunerConfig struct {
	Store          *Store
	Clock          clock.Clock
	Interval       time.Duration
	DeviceMaxAge   time.Duration
	InstanceMaxAge time.Duration
	Logger         *slog.Logger
	Metrics        *Metrics
	// OnRun, if non-nil, is invoked after each prune pass completes.
	OnRun func(PruneResult, error)
}

// Pruner runs periodic maintenance against a Push Relay Store using an
// injectable clock so both production and tests share one deterministic loop.
type Pruner struct {
	store          *Store
	clock          clock.Clock
	interval       time.Duration
	deviceMaxAge   time.Duration
	instanceMaxAge time.Duration
	logger         *slog.Logger
	metrics        *Metrics
	onRun          func(PruneResult, error)
}

// NewPruner creates a Pruner with validated defaults.
func NewPruner(cfg PrunerConfig) (*Pruner, error) {
	if cfg.Store == nil {
		return nil, errors.New("pushrelay: pruner store is required")
	}
	clk := cfg.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	interval := cfg.Interval
	if interval <= 0 {
		interval = DefaultPruneInterval
	}
	deviceMaxAge := cfg.DeviceMaxAge
	if deviceMaxAge <= 0 {
		deviceMaxAge = DefaultDeviceMaxAge
	}
	instanceMaxAge := cfg.InstanceMaxAge
	if instanceMaxAge <= 0 {
		instanceMaxAge = DefaultInstanceMaxAge
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Pruner{
		store:          cfg.Store,
		clock:          clk,
		interval:       interval,
		deviceMaxAge:   deviceMaxAge,
		instanceMaxAge: instanceMaxAge,
		logger:         logger,
		metrics:        cfg.Metrics,
		onRun:          cfg.OnRun,
	}, nil
}

// RunOnce executes a single pruning pass against the Store.
func (p *Pruner) RunOnce(ctx context.Context) (PruneResult, error) {
	res, err := p.store.Prune(ctx, p.deviceMaxAge, p.instanceMaxAge)
	if p.metrics != nil {
		p.metrics.RecordPrune(res, err)
	}
	if err != nil {
		if ctx.Err() == nil {
			p.logger.Warn("periodic prune failed", "error", err.Error())
		}
	} else if res.DevicesPruned > 0 || res.InstancesPruned > 0 || res.ChallengesPruned > 0 {
		p.logger.Info("periodic prune completed",
			"devices_pruned", res.DevicesPruned,
			"instances_pruned", res.InstancesPruned,
			"challenges_pruned", res.ChallengesPruned,
		)
	}
	if p.onRun != nil {
		p.onRun(res, err)
	}
	return res, err
}

// Start creates the ticker synchronously on the configured Clock, launches the
// background pruning loop, and returns a stop function that cancels the loop
// and waits for it to exit cleanly.
func (p *Pruner) Start(parentCtx context.Context) (stop func()) {
	ctx, cancel := context.WithCancel(parentCtx)
	ticker := p.clock.NewTicker(p.interval)
	done := make(chan struct{})

	go func() {
		defer close(done)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C():
				_, _ = p.RunOnce(ctx)
			}
		}
	}()

	var once sync.Once
	return func() {
		once.Do(func() {
			cancel()
			<-done
		})
	}
}

// Run executes the pruning loop synchronously until ctx is cancelled.
func (p *Pruner) Run(ctx context.Context) {
	ticker := p.clock.NewTicker(p.interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C():
			_, _ = p.RunOnce(ctx)
		}
	}
}

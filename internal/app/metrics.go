package app

import (
	"context"
	"fmt"
	"net"
	"net/http"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/metrics"
)

func (i *Instance) newMetricsHandler() (http.Handler, error) {
	return metrics.NewHandler(metrics.Options{
		IsReady: i.IsReady,
		Sampler: i.SystemSampler,
		QueueCounts: func(ctx context.Context) ([]jobs.QueueCounts, error) {
			mgr := i.Jobs()
			if mgr == nil {
				return nil, nil
			}
			return mgr.QueueCounts(ctx)
		},
		MCPSnapshot: func() metrics.MCPSnapshot {
			if i.mcpMetrics == nil {
				return metrics.MCPSnapshot{}
			}
			snap := i.mcpMetrics.Snapshot()
			reqs := make([]metrics.MCPRequestCount, len(snap.Requests))
			for idx, s := range snap.Requests {
				reqs[idx] = metrics.MCPRequestCount{
					Method:  s.Method,
					Outcome: s.Outcome,
					Count:   s.Count,
				}
			}
			tools := make([]metrics.MCPToolCallCount, len(snap.ToolCalls))
			for idx, s := range snap.ToolCalls {
				tools[idx] = metrics.MCPToolCallCount{
					App:     s.App,
					Tier:    s.Tier,
					Outcome: s.Outcome,
					Count:   s.Count,
				}
			}
			return metrics.MCPSnapshot{
				Requests:  reqs,
				ToolCalls: tools,
			}
		},
		MCPPendingApprovals: func(ctx context.Context) (int64, error) {
			store := i.DB()
			if store == nil {
				return 0, nil
			}
			var count int64
			err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_outbox WHERE status = 'pending_approval'`).Scan(&count)
			return count, err
		},
		Logger: logging.WithSubsystem(i.logger, "metrics"),
	})
}

// MetricsHandler returns the standalone Prometheus /metrics HTTP handler for
// this Instance so tests can scrape it directly without binding a second port.
// It is never mounted on the main HTTP router; Serve binds it on the dedicated
// metrics listener only when metrics.enabled is true.
func (i *Instance) MetricsHandler() http.Handler {
	return i.metricsHandler
}

type metricsServer struct {
	srv   *http.Server
	errCh chan error
}

func (i *Instance) newMetricsServer(cfg *config.Config) *http.Server {
	return &http.Server{
		Addr:              cfg.Metrics.ListenAddr,
		Handler:           i.metricsHandler,
		ReadHeaderTimeout: DefaultReadHeaderTimeout,
		IdleTimeout:       i.httpIdleTimeout(),
	}
}

func (i *Instance) startMetricsServer(cfg *config.Config) (*metricsServer, error) {
	if cfg == nil || !cfg.Metrics.Enabled {
		return nil, nil
	}
	ln, err := net.Listen("tcp", cfg.Metrics.ListenAddr)
	if err != nil {
		return nil, fmt.Errorf("app: listen metrics on %s: %w", cfg.Metrics.ListenAddr, err)
	}
	return i.startMetricsServerListener(cfg, ln), nil
}

func (i *Instance) startMetricsServerListener(cfg *config.Config, ln net.Listener) *metricsServer {
	srv := i.newMetricsServer(cfg)
	errCh := make(chan error, 1)
	i.logger.Info("listening for prometheus metrics", "addr", ln.Addr().String())
	go func() {
		errCh <- srv.Serve(ln)
	}()
	return &metricsServer{srv: srv, errCh: errCh}
}

func (m *metricsServer) shutdown(ctx context.Context) error {
	if m == nil {
		return nil
	}
	if err := m.srv.Shutdown(ctx); err != nil {
		_ = m.srv.Close()
		return fmt.Errorf("app: drain metrics server: %w", err)
	}
	return nil
}

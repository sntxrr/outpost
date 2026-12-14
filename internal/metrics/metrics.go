package metrics

import (
	"context"
	"log/slog"
	"math"
	"net/http"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/system"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

const scrapeReadTimeout = 5 * time.Second

// MCPRequestCount is one closed-enum sample for outpost_mcp_requests_total.
type MCPRequestCount struct {
	Method  string
	Outcome string
	Count   uint64
}

// MCPToolCallCount is one closed-enum sample for outpost_mcp_tool_calls_total.
type MCPToolCallCount struct {
	App     string
	Tier    string
	Outcome string
	Count   uint64
}

// MCPSnapshot is a point-in-time read of closed-enum in-memory MCP counters.
type MCPSnapshot struct {
	Requests  []MCPRequestCount
	ToolCalls []MCPToolCallCount
}

// Options supplies read-only runtime seams to the Prometheus metrics exporter.
// Every metric exported is strictly Instance-level and aggregate — never keyed
// by User, Workspace, client address, email address, or URL path parameter.
type Options struct {
	Version             string
	IsReady             func(context.Context) bool
	Sampler             func() *system.Sampler
	QueueCounts         func(context.Context) ([]jobs.QueueCounts, error)
	MCPSnapshot         func() MCPSnapshot
	MCPPendingApprovals func(context.Context) (int64, error)
	Logger              *slog.Logger
}

// NewHandler constructs a standalone HTTP handler that serves Prometheus
// exposition format at GET/HEAD /metrics and returns 404 for every other path.
// It uses a dedicated per-Instance registry (never Prometheus's process global)
// so parallel test Instances stay isolated.
func NewHandler(opts Options) (http.Handler, error) {
	if opts.Version == "" {
		opts.Version = version.ServerVersion
	}

	reg := prometheus.NewPedanticRegistry()
	if err := reg.Register(newCollector(opts)); err != nil {
		return nil, err
	}

	promHandler := promhttp.HandlerFor(reg, promhttp.HandlerOpts{
		ErrorHandling: promhttp.ContinueOnError,
	})

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/metrics" {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		promHandler.ServeHTTP(w, r)
	}), nil
}

type collector struct {
	version             string
	isReady             func(context.Context) bool
	sampler             func() *system.Sampler
	queueCounts         func(context.Context) ([]jobs.QueueCounts, error)
	mcpSnapshot         func() MCPSnapshot
	mcpPendingApprovals func(context.Context) (int64, error)
	logger              *slog.Logger

	buildInfo            *prometheus.Desc
	ready                *prometheus.Desc
	httpRequestsTotal    *prometheus.Desc
	httpRequestBytes     *prometheus.Desc
	httpResponseBytes    *prometheus.Desc
	syncItemsTotal       *prometheus.Desc
	syncErrorsTotal      *prometheus.Desc
	cpuSecondsTotal      *prometheus.Desc
	uptimeSeconds        *prometheus.Desc
	cpuUtilizationRatio  *prometheus.Desc
	residentMemoryBytes  *prometheus.Desc
	goHeapAllocBytes     *prometheus.Desc
	goGoroutines         *prometheus.Desc
	databaseBytes        *prometheus.Desc
	backupsBytes         *prometheus.Desc
	localStorageAvail    *prometheus.Desc
	localStorageFree     *prometheus.Desc
	localStorageTotal    *prometheus.Desc
	jobQueueJobs         *prometheus.Desc
	mcpRequestsTotal     *prometheus.Desc
	mcpToolCallsTotal    *prometheus.Desc
	mcpPendingApprovalsD *prometheus.Desc
}

func newCollector(opts Options) *collector {
	return &collector{
		version:             opts.Version,
		isReady:             opts.IsReady,
		sampler:             opts.Sampler,
		queueCounts:         opts.QueueCounts,
		mcpSnapshot:         opts.MCPSnapshot,
		mcpPendingApprovals: opts.MCPPendingApprovals,
		logger:              opts.Logger,

		buildInfo: prometheus.NewDesc(
			"outpost_build_info",
			"Build information for the running Outpost Instance.",
			[]string{"version"},
			nil,
		),
		ready: prometheus.NewDesc(
			"outpost_ready",
			"Whether the Outpost Instance is ready to serve requests (1 = ready, 0 = not ready).",
			nil,
			nil,
		),
		httpRequestsTotal: prometheus.NewDesc(
			"outpost_http_requests_total",
			"Total HTTP responses served by status class since Instance start-up.",
			[]string{"status_class"},
			nil,
		),
		httpRequestBytes: prometheus.NewDesc(
			"outpost_http_request_bytes_total",
			"Total HTTP request body bytes received since Instance start-up.",
			nil,
			nil,
		),
		httpResponseBytes: prometheus.NewDesc(
			"outpost_http_response_bytes_total",
			"Total HTTP response body bytes sent since Instance start-up.",
			nil,
			nil,
		),
		syncItemsTotal: prometheus.NewDesc(
			"outpost_sync_items_total",
			"Total background sync items processed by pillar since Instance start-up.",
			[]string{"pillar"},
			nil,
		),
		syncErrorsTotal: prometheus.NewDesc(
			"outpost_sync_errors_total",
			"Total background sync errors recorded since Instance start-up.",
			nil,
			nil,
		),
		cpuSecondsTotal: prometheus.NewDesc(
			"outpost_process_cpu_seconds_total",
			"Cumulative process CPU time (user + system) in seconds as of the latest monitoring reading.",
			nil,
			nil,
		),
		uptimeSeconds: prometheus.NewDesc(
			"outpost_uptime_seconds",
			"Elapsed Instance uptime in seconds as of the latest monitoring reading.",
			nil,
			nil,
		),
		cpuUtilizationRatio: prometheus.NewDesc(
			"outpost_process_cpu_utilization_ratio",
			"Average process processor utilization ratio (0 to 1) over the latest monitoring interval normalized to logical CPUs.",
			nil,
			nil,
		),
		residentMemoryBytes: prometheus.NewDesc(
			"outpost_process_resident_memory_bytes",
			"Process resident memory size (RSS) in bytes as of the latest monitoring reading.",
			nil,
			nil,
		),
		goHeapAllocBytes: prometheus.NewDesc(
			"outpost_go_heap_alloc_bytes",
			"Allocated Go heap memory in bytes as of the latest monitoring reading.",
			nil,
			nil,
		),
		goGoroutines: prometheus.NewDesc(
			"outpost_go_goroutines",
			"Live Go goroutine count as of the latest monitoring reading.",
			nil,
			nil,
		),
		databaseBytes: prometheus.NewDesc(
			"outpost_database_bytes",
			"On-disk size in bytes of the SQLite database including WAL and SHM files as of the latest monitoring reading.",
			nil,
			nil,
		),
		backupsBytes: prometheus.NewDesc(
			"outpost_backups_bytes",
			"Total on-disk size in bytes of files inside the backups directory as of the latest monitoring reading.",
			nil,
			nil,
		),
		localStorageAvail: prometheus.NewDesc(
			"outpost_local_storage_available",
			"Whether local filesystem free-space statistics are available (1 = available, 0 = unavailable).",
			nil,
			nil,
		),
		localStorageFree: prometheus.NewDesc(
			"outpost_local_storage_free_bytes",
			"Free bytes available on local storage as of the latest monitoring reading.",
			nil,
			nil,
		),
		localStorageTotal: prometheus.NewDesc(
			"outpost_local_storage_total_bytes",
			"Total capacity in bytes of local storage as of the latest monitoring reading.",
			nil,
			nil,
		),
		jobQueueJobs: prometheus.NewDesc(
			"outpost_job_queue_jobs",
			"Number of background jobs in each worker queue by lifecycle state.",
			[]string{"queue", "state"},
			nil,
		),
		mcpRequestsTotal: prometheus.NewDesc(
			"outpost_mcp_requests_total",
			"Total /mcp requests handled by MCP method and outcome since Instance start-up.",
			[]string{"method", "outcome"},
			nil,
		),
		mcpToolCallsTotal: prometheus.NewDesc(
			"outpost_mcp_tool_calls_total",
			"Total /mcp tool calls handled by App, permission tier, and outcome since Instance start-up.",
			[]string{"app", "tier", "outcome"},
			nil,
		),
		mcpPendingApprovalsD: prometheus.NewDesc(
			"outpost_mcp_pending_approvals",
			"Number of Mail Outbox messages currently waiting for human approval across the Instance.",
			nil,
			nil,
		),
	}
}

func (c *collector) Describe(ch chan<- *prometheus.Desc) {
	ch <- c.buildInfo
	ch <- c.ready
	ch <- c.httpRequestsTotal
	ch <- c.httpRequestBytes
	ch <- c.httpResponseBytes
	ch <- c.syncItemsTotal
	ch <- c.syncErrorsTotal
	ch <- c.cpuSecondsTotal
	ch <- c.uptimeSeconds
	ch <- c.cpuUtilizationRatio
	ch <- c.residentMemoryBytes
	ch <- c.goHeapAllocBytes
	ch <- c.goGoroutines
	ch <- c.databaseBytes
	ch <- c.backupsBytes
	ch <- c.localStorageAvail
	ch <- c.localStorageFree
	ch <- c.localStorageTotal
	ch <- c.jobQueueJobs
	ch <- c.mcpRequestsTotal
	ch <- c.mcpToolCallsTotal
	ch <- c.mcpPendingApprovalsD
}

func (c *collector) Collect(ch chan<- prometheus.Metric) {
	ctx, cancel := context.WithTimeout(context.Background(), scrapeReadTimeout)
	defer cancel()

	ch <- prometheus.MustNewConstMetric(c.buildInfo, prometheus.GaugeValue, 1, c.version)

	readyVal := 0.0
	if c.isReady != nil && c.isReady(ctx) {
		readyVal = 1.0
	}
	ch <- prometheus.MustNewConstMetric(c.ready, prometheus.GaugeValue, readyVal)

	if c.sampler != nil {
		if s := c.sampler(); s != nil {
			totals := s.Totals()
			ch <- prometheus.MustNewConstMetric(c.httpRequestsTotal, prometheus.CounterValue, float64(totals.Requests2xx), "2xx")
			ch <- prometheus.MustNewConstMetric(c.httpRequestsTotal, prometheus.CounterValue, float64(totals.Requests3xx), "3xx")
			ch <- prometheus.MustNewConstMetric(c.httpRequestsTotal, prometheus.CounterValue, float64(totals.Requests4xx), "4xx")
			ch <- prometheus.MustNewConstMetric(c.httpRequestsTotal, prometheus.CounterValue, float64(totals.Requests5xx), "5xx")
			ch <- prometheus.MustNewConstMetric(c.httpRequestsTotal, prometheus.CounterValue, float64(totals.RequestsOther), "other")
			ch <- prometheus.MustNewConstMetric(c.httpRequestBytes, prometheus.CounterValue, float64(totals.BytesIn))
			ch <- prometheus.MustNewConstMetric(c.httpResponseBytes, prometheus.CounterValue, float64(totals.BytesOut))
			ch <- prometheus.MustNewConstMetric(c.syncItemsTotal, prometheus.CounterValue, float64(totals.SyncMailItems), string(system.SyncPillarMail))
			ch <- prometheus.MustNewConstMetric(c.syncItemsTotal, prometheus.CounterValue, float64(totals.SyncCalendarItems), string(system.SyncPillarCalendar))
			ch <- prometheus.MustNewConstMetric(c.syncItemsTotal, prometheus.CounterValue, float64(totals.SyncContactsItems), string(system.SyncPillarContacts))
			ch <- prometheus.MustNewConstMetric(c.syncErrorsTotal, prometheus.CounterValue, float64(totals.SyncErrors))
			ch <- prometheus.MustNewConstMetric(c.cpuSecondsTotal, prometheus.CounterValue, totals.CPUTimeSeconds)

			if latest, ok := s.Latest(); ok {
				ch <- prometheus.MustNewConstMetric(c.uptimeSeconds, prometheus.GaugeValue, float64(latest.UptimeSeconds))
				cpuRatio := math.Round(latest.CPUPercent*100) / 10000
				ch <- prometheus.MustNewConstMetric(c.cpuUtilizationRatio, prometheus.GaugeValue, cpuRatio)
				ch <- prometheus.MustNewConstMetric(c.residentMemoryBytes, prometheus.GaugeValue, float64(latest.RSSBytes))
				ch <- prometheus.MustNewConstMetric(c.goHeapAllocBytes, prometheus.GaugeValue, float64(latest.HeapAllocBytes))
				ch <- prometheus.MustNewConstMetric(c.goGoroutines, prometheus.GaugeValue, float64(latest.Goroutines))
				ch <- prometheus.MustNewConstMetric(c.databaseBytes, prometheus.GaugeValue, float64(latest.DatabaseBytes))
				ch <- prometheus.MustNewConstMetric(c.backupsBytes, prometheus.GaugeValue, float64(latest.BackupsBytes))
				if latest.LocalStorageAvailable {
					ch <- prometheus.MustNewConstMetric(c.localStorageAvail, prometheus.GaugeValue, 1)
					ch <- prometheus.MustNewConstMetric(c.localStorageFree, prometheus.GaugeValue, float64(latest.LocalFreeBytes))
					ch <- prometheus.MustNewConstMetric(c.localStorageTotal, prometheus.GaugeValue, float64(latest.LocalTotalBytes))
				} else {
					ch <- prometheus.MustNewConstMetric(c.localStorageAvail, prometheus.GaugeValue, 0)
				}
			}
		}
	}

	if c.mcpSnapshot != nil {
		snap := c.mcpSnapshot()
		for _, sample := range snap.Requests {
			ch <- prometheus.MustNewConstMetric(c.mcpRequestsTotal, prometheus.CounterValue, float64(sample.Count), sample.Method, sample.Outcome)
		}
		for _, sample := range snap.ToolCalls {
			ch <- prometheus.MustNewConstMetric(c.mcpToolCallsTotal, prometheus.CounterValue, float64(sample.Count), sample.App, sample.Tier, sample.Outcome)
		}
	}

	if c.mcpPendingApprovals != nil {
		pending, err := c.mcpPendingApprovals(ctx)
		if err != nil {
			if c.logger != nil {
				c.logger.WarnContext(ctx, "prometheus scrape failed to read MCP pending approvals count", "error", err)
			}
		} else {
			ch <- prometheus.MustNewConstMetric(c.mcpPendingApprovalsD, prometheus.GaugeValue, float64(pending))
		}
	}

	if c.queueCounts != nil {
		counts, err := c.queueCounts(ctx)
		if err != nil {
			if c.logger != nil {
				c.logger.WarnContext(ctx, "prometheus scrape failed to read job queue counts", "error", err)
			}
			return
		}
		for _, qc := range counts {
			queue := string(qc.Queue)
			if queue == "" {
				continue
			}
			ch <- prometheus.MustNewConstMetric(c.jobQueueJobs, prometheus.GaugeValue, float64(qc.Queued), queue, string(jobs.StatusQueued))
			ch <- prometheus.MustNewConstMetric(c.jobQueueJobs, prometheus.GaugeValue, float64(qc.Running), queue, string(jobs.StatusRunning))
			ch <- prometheus.MustNewConstMetric(c.jobQueueJobs, prometheus.GaugeValue, float64(qc.Failed), queue, string(jobs.StatusFailed))
			ch <- prometheus.MustNewConstMetric(c.jobQueueJobs, prometheus.GaugeValue, float64(qc.Cancelled), queue, string(jobs.StatusCancelled))
			ch <- prometheus.MustNewConstMetric(c.jobQueueJobs, prometheus.GaugeValue, float64(qc.Succeeded), queue, string(jobs.StatusSucceeded))
		}
	}
}

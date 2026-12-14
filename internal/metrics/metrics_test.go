package metrics_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil/promlint"
	dto "github.com/prometheus/client_model/go"
	"github.com/prometheus/common/expfmt"
	"github.com/prometheus/common/model"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/metrics"
	"github.com/tumbleweedlabs/outpost/internal/system"
)

func parseMetrics(t *testing.T, body []byte) map[string]*dto.MetricFamily {
	t.Helper()
	parser := expfmt.NewTextParser(model.UTF8Validation)
	families, err := parser.TextToMetricFamilies(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("parse Prometheus exposition format: %v\n%s", err, body)
	}
	return families
}

func metricValue(t *testing.T, families map[string]*dto.MetricFamily, name string, wantLabels map[string]string) float64 {
	t.Helper()
	mf, ok := families[name]
	if !ok {
		t.Fatalf("missing metric family %q", name)
	}
	for _, m := range mf.GetMetric() {
		if len(m.GetLabel()) != len(wantLabels) {
			continue
		}
		matched := true
		for _, lp := range m.GetLabel() {
			if wantLabels[lp.GetName()] != lp.GetValue() {
				matched = false
				break
			}
		}
		if !matched {
			continue
		}
		switch mf.GetType() {
		case dto.MetricType_COUNTER:
			return m.GetCounter().GetValue()
		case dto.MetricType_GAUGE:
			return m.GetGauge().GetValue()
		default:
			t.Fatalf("unsupported metric type %v for %q", mf.GetType(), name)
		}
	}
	t.Fatalf("metric %q with labels %v not found", name, wantLabels)
	return 0
}

func TestHandlerExportsTotalsGaugesAndJobQueueDepths(t *testing.T) {
	t.Parallel()

	start := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	counters := system.NewCounters()

	cpuTime := 10 * time.Second
	rss := int64(64 << 20)
	sampler := system.NewSampler(system.SamplerOptions{
		Clock:     fc,
		StartedAt: start,
		Counters:  counters,
		ProcessReader: func() (system.ProcessStats, error) {
			return system.ProcessStats{CPUTime: cpuTime, RSSBytes: rss, NumCPU: 2}, nil
		},
		RuntimeReader: func() system.RuntimeStats {
			return system.RuntimeStats{HeapAllocBytes: 12 << 20, Goroutines: 42}
		},
		DiskReader: func() system.DiskStats {
			return system.DiskStats{
				DatabaseBytes: 8 << 20,
				BackupsBytes:  32 << 20,
				LocalStorage: system.LocalStorageSpace{
					Available:  true,
					FreeBytes:  80 << 30,
					TotalBytes: 100 << 30,
				},
			}
		},
	})
	sampler.SampleNow()

	// Advance one minute and record traffic + sync activity + CPU delta.
	fc.Advance(time.Minute)
	cpuTime = 16 * time.Second // 6s across 2 CPUs in 60s = 5% = 0.05 ratio
	counters.RecordRequestStatus(http.StatusOK)
	counters.RecordRequestStatus(http.StatusCreated)
	counters.RecordRequestStatus(http.StatusFound)
	counters.RecordRequestStatus(http.StatusNotFound)
	counters.RecordRequestStatus(http.StatusInternalServerError)
	counters.RecordRequestStatus(http.StatusSwitchingProtocols)
	counters.AddBytesIn(1234)
	counters.AddBytesOut(5678)
	counters.AddSyncItems(system.SyncPillarMail, 7)
	counters.AddSyncItems(system.SyncPillarCalendar, 3)
	counters.AddSyncItems(system.SyncPillarContacts, 2)
	counters.AddSyncErrors(1)
	sampler.SampleNow()

	h, err := metrics.NewHandler(metrics.Options{
		Version: "1.0.0-test",
		IsReady: func(context.Context) bool { return true },
		Sampler: func() *system.Sampler { return sampler },
		QueueCounts: func(context.Context) ([]jobs.QueueCounts, error) {
			return []jobs.QueueCounts{
				{Queue: jobs.PoolIO, Queued: 4, Running: 1, Failed: 2, Cancelled: 1, Succeeded: 9},
				{Queue: jobs.PoolMaintenance, Queued: 1, Running: 0, Failed: 0, Cancelled: 0, Succeeded: 5},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewHandler: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("GET /metrics status = %d, want 200: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/plain") {
		t.Fatalf("Content-Type = %q, want text/plain...", ct)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}

	raw := rec.Body.Bytes()

	// Every emitted metric must pass Prometheus's official linter with zero issues.
	problems, err := promlint.New(bytes.NewReader(raw)).Lint()
	if err != nil {
		t.Fatalf("promlint error: %v", err)
	}
	if len(problems) > 0 {
		t.Fatalf("promlint reported issues: %+v\n%s", problems, raw)
	}

	families := parseMetrics(t, raw)

	// Verify strict label allowlist: no User, Workspace, address, or path labels.
	allowedLabels := map[string]bool{
		"version":      true,
		"status_class": true,
		"pillar":       true,
		"queue":        true,
		"state":        true,
	}
	for name, mf := range families {
		for _, m := range mf.GetMetric() {
			for _, lp := range m.GetLabel() {
				if !allowedLabels[lp.GetName()] {
					t.Errorf("metric %q has disallowed label %q=%q", name, lp.GetName(), lp.GetValue())
				}
			}
		}
	}

	// Verify counters and gauges match Sampler.Totals(), Sampler.Latest(), and QueueCounts.
	if got := metricValue(t, families, "outpost_build_info", map[string]string{"version": "1.0.0-test"}); got != 1 {
		t.Errorf("outpost_build_info = %v, want 1", got)
	}
	if got := metricValue(t, families, "outpost_ready", nil); got != 1 {
		t.Errorf("outpost_ready = %v, want 1", got)
	}
	if got := metricValue(t, families, "outpost_http_requests_total", map[string]string{"status_class": "2xx"}); got != 2 {
		t.Errorf("http 2xx = %v, want 2", got)
	}
	if got := metricValue(t, families, "outpost_http_requests_total", map[string]string{"status_class": "3xx"}); got != 1 {
		t.Errorf("http 3xx = %v, want 1", got)
	}
	if got := metricValue(t, families, "outpost_http_requests_total", map[string]string{"status_class": "4xx"}); got != 1 {
		t.Errorf("http 4xx = %v, want 1", got)
	}
	if got := metricValue(t, families, "outpost_http_requests_total", map[string]string{"status_class": "5xx"}); got != 1 {
		t.Errorf("http 5xx = %v, want 1", got)
	}
	if got := metricValue(t, families, "outpost_http_requests_total", map[string]string{"status_class": "other"}); got != 1 {
		t.Errorf("http other = %v, want 1", got)
	}
	if got := metricValue(t, families, "outpost_http_request_bytes_total", nil); got != 1234 {
		t.Errorf("bytes_in = %v, want 1234", got)
	}
	if got := metricValue(t, families, "outpost_http_response_bytes_total", nil); got != 5678 {
		t.Errorf("bytes_out = %v, want 5678", got)
	}
	if got := metricValue(t, families, "outpost_sync_items_total", map[string]string{"pillar": "mail"}); got != 7 {
		t.Errorf("sync mail = %v, want 7", got)
	}
	if got := metricValue(t, families, "outpost_sync_items_total", map[string]string{"pillar": "calendar"}); got != 3 {
		t.Errorf("sync calendar = %v, want 3", got)
	}
	if got := metricValue(t, families, "outpost_sync_items_total", map[string]string{"pillar": "contacts"}); got != 2 {
		t.Errorf("sync contacts = %v, want 2", got)
	}
	if got := metricValue(t, families, "outpost_sync_errors_total", nil); got != 1 {
		t.Errorf("sync errors = %v, want 1", got)
	}
	if got := metricValue(t, families, "outpost_process_cpu_seconds_total", nil); got != 16 {
		t.Errorf("cpu seconds = %v, want 16", got)
	}
	if got := metricValue(t, families, "outpost_uptime_seconds", nil); got != 60 {
		t.Errorf("uptime = %v, want 60", got)
	}
	if got := metricValue(t, families, "outpost_process_cpu_utilization_ratio", nil); got != 0.05 {
		t.Errorf("cpu ratio = %v, want 0.05", got)
	}
	if got := metricValue(t, families, "outpost_process_resident_memory_bytes", nil); got != float64(64<<20) {
		t.Errorf("rss = %v, want %d", got, 64<<20)
	}
	if got := metricValue(t, families, "outpost_go_heap_alloc_bytes", nil); got != float64(12<<20) {
		t.Errorf("heap = %v, want %d", got, 12<<20)
	}
	if got := metricValue(t, families, "outpost_go_goroutines", nil); got != 42 {
		t.Errorf("goroutines = %v, want 42", got)
	}
	if got := metricValue(t, families, "outpost_database_bytes", nil); got != float64(8<<20) {
		t.Errorf("db bytes = %v, want %d", got, 8<<20)
	}
	if got := metricValue(t, families, "outpost_backups_bytes", nil); got != float64(32<<20) {
		t.Errorf("backups bytes = %v, want %d", got, 32<<20)
	}
	if got := metricValue(t, families, "outpost_local_storage_available", nil); got != 1 {
		t.Errorf("local storage available = %v, want 1", got)
	}
	if got := metricValue(t, families, "outpost_local_storage_free_bytes", nil); got != float64(80<<30) {
		t.Errorf("local storage free = %v, want %d", got, 80<<30)
	}
	if got := metricValue(t, families, "outpost_local_storage_total_bytes", nil); got != float64(100<<30) {
		t.Errorf("local storage total = %v, want %d", got, 100<<30)
	}
	if got := metricValue(t, families, "outpost_job_queue_jobs", map[string]string{"queue": "io", "state": "queued"}); got != 4 {
		t.Errorf("io queued = %v, want 4", got)
	}
	if got := metricValue(t, families, "outpost_job_queue_jobs", map[string]string{"queue": "io", "state": "running"}); got != 1 {
		t.Errorf("io running = %v, want 1", got)
	}
	if got := metricValue(t, families, "outpost_job_queue_jobs", map[string]string{"queue": "io", "state": "failed"}); got != 2 {
		t.Errorf("io failed = %v, want 2", got)
	}
	if got := metricValue(t, families, "outpost_job_queue_jobs", map[string]string{"queue": "maintenance", "state": "succeeded"}); got != 5 {
		t.Errorf("maintenance succeeded = %v, want 5", got)
	}
}

func TestHandlerMethodsPathsAndGracefulDegradation(t *testing.T) {
	t.Parallel()

	// Unavailable local storage and failing QueueCounts must still return 200
	// without emitting bogus 0-byte local storage gauges.
	sampler := system.NewSampler(system.SamplerOptions{
		DiskReader: func() system.DiskStats {
			return system.DiskStats{LocalStorage: system.LocalStorageSpace{Available: false}}
		},
	})
	sampler.SampleNow()

	h, err := metrics.NewHandler(metrics.Options{
		Version: "1.0.0-test",
		IsReady: func(context.Context) bool { return false },
		Sampler: func() *system.Sampler { return sampler },
		QueueCounts: func(context.Context) ([]jobs.QueueCounts, error) {
			return nil, errors.New("reader temporarily unavailable")
		},
	})
	if err != nil {
		t.Fatalf("NewHandler: %v", err)
	}

	// Non-/metrics paths return 404.
	for _, path := range []string{"/", "/healthz", "/metrics/extra", "/api/v1/meta"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusNotFound {
			t.Errorf("GET %s status = %d, want 404", path, rec.Code)
		}
	}

	// Non-GET/HEAD methods on /metrics return 405.
	recPost := httptest.NewRecorder()
	h.ServeHTTP(recPost, httptest.NewRequest(http.MethodPost, "/metrics", nil))
	if recPost.Code != http.StatusMethodNotAllowed || recPost.Header().Get("Allow") != "GET, HEAD" {
		t.Errorf("POST /metrics = %d Allow=%q, want 405 Allow=GET, HEAD", recPost.Code, recPost.Header().Get("Allow"))
	}

	// HEAD /metrics returns 200.
	recHead := httptest.NewRecorder()
	h.ServeHTTP(recHead, httptest.NewRequest(http.MethodHead, "/metrics", nil))
	if recHead.Code != http.StatusOK {
		t.Errorf("HEAD /metrics status = %d, want 200", recHead.Code)
	}

	// GET /metrics degrades gracefully when local storage is unavailable or QueueCounts fails.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /metrics status = %d, want 200", rec.Code)
	}
	body, _ := io.ReadAll(rec.Body)
	families := parseMetrics(t, body)
	if got := metricValue(t, families, "outpost_ready", nil); got != 0 {
		t.Errorf("outpost_ready = %v, want 0", got)
	}
	if got := metricValue(t, families, "outpost_local_storage_available", nil); got != 0 {
		t.Errorf("outpost_local_storage_available = %v, want 0", got)
	}
	if _, ok := families["outpost_local_storage_free_bytes"]; ok {
		t.Errorf("did not expect outpost_local_storage_free_bytes when local storage is unavailable")
	}
	if _, ok := families["outpost_job_queue_jobs"]; ok {
		t.Errorf("did not expect outpost_job_queue_jobs when QueueCounts failed")
	}
}

func TestHandlerBeforeStartNilDependencies(t *testing.T) {
	t.Parallel()

	h, err := metrics.NewHandler(metrics.Options{Version: "1.0.0-test"})
	if err != nil {
		t.Fatalf("NewHandler: %v", err)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /metrics before start status = %d, want 200", rec.Code)
	}
	families := parseMetrics(t, rec.Body.Bytes())
	if got := metricValue(t, families, "outpost_build_info", map[string]string{"version": "1.0.0-test"}); got != 1 {
		t.Errorf("outpost_build_info = %v, want 1", got)
	}
	if got := metricValue(t, families, "outpost_ready", nil); got != 0 {
		t.Errorf("outpost_ready = %v, want 0", got)
	}
}

func TestHandlerExportsClosedEnumMCPMetricsAndPassesPromlint(t *testing.T) {
	t.Parallel()

	h, err := metrics.NewHandler(metrics.Options{
		Version: "1.0.0-test",
		IsReady: func(context.Context) bool { return true },
		MCPSnapshot: func() metrics.MCPSnapshot {
			return metrics.MCPSnapshot{
				Requests: []metrics.MCPRequestCount{
					{Method: "initialize", Outcome: "ok", Count: 2},
					{Method: "tools/call", Outcome: "denied", Count: 1},
				},
				ToolCalls: []metrics.MCPToolCallCount{
					{App: "cross_app", Tier: "read", Outcome: "ok", Count: 4},
					{App: "notes", Tier: "write", Outcome: "denied", Count: 1},
				},
			}
		},
		MCPPendingApprovals: func(context.Context) (int64, error) { return 3, nil },
	})
	if err != nil {
		t.Fatalf("NewHandler: %v", err)
	}

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /metrics status = %d, want 200", rec.Code)
	}
	body := rec.Body.Bytes()

	problems, err := promlint.New(bytes.NewReader(body)).Lint()
	if err != nil {
		t.Fatalf("promlint: %v", err)
	}
	if len(problems) > 0 {
		t.Fatalf("promlint reported problems: %+v", problems)
	}

	families := parseMetrics(t, body)
	if got := metricValue(t, families, "outpost_mcp_requests_total", map[string]string{"method": "initialize", "outcome": "ok"}); got != 2 {
		t.Errorf("outpost_mcp_requests_total{initialize,ok} = %v, want 2", got)
	}
	if got := metricValue(t, families, "outpost_mcp_requests_total", map[string]string{"method": "tools/call", "outcome": "denied"}); got != 1 {
		t.Errorf("outpost_mcp_requests_total{tools/call,denied} = %v, want 1", got)
	}
	if got := metricValue(t, families, "outpost_mcp_tool_calls_total", map[string]string{"app": "cross_app", "tier": "read", "outcome": "ok"}); got != 4 {
		t.Errorf("outpost_mcp_tool_calls_total{cross_app,read,ok} = %v, want 4", got)
	}
	if got := metricValue(t, families, "outpost_mcp_tool_calls_total", map[string]string{"app": "notes", "tier": "write", "outcome": "denied"}); got != 1 {
		t.Errorf("outpost_mcp_tool_calls_total{notes,write,denied} = %v, want 1", got)
	}
	if got := metricValue(t, families, "outpost_mcp_pending_approvals", nil); got != 3 {
		t.Errorf("outpost_mcp_pending_approvals = %v, want 3", got)
	}
}

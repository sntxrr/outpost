package mcp

import (
	"slices"
	"strings"
	"sync"
)

// Closed-enum outcome values for outpost_mcp_requests_total and
// outpost_mcp_tool_calls_total.
const (
	OutcomeOK           = "ok"
	OutcomeDenied       = "denied"
	OutcomeError        = "error"
	OutcomeUnauthorized = "unauthorized"
	OutcomeForbidden    = "forbidden"
	OutcomeRateLimited  = "rate_limited"
	OutcomeNotFound     = "not_found"
)

// RequestMetricSample is one closed-enum series of outpost_mcp_requests_total.
type RequestMetricSample struct {
	Method  string
	Outcome string
	Count   uint64
}

// ToolCallMetricSample is one closed-enum series of outpost_mcp_tool_calls_total.
type ToolCallMetricSample struct {
	App     string
	Tier    string
	Outcome string
	Count   uint64
}

// MetricsSnapshot is a point-in-time copy of in-memory MCP counters for the
// Prometheus metrics exporter.
type MetricsSnapshot struct {
	Requests  []RequestMetricSample
	ToolCalls []ToolCallMetricSample
}

type reqMetricKey struct {
	method  string
	outcome string
}

type toolMetricKey struct {
	app     string
	tier    string
	outcome string
}

// Metrics tracks closed-enum in-memory counters for /mcp requests and tool
// calls without touching SQLite. Every Instance owns a dedicated Metrics value
// so parallel test Instances stay isolated.
type Metrics struct {
	mu        sync.Mutex
	requests  map[reqMetricKey]uint64
	toolCalls map[toolMetricKey]uint64
}

// NewMetrics constructs an empty per-Instance MCP metrics recorder.
func NewMetrics() *Metrics {
	return &Metrics{
		requests:  make(map[reqMetricKey]uint64),
		toolCalls: make(map[toolMetricKey]uint64),
	}
}

// RecordRequest increments outpost_mcp_requests_total{method,outcome} after
// clamping both labels to closed enums.
func (m *Metrics) RecordRequest(method, outcome string) {
	if m == nil {
		return
	}
	k := reqMetricKey{
		method:  normalizeMetricMethod(method),
		outcome: normalizeRequestOutcome(outcome),
	}
	m.mu.Lock()
	m.requests[k]++
	m.mu.Unlock()
}

// RecordToolCall increments outpost_mcp_tool_calls_total{app,tier,outcome}
// after clamping all three labels to closed enums.
func (m *Metrics) RecordToolCall(app, tier, outcome string) {
	if m == nil {
		return
	}
	k := toolMetricKey{
		app:     normalizeMetricApp(app),
		tier:    normalizeMetricTier(tier),
		outcome: normalizeToolOutcome(outcome),
	}
	m.mu.Lock()
	m.toolCalls[k]++
	m.mu.Unlock()
}

// Snapshot returns a deterministically ordered copy of all recorded counters.
func (m *Metrics) Snapshot() MetricsSnapshot {
	if m == nil {
		return MetricsSnapshot{}
	}
	m.mu.Lock()
	reqs := make([]RequestMetricSample, 0, len(m.requests))
	for k, v := range m.requests {
		reqs = append(reqs, RequestMetricSample{
			Method:  k.method,
			Outcome: k.outcome,
			Count:   v,
		})
	}
	tools := make([]ToolCallMetricSample, 0, len(m.toolCalls))
	for k, v := range m.toolCalls {
		tools = append(tools, ToolCallMetricSample{
			App:     k.app,
			Tier:    k.tier,
			Outcome: k.outcome,
			Count:   v,
		})
	}
	m.mu.Unlock()

	slices.SortFunc(reqs, func(a, b RequestMetricSample) int {
		if c := strings.Compare(a.Method, b.Method); c != 0 {
			return c
		}
		return strings.Compare(a.Outcome, b.Outcome)
	})
	slices.SortFunc(tools, func(a, b ToolCallMetricSample) int {
		if c := strings.Compare(a.App, b.App); c != 0 {
			return c
		}
		if c := strings.Compare(a.Tier, b.Tier); c != 0 {
			return c
		}
		return strings.Compare(a.Outcome, b.Outcome)
	})
	return MetricsSnapshot{
		Requests:  reqs,
		ToolCalls: tools,
	}
}

func normalizeMetricMethod(raw string) string {
	switch strings.TrimSpace(raw) {
	case "initialize", "server/discover", "subscriptions/listen", "tools/list", "tools/call", "ping", "notifications/initialized":
		return strings.TrimSpace(raw)
	default:
		return "other"
	}
}

func normalizeRequestOutcome(raw string) string {
	switch strings.TrimSpace(raw) {
	case OutcomeOK, OutcomeDenied, OutcomeError, OutcomeUnauthorized, OutcomeForbidden, OutcomeRateLimited, OutcomeNotFound:
		return strings.TrimSpace(raw)
	default:
		return OutcomeError
	}
}

func normalizeMetricApp(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "cross_app":
		return "cross_app"
	case "mail", "email":
		return "mail"
	case "drive":
		return "drive"
	case "notes":
		return "notes"
	case "calendar":
		return "calendar"
	case "contacts":
		return "contacts"
	case "tasks":
		return "tasks"
	default:
		return "unknown"
	}
}

func normalizeMetricTier(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "read", "write", "delete", "send":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return "unknown"
	}
}

func normalizeToolOutcome(raw string) string {
	switch strings.TrimSpace(raw) {
	case OutcomeOK, OutcomeDenied, OutcomeError:
		return strings.TrimSpace(raw)
	default:
		return OutcomeError
	}
}

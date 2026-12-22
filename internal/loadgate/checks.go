package loadgate

import (
	"errors"
	"fmt"
	"time"
)

// Limits are the fixed ADR-0017 thresholds. They do not depend on the runner.
type Limits struct {
	// IdleRSSBytes is the most resident memory an idle Instance may hold.
	IdleRSSBytes int64
	// ColdStartMedian is the bound the median of the timed starts must stay under.
	ColdStartMedian time.Duration
	// MinLatencySamples is the fewest list and the fewest search requests,
	// each, that a P95 is taken from.
	MinLatencySamples int
}

// DefaultLimits returns ADR-0017's targets: 85 MB (decimal) of idle RSS and a
// sub-second cold start, with P95s taken from at least 200 requests each.
func DefaultLimits() Limits {
	return Limits{IdleRSSBytes: 85 * 1000 * 1000, ColdStartMedian: time.Second, MinLatencySamples: 200}
}

// LatencySummary describes one group of timed requests.
type LatencySummary struct {
	Samples     int                `json:"samples"`
	P50MS       float64            `json:"p50_ms"`
	P95MS       float64            `json:"p95_ms"`
	MaxMS       float64            `json:"max_ms"`
	EndpointP95 map[string]float64 `json:"endpoint_p95_ms,omitempty"`
}

// ActivityResult records whether one concurrent load activity did its work.
type ActivityResult struct {
	Done   bool   `json:"done"`
	Detail string `json:"detail,omitempty"`
	Error  string `json:"error,omitempty"`
}

// Results is everything one gate run measured. It is written as JSON so a
// release run's numbers survive as an artifact.
type Results struct {
	Runner     string    `json:"runner"`
	Commit     string    `json:"commit,omitempty"`
	GOOS       string    `json:"goos"`
	GOARCH     string    `json:"goarch"`
	StartedAt  time.Time `json:"started_at"`
	FinishedAt time.Time `json:"finished_at"`

	Seed map[string]int `json:"seed"`

	ColdStartsMS      []float64 `json:"cold_starts_ms"`
	ColdStartMedianMS float64   `json:"cold_start_median_ms"`

	IdleRSSBytes     int64   `json:"idle_rss_bytes"`
	IdleRSSMB        float64 `json:"idle_rss_mb"`
	IdleWaitMS       float64 `json:"idle_wait_ms"`
	PostLoadRSSBytes int64   `json:"post_load_rss_bytes"`

	List   LatencySummary `json:"list"`
	Search LatencySummary `json:"search"`

	MailSync ActivityResult `json:"mail_sync"`
	Upload   ActivityResult `json:"upload"`
	FanOut   ActivityResult `json:"fan_out"`
	// ConcurrentMS is how long the mail sync and the upload were both in
	// flight. Latency samples are taken only while one of them runs.
	ConcurrentMS float64 `json:"concurrent_ms"`

	BusyErrors     int      `json:"busy_errors"`
	BusyLines      []string `json:"busy_lines,omitempty"`
	HTTPErrors     int      `json:"http_errors"`
	HTTPErrorLines []string `json:"http_error_lines,omitempty"`
	FailedJobs     int64    `json:"failed_jobs"`
	// JobRetries counts jobs that failed an attempt and were queued again.
	JobRetries    int      `json:"job_retries"`
	JobRetryLines []string `json:"job_retry_lines,omitempty"`

	Budgets       *Budgets       `json:"budgets,omitempty"`
	BudgetError   string         `json:"budget_error,omitempty"`
	BaselineEntry RunnerBaseline `json:"baseline_entry"`

	Checks []Check `json:"checks"`
	Pass   bool    `json:"pass"`
}

// Check is one pass/fail assertion.
type Check struct {
	Name   string `json:"name"`
	Pass   bool   `json:"pass"`
	Detail string `json:"detail"`
}

// Evaluate fills r.Checks and r.Pass. budgetErr is the reason budgets is nil;
// a missing baseline fails both latency checks rather than skipping them.
func Evaluate(r *Results, limits Limits, budgets *Budgets, budgetErr error) {
	var checks []Check
	add := func(name string, pass bool, format string, args ...any) {
		checks = append(checks, Check{Name: name, Pass: pass, Detail: fmt.Sprintf(format, args...)})
	}

	add("busy_errors", r.BusyErrors == 0, "%d SQLITE_BUSY or database-locked log lines or database-error job retries (want 0)", r.BusyErrors)
	add("http_errors", r.HTTPErrors == 0, "%d failed requests during the gate (want 0)", r.HTTPErrors)
	add("failed_jobs", r.FailedJobs == 0, "%d background jobs failed during the gate (want 0)", r.FailedJobs)

	idleLimitMB := float64(limits.IdleRSSBytes) / 1e6
	add("idle_memory", r.IdleRSSBytes > 0 && r.IdleRSSBytes <= limits.IdleRSSBytes,
		"idle RSS %.1f MB (limit %.0f MB)", float64(r.IdleRSSBytes)/1e6, idleLimitMB)

	coldLimitMS := millis(limits.ColdStartMedian)
	add("cold_start", len(r.ColdStartsMS) > 0 && r.ColdStartMedianMS < coldLimitMS,
		"median of %d starts %.0f ms (limit under %.0f ms)", len(r.ColdStartsMS), r.ColdStartMedianMS, coldLimitMS)

	for _, activity := range []struct {
		name   string
		result ActivityResult
	}{{"mail_sync", r.MailSync}, {"resumable_upload", r.Upload}, {"event_fan_out", r.FanOut}} {
		detail := activity.result.Detail
		if activity.result.Error != "" {
			detail = activity.result.Error
		}
		add(activity.name, activity.result.Done && activity.result.Error == "", "%s", detail)
	}
	add("concurrent_load", r.ConcurrentMS > 0,
		"mail sync and the upload were in flight together for %.0f ms (want more than 0)", r.ConcurrentMS)
	add("latency_samples", r.List.Samples >= limits.MinLatencySamples && r.Search.Samples >= limits.MinLatencySamples,
		"%d list and %d search requests while the load ran (want at least %d each)",
		r.List.Samples, r.Search.Samples, limits.MinLatencySamples)

	switch {
	case budgets != nil:
		add("list_p95", r.List.Samples > 0 && r.List.P95MS <= budgets.ListP95MS,
			"P95 %.1f ms over %d requests (budget %.1f ms)", r.List.P95MS, r.List.Samples, budgets.ListP95MS)
		add("search_p95", r.Search.Samples > 0 && r.Search.P95MS <= budgets.SearchP95MS,
			"P95 %.1f ms over %d requests (budget %.1f ms)", r.Search.P95MS, r.Search.Samples, budgets.SearchP95MS)
	default:
		reason := "no latency budget"
		if budgetErr != nil {
			reason = budgetErr.Error()
		}
		if errors.Is(budgetErr, ErrNoBaseline) {
			reason += "; record one with -record on this runner type"
		}
		add("list_p95", false, "P95 %.1f ms: %s", r.List.P95MS, reason)
		add("search_p95", false, "P95 %.1f ms: %s", r.Search.P95MS, reason)
	}

	r.Checks = checks
	r.Pass = true
	for _, c := range checks {
		if !c.Pass {
			r.Pass = false
		}
	}
}

// FailedBesidesLatency names the failed checks other than the two P95
// budgets. A run that fails any of them must not become a baseline.
func (r *Results) FailedBesidesLatency() []string {
	var names []string
	for _, c := range r.Checks {
		if !c.Pass && c.Name != "list_p95" && c.Name != "search_p95" {
			names = append(names, c.Name)
		}
	}
	return names
}

package loadgate

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func ms(n float64) time.Duration { return time.Duration(n * float64(time.Millisecond)) }

func TestPercentileAndMedian(t *testing.T) {
	samples := make([]time.Duration, 0, 100)
	for i := 100; i >= 1; i-- {
		samples = append(samples, ms(float64(i)))
	}
	original := slices.Clone(samples)

	if got := Percentile(samples, 95); got != ms(95) {
		t.Fatalf("P95 = %v, want 95ms", got)
	}
	if got := Percentile(samples, 100); got != ms(100) {
		t.Fatalf("P100 = %v, want 100ms", got)
	}
	if got := Percentile(samples[:1], 95); got != ms(100) {
		t.Fatalf("P95 of one sample = %v, want 100ms", got)
	}
	if got := Percentile(nil, 95); got != 0 {
		t.Fatalf("P95 of none = %v, want 0", got)
	}
	if !slices.Equal(samples, original) {
		t.Fatal("Percentile reordered its input")
	}

	if got := Median([]time.Duration{ms(900), ms(300), ms(500), ms(400), ms(1200)}); got != ms(500) {
		t.Fatalf("median of five = %v, want 500ms", got)
	}
	if got := Median([]time.Duration{ms(4), ms(1), ms(3), ms(2)}); got != ms(2.5) {
		t.Fatalf("median of four = %v, want 2.5ms", got)
	}
}

func TestBaselineBudgetsAndRecord(t *testing.T) {
	path := filepath.Join(t.TempDir(), "baseline.json")
	if err := os.WriteFile(path, []byte(`{
  "headroom": 1.5,
  "min_headroom_ms": 10,
  "runners": {"ci": {"recorded_at": "2026-12-01T00:00:00Z", "list_p95_ms": 40, "search_p95_ms": 8}}
}`), 0o644); err != nil {
		t.Fatal(err)
	}
	b, err := LoadBaseline(path)
	if err != nil {
		t.Fatal(err)
	}
	got, err := b.Budgets("ci")
	if err != nil {
		t.Fatal(err)
	}
	// 40 x 1.5 = 60 beats 40 + 10; 8 + 10 = 18 beats 8 x 1.5.
	if got.ListP95MS != 60 || got.SearchP95MS != 18 {
		t.Fatalf("budgets = %+v, want list 60 and search 18", got)
	}

	if _, err := b.Budgets("laptop"); !errors.Is(err, ErrNoBaseline) {
		t.Fatalf("missing runner error = %v, want ErrNoBaseline", err)
	}

	b.Record("laptop", RunnerBaseline{RecordedAt: "2026-12-02T00:00:00Z", ListP95MS: 5, SearchP95MS: 7})
	if err := b.Save(path); err != nil {
		t.Fatal(err)
	}
	reloaded, err := LoadBaseline(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := reloaded.Budgets("laptop"); err != nil {
		t.Fatalf("recorded runner has no budget: %v", err)
	}
	if _, err := reloaded.Budgets("ci"); err != nil {
		t.Fatalf("recording one runner dropped another: %v", err)
	}

	if err := os.WriteFile(path, []byte(`{"headroom": 0.9, "runners": {}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadBaseline(path); err == nil {
		t.Fatal("headroom under 1 was accepted")
	}
}

func TestRepoBaselineLoads(t *testing.T) {
	b, err := LoadBaseline("baseline.json")
	if err != nil {
		t.Fatal(err)
	}
	if len(b.Runners) == 0 {
		t.Fatal("baseline.json records no runner")
	}
	for name := range b.Runners {
		if _, err := b.Budgets(name); err != nil {
			t.Fatalf("runner %q: %v", name, err)
		}
	}
}

func passingResults() Results {
	done := ActivityResult{Done: true, Detail: "ok"}
	return Results{
		ColdStartsMS:      []float64{300, 310, 320, 330, 340},
		ColdStartMedianMS: 320,
		IdleRSSBytes:      55 * 1000 * 1000,
		List:              LatencySummary{Samples: 200, P95MS: 50},
		Search:            LatencySummary{Samples: 200, P95MS: 70},
		MailSync:          done,
		Upload:            done,
		FanOut:            done,
		ConcurrentMS:      900,
	}
}

func failedChecks(r Results) []string {
	var names []string
	for _, c := range r.Checks {
		if !c.Pass {
			names = append(names, c.Name)
		}
	}
	return names
}

func TestEvaluate(t *testing.T) {
	budgets := &Budgets{Runner: "ci", ListP95MS: 60, SearchP95MS: 80}

	r := passingResults()
	Evaluate(&r, DefaultLimits(), budgets, nil)
	if !r.Pass {
		t.Fatalf("passing run failed: %v", failedChecks(r))
	}

	cases := []struct {
		name   string
		mutate func(*Results)
		want   []string
	}{
		{"one busy line", func(r *Results) { r.BusyErrors = 1 }, []string{"busy_errors"}},
		{"idle over 85 MB", func(r *Results) { r.IdleRSSBytes = 85*1000*1000 + 1 }, []string{"idle_memory"}},
		{"idle not measured", func(r *Results) { r.IdleRSSBytes = 0 }, []string{"idle_memory"}},
		{"median cold start of one second", func(r *Results) { r.ColdStartMedianMS = 1000 }, []string{"cold_start"}},
		{"list over budget", func(r *Results) { r.List.P95MS = 60.5 }, []string{"list_p95"}},
		{"search over budget", func(r *Results) { r.Search.P95MS = 81 }, []string{"search_p95"}},
		{"upload error", func(r *Results) { r.Upload.Error = "resume offset lost" }, []string{"resumable_upload"}},
		{"fan-out not done", func(r *Results) { r.FanOut.Done = false }, []string{"event_fan_out"}},
		{"failed job", func(r *Results) { r.FailedJobs = 2 }, []string{"failed_jobs"}},
		{"request error", func(r *Results) { r.HTTPErrors = 1 }, []string{"http_errors"}},
		{"mail sync and upload never overlapped", func(r *Results) { r.ConcurrentMS = 0 }, []string{"concurrent_load"}},
		{"too few list samples", func(r *Results) { r.List.Samples = 199 }, []string{"latency_samples"}},
		{"too few search samples", func(r *Results) { r.Search.Samples = 10 }, []string{"latency_samples"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := passingResults()
			tc.mutate(&r)
			Evaluate(&r, DefaultLimits(), budgets, nil)
			if r.Pass || !slices.Equal(failedChecks(r), tc.want) {
				t.Fatalf("pass=%v failed=%v, want failed=%v", r.Pass, failedChecks(r), tc.want)
			}
		})
	}

	t.Run("no baseline fails latency checks", func(t *testing.T) {
		r := passingResults()
		_, err := Baseline{Headroom: 1.5}.Budgets("ci")
		Evaluate(&r, DefaultLimits(), nil, err)
		if r.Pass || !slices.Equal(failedChecks(r), []string{"list_p95", "search_p95"}) {
			t.Fatalf("failed=%v, want both latency checks", failedChecks(r))
		}
		if !strings.Contains(r.Checks[len(r.Checks)-1].Detail, "-record") {
			t.Fatalf("detail %q does not say how to record a baseline", r.Checks[len(r.Checks)-1].Detail)
		}
	})
}

func TestIdleStateBusy(t *testing.T) {
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	later := now.Add(time.Minute)

	idle := IdleState{
		DriveState: "ready",
		Jobs: []Job{
			{ID: "job_poll", Kind: "maintenance.poll_mail_accounts", Status: "queued", RunAt: later},
			{ID: "job_backup", Kind: "backup.scheduled", Status: "queued", RunAt: now.Add(24 * time.Hour)},
		},
	}
	if reasons := idle.Busy(now); reasons != nil {
		t.Fatalf("future-scheduled maintenance counted as busy: %v", reasons)
	}

	cases := []struct {
		name  string
		state IdleState
	}{
		{"running job", IdleState{DriveState: "ready", Jobs: []Job{{ID: "job_a", Status: "running", RunAt: later}}}},
		{"queued job due now", IdleState{DriveState: "ready", Jobs: []Job{{ID: "job_b", Status: "queued", RunAt: now}}}},
		{"queued job overdue", IdleState{DriveState: "ready", Jobs: []Job{{ID: "job_c", Status: "queued", RunAt: now.Add(-time.Second)}}}},
		{"drive startup sweep", IdleState{DriveState: "checking"}},
		{"drive watcher failed", IdleState{DriveState: "failed"}},
		{"drive state unknown", IdleState{}},
		{"retry waiting for its backoff", IdleState{DriveState: "ready", Jobs: []Job{{ID: "job_d", Status: "queued", RunAt: later, ErrorSummary: "database error"}}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if reasons := tc.state.Busy(now); len(reasons) != 1 {
				t.Fatalf("reasons = %v, want exactly one", reasons)
			}
		})
	}
}

func TestLogWatcher(t *testing.T) {
	var sink strings.Builder
	w := NewLogWatcher(&sink)
	stream := `{"level":"INFO","msg":"outpost instance ready"}
{"level":"INFO","msg":"listening","addr":"127.0.0.1:41234"}
{"level":"WARN","msg":"sync failed","error":"database is locked (5) (SQLITE_BUSY)"}
{"level":"ERROR","msg":"write","err":"sqlite_busy"}
{"level":"INFO","msg":"request","path":"/api/v1/search?q=locked"}
`
	// Split mid-line so the watcher has to join partial writes.
	for _, chunk := range []string{stream[:37], stream[37:120], stream[120:]} {
		if _, err := w.Write([]byte(chunk)); err != nil {
			t.Fatal(err)
		}
	}
	select {
	case addr := <-w.Listening():
		if addr != "127.0.0.1:41234" {
			t.Fatalf("listening addr = %q", addr)
		}
	default:
		t.Fatal("listening line not reported")
	}
	count, lines := w.Busy()
	if count != 2 || len(lines) != 2 {
		t.Fatalf("busy = %d %v, want 2", count, lines)
	}
	if sink.String() != stream {
		t.Fatal("sink did not receive the stream unchanged")
	}
}

func TestReadEvents(t *testing.T) {
	stream := ": ping\n\n" +
		"id: 7\nevent: item.changed\ndata: {\"pillar\":\"drive\"}\n\n" +
		"event: job.updated\ndata: {\"a\":1}\ndata: {\"b\":2}\n\n" +
		"data: plain\n"
	var got []Event
	if err := ReadEvents(strings.NewReader(stream), func(ev Event) { got = append(got, ev) }); err != nil {
		t.Fatal(err)
	}
	want := []Event{
		{ID: "7", Name: "item.changed", Data: `{"pillar":"drive"}`},
		{Name: "job.updated", Data: "{\"a\":1}\n{\"b\":2}"},
		{Name: "message", Data: "plain"},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("events = %+v, want %+v", got, want)
	}
}

func TestParseProcStatusRSS(t *testing.T) {
	status := []byte("Name:\toutpost\nVmPeak:\t  900000 kB\nVmRSS:\t   56160 kB\nRssAnon:\t   27164 kB\n")
	got, err := parseProcStatusRSS(status)
	if err != nil {
		t.Fatal(err)
	}
	if got != 56160*1024 {
		t.Fatalf("rss = %d, want %d", got, 56160*1024)
	}
	if _, err := parseProcStatusRSS([]byte("Name:\toutpost\n")); err == nil {
		t.Fatal("missing VmRSS was accepted")
	}
}

// fakeInstance serves the Jobs API, the Drive watcher state and both SSE
// streams the idle waiter listens to.
type fakeInstance struct {
	mu         sync.Mutex
	jobs       []Job
	driveState string
	watchReads chan struct{}
	adminFeed  chan string
}

func (f *fakeInstance) handler(t *testing.T) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/admin/jobs", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		var items []Job
		for _, job := range f.jobs {
			if job.Status == r.URL.Query().Get("status") {
				items = append(items, job)
			}
		}
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"queues": []any{}, "items": items, "has_more": false})
	})
	mux.HandleFunc("GET /api/v1/drive/watch", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		state := f.driveState
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]string{"mode": "watch", "state": state})
		f.watchReads <- struct{}{}
	})
	stream := func(feed chan string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			for {
				select {
				case frame := <-feed:
					_, _ = io.WriteString(w, frame)
					w.(http.Flusher).Flush()
				case <-r.Context().Done():
					return
				}
			}
		}
	}
	mux.HandleFunc("GET /api/v1/admin/events", stream(f.adminFeed))
	mux.HandleFunc("GET /api/v1/events", stream(make(chan string)))
	return mux
}

func (f *fakeInstance) set(jobs []Job, driveState string) {
	f.mu.Lock()
	f.jobs, f.driveState = jobs, driveState
	f.mu.Unlock()
}

func TestWaitIdleWakesOnJobEvent(t *testing.T) {
	fake := &fakeInstance{watchReads: make(chan struct{}, 8), adminFeed: make(chan string)}
	future := time.Now().Add(time.Hour)
	fake.set([]Job{
		{ID: "job_sync", Kind: "mail.sync", Status: "running", RunAt: time.Now()},
		{ID: "job_poll", Kind: "maintenance.poll_mail_accounts", Status: "queued", RunAt: future},
	}, "ready")
	srv := httptest.NewServer(fake.handler(t))
	defer srv.Close()
	client, err := NewClient(srv.URL)
	if err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() { done <- client.WaitIdle(t.Context()) }()

	<-fake.watchReads // first look: a job is running
	select {
	case err := <-done:
		t.Fatalf("WaitIdle returned while a job was running: %v", err)
	default:
	}
	fake.set([]Job{{ID: "job_poll", Kind: "maintenance.poll_mail_accounts", Status: "queued", RunAt: future}}, "ready")
	// A log line is not a job change and must not be what wakes the waiter;
	// the job.updated frame after it is.
	fake.adminFeed <- "event: log.entry\ndata: {}\n\n"
	fake.adminFeed <- "event: job.updated\ndata: {\"job\":{\"id\":\"job_sync\"}}\n\n"

	if err := <-done; err != nil {
		t.Fatalf("WaitIdle: %v", err)
	}
	if n, lines := client.Errors(); n != 0 {
		t.Fatalf("request errors: %v", lines)
	}
}

func TestWaitIdleReportsWhatIsBusy(t *testing.T) {
	fake := &fakeInstance{watchReads: make(chan struct{}, 8), adminFeed: make(chan string)}
	fake.set(nil, "checking")
	srv := httptest.NewServer(fake.handler(t))
	defer srv.Close()
	client, err := NewClient(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- client.WaitIdle(ctx) }()
	<-fake.watchReads
	fake.adminFeed <- "event: job.updated\ndata: {}\n\n"
	<-fake.watchReads // a second look, still busy
	cancel()
	err = <-done
	if err == nil || !strings.Contains(err.Error(), "drive watcher checking") {
		t.Fatalf("error = %v, want it to name the Drive startup sweep", err)
	}
}

func TestFailedBesidesLatency(t *testing.T) {
	budgets := &Budgets{Runner: "ci", ListP95MS: 60, SearchP95MS: 80}
	r := passingResults()
	r.List.P95MS, r.Search.P95MS = 500, 900
	Evaluate(&r, DefaultLimits(), budgets, nil)
	if got := r.FailedBesidesLatency(); len(got) != 0 {
		t.Fatalf("latency alone should not block recording, got %v", got)
	}
	r = passingResults()
	r.Upload = ActivityResult{Error: "lost"}
	r.List.Samples = 3
	Evaluate(&r, DefaultLimits(), budgets, nil)
	if got := r.FailedBesidesLatency(); !slices.Equal(got, []string{"resumable_upload", "latency_samples"}) {
		t.Fatalf("FailedBesidesLatency = %v, want the upload and the short sample", got)
	}
}

func TestJobRetries(t *testing.T) {
	var retries JobRetries
	frames := []Event{
		{Name: "job.updated", Data: `{"job":{"id":"job_1","kind":"mail.sync","status":"running","attempts":1}}`},
		{Name: "job.updated", Data: `{"job":{"id":"job_1","kind":"mail.sync","status":"queued","attempts":1,"error_summary":"database error"}}`},
		{Name: "job.updated", Data: `{"job":{"id":"job_2","kind":"mail.sync","status":"queued","attempts":2,"error_summary":"IMAP error: [UNAVAILABLE]"}}`},
		{Name: "job.updated", Data: `{"job":{"id":"job_3","kind":"drive.thumbnail","status":"queued","attempts":0}}`},
		{Name: "job.updated", Data: `{"job":{"id":"job_5","kind":"mail.sync","status":"queued","attempts":1,"error_summary":"IMAP error: database busy ([redacted])"}}`},
		{Name: "job.updated", Data: `{"job":{"id":"job_4","kind":"mail.sync","status":"succeeded","attempts":2}}`},
		{Name: "log.entry", Data: `{"msg":"database is locked"}`},
	}
	for _, ev := range frames {
		retries.Observe(ev)
	}
	busy, all := retries.Counts()
	if busy != 2 || all != 3 {
		t.Fatalf("busy=%d all=%d, want 2 database retries of 3 retries", busy, all)
	}
	if lines := retries.Lines(); len(lines) != 3 || !strings.Contains(lines[0], "job_1") {
		t.Fatalf("lines = %v", lines)
	}
}

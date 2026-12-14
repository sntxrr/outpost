package embeddings_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/aihelper"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

func TestMain(m *testing.M) {
	if filepath.Base(os.Args[0]) == "llama-server" {
		os.Exit(runFakeEmbeddingsHelper(os.Args[1:]))
	}
	os.Exit(m.Run())
}

// runFakeEmbeddingsHelper implements a minimal OpenAI-compatible loopback
// /health + /v1/embeddings server for testing Service built-in helper mode
// without shipping any binary fixture or waiting on wall-clock sleeps.
func runFakeEmbeddingsHelper(args []string) int {
	flags := make(map[string]string)
	for i := 0; i < len(args); i++ {
		if (strings.HasPrefix(args[i], "--") || args[i] == "-m") && i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
			flags[args[i]] = args[i+1]
			i++
		}
	}
	host := flags["--host"]
	if host == "" {
		host = "127.0.0.1"
	}
	port := flags["--port"]
	apiKeyFile := flags["--api-key-file"]
	keyRaw, err := os.ReadFile(apiKeyFile)
	if err != nil {
		fmt.Fprintf(os.Stderr, "read api key file: %v\n", err)
		return 2
	}
	expectedKey := strings.TrimSpace(string(keyRaw))

	embedDim := 4
	if modelFile := flags["-m"]; modelFile != "" {
		if raw, rerr := os.ReadFile(modelFile); rerr == nil {
			txt := strings.TrimSpace(string(raw))
			if strings.HasPrefix(txt, "dim=") {
				if parsed, perr := strconv.Atoi(strings.TrimPrefix(txt, "dim=")); perr == nil && parsed > 0 {
					embedDim = parsed
				}
			}
		}
	}

	ln, err := net.Listen("tcp", net.JoinHostPort(host, port))
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen: %v\n", err)
		return 3
	}

	type recordedReq struct {
		Count      int   `json:"count"`
		CharCounts []int `json:"char_counts"`
		TotalChars int   `json:"total_chars"`
		IsProbe    bool  `json:"is_probe"`
	}
	var (
		reqMu        sync.Mutex
		recordedReqs []recordedReq
	)

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status":"ok"}`)
	})
	mux.HandleFunc("/test-meta", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"pid":          os.Getpid(),
			"model_file":   flags["-m"],
			"threads":      flags["--threads"],
			"ctx_size":     flags["--ctx-size"],
			"batch_size":   flags["--batch-size"],
			"ubatch_size":  flags["--ubatch-size"],
			"api_key_file": apiKeyFile,
			"dim":          embedDim,
		})
	})
	mux.HandleFunc("/test-requests", func(w http.ResponseWriter, r *http.Request) {
		reqMu.Lock()
		defer reqMu.Unlock()
		if r.Method == http.MethodDelete {
			recordedReqs = nil
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(recordedReqs)
	})
	mux.HandleFunc("/v1/models", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+expectedKey {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"data":[{"id":"embeddinggemma-300M-Q8_0"}]}`)
	})
	mux.HandleFunc("/v1/embeddings", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+expectedKey {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var req struct {
			Model string   `json:"model"`
			Input []string `json:"input"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		charCounts := make([]int, len(req.Input))
		totalChars := 0
		for i, text := range req.Input {
			n := len([]rune(text))
			charCounts[i] = n
			totalChars += n
		}
		isProbe := len(req.Input) == 1 && strings.Contains(req.Input[0], "outpost embeddings probe")
		reqMu.Lock()
		recordedReqs = append(recordedReqs, recordedReq{
			Count:      len(req.Input),
			CharCounts: charCounts,
			TotalChars: totalChars,
			IsProbe:    isProbe,
		})
		reqMu.Unlock()
		type datum struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		}
		resp := struct {
			Data []datum `json:"data"`
		}{Data: make([]datum, len(req.Input))}
		for i, text := range req.Input {
			resp.Data[i] = datum{Index: i, Embedding: deterministicVector(text, embedDim)}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	})

	srv := &http.Server{Handler: mux}
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sigCh
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()

	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintf(os.Stderr, "serve: %v\n", err)
		return 4
	}
	return 0
}

func deterministicVector(text string, dim int) []float32 {
	vec := make([]float32, dim)
	var sum float32
	for i := 0; i < dim; i++ {
		v := float32(1.0)
		if i < len(text) {
			v = float32(text[i]%17 + 1)
		}
		vec[i] = v
		sum += v * v
	}
	if sum == 0 {
		vec[0] = 1
	}
	return vec
}

type fakeProviderItem struct {
	workspaceID string
	itemID      string
	text        string
	eligible    bool
	fetchErr    error
}

type fakeProvider struct {
	kind embeddings.ItemKind

	mu           sync.Mutex
	items        []fakeProviderItem
	fetchedIDs   []string
	onFetch      func(workspaceID, itemID string)
	unembeddedFn func(indexID int64) (bool, error)
}

func newFakeProvider(kind embeddings.ItemKind) *fakeProvider {
	return &fakeProvider{kind: kind}
}

func (p *fakeProvider) Kind() embeddings.ItemKind { return p.kind }

func (p *fakeProvider) setItem(wsID, itemID, text string, eligible bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for i := range p.items {
		if p.items[i].workspaceID == wsID && p.items[i].itemID == itemID {
			p.items[i].text = text
			p.items[i].eligible = eligible
			p.items[i].fetchErr = nil
			return
		}
	}
	p.items = append(p.items, fakeProviderItem{
		workspaceID: wsID,
		itemID:      itemID,
		text:        text,
		eligible:    eligible,
	})
	slices.SortFunc(p.items, func(a, b fakeProviderItem) int {
		if c := strings.Compare(a.workspaceID, b.workspaceID); c != 0 {
			return c
		}
		return strings.Compare(a.itemID, b.itemID)
	})
}

func (p *fakeProvider) resetFetched() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.fetchedIDs = nil
}

func (p *fakeProvider) fetched() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.fetchedIDs)
}

func (p *fakeProvider) FetchText(_ context.Context, workspaceID, itemID string) (string, bool, error) {
	p.mu.Lock()
	p.fetchedIDs = append(p.fetchedIDs, itemID)
	cb := p.onFetch
	var found *fakeProviderItem
	for i := range p.items {
		if p.items[i].workspaceID == workspaceID && p.items[i].itemID == itemID {
			cp := p.items[i]
			found = &cp
			break
		}
	}
	p.mu.Unlock()

	if cb != nil {
		cb(workspaceID, itemID)
	}
	if found == nil {
		return "", false, nil
	}
	if found.fetchErr != nil {
		return "", false, found.fetchErr
	}
	return found.text, found.eligible, nil
}

func (p *fakeProvider) ListBackfillBatch(_ context.Context, _ int64, after embeddings.BackfillCursor, limit int) ([]embeddings.BackfillItem, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []embeddings.BackfillItem
	for _, it := range p.items {
		if !it.eligible {
			continue
		}
		if after.WorkspaceID != "" || after.ItemID != "" {
			if it.workspaceID < after.WorkspaceID || (it.workspaceID == after.WorkspaceID && it.itemID <= after.ItemID) {
				continue
			}
		}
		out = append(out, embeddings.BackfillItem{
			WorkspaceID: it.workspaceID,
			ItemID:      it.itemID,
		})
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

func (p *fakeProvider) HasUnembeddedItems(_ context.Context, indexID int64) (bool, error) {
	p.mu.Lock()
	fn := p.unembeddedFn
	hasAny := false
	for _, it := range p.items {
		if it.eligible {
			hasAny = true
			break
		}
	}
	p.mu.Unlock()
	if fn != nil {
		return fn(indexID)
	}
	return hasAny, nil
}

func (p *fakeProvider) CountEligibleItems(_ context.Context) (int64, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	var count int64
	for _, it := range p.items {
		if it.eligible {
			count++
		}
	}
	return count, nil
}

type fakeEmbedServer struct {
	srv *httptest.Server

	mu          sync.Mutex
	dim         int
	statusCode  int
	errorBody   string
	requests    int
	inputsSeen  [][]string
	inFlight    int32
	maxInFlight int32
	onRequest   func(inputs []string)
}

func newFakeEmbedServer(t *testing.T, dim int) *fakeEmbedServer {
	t.Helper()
	fs := &fakeEmbedServer{dim: dim, statusCode: http.StatusOK}
	fs.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := atomic.AddInt32(&fs.inFlight, 1)
		for {
			prev := atomic.LoadInt32(&fs.maxInFlight)
			if cur <= prev || atomic.CompareAndSwapInt32(&fs.maxInFlight, prev, cur) {
				break
			}
		}
		defer atomic.AddInt32(&fs.inFlight, -1)

		var req struct {
			Model string   `json:"model"`
			Input []string `json:"input"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}

		fs.mu.Lock()
		fs.requests++
		fs.inputsSeen = append(fs.inputsSeen, slices.Clone(req.Input))
		cb := fs.onRequest
		status := fs.statusCode
		errBody := fs.errorBody
		d := fs.dim
		fs.mu.Unlock()

		if cb != nil {
			cb(req.Input)
		}

		if status != http.StatusOK {
			w.WriteHeader(status)
			_, _ = io.WriteString(w, errBody)
			return
		}

		type datum struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		}
		resp := struct {
			Data []datum `json:"data"`
		}{Data: make([]datum, len(req.Input))}
		for i, text := range req.Input {
			resp.Data[i] = datum{Index: i, Embedding: deterministicVector(text, d)}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(fs.srv.Close)
	return fs
}

func (fs *fakeEmbedServer) requestCount() int {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	return fs.requests
}

func (fs *fakeEmbedServer) allInputs() [][]string {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	out := make([][]string, len(fs.inputsSeen))
	copy(out, fs.inputsSeen)
	return out
}

func newTestJobsManager(t *testing.T, f *testFixtures, leaseDur time.Duration) (*jobs.Manager, chan jobs.Job) {
	t.Helper()
	if leaseDur <= 0 {
		leaseDur = 100 * 365 * 24 * time.Hour
	}
	mgr, err := jobs.NewManager(jobs.Options{
		Store:                  f.dbStore,
		Clock:                  f.clk,
		MaintenanceConcurrency: 2,
		LeaseDuration:          leaseDur,
	})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	updates := make(chan jobs.Job, 64)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		select {
		case updates <- j:
		default:
		}
	})
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(ctx)
	})
	return mgr, updates
}

func waitJobStatus(t *testing.T, updates <-chan jobs.Job, kind string, want jobs.Status) jobs.Job {
	t.Helper()
	ctx := t.Context()
	for {
		select {
		case j := <-updates:
			if j.Kind == kind && j.Status == want {
				return j
			}
		case <-ctx.Done():
			t.Fatalf("context cancelled waiting for job %s to reach %s", kind, want)
		}
	}
}

func TestExtractPositiveFreeTextAndThreshold(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		raw       string
		wantText  string
		wantEmbed bool
	}{
		{name: "empty", raw: "", wantText: "", wantEmbed: false},
		{name: "two_chars", raw: "go", wantText: "go", wantEmbed: false},
		{name: "three_chars", raw: "caf", wantText: "caf", wantEmbed: true},
		{name: "cjk_three_runes", raw: "日本語", wantText: "日本語", wantEmbed: true},
		{name: "vague_query", raw: "the tool Steve recommended", wantText: "the tool Steve recommended", wantEmbed: true},
		{name: "mixed_operators", raw: `tag:work from:alice@example.com budget review -tag:archive -secret`, wantText: "budget review", wantEmbed: true},
		{name: "operator_only_notes", raw: `tag:work folder:"Notes/Projects"`, wantText: "", wantEmbed: false},
		{name: "operator_only_mail", raw: `is:unread has:attachment before:2026-01-01`, wantText: "", wantEmbed: false},
		{name: "negated_only", raw: `-draft -archive`, wantText: "", wantEmbed: false},
		{name: "standalone_note_property", raw: `status = done`, wantText: "", wantEmbed: false},
		{name: "standalone_note_property_quoted_val", raw: `priority = "high"`, wantText: "", wantEmbed: false},
		{name: "standalone_note_property_hash_val", raw: `status = #done`, wantText: "", wantEmbed: false},
		{name: "quoted_phrase_with_equals", raw: `"status = done"`, wantText: "status = done", wantEmbed: true},
		{name: "short_positive_with_operator", raw: `tag:work ab`, wantText: "ab", wantEmbed: false},
		{name: "bare_hashtag_only", raw: `#urgent`, wantText: "", wantEmbed: false},
		{name: "nested_hashtag_only", raw: `#Work/Q2/Budget`, wantText: "", wantEmbed: false},
		{name: "negated_hashtag_only", raw: `-#archive`, wantText: "", wantEmbed: false},
		{name: "combined_tag_filters_only", raw: `#urgent -#archive tag:work -tag:old`, wantText: "", wantEmbed: false},
		{name: "mixed_hashtag_and_free_text", raw: `#project-id renewal terms`, wantText: "renewal terms", wantEmbed: true},
		{name: "mixed_hashtag_and_short_text", raw: `#project-id go`, wantText: "go", wantEmbed: false},
		{name: "numeric_hashtag_kept", raw: `#828`, wantText: "#828", wantEmbed: true},
		{name: "invalid_hashtag_kept", raw: `#foo!`, wantText: "#foo!", wantEmbed: true},
		{name: "double_hash_heading_kept", raw: `##heading`, wantText: "##heading", wantEmbed: true},
		{name: "quoted_hashtag_kept", raw: `"#tag"`, wantText: "#tag", wantEmbed: true},
		{name: "quoted_hashtag_with_free_text", raw: `"#project-id" renewal`, wantText: "#project-id renewal", wantEmbed: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := embeddings.ExtractPositiveFreeText(tc.raw)
			if got != tc.wantText {
				t.Fatalf("ExtractPositiveFreeText(%q) = %q, want %q", tc.raw, got, tc.wantText)
			}
			if ok := embeddings.HasMinSemanticQueryChars(got); ok != tc.wantEmbed {
				t.Fatalf("HasMinSemanticQueryChars(%q) = %v, want %v", got, ok, tc.wantEmbed)
			}
		})
	}
}

func TestServiceDisabledWritesZeroDirtyRowsAndNoEmbedCalls(t *testing.T) {
	t.Parallel()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")

	// Pre-set enabled=1 in SQLite to prove Start(disabled) flips it back to 0.
	if err := f.store.SetEnabled(t.Context(), true); err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}

	mgr, _ := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:     f.dbStore,
		Jobs:   mgr,
		Config: config.AIEmbeddingsSettings{},
		Clock:  f.clk,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	if err := svc.Start(t.Context()); err != nil {
		t.Fatalf("svc.Start: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	if svc.Enabled() {
		t.Fatal("expected disabled Service")
	}
	if svc.HelperStatus().State != aihelper.StateDisabled {
		t.Fatalf("HelperStatus = %+v, want disabled", svc.HelperStatus())
	}
	rs, err := f.store.GetRuntimeState(t.Context())
	if err != nil {
		t.Fatalf("GetRuntimeState: %v", err)
	}
	if rs.Enabled {
		t.Fatalf("embedding_runtime_state.enabled = true, want false")
	}
	if _, marked, err := f.store.MarkDirtyIfEnabled(t.Context(), "ws_1", embeddings.ItemKindNote, "note_1"); err != nil || marked {
		t.Fatalf("MarkDirtyIfEnabled = (%v, %v), want (false, nil)", marked, err)
	}
	if _, ok := svc.EmbedQuery(t.Context(), "meaningful query"); ok {
		t.Fatal("EmbedQuery should return false when disabled")
	}
}

func TestServiceDirtyItemWorkerDrainDedupeEditAndPurge(t *testing.T) {
	t.Parallel()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	f.seedNote(t, "ws_1", "note_1", "Note 1")
	f.seedNote(t, "ws_1", "note_2", "Note 2")
	f.seedNote(t, "ws_1", "note_3", "Note 3")
	f.seedNote(t, "ws_1", "note_4", "Note 4")

	fs := newFakeEmbedServer(t, 4)
	prov := newFakeProvider(embeddings.ItemKindNote)
	prov.setItem("ws_1", "note_1", "Ripgrep fast code search tool recommended by Steve.", true)
	// Identical content to note_1 in same Workspace -> must content-hash dedupe!
	prov.setItem("ws_1", "note_2", "Ripgrep fast code search tool recommended by Steve.", true)
	// Long 2-chunk note for testing incremental chunk reuse later.
	chunkA := strings.Repeat("alpha paragraph sentence. ", 60)
	chunkB := strings.Repeat("beta paragraph sentence. ", 60)
	prov.setItem("ws_1", "note_3", chunkA+"\n\n"+chunkB, true)
	// Ineligible/deleted item -> must purge without embedding.
	prov.setItem("ws_1", "note_4", "", false)

	// Pre-create and promote an active index so dirty writes land in it.
	idx, _, err := f.store.EnsureBuildingIndex(t.Context(), embeddings.IndexSpec{
		Model:           "test-embed",
		Dimensions:      4,
		SimilarityFloor: embeddings.DefaultIndexSimilarityFloor,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}
	if _, err := f.store.PromoteIndex(t.Context(), idx.ID); err != nil {
		t.Fatalf("PromoteIndex: %v", err)
	}

	mgr, updates := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:   f.dbStore,
		Jobs: mgr,
		Config: config.AIEmbeddingsSettings{
			URL:   fs.srv.URL,
			Model: "test-embed",
		},
		Clock:     f.clk,
		BatchSize: 2, // Force multiple bounded slices across 4 dirty items.
		Providers: []embeddings.Provider{prov},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	if err := svc.Start(t.Context()); err != nil {
		t.Fatalf("svc.Start: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	// Wait for startup backfill (since items are unembedded) or test dirty drain directly:
	// Wait for startup backfill to finish first, then test dirty drain, edit-during-job, and purge.
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	// Verify content-hash dedupe: note_1 and note_2 share one content_hash!
	ref1, ok1, err := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, "note_1")
	ref2, ok2, err2 := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, "note_2")
	if err != nil || err2 != nil || !ok1 || !ok2 {
		t.Fatalf("GetItemRef note_1/note_2 = (%v,%v) (%v,%v)", ok1, err, ok2, err2)
	}
	if ref1.ContentHash != ref2.ContentHash {
		t.Fatalf("expected note_1 and note_2 to share content_hash, got %q vs %q", ref1.ContentHash, ref2.ContentHash)
	}

	// Now test dirty-item drain with concurrent edit mid-batch:
	// When note_1 is embedded as v2, simulate a concurrent edit to v3 that bumps dirty_seq!
	var injectedConcurrentEdit atomic.Bool
	fs.mu.Lock()
	fs.onRequest = func(inputs []string) {
		for _, in := range inputs {
			if strings.Contains(in, "version two") && injectedConcurrentEdit.CompareAndSwap(false, true) {
				prov.setItem("ws_1", "note_1", "Ripgrep version three final", true)
				_, _ = f.store.MarkDirty(context.Background(), "ws_1", embeddings.ItemKindNote, "note_1")
			}
		}
	}
	fs.mu.Unlock()

	prov.setItem("ws_1", "note_1", "Ripgrep version two intermediate", true)
	// Edit only the second paragraph of note_3 to prove chunk-level reuse.
	chunkC := strings.Repeat("gamma updated paragraph. ", 60)
	prov.setItem("ws_1", "note_3", chunkA+"\n\n"+chunkC, true)
	// Mark note_2 ineligible so dirty drain purges its reference.
	prov.setItem("ws_1", "note_2", "", false)

	for _, id := range []string{"note_1", "note_2", "note_3"} {
		if _, marked, err := f.store.MarkDirtyIfEnabled(t.Context(), "ws_1", embeddings.ItemKindNote, id); err != nil || !marked {
			t.Fatalf("MarkDirtyIfEnabled(%s) = (%v, %v)", id, marked, err)
		}
	}
	if err := svc.WakeDirtyWorker(t.Context()); err != nil {
		t.Fatalf("WakeDirtyWorker: %v", err)
	}

	waitJobStatus(t, updates, embeddings.JobKindDrainDirty, jobs.StatusSucceeded)

	// Dirty queue must be completely empty after drain finishes.
	remaining, err := f.store.ListDirtyItems(t.Context(), 10)
	if err != nil || len(remaining) != 0 {
		t.Fatalf("remaining dirty items = %+v, err=%v; want 0", remaining, err)
	}

	// note_1 must reflect version three (not version two) thanks to dirty_seq check!
	ref1After, ok, err := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, "note_1")
	if err != nil || !ok {
		t.Fatalf("GetItemRef(note_1) = %v, %v", ok, err)
	}
	wantHashV3 := embeddings.ContentHash("Ripgrep version three final")
	if ref1After.ContentHash != wantHashV3 {
		t.Fatalf("note_1 content_hash = %q, want v3 %q", ref1After.ContentHash, wantHashV3)
	}

	// note_2 must have been purged because it became ineligible.
	if _, ok, err := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, "note_2"); err != nil || ok {
		t.Fatalf("expected note_2 purged, got ok=%v err=%v", ok, err)
	}

	// Single-concurrency assertion: maxInFlight across all calls must be 1.
	if maxInFlight := atomic.LoadInt32(&fs.maxInFlight); maxInFlight != 1 {
		t.Fatalf("maxInFlight embedding calls = %d, want 1", maxInFlight)
	}
}

func TestServiceBackfillCancelResumeAndLeaseRenewal(t *testing.T) {
	t.Parallel()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")

	prov := newFakeProvider(embeddings.ItemKindNote)
	for i := 1; i <= 5; i++ {
		id := fmt.Sprintf("note_%02d", i)
		f.seedNote(t, "ws_1", id, "Title "+id)
		prov.setItem("ws_1", id, fmt.Sprintf("Unique document content number %d for backfill test.", i), true)
	}

	fs := newFakeEmbedServer(t, 4)

	// Block the first document-embedding batch so we can advance FakeClock and
	// prove lease renewal keeps the job alive during slow batches.
	firstBatchEntered := make(chan struct{})
	releaseFirstBatch := make(chan struct{})
	var blockedOnce atomic.Bool
	fs.mu.Lock()
	fs.onRequest = func(inputs []string) {
		// Skip the 1-input Probe call; block on the first multi-item batch.
		if len(inputs) == 2 && blockedOnce.CompareAndSwap(false, true) {
			close(firstBatchEntered)
			<-releaseFirstBatch
		}
	}
	fs.mu.Unlock()

	mgr, updates := newTestJobsManager(t, f, 30*time.Second)

	var cancelOnce atomic.Bool
	checkpointSeen := make(chan embeddings.BackfillCheckpoint, 4)
	renewedExpiryCh := make(chan time.Time, 1)
	var job1ID atomic.Value

	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:   f.dbStore,
		Jobs: mgr,
		Config: config.AIEmbeddingsSettings{
			URL:   fs.srv.URL,
			Model: "resume-model",
		},
		Clock:     f.clk,
		BatchSize: 2, // 5 items -> 3 slices (2 + 2 + 1).
		Providers: []embeddings.Provider{prov},
		OnBackfillBatch: func(cp embeddings.BackfillCheckpoint) {
			if cp.Batches == 1 {
				if id, ok := job1ID.Load().(string); ok && id != "" {
					var expStr string
					if err := f.dbStore.Reader().QueryRowContext(context.Background(),
						`SELECT lease_expires_at FROM jobs WHERE id = ?`, id,
					).Scan(&expStr); err == nil {
						if parsed, perr := time.Parse(time.RFC3339Nano, expStr); perr == nil {
							select {
							case renewedExpiryCh <- parsed:
							default:
							}
						}
					}
					// Advance clock past the original 30s expiry (total +35s) and wake the
					// pool to prove the renewed lease prevents premature reclamation.
					f.clk.Advance(15 * time.Second)
					mgr.Wake()
				}
			}
			checkpointSeen <- cp
			// Cancel Job #1 deterministically right after slice 1 commits its checkpoint.
			if cp.Batches == 1 && cancelOnce.CompareAndSwap(false, true) {
				if id, ok := job1ID.Load().(string); ok && id != "" {
					_ = f.dbStore.WriteTx(context.Background(), func(txCtx context.Context, q *sqlcgen.Queries) error {
						_, _, cerr := mgr.CancelJobTx(txCtx, q, id)
						return cerr
					})
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	if err := svc.Start(t.Context()); err != nil {
		t.Fatalf("svc.Start: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	// Wait until slice 1 hits the fake embedding server, capture Job #1's ID,
	// advance FakeClock by 20s (2/3 of 30s lease), then release the slow batch.
	<-firstBatchEntered
	var runningID, origExpStr string
	if err := f.dbStore.Reader().QueryRowContext(t.Context(), `
		SELECT id, lease_expires_at FROM jobs WHERE kind = ? AND status = 'running' LIMIT 1
	`, embeddings.JobKindBackfill).Scan(&runningID, &origExpStr); err != nil {
		t.Fatalf("find running backfill job: %v", err)
	}
	job1ID.Store(runningID)
	origExp, err := time.Parse(time.RFC3339Nano, origExpStr)
	if err != nil {
		t.Fatalf("parse orig lease_expires_at: %v", err)
	}

	f.clk.Advance(20 * time.Second)
	close(releaseFirstBatch)

	// Prove RenewLease strictly extended lease_expires_at beyond the original 30s deadline.
	renewedExp := <-renewedExpiryCh
	if !renewedExp.After(origExp) {
		t.Fatalf("expected renewed lease_expires_at (%s) > original (%s)", renewedExp, origExp)
	}

	// Verify slice 1 saved a durable checkpoint at note_02 and Job #1 transitioned to cancelled
	// cleanly on attempt 1 (never reclaimed even after clock passed original expiry).
	cp1 := <-checkpointSeen
	if cp1.Processed != 2 || cp1.Cursor.ItemID != "note_02" || cp1.Done {
		t.Fatalf("unexpected slice 1 checkpoint: %+v", cp1)
	}
	cancelledJob := waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusCancelled)
	if cancelledJob.ID != runningID || cancelledJob.Attempts != 1 {
		t.Fatalf("cancelled job = (id=%s attempts=%d), want (id=%s attempts=1)", cancelledJob.ID, cancelledJob.Attempts, runningID)
	}

	// While cancelled halfway through, the building index MUST NOT be active yet.
	if _, active, err := svc.ActiveIndex(t.Context()); err != nil || active {
		t.Fatalf("ActiveIndex while cancelled = (%v, %v), want (false, nil)", active, err)
	}

	// Reset fetched tracking and enqueue Job #2 -> must resume strictly after note_02!
	prov.resetFetched()
	if err := svc.EnqueueBackfill(t.Context()); err != nil {
		t.Fatalf("EnqueueBackfill(resume): %v", err)
	}
	resumedJob := waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)
	if resumedJob.ID == runningID {
		t.Fatalf("expected a new job ID on resume, got same %s", resumedJob.ID)
	}

	fetchedOnResume := prov.fetched()
	wantResume := []string{"note_03", "note_04", "note_05"}
	if !slices.Equal(fetchedOnResume, wantResume) {
		t.Fatalf("resumed backfill fetched %v, want strictly %v (must not re-fetch note_01/note_02)", fetchedOnResume, wantResume)
	}

	// Verify final checkpoint shows all 5 items processed and Done == true.
	var finalCP embeddings.BackfillCheckpoint
	if err := json.Unmarshal(resumedJob.Progress, &finalCP); err != nil {
		t.Fatalf("unmarshal final progress: %v", err)
	}
	if !finalCP.Done || finalCP.Processed != 5 {
		t.Fatalf("final checkpoint = %+v, want Done=true Processed=5", finalCP)
	}

	// Index must now be promoted to active!
	activeIdx, ok, err := svc.ActiveIndex(t.Context())
	if err != nil || !ok || activeIdx.Model != "resume-model" {
		t.Fatalf("ActiveIndex after resume = (%+v, %v, %v)", activeIdx, ok, err)
	}
}

func TestServiceModelSwitchFTSOnlySafetyAcrossRestarts(t *testing.T) {
	t.Parallel()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	for i := 1; i <= 3; i++ {
		id := fmt.Sprintf("note_%02d", i)
		f.seedNote(t, "ws_1", id, "Note "+id)
	}

	makeProv := func() *fakeProvider {
		p := newFakeProvider(embeddings.ItemKindNote)
		for i := 1; i <= 3; i++ {
			id := fmt.Sprintf("note_%02d", i)
			p.setItem("ws_1", id, fmt.Sprintf("Model switch document %d", i), true)
		}
		return p
	}

	// Boot 1: model-a (dim 4) backfills and promotes active index A.
	srvA := newFakeEmbedServer(t, 4)
	mgr1, upd1 := newTestJobsManager(t, f, 0)
	svc1, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:        f.dbStore,
		Jobs:      mgr1,
		Config:    config.AIEmbeddingsSettings{URL: srvA.srv.URL, Model: "model-a"},
		Clock:     f.clk,
		BatchSize: 2,
		Providers: []embeddings.Provider{makeProv()},
	})
	if err != nil {
		t.Fatalf("NewService(model-a): %v", err)
	}
	if err := svc1.RegisterJobs(mgr1); err != nil {
		t.Fatal(err)
	}
	if err := mgr1.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := svc1.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	waitJobStatus(t, upd1, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	idxA, ok, err := svc1.ActiveIndex(t.Context())
	if err != nil || !ok || idxA.Model != "model-a" || idxA.Dimensions != 4 {
		t.Fatalf("ActiveIndex(model-a) = (%+v, %v, %v)", idxA, ok, err)
	}
	if emb, ok := svc1.EmbedQuery(t.Context(), "model switch query"); !ok || emb.IndexID != idxA.ID || len(emb.Vector) != 4 {
		t.Fatalf("EmbedQuery(model-a) = (%+v, %v)", emb, ok)
	}
	_ = svc1.Close(context.Background())
	_ = mgr1.Shutdown(context.Background())

	// Boot 2: switch to model-b (dim 6), cancel backfill after batch 1 (2/3 items).
	srvB := newFakeEmbedServer(t, 6)
	mgr2, upd2 := newTestJobsManager(t, f, 0)
	var cancelOnce atomic.Bool
	svc2, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:        f.dbStore,
		Jobs:      mgr2,
		Config:    config.AIEmbeddingsSettings{URL: srvB.srv.URL, Model: "model-b"},
		Clock:     f.clk,
		BatchSize: 2,
		Providers: []embeddings.Provider{makeProv()},
		OnBackfillBatch: func(cp embeddings.BackfillCheckpoint) {
			if cp.Batches == 1 && cancelOnce.CompareAndSwap(false, true) {
				var id string
				_ = f.dbStore.Reader().QueryRowContext(context.Background(),
					`SELECT id FROM jobs WHERE kind = ? AND status = 'running' LIMIT 1`,
					embeddings.JobKindBackfill,
				).Scan(&id)
				if id != "" {
					_ = f.dbStore.WriteTx(context.Background(), func(txCtx context.Context, q *sqlcgen.Queries) error {
						_, _, cerr := mgr2.CancelJobTx(txCtx, q, id)
						return cerr
					})
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewService(model-b): %v", err)
	}
	if err := svc2.RegisterJobs(mgr2); err != nil {
		t.Fatal(err)
	}
	if err := mgr2.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := svc2.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	waitJobStatus(t, upd2, embeddings.JobKindBackfill, jobs.StatusCancelled)

	// Model-switch safety: active index in DB is still model-a, configured model is model-b.
	// ActiveIndex and EmbedQuery MUST stay FTS5-only with ZERO query-embed HTTP calls!
	reqsBefore := srvB.requestCount()
	if _, ok, err := svc2.ActiveIndex(t.Context()); err != nil || ok {
		t.Fatalf("ActiveIndex during model switch = (%v, %v), want (false, nil)", ok, err)
	}
	if _, ok := svc2.EmbedQuery(t.Context(), "must stay fts only"); ok {
		t.Fatal("EmbedQuery must return false during model switch before promotion")
	}
	if srvB.requestCount() != reqsBefore {
		t.Fatalf("EmbedQuery called model-b endpoint %d times during FTS-only model switch, want 0", srvB.requestCount()-reqsBefore)
	}
	_ = svc2.Close(context.Background())
	_ = mgr2.Shutdown(context.Background())

	// Boot 3 (restart): model-b resumes from saved checkpoint, finishes, promotes B, and drops A!
	mgr3, upd3 := newTestJobsManager(t, f, 0)
	prov3 := makeProv()
	svc3, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:        f.dbStore,
		Jobs:      mgr3,
		Config:    config.AIEmbeddingsSettings{URL: srvB.srv.URL, Model: "model-b"},
		Clock:     f.clk,
		BatchSize: 2,
		Providers: []embeddings.Provider{prov3},
	})
	if err != nil {
		t.Fatalf("NewService(model-b restart): %v", err)
	}
	if err := svc3.RegisterJobs(mgr3); err != nil {
		t.Fatal(err)
	}
	if err := mgr3.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := svc3.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc3.Close(context.Background()) })

	waitJobStatus(t, upd3, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	// Verify only note_03 was fetched after restart!
	if got := prov3.fetched(); !slices.Equal(got, []string{"note_03"}) {
		t.Fatalf("restart resume fetched %v, want [note_03]", got)
	}

	idxB, ok, err := svc3.ActiveIndex(t.Context())
	if err != nil || !ok || idxB.Model != "model-b" || idxB.Dimensions != 6 {
		t.Fatalf("ActiveIndex after promotion = (%+v, %v, %v)", idxB, ok, err)
	}
	indexes, err := f.store.ListIndexes(t.Context())
	if err != nil {
		t.Fatalf("ListIndexes: %v", err)
	}
	if len(indexes) != 1 || indexes[0].ID != idxB.ID {
		t.Fatalf("expected old index A dropped after promotion; got indexes=%+v", indexes)
	}
	if emb, ok := svc3.EmbedQuery(t.Context(), "now active on model b"); !ok || emb.IndexID != idxB.ID || len(emb.Vector) != 6 {
		t.Fatalf("EmbedQuery after promotion = (%+v, %v)", emb, ok)
	}
}

func TestServiceEmbedQueryFallbackAndSanitizedLogging(t *testing.T) {
	t.Parallel()
	f := newTestFixtures(t)

	idx, _, err := f.store.EnsureBuildingIndex(t.Context(), embeddings.IndexSpec{
		Model:           "embeddinggemma-300M-Q8_0",
		Dimensions:      4,
		SimilarityFloor: embeddings.DefaultIndexSimilarityFloor,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.PromoteIndex(t.Context(), idx.ID); err != nil {
		t.Fatal(err)
	}

	fs := newFakeEmbedServer(t, 4)
	var logBuf bytes.Buffer
	logger, err := logging.New(logging.Options{Writer: &logBuf, Level: "debug", Format: "json"})
	if err != nil {
		t.Fatal(err)
	}

	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB: f.dbStore,
		Config: config.AIEmbeddingsSettings{
			URL:   fs.srv.URL,
			Model: "embeddinggemma-300M-Q8_0",
		},
		Clock:  f.clk,
		Logger: logger,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	// 1. EmbeddingGemma prefix is applied on interactive EmbedQuery.
	emb, ok := svc.EmbedQuery(t.Context(), "tool Steve recommended")
	if !ok || emb.IndexID != idx.ID || len(emb.Vector) != 4 {
		t.Fatalf("EmbedQuery = (%+v, %v)", emb, ok)
	}
	inputs := fs.allInputs()
	if len(inputs) != 1 || len(inputs[0]) != 1 || inputs[0][0] != embeddings.EmbeddingGemmaQueryPrefix+"tool Steve recommended" {
		t.Fatalf("unexpected formatted query input: %#v", inputs)
	}

	// 2. Endpoint 500 with sensitive raw body falls back silently without leaking query or body.
	fs.mu.Lock()
	fs.statusCode = http.StatusInternalServerError
	fs.errorBody = "INTERNAL-SECRET-RAW-BODY-CANARY"
	fs.mu.Unlock()
	if _, ok := svc.EmbedQuery(t.Context(), "PRIVATE-QUERY-CANARY"); ok {
		t.Fatal("expected EmbedQuery fallback on HTTP 500")
	}

	// 3. Dimension mismatch falls back silently.
	fs.mu.Lock()
	fs.statusCode = http.StatusOK
	fs.dim = 8
	fs.mu.Unlock()
	if _, ok := svc.EmbedQuery(t.Context(), "ANOTHER-PRIVATE-QUERY"); ok {
		t.Fatal("expected EmbedQuery fallback on dimension mismatch")
	}

	logged := logBuf.String()
	for _, canary := range []string{"INTERNAL-SECRET-RAW-BODY-CANARY", "PRIVATE-QUERY-CANARY", "ANOTHER-PRIVATE-QUERY"} {
		if strings.Contains(logged, canary) {
			t.Fatalf("log leaked canary %q:\n%s", canary, logged)
		}
	}
	if !strings.Contains(logged, "HTTP 500") {
		t.Fatalf("expected summarized HTTP 500 error in logs, got:\n%s", logged)
	}

	// 4. Deterministic timeout fallback (injected RoundTripper returns DeadlineExceeded immediately).
	var timeoutLog bytes.Buffer
	timeoutLogger, err := logging.New(logging.Options{Writer: &timeoutLog, Level: "debug", Format: "json"})
	if err != nil {
		t.Fatal(err)
	}
	svcTimeout, err := embeddings.NewService(embeddings.ServiceOptions{
		DB: f.dbStore,
		Config: config.AIEmbeddingsSettings{
			URL:   "https://timeout.example.test",
			Model: "embeddinggemma-300M-Q8_0",
		},
		Clock:  f.clk,
		Logger: timeoutLogger,
		HTTPClient: &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				// Verify interactive ~2s deadline was attached to request context.
				if _, hasDeadline := r.Context().Deadline(); !hasDeadline {
					return nil, errors.New("missing interactive deadline")
				}
				return nil, context.DeadlineExceeded
			}),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := svcTimeout.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svcTimeout.Close(context.Background()) })

	if _, ok := svcTimeout.EmbedQuery(t.Context(), "TIMEOUT-QUERY-CANARY"); ok {
		t.Fatal("expected EmbedQuery fallback on timeout")
	}
	tLog := timeoutLog.String()
	if strings.Contains(tLog, "TIMEOUT-QUERY-CANARY") {
		t.Fatalf("timeout log leaked query:\n%s", tLog)
	}
	if !strings.Contains(tLog, "timed out") {
		t.Fatalf("expected summarized timeout in logs, got:\n%s", tLog)
	}
}

func TestServiceBuiltInHelperLifecycle(t *testing.T) {
	t.Parallel()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	f.seedNote(t, "ws_1", "note_h1", "Helper Note")

	// Symlink the current test binary as "llama-server" so TestMain serves the fake helper.
	binDir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	fakeBin := filepath.Join(binDir, "llama-server")
	if err := os.Symlink(exe, fakeBin); err != nil {
		t.Fatal(err)
	}
	modelFile := filepath.Join(t.TempDir(), "embeddinggemma-300M-Q8_0.gguf")
	if err := os.WriteFile(modelFile, []byte("fake-gguf"), 0o600); err != nil {
		t.Fatal(err)
	}

	prov := newFakeProvider(embeddings.ItemKindNote)
	prov.setItem("ws_1", "note_h1", "Built-in llama-server helper test note", true)

	readyCh := make(chan struct{}, 1)
	stoppedCh := make(chan struct{}, 1)

	mgr, updates := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:   f.dbStore,
		Jobs: mgr,
		Config: config.AIEmbeddingsSettings{
			ModelFile: modelFile,
		},
		ModelPath: modelFile,
		Clock:     f.clk,
		Providers: []embeddings.Provider{prov},
		CustomizeHelper: func(cfg *aihelper.Config) {
			cfg.BinaryPath = fakeBin
			cfg.GOOS = "darwin" // Skip Linux prlimit wrapper in unit test.
			cfg.DisableNice = true
			cfg.StartupPollInterval = 10 * time.Millisecond
			cfg.OnEvent = func(ev aihelper.Event) {
				switch ev.Kind {
				case aihelper.EventReady:
					select {
					case readyCh <- struct{}{}:
					default:
					}
				case aihelper.EventStopped:
					select {
					case stoppedCh <- struct{}{}:
					default:
					}
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewService(built-in): %v", err)
	}
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(t.Context()); err != nil {
		t.Fatalf("svc.Start: %v", err)
	}

	ctx := t.Context()
	select {
	case <-readyCh:
	case <-ctx.Done():
		t.Fatalf("context cancelled waiting for built-in helper EventReady (status=%+v)", svc.HelperStatus())
	}

	if st := svc.HelperStatus(); st.State != aihelper.StateReady || st.Port <= 0 {
		t.Fatalf("unexpected ready HelperStatus: %+v", st)
	}

	// Startup backfill should automatically wake on EventReady, embed note_h1, and promote!
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	// Interactive EmbedQuery works against the supervised helper!
	emb, ok := svc.EmbedQuery(t.Context(), "helper search query")
	if !ok || emb.Model != "embeddinggemma-300M-Q8_0" || len(emb.Vector) != 4 {
		t.Fatalf("EmbedQuery via built-in helper = (%+v, %v)", emb, ok)
	}

	// Close stops the supervised helper cleanly.
	stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer stopCancel()
	if err := svc.Close(stopCtx); err != nil {
		t.Fatalf("svc.Close: %v", err)
	}
	select {
	case <-stoppedCh:
	case <-ctx.Done():
		t.Fatal("timed out waiting for EventStopped")
	}
	if st := svc.HelperStatus(); st.State != aihelper.StateStopped {
		t.Fatalf("HelperStatus after Close = %+v, want stopped", st)
	}
}

func TestServiceSweepOrphansJob(t *testing.T) {
	t.Parallel()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")

	// Seed an orphaned dirty row pointing to a non-existent Note.
	if _, err := f.store.MarkDirty(t.Context(), "ws_1", embeddings.ItemKindNote, "note_deleted"); err != nil {
		t.Fatal(err)
	}

	mgr, updates := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:     f.dbStore,
		Jobs:   mgr,
		Config: config.AIEmbeddingsSettings{},
		Clock:  f.clk,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	// Advance clock by 24h so the periodic orphan sweep runs.
	f.clk.Advance(jobs.DailyPruningInterval)
	mgr.Wake()

	done := waitJobStatus(t, updates, embeddings.JobKindSweepOrphans, jobs.StatusSucceeded)
	var prog embeddings.OrphanSweepProgress
	if err := json.Unmarshal(done.Progress, &prog); err != nil {
		t.Fatalf("unmarshal sweep progress: %v", err)
	}
	if prog.DeletedDirtyItems != 1 {
		t.Fatalf("sweep DeletedDirtyItems = %d, want 1", prog.DeletedDirtyItems)
	}
}

func TestServiceBuiltInMissingBinaryDegradesToFTSOnly(t *testing.T) {
	t.Parallel()
	f := newTestFixtures(t)
	var logBuf bytes.Buffer
	logger, err := logging.New(logging.Options{Writer: &logBuf, Level: "debug", Format: "json"})
	if err != nil {
		t.Fatal(err)
	}

	mgr, _ := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:     f.dbStore,
		Jobs:   mgr,
		Config: config.AIEmbeddingsSettings{ModelFile: "/nonexistent/model.gguf"},
		Clock:  f.clk,
		Logger: logger,
		CustomizeHelper: func(cfg *aihelper.Config) {
			cfg.BinaryPath = "/nonexistent/llama-server"
			cfg.GOOS = "darwin"
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	// Start must succeed (degrading cleanly to FTS5-only) instead of crashing boot.
	if err := svc.Start(t.Context()); err != nil {
		t.Fatalf("svc.Start should degrade gracefully on missing helper binary, got: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	if _, ok := svc.EmbedQuery(t.Context(), "fallback query"); ok {
		t.Fatal("EmbedQuery should return false when built-in helper failed to start")
	}
	if rs, err := f.store.GetRuntimeState(t.Context()); err != nil || rs.Enabled {
		t.Fatalf("expected runtime state enabled=false after helper failure, got (%+v, %v)", rs, err)
	}
	if !strings.Contains(logBuf.String(), `"built_in_helper_unavailable":true`) {
		t.Fatalf("expected structured built_in_helper_unavailable warning, got:\n%s", logBuf.String())
	}
}

func TestServiceReEnableRefreshesEditedItemsAndRequeuesBackfillFailures(t *testing.T) {
	t.Parallel()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	f.seedNote(t, "ws_1", "note_1", "Edited While Disabled")
	f.seedNote(t, "ws_1", "note_2", "Transient Error Note")

	fs := newFakeEmbedServer(t, 4)
	prov := newFakeProvider(embeddings.ItemKindNote)
	prov.setItem("ws_1", "note_1", "original text before disable", true)
	prov.setItem("ws_1", "note_2", "second note text", true)

	// Boot 1: enable and embed both notes.
	mgr1, upd1 := newTestJobsManager(t, f, 0)
	svc1, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:        f.dbStore,
		Jobs:      mgr1,
		Config:    config.AIEmbeddingsSettings{URL: fs.srv.URL, Model: "reenable-model"},
		Clock:     f.clk,
		Providers: []embeddings.Provider{prov},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc1.RegisterJobs(mgr1); err != nil {
		t.Fatal(err)
	}
	if err := mgr1.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := svc1.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	waitJobStatus(t, upd1, embeddings.JobKindBackfill, jobs.StatusSucceeded)
	idx, ok, err := svc1.ActiveIndex(t.Context())
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v)", idx, ok, err)
	}
	_ = svc1.Close(context.Background())
	_ = mgr1.Shutdown(context.Background())

	// Boot 2: disable embeddings and edit note_1 while disabled (no dirty row written).
	if err := f.store.SetEnabled(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	prov.setItem("ws_1", "note_1", "updated text edited while embeddings disabled", true)
	// Also make note_2 fail once on FetchText during re-enable backfill to prove
	// failed backfill items are re-queued to embedding_dirty_items and retried.
	var failNote2Once atomic.Bool
	failNote2Once.Store(true)
	prov.mu.Lock()
	for i := range prov.items {
		if prov.items[i].itemID == "note_2" {
			prov.items[i].text = "updated note 2 text"
			prov.items[i].fetchErr = errors.New("transient read error")
		}
	}
	prov.onFetch = func(_, itemID string) {
		if itemID == "note_2" && failNote2Once.CompareAndSwap(true, false) {
			// FetchText already snapshotted found.fetchErr and released p.mu,
			// so clearing fetchErr synchronously guarantees attempt 1 fails
			// while the re-queued dirty retry deterministically succeeds.
			prov.mu.Lock()
			for i := range prov.items {
				if prov.items[i].itemID == "note_2" {
					prov.items[i].fetchErr = nil
				}
			}
			prov.mu.Unlock()
		}
	}
	prov.mu.Unlock()

	// Boot 3: re-enable embeddings with the same model -> must detect disabled->enabled,
	// run startup backfill, refresh note_1's stale vector, and re-queue + retry note_2!
	mgr3, upd3 := newTestJobsManager(t, f, 0)
	svc3, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:        f.dbStore,
		Jobs:      mgr3,
		Config:    config.AIEmbeddingsSettings{URL: fs.srv.URL, Model: "reenable-model"},
		Clock:     f.clk,
		Providers: []embeddings.Provider{prov},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc3.RegisterJobs(mgr3); err != nil {
		t.Fatal(err)
	}
	if err := svc3.SyncRuntimeState(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := mgr3.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := svc3.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc3.Close(context.Background()) })

	waitJobStatus(t, upd3, embeddings.JobKindBackfill, jobs.StatusSucceeded)
	waitJobStatus(t, upd3, embeddings.JobKindDrainDirty, jobs.StatusSucceeded)

	ref1, ok1, err := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, "note_1")
	if err != nil || !ok1 || ref1.ContentHash != embeddings.ContentHash("updated text edited while embeddings disabled") {
		t.Fatalf("note_1 ref after re-enable = (%+v, %v, %v), want updated hash", ref1, ok1, err)
	}
	ref2, ok2, err := f.store.GetItemRef(t.Context(), idx.ID, "ws_1", embeddings.ItemKindNote, "note_2")
	if err != nil || !ok2 || ref2.ContentHash != embeddings.ContentHash("updated note 2 text") {
		t.Fatalf("note_2 ref after dirty retry = (%+v, %v, %v), want updated hash", ref2, ok2, err)
	}
}

func TestResetKindEmbeddingsDuringInFlightBackfillSliceIsNotLost(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	f.seedNote(t, "ws_1", "note_race", "Note Race")
	f.seedDriveFile(t, "ws_1", "drive_race", "drive_race.txt")

	inDriveSlice := make(chan struct{})
	releaseDriveSlice := make(chan struct{})
	var drivePausedOnce sync.Once

	fs := newFakeEmbedServer(t, 4)
	fs.mu.Lock()
	fs.onRequest = func(inputs []string) {
		for _, text := range inputs {
			if strings.Contains(text, "DRIVE-FINAL-SLICE-MARKER") {
				drivePausedOnce.Do(func() {
					close(inDriveSlice)
					select {
					case <-releaseDriveSlice:
					case <-ctx.Done():
					}
				})
			}
		}
	}
	fs.mu.Unlock()

	noteProv := newFakeProvider(embeddings.ItemKindNote)
	noteProv.setItem("ws_1", "note_race", "NOTE-FIRST-SLICE-MARKER", true)
	driveProv := newFakeProvider(embeddings.ItemKindDrive)
	driveProv.setItem("ws_1", "drive_race", "DRIVE-FINAL-SLICE-MARKER", true)

	mgr, updates := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:         f.dbStore,
		Jobs:       mgr,
		Config:     config.AIEmbeddingsSettings{URL: fs.srv.URL, Model: "concurrent-reset-model"},
		Clock:      f.clk,
		BatchSize:  1,
		DeferDelay: 10 * time.Millisecond,
		Providers:  []embeddings.Provider{noteProv, driveProv},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := svc.SyncRuntimeState(ctx); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(ctx); err != nil {
		t.Fatalf("svc.Start: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	// Wait until slice 1 (note_race) has completed and slice 2 (drive_race — the
	// final provider) is paused mid-flight inside the embedding request.
	select {
	case <-inDriveSlice:
	case <-ctx.Done():
		t.Fatalf("context cancelled waiting for drive backfill slice: %v", ctx.Err())
	}

	// Reset note vectors concurrently while slice 2 is in flight with stale
	// CompletedKinds=["note"], then release slice 2.
	cleared, err := svc.Store().ResetKindEmbeddings(ctx, embeddings.ItemKindNote, nil, nil)
	if err != nil {
		close(releaseDriveSlice)
		t.Fatalf("ResetKindEmbeddings(note): %v", err)
	}
	if cleared != 1 {
		close(releaseDriveSlice)
		t.Fatalf("cleared note refs = %d, want 1", cleared)
	}
	close(releaseDriveSlice)

	// Slice 2 must detect the concurrent rewind, defer instead of saving Done=true,
	// and re-embed note_race before the backfill job finishes as succeeded.
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	active, ok, err := svc.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v), want active index", active, ok, err)
	}
	if _, ok, err := f.store.GetItemRef(ctx, active.ID, "ws_1", embeddings.ItemKindNote, "note_race"); err != nil || !ok {
		t.Fatalf("note_race was left unembedded after concurrent reset during final backfill slice: ok=%v err=%v", ok, err)
	}
	if _, ok, err := f.store.GetItemRef(ctx, active.ID, "ws_1", embeddings.ItemKindDrive, "drive_race"); err != nil || !ok {
		t.Fatalf("drive_race ref missing after backfill: ok=%v err=%v", ok, err)
	}
}

func TestServiceNomicPrefixesRawExcerptsFloorAndMailEligibility(t *testing.T) {
	t.Parallel()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	f.seedNote(t, "ws_1", "note_nomic", "Nomic Note")
	f.seedMailAccount(t, "ws_1", "mac_nomic")
	f.seedMailFolder(t, "ws_1", "mac_nomic", "mfl_inbox", "INBOX")
	f.seedMailMessageFull(t, "ws_1", "mac_nomic", "mfl_inbox", "msg_nomic", 1, "Quarterly review", "Revenue grew this quarter.", "", 1, 0)
	f.seedMailMessageFull(t, "ws_1", "mac_nomic", "mfl_inbox", "msg_nomic_dup", 2, "Quarterly review", "Revenue grew this quarter.", "", 1, 0)

	fs := newFakeEmbedServer(t, 4)

	noteProv := newFakeProvider(embeddings.ItemKindNote)
	noteProv.setItem("ws_1", "note_nomic", "Nomic architecture notes for semantic search", true)

	mailProv := newFakeProvider(embeddings.ItemKindMail)
	mailText, ok := embeddings.FormatMailEmbeddingText("Quarterly review", "Revenue grew this quarter.", "")
	if !ok {
		t.Fatal("FormatMailEmbeddingText returned false")
	}
	mailProv.setItem("ws_1", "msg_nomic", mailText, true)
	mailProv.setItem("ws_1", "msg_nomic_dup", mailText, true)

	mgr, updates := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:         f.dbStore,
		Jobs:       mgr,
		Config:     config.AIEmbeddingsSettings{URL: fs.srv.URL, Model: "nomic-embed-text:latest"},
		Clock:      f.clk,
		DeferDelay: 10 * time.Millisecond,
		Providers:  []embeddings.Provider{noteProv, mailProv},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(t.Context()); err != nil {
		t.Fatalf("svc.Start: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	ctx := t.Context()
	active, ok, err := svc.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v), want active index", active, ok, err)
	}
	if active.SimilarityFloor != embeddings.NomicSimilarityFloor {
		t.Fatalf("active.SimilarityFloor = %v, want %v", active.SimilarityFloor, embeddings.NomicSimilarityFloor)
	}

	// Stored note excerpt must NEVER carry the "search_document: " prefix.
	noteRef, found, err := f.store.GetItemRef(ctx, active.ID, "ws_1", embeddings.ItemKindNote, "note_nomic")
	if err != nil || !found {
		t.Fatalf("GetItemRef(note_nomic) = (%+v, %v, %v)", noteRef, found, err)
	}
	wantNoteHash := embeddings.ContentHashForModel("nomic-embed-text:latest", "Nomic architecture notes for semantic search")
	if noteRef.ContentHash != wantNoteHash {
		t.Fatalf("note_nomic ContentHash = %q, want profile-tagged %q", noteRef.ContentHash, wantNoteHash)
	}
	chunks, err := f.store.ListChunksForContent(ctx, active.ID, "ws_1", noteRef.ContentHash)
	if err != nil || len(chunks) != 1 {
		t.Fatalf("ListChunksForContent = (%+v, %v), want 1 chunk", chunks, err)
	}
	if strings.HasPrefix(chunks[0].ExcerptText, embeddings.NomicDocumentPrefix) {
		t.Fatalf("stored excerpt leaked document prefix: %q", chunks[0].ExcerptText)
	}
	if chunks[0].ExcerptText != "Nomic architecture notes for semantic search" {
		t.Fatalf("stored excerpt = %q", chunks[0].ExcerptText)
	}

	// Both mail messages (including duplicate linked via LinkExistingContent) must
	// pass transactional mail eligibility verification under Nomic's HashTag.
	for _, msgID := range []string{"msg_nomic", "msg_nomic_dup"} {
		ref, found, err := f.store.GetItemRef(ctx, active.ID, "ws_1", embeddings.ItemKindMail, msgID)
		if err != nil || !found {
			t.Fatalf("GetItemRef(%s) = (%+v, %v, %v), want stored mail ref", msgID, ref, found, err)
		}
		mailChunks, err := f.store.ListChunksForContent(ctx, active.ID, "ws_1", ref.ContentHash)
		if err != nil || len(mailChunks) != 1 {
			t.Fatalf("ListChunksForContent(%s) = (%+v, %v)", msgID, mailChunks, err)
		}
		if strings.HasPrefix(mailChunks[0].ExcerptText, embeddings.NomicDocumentPrefix) {
			t.Fatalf("mail excerpt leaked document prefix: %q", mailChunks[0].ExcerptText)
		}
	}

	// Interactive query must send "search_query: ".
	if _, ok := svc.EmbedQuery(ctx, "quarterly revenue"); !ok {
		t.Fatal("EmbedQuery returned false")
	}

	fs.mu.Lock()
	defer fs.mu.Unlock()
	sawDocPrefix := false
	sawQueryPrefix := false
	for _, batch := range fs.inputsSeen {
		for _, in := range batch {
			if in == "search_document: Nomic architecture notes for semantic search" {
				sawDocPrefix = true
			}
			if in == "search_query: quarterly revenue" {
				sawQueryPrefix = true
			}
		}
	}
	if !sawDocPrefix {
		t.Errorf("endpoint never received Nomic document prefix; inputs=%v", fs.inputsSeen)
	}
	if !sawQueryPrefix {
		t.Errorf("endpoint never received Nomic query prefix; inputs=%v", fs.inputsSeen)
	}
}

func TestServiceBuiltIn512ContextHelperSizingChunkCapAndFloor(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		filename  string
		wantFloor float64
	}{
		{
			name:      "bge-small-en-v1.5",
			filename:  "bge-small-en-v1.5-q8_0.gguf",
			wantFloor: embeddings.BGESmallSimilarityFloor,
		},
		{
			name:      "all-MiniLM-L6-v2",
			filename:  "all-MiniLM-L6-v2-Q8_0.gguf",
			wantFloor: embeddings.AllMiniLMSimilarityFloor,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f := newTestFixtures(t)
			f.seedWorkspace(t, "ws_1")
			f.seedNote(t, "ws_1", "note_long", "Long 512 Note")

			binDir := t.TempDir()
			exe, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}
			fakeBin := filepath.Join(binDir, "llama-server")
			if err := os.Symlink(exe, fakeBin); err != nil {
				t.Fatal(err)
			}
			modelFile := filepath.Join(t.TempDir(), tc.filename)
			if err := os.WriteFile(modelFile, []byte("fake-gguf"), 0o600); err != nil {
				t.Fatal(err)
			}

			longDoc := strings.Repeat("compact context semantic retrieval sentence ", 40) // ~1760 chars
			prov := newFakeProvider(embeddings.ItemKindNote)
			prov.setItem("ws_1", "note_long", longDoc, true)

			var gotCtx, gotBatch, gotUBatch int
			readyCh := make(chan struct{}, 1)

			mgr, updates := newTestJobsManager(t, f, 0)
			svc, err := embeddings.NewService(embeddings.ServiceOptions{
				DB:        f.dbStore,
				Jobs:      mgr,
				Config:    config.AIEmbeddingsSettings{ModelFile: modelFile},
				ModelPath: modelFile,
				Clock:     f.clk,
				Providers: []embeddings.Provider{prov},
				CustomizeHelper: func(cfg *aihelper.Config) {
					gotCtx = cfg.CtxSize
					gotBatch = cfg.BatchSize
					gotUBatch = cfg.UBatchSize
					cfg.BinaryPath = fakeBin
					cfg.GOOS = "darwin"
					cfg.DisableNice = true
					cfg.StartupPollInterval = 10 * time.Millisecond
					cfg.OnEvent = func(ev aihelper.Event) {
						if ev.Kind == aihelper.EventReady {
							select {
							case readyCh <- struct{}{}:
							default:
							}
						}
					}
				},
			})
			if err != nil {
				t.Fatalf("NewService: %v", err)
			}
			t.Cleanup(func() { _ = svc.Close(context.Background()) })

			if gotCtx != 512 || gotBatch != 512 || gotUBatch != 512 {
				t.Fatalf("aihelper context/batch/ubatch = (%d, %d, %d), want (512, 512, 512)", gotCtx, gotBatch, gotUBatch)
			}

			if err := svc.RegisterJobs(mgr); err != nil {
				t.Fatal(err)
			}
			if err := mgr.Start(t.Context()); err != nil {
				t.Fatal(err)
			}
			if err := svc.Start(t.Context()); err != nil {
				t.Fatalf("svc.Start: %v", err)
			}

			select {
			case <-readyCh:
			case <-t.Context().Done():
				t.Fatalf("timed out waiting for helper EventReady (status=%+v)", svc.HelperStatus())
			}

			waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

			active, ok, err := svc.ActiveIndex(t.Context())
			if err != nil || !ok {
				t.Fatalf("ActiveIndex = (%+v, %v, %v)", active, ok, err)
			}
			if active.SimilarityFloor != tc.wantFloor {
				t.Fatalf("active.SimilarityFloor = %v, want %v", active.SimilarityFloor, tc.wantFloor)
			}

			// 1760-char document must be split into multiple chunks under the 512-token profile.
			ref, found, err := f.store.GetItemRef(t.Context(), active.ID, "ws_1", embeddings.ItemKindNote, "note_long")
			if err != nil || !found {
				t.Fatalf("GetItemRef = (%+v, %v, %v)", ref, found, err)
			}
			chunks, err := f.store.ListChunksForContent(t.Context(), active.ID, "ws_1", ref.ContentHash)
			if err != nil {
				t.Fatalf("ListChunksForContent: %v", err)
			}
			if len(chunks) < 4 {
				t.Fatalf("512-context model stored %d chunk(s) for 1760-char note, want >= 4", len(chunks))
			}
		})
	}
}

func TestServiceUpgradesStaleStage1NomicIndexAutomatically(t *testing.T) {
	t.Parallel()
	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")
	f.seedNote(t, "ws_1", "note_legacy", "Legacy Note")

	ctx := t.Context()
	// Simulate a pre-upgrade Stage 1 active index for external "nomic-embed-text"
	// created with the old hardcoded 0.30 similarity floor and untagged Stage 1 hash.
	legacyIdx, _, err := f.store.EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "nomic-embed-text",
		Dimensions:      4,
		SimilarityFloor: embeddings.DefaultIndexSimilarityFloor,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex(legacy): %v", err)
	}
	if _, err := f.store.PromoteIndex(ctx, legacyIdx.ID); err != nil {
		t.Fatalf("PromoteIndex(legacy): %v", err)
	}
	const noteText = "Pre-upgrade note embedded without search_document prefix"
	legacyHash := embeddings.ContentHash(noteText)
	if err := f.store.UpsertItemChunks(ctx, legacyIdx.ID, "ws_1", embeddings.ItemKindNote, "note_legacy", legacyHash, []embeddings.ChunkInput{
		{ChunkIndex: 0, ChunkHash: legacyHash, ExcerptText: noteText, Vector: []float32{1, 0, 0, 0}},
	}); err != nil {
		t.Fatalf("UpsertItemChunks(legacy): %v", err)
	}
	if err := f.store.SetEnabled(ctx, true); err != nil {
		t.Fatalf("SetEnabled: %v", err)
	}

	fs := newFakeEmbedServer(t, 4)
	noteProv := newFakeProvider(embeddings.ItemKindNote)
	noteProv.setItem("ws_1", "note_legacy", noteText, true)

	mgr, updates := newTestJobsManager(t, f, 0)
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:         f.dbStore,
		Jobs:       mgr,
		Config:     config.AIEmbeddingsSettings{URL: fs.srv.URL, Model: "nomic-embed-text"},
		Clock:      f.clk,
		DeferDelay: 10 * time.Millisecond,
		Providers:  []embeddings.Provider{noteProv},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}

	// Before the rebuild promotes, ActiveIndex must stay FTS5-only instead of
	// mixing Nomic's search_query prefix against unprefixed Stage 1 vectors.
	if _, ok, err := svc.ActiveIndex(ctx); err != nil || ok {
		t.Fatalf("ActiveIndex before upgrade backfill = (%v, %v), want (false, nil)", ok, err)
	}

	if err := mgr.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(ctx); err != nil {
		t.Fatalf("svc.Start: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	// Startup must automatically enqueue and complete a background rebuild into
	// a fresh index generation with Nomic's calibrated floor and profile-tagged hashes.
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	active, ok, err := svc.ActiveIndex(ctx)
	if err != nil || !ok {
		t.Fatalf("ActiveIndex after upgrade = (%+v, %v, %v), want promoted index", active, ok, err)
	}
	if active.ID == legacyIdx.ID {
		t.Fatalf("expected new promoted index ID, still on legacy index %d", legacyIdx.ID)
	}
	if active.SimilarityFloor != embeddings.NomicSimilarityFloor {
		t.Fatalf("active.SimilarityFloor = %v, want %v", active.SimilarityFloor, embeddings.NomicSimilarityFloor)
	}

	ref, found, err := f.store.GetItemRef(ctx, active.ID, "ws_1", embeddings.ItemKindNote, "note_legacy")
	if err != nil || !found {
		t.Fatalf("GetItemRef after upgrade = (%+v, %v, %v)", ref, found, err)
	}
	wantHash := embeddings.ContentHashForModel("nomic-embed-text", noteText)
	if ref.ContentHash != wantHash {
		t.Fatalf("upgraded ContentHash = %q, want %q", ref.ContentHash, wantHash)
	}

	// Legacy index must have been retired and dropped on promotion.
	if indexes, err := f.store.ListIndexes(ctx); err != nil || len(indexes) != 1 || indexes[0].ID != active.ID {
		t.Fatalf("ListIndexes after upgrade = (%+v, %v), want only new index %d", indexes, err, active.ID)
	}
}

func TestProbeBuiltInValidation(t *testing.T) {
	t.Parallel()

	f := newTestFixtures(t)
	modelsDir := t.TempDir()
	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:        f.dbStore,
		ModelsDir: modelsDir,
		Clock:     f.clk,
		ProbeAvailability: func() aihelper.Availability {
			return aihelper.Availability{LlamaServerFound: true, PrlimitRequired: false, PrlimitFound: true}
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	// 1. Non-.gguf path is rejected immediately without probing host files.
	nonGGUF := filepath.Join(modelsDir, "secret.txt")
	if err := os.WriteFile(nonGGUF, []byte("plain text"), 0o600); err != nil {
		t.Fatal(err)
	}
	if res := svc.ProbeBuiltIn(t.Context(), nonGGUF); res.OK || res.ErrorCode != "invalid_model_file" {
		t.Fatalf("ProbeBuiltIn(non-.gguf) = %+v, want invalid_model_file", res)
	}

	// 2. Missing .gguf file returns missing_model.
	if res := svc.ProbeBuiltIn(t.Context(), filepath.Join(modelsDir, "missing.gguf")); res.OK || res.ErrorCode != "missing_model" {
		t.Fatalf("ProbeBuiltIn(missing) = %+v, want missing_model", res)
	}

	// 3. Corrupt / non-GGUF-header .gguf file returns invalid_model_file.
	badGGUF := filepath.Join(modelsDir, "corrupt.gguf")
	if err := os.WriteFile(badGGUF, []byte("NOTG1234"), 0o600); err != nil {
		t.Fatal(err)
	}
	if res := svc.ProbeBuiltIn(t.Context(), badGGUF); res.OK || res.ErrorCode != "invalid_model_file" {
		t.Fatalf("ProbeBuiltIn(bad magic) = %+v, want invalid_model_file", res)
	}

	// 4. Valid GGUF header for a curated catalog model succeeds and reports catalog dimensions.
	goodGGUF := filepath.Join(modelsDir, "bge-small-en-v1.5-q8_0.gguf")
	if err := os.WriteFile(goodGGUF, []byte("GGUF\x03\x00\x00\x00"), 0o600); err != nil {
		t.Fatal(err)
	}
	res := svc.ProbeBuiltIn(t.Context(), goodGGUF)
	if !res.OK || res.Dimensions != 384 {
		t.Fatalf("ProbeBuiltIn(valid curated GGUF) = %+v, want ok=true dims=384", res)
	}
}

func TestServiceModeAwareBatchingAndLiveModeSwitch(t *testing.T) {
	t.Parallel()

	f := newTestFixtures(t)
	f.seedWorkspace(t, "ws_1")

	binDir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	fakeBin := filepath.Join(binDir, "llama-server")
	if err := os.Symlink(exe, fakeBin); err != nil {
		t.Fatal(err)
	}
	modelFile := filepath.Join(t.TempDir(), "embeddinggemma-300M-Q8_0.gguf")
	if err := os.WriteFile(modelFile, []byte("dim=4"), 0o600); err != nil {
		t.Fatal(err)
	}

	prov := newFakeProvider(embeddings.ItemKindNote)
	for i := 0; i < 10; i++ {
		id := fmt.Sprintf("short_%02d", i)
		f.seedNote(t, "ws_1", id, "Short Note "+id)
		prov.setItem("ws_1", id, fmt.Sprintf("Built-in short note body number %02d for batch cap testing.", i), true)
	}

	readyCh := make(chan struct{}, 4)
	mgr, updates := newTestJobsManager(t, f, 0)

	// External endpoint records every non-probe batch size and verifies external
	// mode uses the 32-chunk cap without the built-in 4-chunk / char-budget cap.
	var (
		extMu        sync.Mutex
		extDocCounts []int
		extDocChars  []int
	)
	extSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Model string   `json:"model"`
			Input []string `json:"input"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		isProbe := len(req.Input) == 1 && strings.Contains(req.Input[0], "outpost embeddings probe")
		if !isProbe {
			totalChars := 0
			for _, s := range req.Input {
				totalChars += len([]rune(s))
			}
			extMu.Lock()
			extDocCounts = append(extDocCounts, len(req.Input))
			extDocChars = append(extDocChars, totalChars)
			extMu.Unlock()
		}
		type datum struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		}
		resp := struct {
			Data []datum `json:"data"`
		}{Data: make([]datum, len(req.Input))}
		for i, text := range req.Input {
			resp.Data[i] = datum{Index: i, Embedding: deterministicVector(text, 4)}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(extSrv.Close)

	svc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:   f.dbStore,
		Jobs: mgr,
		Config: config.AIEmbeddingsSettings{
			ModelFile: modelFile,
		},
		ModelPath:  modelFile,
		Clock:      f.clk,
		DeferDelay: 10 * time.Millisecond,
		Providers:  []embeddings.Provider{prov},
		CustomizeHelper: func(cfg *aihelper.Config) {
			cfg.BinaryPath = fakeBin
			cfg.GOOS = "darwin"
			cfg.DisableNice = true
			cfg.StartupPollInterval = 10 * time.Millisecond
			cfg.OnEvent = func(ev aihelper.Event) {
				if ev.Kind == aihelper.EventReady {
					select {
					case readyCh <- struct{}{}:
					default:
					}
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = svc.Close(stopCtx)
	})
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := svc.Start(t.Context()); err != nil {
		t.Fatalf("svc.Start: %v", err)
	}

	waitHelperReady := func() int {
		t.Helper()
		select {
		case <-readyCh:
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for built-in helper ready (status=%+v)", svc.HelperStatus())
		}
		st := svc.HelperStatus()
		if st.State != aihelper.StateReady || st.Port <= 0 {
			t.Fatalf("unexpected helper status: %+v", st)
		}
		return st.Port
	}

	type helperReq struct {
		Count      int   `json:"count"`
		CharCounts []int `json:"char_counts"`
		TotalChars int   `json:"total_chars"`
		IsProbe    bool  `json:"is_probe"`
	}
	fetchHelperReqs := func(port int) []helperReq {
		t.Helper()
		resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/test-requests", port))
		if err != nil {
			t.Fatalf("GET /test-requests: %v", err)
		}
		defer resp.Body.Close()
		var out []helperReq
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatalf("decode /test-requests: %v", err)
		}
		return out
	}
	clearHelperReqs := func(port int) {
		t.Helper()
		req, err := http.NewRequest(http.MethodDelete, fmt.Sprintf("http://127.0.0.1:%d/test-requests", port), nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("DELETE /test-requests: %v", err)
		}
		_ = resp.Body.Close()
	}

	// 1. Built-in mode backfill of 10 short notes caps every batch at 4 chunks ([4, 4, 2]).
	port1 := waitHelperReady()
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	builtInClient, err := svc.CurrentClientForTest()
	if err != nil {
		t.Fatalf("CurrentClientForTest(built-in): %v", err)
	}
	if builtInClient.BatchTimeoutForTest() != embeddings.DefaultBuiltInBatchTimeout {
		t.Fatalf("built-in client BatchTimeout = %v, want %v", builtInClient.BatchTimeoutForTest(), embeddings.DefaultBuiltInBatchTimeout)
	}
	if builtInClient.ProbeTimeoutForTest() != embeddings.DefaultProbeTimeout {
		t.Fatalf("built-in client ProbeTimeout = %v, want %v", builtInClient.ProbeTimeoutForTest(), embeddings.DefaultProbeTimeout)
	}
	if builtInClient.InteractiveTimeoutForTest() != embeddings.DefaultInteractiveTimeout {
		t.Fatalf("built-in client InteractiveTimeout = %v, want %v", builtInClient.InteractiveTimeoutForTest(), embeddings.DefaultInteractiveTimeout)
	}

	var backfillCounts []int
	for _, r := range fetchHelperReqs(port1) {
		if !r.IsProbe {
			backfillCounts = append(backfillCounts, r.Count)
		}
	}
	if !slices.Equal(backfillCounts, []int{4, 4, 2}) {
		t.Fatalf("built-in backfill batch counts = %v, want [4 4 2]", backfillCounts)
	}

	// 2. Built-in mode dirty-item drain with 5 dense ~1700-char notes splits on the
	// built-in character budget (4800 chars): 1700+1700=3400 <= 4800, 3*1700=5100 > 4800 -> [2, 2, 1].
	clearHelperReqs(port1)
	for i := 0; i < 5; i++ {
		id := fmt.Sprintf("dense_%02d", i)
		f.seedNote(t, "ws_1", id, "Dense Note "+id)
		body := fmt.Sprintf("dense-%02d ", i) + strings.Repeat("x", 1691)
		prov.setItem("ws_1", id, body, true)
		if _, err := f.store.MarkDirty(t.Context(), "ws_1", embeddings.ItemKindNote, id); err != nil {
			t.Fatalf("MarkDirty(%s): %v", id, err)
		}
	}
	if err := svc.WakeDirtyWorker(t.Context()); err != nil {
		t.Fatalf("WakeDirtyWorker: %v", err)
	}
	waitJobStatus(t, updates, embeddings.JobKindDrainDirty, jobs.StatusSucceeded)

	var dirtyCounts []int
	for _, r := range fetchHelperReqs(port1) {
		if !r.IsProbe {
			dirtyCounts = append(dirtyCounts, r.Count)
			if r.TotalChars > embeddings.DefaultBuiltInMaxCharsPerRequest {
				t.Fatalf("built-in dirty request total chars = %d, exceeds budget %d", r.TotalChars, embeddings.DefaultBuiltInMaxCharsPerRequest)
			}
		}
	}
	if !slices.Equal(dirtyCounts, []int{2, 2, 1}) {
		t.Fatalf("built-in dirty char-budget batch counts = %v, want [2 2 1]", dirtyCounts)
	}

	// 3. Live Reconfigure from built-in -> external switches immediately to 60s batch
	// timeout and 32-chunk cap (without built-in char-budget cap).
	// Seed 10 multi-chunk dense notes (4 chunks each = 40 chunks total) so a single
	// 24-item slice sends 40 chunks -> split as [32, 8] (> 4800 chars per request).
	for i := 0; i < 10; i++ {
		id := fmt.Sprintf("ext_multi_%02d", i)
		f.seedNote(t, "ws_1", id, "Ext Multi "+id)
		var b strings.Builder
		for p := 0; p < 4; p++ {
			if p > 0 {
				b.WriteString("\n\n")
			}
			fmt.Fprintf(&b, "ext-note-%02d-part-%d ", i, p)
			b.WriteString(strings.Repeat("m", 1500))
		}
		prov.setItem("ws_1", id, b.String(), true)
	}
	// Remove the earlier short/dense notes from provider listing so external backfill
	// processes our 10 multi-chunk notes in a single 10-item slice.
	for i := 0; i < 10; i++ {
		prov.setItem("ws_1", fmt.Sprintf("short_%02d", i), "", false)
	}
	for i := 0; i < 5; i++ {
		prov.setItem("ws_1", fmt.Sprintf("dense_%02d", i), "", false)
	}

	if err := svc.Reconfigure(t.Context(), config.AIEmbeddingsSettings{
		URL:   extSrv.URL,
		Model: "text-embedding-3-small",
	}, embeddings.ReconfigureOptions{}); err != nil {
		t.Fatalf("Reconfigure(built-in -> external): %v", err)
	}
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	extClient, err := svc.CurrentClientForTest()
	if err != nil {
		t.Fatalf("CurrentClientForTest(external): %v", err)
	}
	if extClient.BatchTimeoutForTest() != embeddings.DefaultBatchTimeout {
		t.Fatalf("external client BatchTimeout = %v, want %v", extClient.BatchTimeoutForTest(), embeddings.DefaultBatchTimeout)
	}
	if extClient.ProbeTimeoutForTest() != embeddings.DefaultProbeTimeout {
		t.Fatalf("external client ProbeTimeout = %v, want %v", extClient.ProbeTimeoutForTest(), embeddings.DefaultProbeTimeout)
	}
	if extClient.InteractiveTimeoutForTest() != embeddings.DefaultInteractiveTimeout {
		t.Fatalf("external client InteractiveTimeout = %v, want %v", extClient.InteractiveTimeoutForTest(), embeddings.DefaultInteractiveTimeout)
	}

	extMu.Lock()
	gotExtCounts := append([]int(nil), extDocCounts...)
	gotExtChars := append([]int(nil), extDocChars...)
	extMu.Unlock()
	if !slices.Equal(gotExtCounts, []int{32, 8}) {
		t.Fatalf("external backfill batch counts = %v, want [32 8]", gotExtCounts)
	}
	if gotExtChars[0] <= embeddings.DefaultBuiltInMaxCharsPerRequest {
		t.Fatalf("external first batch chars = %d, expected > built-in budget %d", gotExtChars[0], embeddings.DefaultBuiltInMaxCharsPerRequest)
	}

	// 4. Live Reconfigure from external -> built-in restores 120s batch timeout and
	// 4-chunk cap immediately.
	for i := 0; i < 10; i++ {
		prov.setItem("ws_1", fmt.Sprintf("ext_multi_%02d", i), "", false)
	}
	for i := 0; i < 6; i++ {
		id := fmt.Sprintf("back_%02d", i)
		f.seedNote(t, "ws_1", id, "Back Note "+id)
		prov.setItem("ws_1", id, fmt.Sprintf("Back in built-in mode note %02d.", i), true)
	}

	if err := svc.Reconfigure(t.Context(), config.AIEmbeddingsSettings{
		ModelFile: modelFile,
	}, embeddings.ReconfigureOptions{ModelPath: modelFile}); err != nil {
		t.Fatalf("Reconfigure(external -> built-in): %v", err)
	}
	port2 := waitHelperReady()
	waitJobStatus(t, updates, embeddings.JobKindBackfill, jobs.StatusSucceeded)

	reBuiltInClient, err := svc.CurrentClientForTest()
	if err != nil {
		t.Fatalf("CurrentClientForTest(re-built-in): %v", err)
	}
	if reBuiltInClient.BatchTimeoutForTest() != embeddings.DefaultBuiltInBatchTimeout {
		t.Fatalf("switched-back built-in client BatchTimeout = %v, want %v", reBuiltInClient.BatchTimeoutForTest(), embeddings.DefaultBuiltInBatchTimeout)
	}

	var backCounts []int
	for _, r := range fetchHelperReqs(port2) {
		if !r.IsProbe {
			backCounts = append(backCounts, r.Count)
		}
	}
	if !slices.Equal(backCounts, []int{4, 2}) {
		t.Fatalf("re-enabled built-in backfill batch counts = %v, want [4 2]", backCounts)
	}
}

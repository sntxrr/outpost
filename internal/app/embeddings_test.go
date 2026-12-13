package app_test

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

type appFakeEmbedHandler struct {
	mu         sync.Mutex
	dim        int
	statusCode int
	errorBody  string
	calls      int
	inputs     [][]string
}

func newAppFakeEmbedHandler(dim int) *appFakeEmbedHandler {
	return &appFakeEmbedHandler{dim: dim, statusCode: http.StatusOK}
}

func (h *appFakeEmbedHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Model string   `json:"model"`
		Input []string `json:"input"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}

	h.mu.Lock()
	h.calls++
	h.inputs = append(h.inputs, slices.Clone(req.Input))
	status := h.statusCode
	errBody := h.errorBody
	dim := h.dim
	h.mu.Unlock()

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
	for i := range req.Input {
		vec := make([]float32, dim)
		for d := range dim {
			vec[d] = float32(d + 1)
		}
		resp.Data[i] = datum{Index: i, Embedding: vec}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func (h *appFakeEmbedHandler) callCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.calls
}

func (h *appFakeEmbedHandler) exactInputCount(want string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, batch := range h.inputs {
		for _, in := range batch {
			if in == want {
				n++
			}
		}
	}
	return n
}

func waitStartupBackfillOption(t *testing.T) (testutil.Option, func()) {
	t.Helper()
	done := make(chan struct{}, 1)
	opt := testutil.WithJobRegistrar(func(m *jobs.Manager) error {
		m.SetOnAdminJobUpdated(func(j jobs.Job) {
			if j.Kind == embeddings.JobKindBackfill && j.Status == jobs.StatusSucceeded {
				select {
				case done <- struct{}{}:
				default:
				}
			}
		})
		return nil
	})
	wait := func() {
		t.Helper()
		ctx := t.Context()
		select {
		case <-done:
		case <-ctx.Done():
			t.Fatalf("context cancelled waiting for startup embeddings.backfill to succeed: %v", ctx.Err())
		}
	}
	return opt, wait
}
func promoteTestActiveIndex(t *testing.T, svc *embeddings.Service, model string, dim int) embeddings.Index {
	t.Helper()
	idx, _, err := svc.Store().EnsureBuildingIndex(t.Context(), embeddings.IndexSpec{
		Model:           model,
		Dimensions:      dim,
		SimilarityFloor: embeddings.DefaultIndexSimilarityFloor,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}
	if _, err := svc.Store().PromoteIndex(t.Context(), idx.ID); err != nil {
		t.Fatalf("PromoteIndex: %v", err)
	}
	return idx
}

func putAdminSyncPrivateOrigins(t *testing.T, f isolationFixture, origins []string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/admin/settings/sync", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, body = doJSONReq(t, f.ti, http.MethodPut, "/api/v1/admin/settings/sync", map[string]any{
		"feed_poll_minutes": 60,
		"private_origins":   origins,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
}

func TestEmbeddingsOptionBOutboundApprovalAndLoopbackIsolationHTTP(t *testing.T) {
	t.Parallel()

	embedHandler := newAppFakeEmbedHandler(4)
	embedSrv := httptest.NewServer(embedHandler)
	t.Cleanup(embedSrv.Close)
	_, embedPort, err := net.SplitHostPort(embedSrv.Listener.Addr().String())
	if err != nil {
		t.Fatalf("SplitHostPort: %v", err)
	}

	var ollamaDials atomic.Int32
	ollamaOrigin := "http://ollama:" + embedPort

	f := newIsolationFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   ollamaOrigin,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "test-embed",
		}),
		testutil.WithProviderNetwork(outbound.Network{
			LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				switch host {
				case "ollama":
					return []netip.Addr{netip.MustParseAddr(fixturePrivateIP)}, nil
				case "127.0.0.1":
					return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
				default:
					return nil, errors.New("unknown host: " + host)
				}
			},
			Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
				host, _, err := net.SplitHostPort(address)
				if err != nil {
					return nil, err
				}
				if host == fixturePrivateIP {
					ollamaDials.Add(1)
					return (&net.Dialer{}).DialContext(ctx, network, embedSrv.Listener.Addr().String())
				}
				return (&net.Dialer{}).DialContext(ctx, network, address)
			},
		}),
	)

	promoteTestActiveIndex(t, f.ti.Embeddings, "test-embed", 4)
	note := createNoteHTTP(t, f, map[string]any{
		"name":    "Budget Plan.md",
		"content": "Quarterly budget plan for Q4.",
	}, nil)

	// 1. Before Admin approval: http://ollama:<port> is blocked by Option B without
	// dialing the private IP, and unified search still succeeds via FTS5 fallback.
	before := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"quarterly budget"}})
	if len(before.Notes) != 1 || before.Notes[0].ID != note.ID {
		t.Fatalf("expected FTS5 fallback note hit before approval, got %+v", before.Notes)
	}
	if ollamaDials.Load() != 0 || embedHandler.callCount() != 0 {
		t.Fatalf("unapproved private AI host contacted: dials=%d calls=%d, want 0/0", ollamaDials.Load(), embedHandler.callCount())
	}

	// 2. Approve http://ollama:<port> via Admin HTTP settings WITHOUT restarting.
	putAdminSyncPrivateOrigins(t, f, []string{ollamaOrigin})

	after := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"quarterly budget"}})
	if len(after.Notes) != 1 || after.Notes[0].ID != note.ID {
		t.Fatalf("expected note hit after approval, got %+v", after.Notes)
	}
	if got := embedHandler.exactInputCount("quarterly budget"); got != 1 {
		t.Fatalf("query embed call count after approval = %d, want 1", got)
	}

	// 3. Non-AI outbound (Mail) still rejects single-label Docker hosts and loopback.
	for _, blocked := range []string{"ollama:" + embedPort, "127.0.0.1:" + embedPort} {
		if _, err := f.ti.Mail.DialContext(t.Context(), "tcp", blocked); !errors.Is(err, outbound.ErrDestination) {
			t.Fatalf("Mail.DialContext(%q) = %v, want ErrDestination", blocked, err)
		}
	}

	// 4. Revoking http://ollama:<port> takes effect immediately without restarting
	// (transport pool swapped so idle keep-alive connections cannot be reused)
	// and blocks both interactive search queries and background dirty-worker traffic.
	// First flush any pre-revocation embeddings jobs queued while ollama was
	// blocked in step 1 so no pre-revocation work is in flight when we revoke.
	if err := f.ti.Jobs.RunNowByKind(t.Context(), "", embeddings.JobKindBackfill); err != nil {
		t.Fatalf("RunNowByKind(backfill): %v", err)
	}
	if err := f.ti.Jobs.RunNowByKind(t.Context(), "", embeddings.JobKindDrainDirty); err != nil {
		t.Fatalf("RunNowByKind(drain_dirty): %v", err)
	}
	eventuallyDrive(t, "pre-revocation embeddings jobs settled", func() bool {
		dirty, err := f.ti.Embeddings.Store().ListDirtyItems(t.Context(), 1)
		if err != nil || len(dirty) != 0 {
			return false
		}
		var activeJobs int
		err = f.ti.DB.Reader().QueryRowContext(t.Context(), `
			SELECT COUNT(*)
			FROM jobs
			WHERE kind IN (?, ?)
			  AND status IN ('queued', 'running')
		`, embeddings.JobKindBackfill, embeddings.JobKindDrainDirty).Scan(&activeJobs)
		return err == nil && activeJobs == 0
	})

	putAdminSyncPrivateOrigins(t, f, []string{})
	callsAfterApproval := embedHandler.callCount()
	dialsAfterApproval := ollamaDials.Load()

	createNoteHTTP(t, f, map[string]any{
		"name":    "AfterRevoke.md",
		"content": "REVOKED-ORIGIN-NOTE-CANARY must never reach revoked ollama host.",
	}, nil)
	eventuallyDrive(t, "post-revocation dirty worker attempted and blocked", func() bool {
		var attempts int
		err := f.ti.DB.Reader().QueryRowContext(t.Context(), `
			SELECT COALESCE(MAX(attempts), 0)
			FROM jobs
			WHERE kind = ?
			  AND status IN ('queued', 'failed')
			  AND last_error IS NOT NULL
			  AND last_error <> ''
		`, embeddings.JobKindDrainDirty).Scan(&attempts)
		return err == nil && attempts > 0
	})

	revoked := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"quarterly budget"}})
	if len(revoked.Notes) != 1 || revoked.Notes[0].ID != note.ID {
		t.Fatalf("expected FTS5 fallback after revocation, got %+v", revoked.Notes)
	}
	if embedHandler.callCount() != callsAfterApproval || ollamaDials.Load() != dialsAfterApproval {
		t.Fatalf("revoked origin still contacted: calls %d->%d dials %d->%d",
			callsAfterApproval, embedHandler.callCount(), dialsAfterApproval, ollamaDials.Load())
	}

	// 5. AI-only loopback isolation: external AI loopback URL works with zero
	// private_origins entries while Mail's general outbound policy still blocks loopback.
	loopHandler := newAppFakeEmbedHandler(4)
	loopSrv := httptest.NewServer(loopHandler)
	t.Cleanup(loopSrv.Close)
	_, loopPort, err := net.SplitHostPort(loopSrv.Listener.Addr().String())
	if err != nil {
		t.Fatalf("SplitHostPort(loop): %v", err)
	}

	loopBackfillOpt, waitLoopBackfill := waitStartupBackfillOption(t)
	fLoop := newIsolationFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   loopSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "loop-embed",
		}),
		loopBackfillOpt,
	)
	waitLoopBackfill()
	createNoteHTTP(t, fLoop, map[string]any{
		"name":    "Loopback Roadmap.md",
		"content": "Local loopback semantic roadmap.",
	}, nil)

	_ = searchWorkspace(t, fLoop, fLoop.aliceCookie, nil, url.Values{"q": {"loopback roadmap"}})
	if got := loopHandler.exactInputCount("loopback roadmap"); got != 1 {
		t.Fatalf("loopback AI query call count = %d, want 1", got)
	}
	if _, err := fLoop.ti.Mail.DialContext(t.Context(), "tcp", "127.0.0.1:"+loopPort); !errors.Is(err, outbound.ErrDestination) {
		t.Fatalf("Mail.DialContext loopback = %v, want ErrDestination (AI-only loopback isolation)", err)
	}
}

func TestEmbeddingsUnifiedSearchPassThroughAndStartupWarningHTTP(t *testing.T) {
	t.Parallel()

	embedHandler := newAppFakeEmbedHandler(4)
	tlsSrv := httptest.NewTLSServer(embedHandler)
	t.Cleanup(tlsSrv.Close)
	roots := x509.NewCertPool()
	roots.AddCert(tlsSrv.Certificate())

	backfillOpt, waitBackfill := waitStartupBackfillOption(t)
	f := newIsolationFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   "https://example.com",
			"OUTPOST_AI_EMBEDDINGS_MODEL": "remote-embed",
		}),
		testutil.WithProviderNetwork(outbound.Network{
			RootCAs: roots,
			LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				if host == "example.com." {
					return []netip.Addr{netip.MustParseAddr(fixturePublicIP)}, nil
				}
				return nil, errors.New("unknown host: " + host)
			},
			Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, tlsSrv.Listener.Addr().String())
			},
		}),
		backfillOpt,
	)
	waitBackfill()

	// 1. Startup log must emit the structured remote public API privacy warning.
	startupLogs := f.ti.Logs.String()
	if !strings.Contains(startupLogs, `"remote_ai_privacy_warning":true`) {
		t.Fatalf("expected structured remote_ai_privacy_warning on startup, got logs:\n%s", startupLogs)
	}

	note := createNoteHTTP(t, f, map[string]any{
		"name":    "Roadmap.md",
		"content": "Quarterly roadmap milestone.",
	}, nil)
	file := successfulUpload(t, f, "", "Quarterly Roadmap.txt", []byte("Quarterly roadmap attachment"), nil)

	// 2. Unified search across Notes, Drive, and Mail embeds the query ONCE.
	got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"quarterly roadmap"}})
	if len(got.Notes) != 1 || got.Notes[0].ID != note.ID || len(got.Drive) != 1 || got.Drive[0].ID != file.ID {
		t.Fatalf("unexpected unified search hits: notes=%+v drive=%+v", got.Notes, got.Drive)
	}
	if gotCalls := embedHandler.exactInputCount("quarterly roadmap"); gotCalls != 1 {
		t.Fatalf("unified search query embed call count = %d, want 1", gotCalls)
	}

	// 3. Queries under 3 positive free-text chars, operator-only, property equality,
	// and non-embedding pillar prefixes must NOT call /v1/embeddings.
	skippedQueries := []string{"ab", "tag:work", "is:unread", "status = done", "tasks:quarterly"}
	for _, q := range skippedQueries {
		_ = searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {q}})
	}
	for _, q := range skippedQueries {
		if gotCalls := embedHandler.exactInputCount(q); gotCalls != 0 {
			t.Fatalf("skipped query %q triggered embed call: count=%d, want 0", q, gotCalls)
		}
	}
	if gotCalls := embedHandler.exactInputCount("quarterly roadmap"); gotCalls != 1 {
		t.Fatalf("quarterly roadmap embed call count changed after skipped queries: count=%d, want 1", gotCalls)
	}

	// 4. Endpoint error falls back silently to FTS5 without failing HTTP 200 or
	// leaking the search query or raw endpoint error body into logs.
	embedHandler.mu.Lock()
	embedHandler.statusCode = http.StatusInternalServerError
	embedHandler.errorBody = "RAW-ENDPOINT-BODY-CANARY-777"
	embedHandler.mu.Unlock()

	createNoteHTTP(t, f, map[string]any{
		"name":    "Secret Note.md",
		"content": "Fallback search phrase QUERY-SECRET-CANARY-888.",
	}, nil)
	fallback := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"QUERY-SECRET-CANARY-888"}})
	if len(fallback.Notes) != 1 {
		t.Fatalf("expected FTS5 fallback hit when embedding endpoint fails, got %+v", fallback.Notes)
	}

	allLogs := f.ti.Logs.String()
	for _, canary := range []string{"RAW-ENDPOINT-BODY-CANARY-777", "QUERY-SECRET-CANARY-888"} {
		if strings.Contains(allLogs, canary) {
			t.Fatalf("Instance logs leaked canary %q:\n%s", canary, allLogs)
		}
	}
	if !strings.Contains(allLogs, "HTTP 500") {
		t.Fatalf("expected sanitized HTTP 500 error summary in logs, got:\n%s", allLogs)
	}
}

type appFakeNoteProvider struct {
	mu    sync.Mutex
	items []struct {
		wsID   string
		itemID string
		text   string
	}
}

func (p *appFakeNoteProvider) Kind() embeddings.ItemKind { return embeddings.ItemKindNote }

func (p *appFakeNoteProvider) FetchText(_ context.Context, wsID, itemID string) (string, bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, it := range p.items {
		if it.wsID == wsID && it.itemID == itemID {
			return it.text, true, nil
		}
	}
	return "", false, nil
}

func (p *appFakeNoteProvider) ListBackfillBatch(_ context.Context, _ int64, after embeddings.BackfillCursor, limit int) ([]embeddings.BackfillItem, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []embeddings.BackfillItem
	for _, it := range p.items {
		if after.WorkspaceID != "" || after.ItemID != "" {
			if it.wsID < after.WorkspaceID || (it.wsID == after.WorkspaceID && it.itemID <= after.ItemID) {
				continue
			}
		}
		out = append(out, embeddings.BackfillItem{WorkspaceID: it.wsID, ItemID: it.itemID})
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

func (p *appFakeNoteProvider) HasUnembeddedItems(_ context.Context, _ int64) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.items) > 0, nil
}

func TestEmbeddingsStartupBackfillAndAdminJobsPrivacyHTTP(t *testing.T) {
	t.Parallel()

	// 1. Disabled Instance sets embedding_runtime_state.enabled = 0 and writes zero dirty rows.
	fDisabled := newIsolationFixture(t)
	rs, err := fDisabled.ti.Embeddings.Store().GetRuntimeState(t.Context())
	if err != nil || rs.Enabled {
		t.Fatalf("disabled Instance runtime state = (%+v, %v), want enabled=false", rs, err)
	}
	if _, marked, err := fDisabled.ti.Embeddings.Store().MarkDirtyIfEnabled(t.Context(), fDisabled.alice.WorkspaceID, embeddings.ItemKindNote, "note_disabled"); err != nil || marked {
		t.Fatalf("MarkDirtyIfEnabled on disabled Instance = (%v, %v), want (false, nil)", marked, err)
	}

	// 2. Enabled Instance automatically runs startup backfill on registered
	// providers when unembedded items exist, promotes the index to active, and
	// exposes strictly privacy-safe Admin Jobs metadata (no planted marker text).
	embedHandler := newAppFakeEmbedHandler(4)
	embedSrv := httptest.NewServer(embedHandler)
	t.Cleanup(embedSrv.Close)

	secretMarker := "ALICE-EMBED-PRIVACY-MARKER-98765"
	seed := newIsolationFixture(t)
	n1 := createNoteHTTP(t, seed, map[string]any{"name": "Privacy1.md", "content": secretMarker + " one"}, nil)
	n2 := createNoteHTTP(t, seed, map[string]any{"name": "Privacy2.md", "content": secretMarker + " two"}, nil)
	n3 := createNoteHTTP(t, seed, map[string]any{"name": "Privacy3.md", "content": secretMarker + " three"}, nil)
	dataDir := seed.ti.DataDir
	aliceWS := seed.alice.WorkspaceID
	adminCookie := seed.adminCookie
	seed.ti.Server.Close()
	if err := seed.ti.Instance.Close(); err != nil {
		t.Fatalf("close seed instance: %v", err)
	}

	prov := &appFakeNoteProvider{}
	for _, pair := range []struct{ id, text string }{
		{n1.ID, secretMarker + " one"},
		{n2.ID, secretMarker + " two"},
		{n3.ID, secretMarker + " three"},
	} {
		prov.items = append(prov.items, struct {
			wsID   string
			itemID string
			text   string
		}{wsID: aliceWS, itemID: pair.id, text: pair.text})
	}
	slices.SortFunc(prov.items, func(a, b struct {
		wsID   string
		itemID string
		text   string
	}) int {
		return strings.Compare(a.itemID, b.itemID)
	})

	jobSucceeded := make(chan struct{}, 1)
	ti := testutil.NewTestInstance(t,
		testutil.WithDataDir(dataDir),
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "admin-privacy-model",
		}),
		testutil.WithEmbeddingsProviders(prov),
		testutil.WithEmbeddingsBatchSize(2),
		testutil.WithJobRegistrar(func(m *jobs.Manager) error {
			m.SetOnAdminJobUpdated(func(j jobs.Job) {
				if j.Kind == embeddings.JobKindBackfill && j.Status == jobs.StatusSucceeded {
					select {
					case jobSucceeded <- struct{}{}:
					default:
					}
				}
			})
			return nil
		}),
	)

	ctx := t.Context()
	select {
	case <-jobSucceeded:
	case <-ctx.Done():
		t.Fatal("context cancelled waiting for automatic startup embeddings.backfill job to succeed")
	}

	// Verify active index promoted cleanly and all 3 notes were embedded.
	activeIdx, ok, err := ti.Embeddings.ActiveIndex(t.Context())
	if err != nil || !ok || activeIdx.Model != "admin-privacy-model" {
		t.Fatalf("ActiveIndex = (%+v, %v, %v)", activeIdx, ok, err)
	}
	for _, noteID := range []string{n1.ID, n2.ID, n3.ID} {
		if _, found, err := ti.Embeddings.Store().GetItemRef(t.Context(), activeIdx.ID, aliceWS, embeddings.ItemKindNote, noteID); err != nil || !found {
			t.Fatalf("GetItemRef(%s) = (%v, %v), want embedded by startup backfill", noteID, found, err)
		}
	}

	// Admin Jobs listing must include embeddings.backfill and maintenance.sweep_embedding_orphans
	// and must never leak Alice's private Note content marker.
	resp, body := doJSONReq(t, ti, http.MethodGet, adminJobsAPIPath, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	raw := string(body)
	if !strings.Contains(raw, embeddings.JobKindBackfill) {
		t.Fatalf("Admin Jobs missing %s: %s", embeddings.JobKindBackfill, raw)
	}
	if !strings.Contains(raw, embeddings.JobKindSweepOrphans) {
		t.Fatalf("Admin Jobs missing %s: %s", embeddings.JobKindSweepOrphans, raw)
	}
	if strings.Contains(raw, secretMarker) {
		t.Fatalf("Admin Jobs leaked private Workspace marker %q: %s", secretMarker, raw)
	}
}

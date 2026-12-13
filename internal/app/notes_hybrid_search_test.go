package app_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

type notesHybridHTTPEmbedHandler struct {
	mu          sync.Mutex
	statusCode  int
	errorBody   string
	blockMarker string
	calls       int
	inputs      []string
}

func newNotesHybridHTTPEmbedHandler() *notesHybridHTTPEmbedHandler {
	return &notesHybridHTTPEmbedHandler{statusCode: http.StatusOK}
}

func (h *notesHybridHTTPEmbedHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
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
	h.inputs = append(h.inputs, req.Input...)
	status := h.statusCode
	errBody := h.errorBody
	blockMarker := h.blockMarker
	h.mu.Unlock()

	if blockMarker != "" {
		for _, text := range req.Input {
			if strings.Contains(text, blockMarker) {
				<-r.Context().Done()
				return
			}
		}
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
		resp.Data[i] = datum{Index: i, Embedding: appHybridConceptVector(text)}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func (h *notesHybridHTTPEmbedHandler) reset() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.calls = 0
	h.inputs = nil
}

func (h *notesHybridHTTPEmbedHandler) callCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.calls
}

func (h *notesHybridHTTPEmbedHandler) recordedInputs() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.inputs)
}

func (h *notesHybridHTTPEmbedHandler) setError(status int, body string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.statusCode = status
	h.errorBody = body
}

func (h *notesHybridHTTPEmbedHandler) setBlockMarker(marker string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.blockMarker = marker
}

func appHybridConceptVector(text string) []float32 {
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(lower, "tool steve recommended") || strings.Contains(lower, "ripgrep"):
		return []float32{1.0, 0.0, 0.0, 0.0}
	case strings.Contains(lower, "sem-secondary-cli"):
		// cos with [1,0,0,0] = 0.75
		return []float32{0.75, 0.66144, 0.0, 0.0}
	case strings.Contains(lower, "sem-below-floor"):
		// cos with [1,0,0,0] = 0.15 (< 0.30 similarity floor)
		return []float32{0.15, 0.98869, 0.0, 0.0}
	default:
		// Orthogonal negative control (cos = 0.0).
		return []float32{0.0, 0.0, 0.0, 1.0}
	}
}

func waitAppNoteActiveIndex(t *testing.T, ti *testutil.TestInstance) embeddings.Index {
	t.Helper()
	var active embeddings.Index
	eventuallyDrive(t, "active embedding index promoted", func() bool {
		idx, ok, err := ti.Embeddings.ActiveIndex(t.Context())
		if err != nil || !ok {
			return false
		}
		active = idx
		return true
	})
	return active
}

func waitAppNoteEmbedded(t *testing.T, ti *testutil.TestInstance, indexID int64, wsID, itemID string) {
	t.Helper()
	eventuallyDrive(t, "note embedded and dirty queue drained for "+itemID, func() bool {
		if _, ok, err := ti.Embeddings.Store().GetItemRef(t.Context(), indexID, wsID, embeddings.ItemKindNote, itemID); err != nil || !ok {
			return false
		}
		var dirty int
		err := ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = 'note' AND item_id = ?`,
			wsID, itemID).Scan(&dirty)
		return err == nil && dirty == 0
	})
}

func TestNotesHybridSearchHTTPVagueExactFiltersPaginationAndFallback(t *testing.T) {
	t.Parallel()

	embedHandler := newNotesHybridHTTPEmbedHandler()
	embedSrv := httptest.NewServer(embedHandler)
	t.Cleanup(embedSrv.Close)

	f := newSingleUserFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "http-notes-hybrid-model",
		}),
	)
	active := waitAppNoteActiveIndex(t, f.ti)

	root := defaultNoteFolder(t, f.ti, f.aliceCookie)
	engDir := driveCreateFolder(t, f, root.ID, "Engineering", nil)

	// 1. Exact title + body match (ranks first).
	exactNote := createNoteHTTP(t, f, map[string]any{
		"parent_id": engDir.ID,
		"name":      "ExactTool.md",
		"content":   "---\ntitle: Tool Steve Recommended\nstatus: done\ntags: [cli, dev]\n---\nHTTP-FALLBACK-QUERY-CANARY and HTTP-TIMEOUT-QUERY-CANARY about the tool Steve recommended.\n",
	}, nil)
	// 2. Semantic-only Note with zero shared words with "the tool Steve recommended".
	semNote := createNoteHTTP(t, f, map[string]any{
		"parent_id": engDir.ID,
		"name":      "FastGrep.md",
		"content":   "---\ntitle: Fast Code Lookup\nstatus: done\ntags: [cli]\n---\nRipgrep delivers instant terminal lookup across huge repositories.\n",
	}, nil)
	// 3. Second semantic-only Note (lower similarity, different folder, contains excluded word).
	semSecondary := createNoteHTTP(t, f, map[string]any{
		"name":    "LegacyScanner.md",
		"content": "---\ntitle: Legacy Scanner\ntags: [archive]\n---\nSEM-SECONDARY-CLI deprecated scanner notes.\n",
	}, nil)
	// 4. Below-floor Note (cos = 0.15 < 0.30) must never appear.
	belowFloor := createNoteHTTP(t, f, map[string]any{
		"name":    "WeakNote.md",
		"content": "SEM-BELOW-FLOOR unrelated note.\n",
	}, nil)

	for _, id := range []string{exactNote.ID, semNote.ID, semSecondary.ID, belowFloor.ID} {
		waitAppNoteEmbedded(t, f.ti, active.ID, f.alice.WorkspaceID, id)
	}

	const vagueQuery = "the tool Steve recommended"

	// 1. Standalone GET /api/v1/notes/search: embeds directly, ranks exact first,
	// includes semantic-only hits with plain-text excerpts and spans:[], excludes below-floor.
	embedHandler.reset()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, notesSearchPath+"?"+url.Values{"q": {vagueQuery}}.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if embedHandler.callCount() != 1 {
		t.Fatalf("standalone GET /api/v1/notes/search embed calls = %d, want 1", embedHandler.callCount())
	}
	got := decodeIsolation[noteSearchResponse](t, raw)
	wantOrder := []string{exactNote.ID, semNote.ID, semSecondary.ID}
	if got.TotalCount != len(wantOrder) || len(got.Items) != len(wantOrder) {
		t.Fatalf("standalone hybrid search = %+v, want %d items (%v)", got, len(wantOrder), wantOrder)
	}
	for i, wantID := range wantOrder {
		if got.Items[i].ID != wantID {
			t.Fatalf("item[%d].ID = %s, want %s (full=%+v)", i, got.Items[i].ID, wantID, got.Items)
		}
	}
	if len(got.Items[0].TitleHighlight.Spans) == 0 {
		t.Fatalf("exact match missing title highlight spans: %+v", got.Items[0].TitleHighlight)
	}
	if !slices.Equal(got.Items[0].Tags, []string{"cli", "dev"}) {
		t.Fatalf("exact hybrid Note hit tags = %v, want [cli dev]", got.Items[0].Tags)
	}
	if !slices.Equal(got.Items[1].Tags, []string{"cli"}) {
		t.Fatalf("semantic-only hybrid Note hit tags = %v, want [cli]", got.Items[1].Tags)
	}
	if !slices.Equal(got.Items[2].Tags, []string{"archive"}) {
		t.Fatalf("secondary semantic-only Note hit tags = %v, want [archive]", got.Items[2].Tags)
	}
	if got.Items[1].Snippet == nil || !strings.Contains(got.Items[1].Snippet.Text, "Ripgrep") {
		t.Fatalf("semantic-only hit missing chunk excerpt: %+v", got.Items[1].Snippet)
	}
	if got.Items[1].Snippet.Spans == nil || len(got.Items[1].Snippet.Spans) != 0 {
		t.Fatalf("semantic-only hit snippet spans = %#v, want empty slice", got.Items[1].Snippet.Spans)
	}
	if !strings.Contains(string(raw), `"spans":[]`) {
		t.Fatalf("expected raw JSON to contain \"spans\":[], got %s", string(raw))
	}

	// 2. Unified GET /api/v1/search: embeds ONCE and passes QueryVector to Notes search.
	embedHandler.reset()
	unified := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {vagueQuery}})
	if embedHandler.callCount() != 1 {
		t.Fatalf("unified GET /api/v1/search embed calls = %d, want 1", embedHandler.callCount())
	}
	if len(unified.Notes) != 3 ||
		unified.Notes[0].ID != exactNote.ID ||
		unified.Notes[1].ID != semNote.ID ||
		unified.Notes[2].ID != semSecondary.ID {
		t.Fatalf("unified search notes = %+v, want [%s %s %s]", unified.Notes, exactNote.ID, semNote.ID, semSecondary.ID)
	}

	// 3. Nonsense query -> zero semantic hits on both standalone and unified search.
	nonsenseNotes := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"flubberwocky quuxzorb"}})
	if nonsenseNotes.TotalCount != 0 || len(nonsenseNotes.Items) != 0 {
		t.Fatalf("nonsense standalone search = %+v, want 0", nonsenseNotes)
	}
	nonsenseUnified := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"flubberwocky quuxzorb"}})
	if len(nonsenseUnified.Notes) != 0 {
		t.Fatalf("nonsense unified search notes = %+v, want 0", nonsenseUnified.Notes)
	}

	// 4. Active filters (tag:, #tag, -#tag, folder:, repeatable tag, -exclude) apply to semantic hits,
	//    and mixed #tag <words> queries embed ONLY the free-text portion (never #tag).
	for label, q := range map[string]struct {
		params url.Values
		want   []string
	}{
		"tag:cli":            {url.Values{"q": {vagueQuery + " tag:cli"}}, []string{exactNote.ID, semNote.ID}},
		"#cli":               {url.Values{"q": {"#cli " + vagueQuery}}, []string{exactNote.ID, semNote.ID}},
		"-#archive":          {url.Values{"q": {"-#archive " + vagueQuery}}, []string{exactNote.ID, semNote.ID}},
		"folder:Engineering": {url.Values{"q": {vagueQuery + " folder:Engineering"}}, []string{exactNote.ID, semNote.ID}},
		"-exclude":           {url.Values{"q": {vagueQuery + " -deprecated"}}, []string{exactNote.ID, semNote.ID}},
		"repeatable tag":     {url.Values{"q": {vagueQuery}, "tag": {"archive"}}, []string{semSecondary.ID}},
	} {
		embedHandler.reset()
		res := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, q.params)
		gotIDs := make([]string, len(res.Items))
		for i, it := range res.Items {
			gotIDs[i] = it.ID
		}
		if res.TotalCount != len(q.want) || !slices.Equal(gotIDs, q.want) {
			t.Fatalf("filter %s: TotalCount=%d got=%v, want %v", label, res.TotalCount, gotIDs, q.want)
		}
		if label == "#cli" || label == "-#archive" {
			if inputs := embedHandler.recordedInputs(); !slices.Equal(inputs, []string{vagueQuery}) {
				t.Fatalf("filter %s embedded inputs = %v, want [%q]", label, inputs, vagueQuery)
			}
		}
	}

	// 5. Deterministic hybrid cursor pagination via HTTP + 422 on scope mismatch.
	var pagedIDs []string
	var cur, firstCur string
	for range 5 {
		params := url.Values{"q": {vagueQuery}, "limit": {"1"}}
		if cur != "" {
			params.Set("cursor", cur)
		}
		page := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, params)
		if page.TotalCount != len(wantOrder) {
			t.Fatalf("paginated TotalCount = %d, want %d", page.TotalCount, len(wantOrder))
		}
		for _, it := range page.Items {
			pagedIDs = append(pagedIDs, it.ID)
		}
		if page.NextCursor == nil {
			break
		}
		if !embeddings.IsHybridCursor(*page.NextCursor) {
			t.Fatalf("expected hybrid cursor, got %q", *page.NextCursor)
		}
		if firstCur == "" {
			firstCur = *page.NextCursor
		}
		cur = *page.NextCursor
	}
	if !slices.Equal(pagedIDs, wantOrder) {
		t.Fatalf("HTTP paginated IDs = %v, want %v", pagedIDs, wantOrder)
	}
	for _, bad := range []url.Values{
		{"q": {"different query"}, "limit": {"1"}, "cursor": {firstCur}},
		{"q": {vagueQuery}, "tag": {"cli"}, "limit": {"1"}, "cursor": {firstCur}},
		{"q": {vagueQuery}, "sort": {"newest"}, "limit": {"1"}, "cursor": {firstCur}},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, notesSearchPath+"?"+bad.Encode(), nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")
	}

	// 6. Zero-overhead off-path queries (including pure #tag / -#tag shorthand) make ZERO /v1/embeddings calls via HTTP.
	embedHandler.reset()
	for _, params := range []url.Values{
		{"q": {"tag:cli"}, "limit": {"1"}},
		{"q": {"#cli"}, "limit": {"1"}},
		{"q": {"#cli -#archive"}, "limit": {"1"}},
		{"q": {"status = done"}, "limit": {"1"}},
		{"q": {"to"}},
		{"q": {vagueQuery}, "sort": {"newest"}},
		{"q": {vagueQuery}, "sort": {"name"}},
	} {
		res := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, params)
		if res.NextCursor != nil && embeddings.IsHybridCursor(*res.NextCursor) {
			t.Fatalf("off-path %v emitted hybrid cursor", params)
		}
	}
	if embedHandler.callCount() != 0 {
		t.Fatalf("off-path HTTP requests made %d embed calls, want 0", embedHandler.callCount())
	}

	// 7. Silent FTS5 fallback via HTTP on endpoint 500 error: verify non-hybrid
	// FTS5 cursor (proving exact FTS5 path) and no canary leaks in logs.
	createNoteHTTP(t, f, map[string]any{
		"name":    "HTTPFallbackSecond.md",
		"content": "HTTP-FALLBACK-QUERY-CANARY second matching note.",
	}, nil)
	embedHandler.setError(http.StatusInternalServerError, "RAW-HTTP-ERROR-BODY-CANARY-321")
	fbErr1 := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"HTTP-FALLBACK-QUERY-CANARY"}, "limit": {"1"}})
	if fbErr1.TotalCount != 2 || len(fbErr1.Items) != 1 || fbErr1.NextCursor == nil {
		t.Fatalf("HTTP 500 fallback page 1 = %+v, want TotalCount=2 with NextCursor", fbErr1)
	}
	if embeddings.IsHybridCursor(*fbErr1.NextCursor) {
		t.Fatalf("HTTP 500 fallback emitted hybrid cursor %q, want FTS5 cursor", *fbErr1.NextCursor)
	}
	fbErr2 := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{
		"q": {"HTTP-FALLBACK-QUERY-CANARY"}, "limit": {"1"}, "cursor": {*fbErr1.NextCursor},
	})
	if fbErr2.TotalCount != 2 || len(fbErr2.Items) != 1 || fbErr2.NextCursor != nil || fbErr2.Items[0].ID == fbErr1.Items[0].ID {
		t.Fatalf("HTTP 500 fallback page 2 = %+v, want second distinct hit", fbErr2)
	}

	logs := f.ti.Logs.String()
	for _, canary := range []string{"RAW-HTTP-ERROR-BODY-CANARY-321", "HTTP-FALLBACK-QUERY-CANARY"} {
		if strings.Contains(logs, canary) {
			t.Fatalf("Instance logs leaked canary %q:\n%s", canary, logs)
		}
	}
	if !strings.Contains(logs, "HTTP 500") {
		t.Fatalf("expected sanitized HTTP 500 summary in logs, got:\n%s", logs)
	}

	// 8. Silent FTS5 fallback via HTTP on interactive timeout (dedicated fixture
	// with a promoted index and blocking handler so happy-path searches never
	// use a short timeout under CPU load).
	timeoutHandler := newNotesHybridHTTPEmbedHandler()
	timeoutHandler.setBlockMarker("HTTP-TIMEOUT-QUERY-CANARY")
	timeoutSrv := httptest.NewServer(timeoutHandler)
	t.Cleanup(timeoutSrv.Close)
	fTimeout := newSingleUserFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   timeoutSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "http-notes-timeout-model",
		}),
		testutil.WithEmbeddingsInteractiveTimeout(100*time.Millisecond),
	)
	promoteTestActiveIndex(t, fTimeout.ti.Embeddings, "http-notes-timeout-model", 4)
	createNoteHTTP(t, fTimeout, map[string]any{
		"name":    "HTTPTimeoutFallback1.md",
		"content": "HTTP-TIMEOUT-QUERY-CANARY first note found via FTS5 fallback.",
	}, nil)
	createNoteHTTP(t, fTimeout, map[string]any{
		"name":    "HTTPTimeoutFallback2.md",
		"content": "HTTP-TIMEOUT-QUERY-CANARY second note found via FTS5 fallback.",
	}, nil)
	fbTimeout1 := searchNotesHTTP(t, fTimeout.ti, fTimeout.aliceCookie, nil, url.Values{"q": {"HTTP-TIMEOUT-QUERY-CANARY"}, "limit": {"1"}})
	if fbTimeout1.TotalCount != 2 || len(fbTimeout1.Items) != 1 || fbTimeout1.NextCursor == nil {
		t.Fatalf("HTTP timeout fallback page 1 = %+v, want TotalCount=2 with NextCursor", fbTimeout1)
	}
	if embeddings.IsHybridCursor(*fbTimeout1.NextCursor) {
		t.Fatalf("HTTP timeout fallback emitted hybrid cursor %q, want FTS5 cursor", *fbTimeout1.NextCursor)
	}
	fbTimeout2 := searchNotesHTTP(t, fTimeout.ti, fTimeout.aliceCookie, nil, url.Values{
		"q": {"HTTP-TIMEOUT-QUERY-CANARY"}, "limit": {"1"}, "cursor": {*fbTimeout1.NextCursor},
	})
	if fbTimeout2.TotalCount != 2 || len(fbTimeout2.Items) != 1 || fbTimeout2.NextCursor != nil || fbTimeout2.Items[0].ID == fbTimeout1.Items[0].ID {
		t.Fatalf("HTTP timeout fallback page 2 = %+v, want second distinct hit", fbTimeout2)
	}
	if strings.Contains(fTimeout.ti.Logs.String(), "HTTP-TIMEOUT-QUERY-CANARY") {
		t.Fatalf("Instance logs leaked timed-out query canary:\n%s", fTimeout.ti.Logs.String())
	}
}

func TestNotesHybridSearchHTTPTwoWorkspaceIsolationAndUnconfiguredParity(t *testing.T) {
	t.Parallel()

	embedHandler := newNotesHybridHTTPEmbedHandler()
	embedSrv := httptest.NewServer(embedHandler)
	t.Cleanup(embedSrv.Close)

	f := newIsolationFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
		"OUTPOST_AI_EMBEDDINGS_MODEL": "http-isolation-model",
	}))
	active := waitAppNoteActiveIndex(t, f.ti)

	// Alice has 1 semantic Note; Bob has 3 semantic Notes on the exact same
	// vector axis (cos = 1.0) so Bob would crowd out Alice if vec0 partitioning failed.
	aliceNote := createNoteHTTP(t, f, map[string]any{
		"name":    "AliceRipgrep.md",
		"content": "Alice private Ripgrep terminal guide.",
	}, nil)
	waitAppNoteEmbedded(t, f.ti, active.ID, f.alice.WorkspaceID, aliceNote.ID)

	bobIDs := make([]string, 0, 3)
	for _, name := range []string{"BobRipgrep1.md", "BobRipgrep2.md", "BobRipgrep3.md"} {
		resp, raw := doJSONReq(t, f.ti, http.MethodPost, notesBasePath, map[string]any{
			"name":    name,
			"content": "Bob private Ripgrep terminal guide " + name,
		}, f.bobCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusCreated, "")
		doc := decodeIsolation[drive.NoteDocument](t, raw)
		waitAppNoteEmbedded(t, f.ti, active.ID, f.bob.WorkspaceID, doc.ID)
		bobIDs = append(bobIDs, doc.ID)
	}
	slices.Sort(bobIDs)

	const vagueQuery = "the tool Steve recommended"

	// Alice sees ONLY Alice's Note on both standalone and unified endpoints.
	aliceStandalone := searchNotesHTTP(t, f.ti, f.aliceCookie, nil, url.Values{"q": {vagueQuery}})
	if aliceStandalone.TotalCount != 1 || len(aliceStandalone.Items) != 1 || aliceStandalone.Items[0].ID != aliceNote.ID {
		t.Fatalf("Alice standalone hybrid search = %+v, want only %s", aliceStandalone, aliceNote.ID)
	}
	aliceUnified := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {vagueQuery}})
	if len(aliceUnified.Notes) != 1 || aliceUnified.Notes[0].ID != aliceNote.ID {
		t.Fatalf("Alice unified hybrid search = %+v, want only %s", aliceUnified.Notes, aliceNote.ID)
	}

	// Bob (via session cookie AND OAuth Bearer token) sees ONLY Bob's 3 Notes.
	status, tokens := apiclient.OAuthPost(t, f.ti, "token", apiclient.OAuthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth token status = %d", status)
	}
	for _, auth := range []struct {
		name    string
		cookie  *http.Cookie
		headers map[string]string
	}{
		{"cookie", f.bobCookie, nil},
		{"oauth", nil, apiclient.BearerHeader(tokens.Access)},
	} {
		bobStandalone := searchNotesHTTP(t, f.ti, auth.cookie, auth.headers, url.Values{"q": {vagueQuery}})
		gotBobIDs := make([]string, len(bobStandalone.Items))
		for i, it := range bobStandalone.Items {
			gotBobIDs[i] = it.ID
		}
		slices.Sort(gotBobIDs)
		if bobStandalone.TotalCount != 3 || !slices.Equal(gotBobIDs, bobIDs) {
			t.Fatalf("Bob (%s) standalone hybrid search = %+v, want %v", auth.name, bobStandalone, bobIDs)
		}
		bobUnified := searchWorkspace(t, f, auth.cookie, auth.headers, url.Values{"q": {vagueQuery}})
		gotUnified := make([]string, len(bobUnified.Notes))
		for i, it := range bobUnified.Notes {
			gotUnified[i] = it.ID
		}
		slices.Sort(gotUnified)
		if !slices.Equal(gotUnified, bobIDs) {
			t.Fatalf("Bob (%s) unified hybrid search = %+v, want %v", auth.name, bobUnified.Notes, bobIDs)
		}
	}

	// Bob's hybrid cursor is rejected with 422 when presented by Alice.
	bobPage1 := searchNotesHTTP(t, f.ti, f.bobCookie, nil, url.Values{"q": {vagueQuery}, "limit": {"1"}})
	if bobPage1.NextCursor == nil || !embeddings.IsHybridCursor(*bobPage1.NextCursor) {
		t.Fatalf("Bob page 1 cursor = %+v, want hybrid cursor", bobPage1)
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, notesSearchPath+"?"+url.Values{
		"q": {vagueQuery}, "limit": {"1"}, "cursor": {*bobPage1.NextCursor},
	}.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "")

	// Unconfigured Instance parity: exact FTS5 results, highlights, and non-hybrid cursors.
	fOff := newSingleUserFixture(t)
	n1 := createNoteHTTP(t, fOff, map[string]any{"name": "ParityOne.md", "content": "Unconfigured granite ridge one."}, nil)
	n2 := createNoteHTTP(t, fOff, map[string]any{"name": "ParityTwo.md", "content": "Unconfigured granite ridge two."}, nil)

	offPage1 := searchNotesHTTP(t, fOff.ti, fOff.aliceCookie, nil, url.Values{"q": {"granite ridge"}, "limit": {"1"}})
	if offPage1.TotalCount != 2 || len(offPage1.Items) != 1 || offPage1.NextCursor == nil {
		t.Fatalf("unconfigured HTTP page 1 = %+v", offPage1)
	}
	if embeddings.IsHybridCursor(*offPage1.NextCursor) {
		t.Fatalf("unconfigured HTTP search emitted hybrid cursor %q", *offPage1.NextCursor)
	}
	offPage2 := searchNotesHTTP(t, fOff.ti, fOff.aliceCookie, nil, url.Values{
		"q": {"granite ridge"}, "limit": {"1"}, "cursor": {*offPage1.NextCursor},
	})
	if offPage2.TotalCount != 2 || len(offPage2.Items) != 1 || offPage2.NextCursor != nil {
		t.Fatalf("unconfigured HTTP page 2 = %+v", offPage2)
	}
	gotOff := []string{offPage1.Items[0].ID, offPage2.Items[0].ID}
	wantOff := []string{n1.ID, n2.ID}
	slices.Sort(gotOff)
	slices.Sort(wantOff)
	if !slices.Equal(gotOff, wantOff) {
		t.Fatalf("unconfigured paginated hits = %v, want %v", gotOff, wantOff)
	}
	offUnified := searchWorkspace(t, fOff, fOff.aliceCookie, nil, url.Values{"q": {"granite ridge"}})
	if len(offUnified.Notes) != 2 {
		t.Fatalf("unconfigured unified search notes = %+v, want 2", offUnified.Notes)
	}
}

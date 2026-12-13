package app_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

type driveTopicEmbedHandler struct {
	mu         sync.Mutex
	statusCode int
	calls      int
	inputs     []string
}

func newDriveTopicEmbedHandler() *driveTopicEmbedHandler {
	return &driveTopicEmbedHandler{statusCode: http.StatusOK}
}

func (h *driveTopicEmbedHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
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
	h.mu.Unlock()

	if status != http.StatusOK {
		w.WriteHeader(status)
		_, _ = io.WriteString(w, "upstream failure body")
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
		resp.Data[i] = datum{Index: i, Embedding: appDriveTopicVector(text)}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func (h *driveTopicEmbedHandler) reset() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.calls = 0
	h.inputs = nil
}

func (h *driveTopicEmbedHandler) callCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.calls
}

func (h *driveTopicEmbedHandler) setStatus(code int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.statusCode = code
}

func appDriveTopicVector(text string) []float32 {
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(lower, "fiscal") ||
		strings.Contains(lower, "revenue") ||
		strings.Contains(lower, "earnings") ||
		strings.Contains(lower, "money"):
		return []float32{1, 0, 0, 0}
	case strings.Contains(lower, "orchard") || strings.Contains(lower, "apple"):
		return []float32{0, 1, 0, 0}
	default:
		return []float32{0, 0, 0, 1}
	}
}

func waitAppDriveEmbedded(t *testing.T, ti *testutil.TestInstance, indexID int64, wsID, itemID string) {
	t.Helper()
	eventuallyDrive(t, "drive file embedded for "+itemID, func() bool {
		_, ok, err := ti.Embeddings.Store().GetItemRef(t.Context(), indexID, wsID, embeddings.ItemKindDrive, itemID)
		if err != nil || !ok {
			return false
		}
		var dirty int
		if err := ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM embedding_dirty_items WHERE workspace_id = ? AND item_kind = 'drive' AND item_id = ?`,
			wsID, itemID).Scan(&dirty); err != nil {
			return false
		}
		return dirty == 0
	})
}

func TestDriveHybridSearchHTTPAndUnifiedPassThrough(t *testing.T) {
	t.Parallel()

	embedHandler := newDriveTopicEmbedHandler()
	embedSrv := httptest.NewServer(embedHandler)
	t.Cleanup(embedSrv.Close)

	backfillOpt, waitBackfill := waitStartupBackfillOption(t)
	f := newIsolationFixture(t,
		backfillOpt,
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "app-drive-hybrid-model",
		}),
	)
	waitBackfill()

	active, ok, err := f.ti.Embeddings.ActiveIndex(t.Context())
	if err != nil || !ok {
		t.Fatalf("ActiveIndex = (%+v, %v, %v), want active index", active, ok, err)
	}

	files := driveCreateFolder(t, f, "", "Files", nil)
	semanticFile := successfulUpload(t, f, files.ID, "q4-fiscal.txt",
		[]byte("Revenue projections and fiscal closing sheet."), nil)
	exactFile := successfulUpload(t, f, files.ID, "earnings-overview.txt",
		[]byte("Earnings highlights for quarterly review."), nil)

	// Upload a finance-topic file in Bob's Workspace to verify HTTP isolation.
	bobResp, bobRaw := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders",
		map[string]string{"name": "BobDocs"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, bobResp, bobRaw, http.StatusCreated, "")
	bobFolder := decodeIsolation[drive.Item](t, bobRaw)
	bobUpResp, bobUpRaw := uploadBytes(t, f.ti, uploadURL(bobFolder.ID, "bob-fiscal.txt", ""),
		[]byte("Bob confidential fiscal revenue figures."), f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, bobUpResp, bobUpRaw, http.StatusCreated, "")
	bobFile := decodeIsolation[drive.UploadResult](t, bobUpRaw)

	waitAppDriveEmbedded(t, f.ti, active.ID, f.alice.WorkspaceID, semanticFile.ID)
	waitAppDriveEmbedded(t, f.ti, active.ID, f.alice.WorkspaceID, exactFile.ID)
	waitAppDriveEmbedded(t, f.ti, active.ID, f.bob.WorkspaceID, bobFile.ID)

	// 1. Direct GET /api/v1/drive/search with vague semantic query returns
	// semantic-only hit with plain-text excerpt and JSON "spans":[].
	resp, raw := doJSONReq(t, f.ti, http.MethodGet,
		driveSearchPath+"?"+url.Values{"q": {"annual money outlook"}}.Encode(),
		nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	vague := decodeIsolation[drive.SearchResults](t, raw)
	if vague.TotalCount != 2 || len(vague.Items) != 2 {
		t.Fatalf("GET /api/v1/drive/search vague = (total=%d, items=%+v), want 2", vague.TotalCount, vague.Items)
	}
	if !strings.Contains(string(raw), `"spans":[]`) {
		t.Fatalf("expected non-null empty spans array in JSON response: %s", string(raw))
	}
	for _, hit := range vague.Items {
		if hit.ID == bobFile.ID {
			t.Fatalf("Alice GET /api/v1/drive/search leaked Bob's file %s", bobFile.ID)
		}
		if hit.BodySnippet == nil || hit.BodySnippet.Text == "" {
			t.Fatalf("semantic Drive hit missing body_snippet: %+v", hit)
		}
	}

	// 2. Exact match ranks first on GET /api/v1/drive/search and paginates with
	// hybrid cursor; malformed/mismatched cursor returns 422.
	page1 := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"earnings"}, "limit": {"1"}})
	if page1.TotalCount != 2 || len(page1.Items) != 1 || page1.Items[0].ID != exactFile.ID || !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("GET /api/v1/drive/search page1 = %+v, want exactFile first with has_more=true", page1)
	}
	page2 := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"earnings"}, "limit": {"1"}, "cursor": {*page1.NextCursor}})
	if page2.TotalCount != 2 || len(page2.Items) != 1 || page2.Items[0].ID != semanticFile.ID || page2.HasMore || page2.NextCursor != nil {
		t.Fatalf("GET /api/v1/drive/search page2 = %+v, want semanticFile second with has_more=false", page2)
	}
	badResp, badRaw := doJSONReq(t, f.ti, http.MethodGet,
		driveSearchPath+"?"+url.Values{"q": {"different"}, "cursor": {*page1.NextCursor}}.Encode(),
		nil, f.aliceCookie, nil)
	assertAccountStatus(t, badResp, badRaw, http.StatusUnprocessableEntity, "")

	// 3. Nonsense query returns 0 hits.
	nonsense := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"zqxjkvp flibberty"}})
	if nonsense.TotalCount != 0 || len(nonsense.Items) != 0 {
		t.Fatalf("nonsense HTTP Drive search = %+v, want 0 hits", nonsense)
	}

	// 4. Unified Workspace Header search (GET /api/v1/search) embeds the query
	// AT MOST ONCE and passes QueryVector through to Drive search.
	embedHandler.reset()
	unified := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"annual money outlook"}})
	if got := embedHandler.callCount(); got != 1 {
		t.Fatalf("GET /api/v1/search made %d embed calls, want exactly 1 (single-embed QueryVector pass-through)", got)
	}
	if len(unified.Drive) != 2 {
		t.Fatalf("GET /api/v1/search Drive hits = %+v, want 2 semantic hits", unified.Drive)
	}
	for _, hit := range unified.Drive {
		if hit.ID == bobFile.ID {
			t.Fatalf("Alice GET /api/v1/search leaked Bob's file %s", bobFile.ID)
		}
	}

	// Bob's unified search sees only Bob's file, never Alice's.
	bobUnified := searchWorkspace(t, f, f.bobCookie, nil, url.Values{"q": {"annual money outlook"}})
	if len(bobUnified.Drive) != 1 || bobUnified.Drive[0].ID != bobFile.ID {
		t.Fatalf("Bob GET /api/v1/search Drive hits = %+v, want only %s", bobUnified.Drive, bobFile.ID)
	}

	// 5. Embeddings endpoint outage falls back silently to FTS5 on both
	// GET /api/v1/drive/search and GET /api/v1/search.
	embedHandler.setStatus(http.StatusInternalServerError)
	driveFallback := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"earnings"}})
	if driveFallback.TotalCount != 1 || len(driveFallback.Items) != 1 || driveFallback.Items[0].ID != exactFile.ID {
		t.Fatalf("GET /api/v1/drive/search fallback = %+v, want exactFile %s", driveFallback, exactFile.ID)
	}
	unifiedFallback := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"earnings"}})
	if len(unifiedFallback.Drive) != 1 || unifiedFallback.Drive[0].ID != exactFile.ID {
		t.Fatalf("GET /api/v1/search fallback Drive hits = %+v, want exactFile %s", unifiedFallback.Drive, exactFile.ID)
	}
}

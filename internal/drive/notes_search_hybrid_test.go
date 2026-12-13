package drive_test

import (
	"encoding/json"
	"errors"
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
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

type semanticConceptEmbedServer struct {
	mu          sync.Mutex
	statusCode  int
	errorBody   string
	blockMarker string
	calls       int
	inputs      []string
	embedFn     func(text string) []float32
}

func newSemanticConceptEmbedServer(t testing.TB, embedFn func(text string) []float32) (*semanticConceptEmbedServer, *httptest.Server) {
	t.Helper()
	h := &semanticConceptEmbedServer{
		statusCode: http.StatusOK,
		embedFn:    embedFn,
	}
	srv := httptest.NewServer(http.HandlerFunc(h.serveHTTP))
	t.Cleanup(srv.Close)
	return h, srv
}

func (h *semanticConceptEmbedServer) serveHTTP(w http.ResponseWriter, r *http.Request) {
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
	embedFn := h.embedFn
	h.mu.Unlock()

	if blockMarker != "" {
		for _, text := range req.Input {
			if strings.Contains(text, blockMarker) {
				// Block strictly on the request context expiring (driven by
				// InteractiveTimeout) so the test never sleeps or guesses durations.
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
		resp.Data[i] = datum{Index: i, Embedding: embedFn(text)}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func (h *semanticConceptEmbedServer) resetCounts() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.calls = 0
	h.inputs = nil
}

func (h *semanticConceptEmbedServer) callCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.calls
}

func (h *semanticConceptEmbedServer) setError(status int, body string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.statusCode = status
	h.errorBody = body
}

func (h *semanticConceptEmbedServer) setBlockMarker(marker string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.blockMarker = marker
}

// conceptVector4D maps known test concepts onto 4D unit vectors so cosine
// similarities are exact and verifiable:
//   - Axis 0 [1,0,0,0]: search-tool / ripgrep concept
//   - Axis 1 [0,1,0,0]: gardening / unrelated filler
//   - Axis 2 [0,0,1,0]: astronomy
//   - Axis 3 [0,0,0,1]: nonsense / orthogonal negative controls (cos = 0.0 < 0.30)
func conceptVector4D(text string) []float32 {
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(lower, "ripgrep-best-chunk") ||
		strings.Contains(lower, "tool steve recommended") ||
		strings.Contains(lower, "ripgrep"):
		return []float32{1.0, 0.0, 0.0, 0.0}
	case strings.Contains(lower, "sem-high-tool"):
		// cos with [1,0,0,0] = 0.90
		return []float32{0.90, 0.43589, 0.0, 0.0}
	case strings.Contains(lower, "sem-med-tool"):
		// cos with [1,0,0,0] = 0.60
		return []float32{0.60, 0.80, 0.0, 0.0}
	case strings.Contains(lower, "sem-below-floor"):
		// cos with [1,0,0,0] = 0.20 (< 0.30 calibrated similarity floor)
		return []float32{0.20, 0.97980, 0.0, 0.0}
	case strings.Contains(lower, "gardening") || strings.Contains(lower, "tomato"):
		return []float32{0.0, 1.0, 0.0, 0.0}
	case strings.Contains(lower, "astronomy") || strings.Contains(lower, "nebula"):
		return []float32{0.0, 0.0, 1.0, 0.0}
	default:
		// Unrelated/nonsense queries land on Axis 3 (cos = 0.0 with Axes 0..2).
		return []float32{0.0, 0.0, 0.0, 1.0}
	}
}

func TestNoteHybridSearchRankingExcerptsTotalCountAndPagination(t *testing.T) {
	t.Parallel()
	_, embedSrv := newSemanticConceptEmbedServer(t, conceptVector4D)

	f := newSingleUserDriveFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
		"OUTPOST_AI_EMBEDDINGS_MODEL": "hybrid-notes-model",
	}))
	ctx := t.Context()
	active := waitNoteActiveIndex(t, f.TI)

	// 1. Exact title + body dual match (FTS rank 1 + Vec rank 1), plus a pure
	// FTS match whose vector lands on Axis 2 (cos = 0.0 against the query) so it
	// has no vector hit yet MUST still rank ahead of every semantic-only hit.
	exactTitle := createNoteHTTP(t, f, map[string]any{
		"name":    "ExactTitle.md",
		"content": "---\ntitle: Tool Steve Recommended\ntags: [cli, dev]\n---\nSummary about the tool Steve recommended for terminal speed.\n",
	}, nil)
	ftsOnly := createNoteHTTP(t, f, map[string]any{
		"name":    "ExactWordsOnly.md",
		"content": "---\ntitle: Terminal Notes\ntags: [cli]\n---\nSteve mentioned the handy astronomy tool that he recommended last Friday.\n",
	}, nil)

	// 2. Multi-chunk semantic-only Note (ZERO shared words with "the tool Steve recommended"):
	// Chunk 0 starts with CHUNK0-UNIQUE-INTRO + ~1745 chars of gardening filler (Axis 1, cos = 0.0).
	// Chunk 1 starts ~195 chars before the break and opens into RIPGREP-BEST-CHUNK (Axis 0, cos = 1.0),
	// placing RIPGREP-BEST-CHUNK inside Chunk 1's 240-rune excerpt while omitting CHUNK0-UNIQUE-INTRO.
	gardeningFiller := "CHUNK0-UNIQUE-INTRO " + strings.Repeat("gardening heirloom tomato compost schedule ", 41)
	bestPassage := "RIPGREP-BEST-CHUNK fast terminal pattern matcher for large codebases with parallel directory traversal and smart ignore rules across nested repositories."
	multiChunkSem := createNoteHTTP(t, f, map[string]any{
		"name":    "FastLookup.md",
		"content": "---\ntitle: Fast Lookup\ntags: [cli, dev]\n---\n" + gardeningFiller + "\n\n" + bestPassage + "\n",
	}, nil)

	// 3. Two additional semantic-only Notes with distinct similarities (0.90 and 0.60).
	semHigh := createNoteHTTP(t, f, map[string]any{
		"name":    "SemHigh.md",
		"content": "---\ntitle: Shell Utilities\ntags: [cli]\n---\nSEM-HIGH-TOOL speedy regex scanner.\n",
	}, nil)
	semMed := createNoteHTTP(t, f, map[string]any{
		"name":    "SemMed.md",
		"content": "---\ntitle: Console Helpers\ntags: [cli]\n---\nSEM-MED-TOOL grep replacement notes.\n",
	}, nil)

	// 4. Below-floor Note (cos = 0.20 < 0.30) MUST be dropped by the similarity floor.
	belowFloor := createNoteHTTP(t, f, map[string]any{
		"name":    "BelowFloor.md",
		"content": "---\ntitle: Weak Match\ntags: [cli]\n---\nSEM-BELOW-FLOOR loosely tangential text.\n",
	}, nil)

	for _, id := range []string{exactTitle.ID, ftsOnly.ID, multiChunkSem.ID, semHigh.ID, semMed.ID, belowFloor.ID} {
		waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, id, "")
	}

	// Verify multiChunkSem actually produced 2+ chunks so Chunk 1 selection is real.
	ref, ok, err := f.TI.Embeddings.Store().GetItemRef(ctx, active.ID, f.Alice.WorkspaceID, embeddings.ItemKindNote, multiChunkSem.ID)
	if err != nil || !ok {
		t.Fatalf("GetItemRef(multiChunkSem) = (%+v, %v, %v)", ref, ok, err)
	}
	chunks, err := f.TI.Embeddings.Store().ListChunksForContent(ctx, active.ID, f.Alice.WorkspaceID, ref.ContentHash)
	if err != nil || len(chunks) < 2 {
		t.Fatalf("expected >=2 chunks for multiChunkSem, got len=%d err=%v", len(chunks), err)
	}

	const vagueQuery = "the tool Steve recommended"
	full, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query: vagueQuery,
		Limit: 20,
	})
	if err != nil {
		t.Fatalf("SearchNotes(vague): %v", err)
	}

	// Exact expected order:
	// 1. exactTitle (FTS rank 1 + Vec rank 1 -> highest FTS+Vec score)
	// 2. ftsOnly    (FTS rank 2, no vec hit -> still strictly ahead of ALL semantic-only hits!)
	// 3. multiChunkSem (semantic-only, cos = 1.00)
	// 4. semHigh       (semantic-only, cos = 0.90)
	// 5. semMed        (semantic-only, cos = 0.60)
	// belowFloor MUST be absent.
	wantOrder := []string{exactTitle.ID, ftsOnly.ID, multiChunkSem.ID, semHigh.ID, semMed.ID}
	if full.TotalCount != len(wantOrder) {
		t.Fatalf("TotalCount = %d, want %d (items=%+v)", full.TotalCount, len(wantOrder), full.Items)
	}
	gotOrder := make([]string, len(full.Items))
	for i, hit := range full.Items {
		gotOrder[i] = hit.ID
	}
	if !slices.Equal(gotOrder, wantOrder) {
		t.Fatalf("hybrid ranking order = %v, want %v", gotOrder, wantOrder)
	}

	// Verify exact-word hit retains FTS highlight spans.
	if len(full.Items[0].TitleHighlight.Spans) == 0 {
		t.Fatalf("expected FTS title highlight spans on exactTitle, got %+v", full.Items[0].TitleHighlight)
	}

	// Verify semantic-only multi-chunk hit has excerpt from Chunk 1 (not Chunk 0)
	// and empty non-nil highlight spans (marshalling as "spans":[]).
	semHit := full.Items[2]
	if semHit.Snippet == nil {
		t.Fatalf("semantic-only hit missing snippet: %+v", semHit)
	}
	if !strings.Contains(semHit.Snippet.Text, "RIPGREP-BEST-CHUNK") {
		t.Fatalf("semantic-only snippet did not come from best-matching chunk 1: %q", semHit.Snippet.Text)
	}
	if strings.Contains(semHit.Snippet.Text, "CHUNK0-UNIQUE-INTRO") {
		t.Fatalf("semantic-only snippet leaked chunk 0 intro text: %q", semHit.Snippet.Text)
	}
	if semHit.Snippet.Text != chunks[1].ExcerptText {
		t.Fatalf("semantic-only snippet = %q, want best-matching chunk[1].ExcerptText = %q", semHit.Snippet.Text, chunks[1].ExcerptText)
	}
	if semHit.Snippet.Spans == nil || len(semHit.Snippet.Spans) != 0 {
		t.Fatalf("semantic-only snippet spans = %#v, want empty non-nil slice", semHit.Snippet.Spans)
	}
	if semHit.TitleHighlight.Spans == nil || len(semHit.TitleHighlight.Spans) != 0 {
		t.Fatalf("semantic-only title spans = %#v, want empty non-nil slice", semHit.TitleHighlight.Spans)
	}
	if semHit.PathHighlight.Spans == nil || len(semHit.PathHighlight.Spans) != 0 {
		t.Fatalf("semantic-only path spans = %#v, want empty non-nil slice", semHit.PathHighlight.Spans)
	}
	rawHitJSON, err := json.Marshal(semHit)
	if err != nil {
		t.Fatalf("marshal semantic hit: %v", err)
	}
	if !strings.Contains(string(rawHitJSON), `"spans":[]`) {
		t.Fatalf("expected JSON spans:[], got %s", string(rawHitJSON))
	}

	// Deterministic hybrid cursor pagination with limit=2 visits every item once
	// in exact order with accurate TotalCount on every page.
	var (
		collected   []string
		cursor      string
		firstCursor string
		pageNum     int
	)
	for {
		pageNum++
		if pageNum > len(wantOrder)+1 {
			t.Fatal("pagination loop did not terminate")
		}
		page, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
			Query:  vagueQuery,
			Limit:  2,
			Cursor: cursor,
		})
		if err != nil {
			t.Fatalf("SearchNotes page %d: %v", pageNum, err)
		}
		if page.TotalCount != len(wantOrder) {
			t.Fatalf("page %d TotalCount = %d, want %d", pageNum, page.TotalCount, len(wantOrder))
		}
		for _, it := range page.Items {
			collected = append(collected, it.ID)
		}
		if !page.HasMore {
			if page.NextCursor != nil {
				t.Fatalf("final page %d had non-nil NextCursor", pageNum)
			}
			break
		}
		if page.NextCursor == nil {
			t.Fatalf("page %d HasMore=true without NextCursor", pageNum)
		}
		if !embeddings.IsHybridCursor(*page.NextCursor) {
			t.Fatalf("page %d NextCursor is not a hybrid cursor: %q", pageNum, *page.NextCursor)
		}
		if firstCursor == "" {
			firstCursor = *page.NextCursor
		}
		cursor = *page.NextCursor
	}
	if !slices.Equal(collected, wantOrder) {
		t.Fatalf("paginated order = %v, want %v", collected, wantOrder)
	}

	// Cursor fingerprint rejects mismatched query, tag, folder, sort, workspace,
	// or tampered token with pagination.ErrInvalidCursor.
	for name, badOpts := range map[string]drive.NoteSearchOptions{
		"different query": {Query: "different vague query", Limit: 2, Cursor: firstCursor},
		"added tag":       {Query: vagueQuery, Tags: []string{"cli"}, Limit: 2, Cursor: firstCursor},
		"added folder":    {Query: vagueQuery, Folder: "Notes", Limit: 2, Cursor: firstCursor},
		"different sort":  {Query: vagueQuery, Sort: "newest", Limit: 2, Cursor: firstCursor},
		"tampered cursor": {Query: vagueQuery, Limit: 2, Cursor: firstCursor + "tampered"},
	} {
		if _, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, badOpts); !errors.Is(err, pagination.ErrInvalidCursor) {
			t.Fatalf("cursor rejection (%s) err = %v, want pagination.ErrInvalidCursor", name, err)
		}
	}

	// Canonical repeatable tag order reuses hybrid cursor cleanly.
	tagPage1, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query: vagueQuery,
		Tags:  []string{"dev", "cli"},
		Limit: 1,
	})
	if err != nil || tagPage1.NextCursor == nil || !embeddings.IsHybridCursor(*tagPage1.NextCursor) {
		t.Fatalf("tagPage1 = (%+v, %v)", tagPage1, err)
	}
	tagPage2, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query:  vagueQuery,
		Tags:   []string{"#CLI", "Dev", "cli"},
		Limit:  1,
		Cursor: *tagPage1.NextCursor,
	})
	if err != nil || len(tagPage2.Items) != 1 || tagPage2.Items[0].ID != ftsOnly.ID {
		t.Fatalf("tagPage2 with reordered/deduped tags = (%+v, %v), want %s", tagPage2, err, ftsOnly.ID)
	}

	// Nonsense query falls below the similarity floor -> zero semantic hits.
	nonsense, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query: "flubberwocky quuxzorb blargle",
		Limit: 20,
	})
	if err != nil {
		t.Fatalf("SearchNotes(nonsense): %v", err)
	}
	if nonsense.TotalCount != 0 || len(nonsense.Items) != 0 {
		t.Fatalf("nonsense query returned hits: %+v, want 0", nonsense)
	}
}

func TestNoteHybridSearchFiltersEligibilityAndIsolation(t *testing.T) {
	t.Parallel()
	_, embedSrv := newSemanticConceptEmbedServer(t, conceptVector4D)

	f := newDriveFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
		"OUTPOST_AI_EMBEDDINGS_MODEL": "hybrid-filter-model",
	}))
	ctx := t.Context()
	active := waitNoteActiveIndex(t, f.TI)

	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	workDir := driveCreateFolder(t, f, root.ID, "Work", nil)
	personalDir := driveCreateFolder(t, f, root.ID, "Personal", nil)
	outsideDir := driveCreateFolder(t, f, "", "OutsideNotes", nil)

	// All four Notes have identical high semantic similarity to "the tool Steve recommended"
	// (via RIPGREP-BEST-CHUNK) with ZERO overlapping words with the query, differing
	// only in tags, folders, excluded words, and eligibility.
	nWorkKeep := createNoteHTTP(t, f, map[string]any{
		"parent_id": workDir.ID,
		"name":      "WorkKeep.md",
		"content":   "---\ntags: [eng/cli, active]\n---\nRIPGREP-BEST-CHUNK fast searcher.\n",
	}, nil)
	nWorkDeprecated := createNoteHTTP(t, f, map[string]any{
		"parent_id": workDir.ID,
		"name":      "WorkDeprecated.md",
		"content":   "---\ntags: [eng/cli, legacy]\n---\nRIPGREP-BEST-CHUNK deprecated legacy binary.\n",
	}, nil)
	nPersonal := createNoteHTTP(t, f, map[string]any{
		"parent_id": personalDir.ID,
		"name":      "PersonalMatch.md",
		"content":   "---\ntags: [hobby]\n---\nRIPGREP-BEST-CHUNK weekend utility.\n",
	}, nil)
	nIneligible := createNoteHTTP(t, f, map[string]any{
		"parent_id": workDir.ID,
		"name":      "WillMoveOut.md",
		"content":   "---\ntags: [eng/cli]\n---\nRIPGREP-BEST-CHUNK moving outside notes.\n",
	}, nil)

	// Bob's workspace Note on the exact same semantic topic.
	bobNote := apiclient.Decode[drive.NoteDocument](t, func() []byte {
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath, map[string]any{
			"name":    "BobRipgrep.md",
			"content": "---\ntags: [eng/cli]\n---\nRIPGREP-BEST-CHUNK bob private note.\n",
		}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, raw, http.StatusCreated, "")
		return raw
	}())

	for _, id := range []string{nWorkKeep.ID, nWorkDeprecated.ID, nPersonal.ID, nIneligible.ID} {
		waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, id, "")
	}
	waitNoteEmbedded(t, f.TI, active.ID, f.Bob.WorkspaceID, bobNote.ID, "")

	const vagueQuery = "the tool Steve recommended"
	assertIDs := func(label string, opts drive.NoteSearchOptions, wantIDs ...string) {
		t.Helper()
		res, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, opts)
		if err != nil {
			t.Fatalf("%s: SearchNotes error = %v", label, err)
		}
		got := make([]string, len(res.Items))
		for i, h := range res.Items {
			got[i] = h.ID
		}
		slices.Sort(got)
		want := slices.Clone(wantIDs)
		slices.Sort(want)
		if res.TotalCount != len(want) || !slices.Equal(got, want) {
			t.Fatalf("%s: TotalCount=%d got=%v, want TotalCount=%d want=%v", label, res.TotalCount, got, len(want), want)
		}
	}

	// tag: include, -tag: exclude, folder:, -folder:, folder_id, repeatable OR Tags, -exclude.
	assertIDs("tag:eng -tag:legacy", drive.NoteSearchOptions{Query: vagueQuery + " tag:eng -tag:legacy"}, nWorkKeep.ID, nIneligible.ID)
	assertIDs("tag:eng tag:active", drive.NoteSearchOptions{Query: vagueQuery + " tag:eng tag:active"}, nWorkKeep.ID)
	assertIDs("folder:Work", drive.NoteSearchOptions{Query: vagueQuery + " folder:Work"}, nWorkKeep.ID, nWorkDeprecated.ID, nIneligible.ID)
	assertIDs("-folder:Work", drive.NoteSearchOptions{Query: vagueQuery + " -folder:Work"}, nPersonal.ID)
	assertIDs("folder_id=Personal", drive.NoteSearchOptions{Query: vagueQuery, FolderID: personalDir.ID}, nPersonal.ID)
	assertIDs("repeatable OR tags", drive.NoteSearchOptions{Query: vagueQuery, Tags: []string{"active", "hobby"}}, nWorkKeep.ID, nPersonal.ID)
	assertIDs("-exclude term", drive.NoteSearchOptions{Query: vagueQuery + " folder:Work -deprecated"}, nWorkKeep.ID, nIneligible.ID)

	// Nonexistent or foreign folder_id still returns ErrNotFound.
	if _, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query:    vagueQuery,
		FolderID: "itm_00000000000000000000000000",
	}); !errors.Is(err, drive.ErrNotFound) {
		t.Fatalf("missing folder_id err = %v, want drive.ErrNotFound", err)
	}

	// Move nIneligible outside Notes/ -> excluded immediately.
	driveTransfer(t, f, outsideDir.ID, "move", []string{nIneligible.ID})
	assertIDs("after moving outside Notes", drive.NoteSearchOptions{Query: vagueQuery + " folder:Work"}, nWorkKeep.ID, nWorkDeprecated.ID)

	// Even if a stale vec0 vector + item_ref were somehow present for nIneligible
	// (e.g. direct DB insertion bypassing cleanup), Layer 2 (indexed_note_metadata)
	// MUST still exclude it from both items and TotalCount!
	if _, err := f.TI.DB.Writer().ExecContext(ctx, `
		INSERT INTO embedding_chunks (index_id, workspace_id, content_hash, chunk_index, chunk_hash, excerpt_text, created_at)
		VALUES (?, ?, 'stale_hash', 0, 'stale_chunk', 'stale ineligible excerpt', '2026-12-12T00:00:00Z')
	`, active.ID, f.Alice.WorkspaceID); err != nil {
		t.Fatalf("insert stale chunk: %v", err)
	}
	var staleRowID int64
	if err := f.TI.DB.Reader().QueryRowContext(ctx,
		`SELECT chunk_rowid FROM embedding_chunks WHERE index_id = ? AND workspace_id = ? AND content_hash = 'stale_hash'`,
		active.ID, f.Alice.WorkspaceID).Scan(&staleRowID); err != nil {
		t.Fatalf("read stale chunk_rowid: %v", err)
	}
	blob, err := embeddings.EncodeFloat32Vector([]float32{1, 0, 0, 0}, 4)
	if err != nil {
		t.Fatalf("EncodeFloat32Vector: %v", err)
	}
	if _, err := f.TI.DB.Writer().ExecContext(ctx,
		`INSERT INTO `+active.VecTableName+` (rowid, workspace_id, embedding) VALUES (?, ?, ?)`,
		staleRowID, f.Alice.WorkspaceID, blob); err != nil {
		t.Fatalf("insert stale vec0 row: %v", err)
	}
	if _, err := f.TI.DB.Writer().ExecContext(ctx, `
		INSERT INTO embedding_item_refs (index_id, workspace_id, item_kind, item_id, content_hash, updated_at)
		VALUES (?, ?, 'note', ?, 'stale_hash', '2026-12-12T00:00:00Z')
	`, active.ID, f.Alice.WorkspaceID, nIneligible.ID); err != nil {
		t.Fatalf("insert stale item ref: %v", err)
	}
	assertIDs("stale vector for out-of-folder note blocked by Layer 2", drive.NoteSearchOptions{Query: vagueQuery}, nWorkKeep.ID, nWorkDeprecated.ID, nPersonal.ID)

	// Two-Workspace isolation: Bob sees ONLY bobNote (never Alice's notes) and
	// Alice's hybrid cursor is rejected for Bob.
	bobRes, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Bob.WorkspaceID, drive.NoteSearchOptions{Query: vagueQuery})
	if err != nil || bobRes.TotalCount != 1 || len(bobRes.Items) != 1 || bobRes.Items[0].ID != bobNote.ID {
		t.Fatalf("Bob hybrid search = (%+v, %v), want only %s", bobRes, err, bobNote.ID)
	}
	alicePage1, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{Query: vagueQuery, Limit: 1})
	if err != nil || alicePage1.NextCursor == nil {
		t.Fatalf("Alice page 1 = (%+v, %v)", alicePage1, err)
	}
	if _, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Bob.WorkspaceID, drive.NoteSearchOptions{
		Query:  vagueQuery,
		Limit:  1,
		Cursor: *alicePage1.NextCursor,
	}); !errors.Is(err, pagination.ErrInvalidCursor) {
		t.Fatalf("Bob using Alice hybrid cursor err = %v, want pagination.ErrInvalidCursor", err)
	}

	// Corrupting nPersonal's notes_fts.ws_token (so it fails the dual workspace
	// check while still in Alice's vec0 partition) must hide nPersonal from both.
	if _, err := f.TI.DB.Writer().ExecContext(ctx, `
		UPDATE notes_fts SET ws_token = (SELECT ws_token FROM notes_fts WHERE item_id = ?) WHERE item_id = ?
	`, bobNote.ID, nPersonal.ID); err != nil {
		t.Fatalf("corrupt notes_fts.ws_token: %v", err)
	}
	assertIDs("mismatched notes_fts.ws_token excluded from Alice semantic results", drive.NoteSearchOptions{Query: vagueQuery}, nWorkKeep.ID, nWorkDeprecated.ID)
	bobAfter, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Bob.WorkspaceID, drive.NoteSearchOptions{Query: vagueQuery})
	if err != nil || bobAfter.TotalCount != 1 || len(bobAfter.Items) != 1 || bobAfter.Items[0].ID != bobNote.ID {
		t.Fatalf("Bob leaked Alice note after ws_token tamper: %+v, err=%v", bobAfter, err)
	}
}

func TestNoteHybridSearchOffPathQueryVectorAndFallback(t *testing.T) {
	t.Parallel()
	embedHandler, embedSrv := newSemanticConceptEmbedServer(t, conceptVector4D)

	f := newSingleUserDriveFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "hybrid-offpath-model",
		}),
	)
	ctx := t.Context()
	active := waitNoteActiveIndex(t, f.TI)

	exactNote := createNoteHTTP(t, f, map[string]any{
		"name":    "StatusNote.md",
		"content": "---\nstatus: done\ntags: [work]\n---\nQUERY-SECRET-CANARY-555 the tool Steve recommended.\n",
	}, nil)
	secondFallbackNote := createNoteHTTP(t, f, map[string]any{
		"name":    "SecondFallback.md",
		"content": "---\ntags: [work]\n---\nQUERY-SECRET-CANARY-555 astronomy the handy tool that Steve recommended.\n",
	}, nil)
	semOnlyNote := createNoteHTTP(t, f, map[string]any{
		"name":    "SemanticOnly.md",
		"content": "---\nstatus: done\ntags: [work]\n---\nRIPGREP-BEST-CHUNK fast code scanner.\n",
	}, nil)
	waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, exactNote.ID, "")
	waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, secondFallbackNote.ID, "")
	waitNoteEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, semOnlyNote.ID, "")

	// 1. Zero-overhead off path: operator-only, property equality, <3 chars,
	// and explicit newest/oldest/name sorts MUST NOT call /v1/embeddings and MUST
	// stay strictly on the FTS5 path (non-hybrid cursors, no semantic-only hits).
	embedHandler.resetCounts()
	offPathCases := []struct {
		name      string
		opts      drive.NoteSearchOptions
		wantCount int
	}{
		{"operator-only tag", drive.NoteSearchOptions{Query: "tag:work", Limit: 1}, 3},
		{"property equality", drive.NoteSearchOptions{Query: "status = done", Limit: 1}, 2},
		{"short 2-char", drive.NoteSearchOptions{Query: "to", Limit: 10}, 2},
		{"short 2 non-space chars", drive.NoteSearchOptions{Query: "a b", Limit: 10}, 0},
		{"sort=newest", drive.NoteSearchOptions{Query: "the tool Steve recommended", Sort: "newest", Limit: 10}, 2},
		{"sort=oldest", drive.NoteSearchOptions{Query: "the tool Steve recommended", Sort: "oldest", Limit: 10}, 2},
		{"sort=name", drive.NoteSearchOptions{Query: "the tool Steve recommended", Sort: "name", Limit: 10}, 2},
	}
	for _, tc := range offPathCases {
		res, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, tc.opts)
		if err != nil {
			t.Fatalf("%s: SearchNotes error = %v", tc.name, err)
		}
		if res.TotalCount != tc.wantCount {
			t.Fatalf("%s: TotalCount = %d, want %d (items=%+v)", tc.name, res.TotalCount, tc.wantCount, res.Items)
		}
		if res.NextCursor != nil && embeddings.IsHybridCursor(*res.NextCursor) {
			t.Fatalf("%s: expected non-hybrid FTS5 cursor, got hybrid cursor %q", tc.name, *res.NextCursor)
		}
	}
	if calls := embedHandler.callCount(); calls != 0 {
		t.Fatalf("off-path queries triggered %d /v1/embeddings calls, want 0", calls)
	}

	// 2. Supplied opts.QueryVector (unified search pass-through) skips EmbedQuery
	// completely (0 HTTP calls) while returning both exact and semantic-only hits.
	embedHandler.resetCounts()
	suppliedRes, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query:              "the tool Steve recommended",
		QueryVector:        []float32{1, 0, 0, 0},
		QueryVectorIndexID: active.ID,
		QueryVectorModel:   active.Model,
	})
	if err != nil {
		t.Fatalf("supplied QueryVector SearchNotes: %v", err)
	}
	if embedHandler.callCount() != 0 {
		t.Fatalf("supplied QueryVector triggered %d /v1/embeddings calls, want 0", embedHandler.callCount())
	}
	if suppliedRes.TotalCount != 3 || len(suppliedRes.Items) != 3 ||
		suppliedRes.Items[0].ID != exactNote.ID || suppliedRes.Items[1].ID != secondFallbackNote.ID || suppliedRes.Items[2].ID != semOnlyNote.ID {
		t.Fatalf("supplied QueryVector results = %+v, want [%s, %s, %s]", suppliedRes, exactNote.ID, secondFallbackNote.ID, semOnlyNote.ID)
	}

	// SkipSemantic bypasses EmbedQuery and vector lookup completely (0 HTTP calls)
	// and falls back cleanly to exact FTS5 results.
	embedHandler.resetCounts()
	skipRes, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query:        "the tool Steve recommended",
		SkipSemantic: true,
	})
	if err != nil {
		t.Fatalf("SkipSemantic SearchNotes: %v", err)
	}
	if embedHandler.callCount() != 0 {
		t.Fatalf("SkipSemantic triggered %d /v1/embeddings calls, want 0", embedHandler.callCount())
	}
	if skipRes.TotalCount != 2 || len(skipRes.Items) != 2 {
		t.Fatalf("SkipSemantic results = %+v, want 2 FTS5-only hits", skipRes)
	}

	// Mismatched QueryVectorModel or QueryVectorIndexID falls back silently to FTS5.
	for name, badOpts := range map[string]drive.NoteSearchOptions{
		"wrong model": {
			Query: "the tool Steve recommended", QueryVector: []float32{1, 0, 0, 0},
			QueryVectorIndexID: active.ID, QueryVectorModel: "other-model",
		},
		"wrong index": {
			Query: "the tool Steve recommended", QueryVector: []float32{1, 0, 0, 0},
			QueryVectorIndexID: active.ID + 999, QueryVectorModel: active.Model,
		},
		"wrong dims": {
			Query: "the tool Steve recommended", QueryVector: []float32{1, 0},
			QueryVectorIndexID: active.ID, QueryVectorModel: active.Model,
		},
	} {
		fb, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, badOpts)
		if err != nil || fb.TotalCount != 2 || len(fb.Items) != 2 {
			t.Fatalf("mismatched supplied vector (%s) = (%+v, %v), want 2 FTS5 fallback hits", name, fb, err)
		}
	}

	// 3. Silent FTS5 fallback on HTTP 500 error: returns exact FTS5 matches with
	// a non-hybrid FTS5 cursor (proving the exact FTS5 path ran), logs sanitized
	// summary, and NEVER logs query text or raw endpoint error body.
	embedHandler.setError(http.StatusInternalServerError, "RAW-SECRET-ERR-BODY-999")
	errPage1, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query: "QUERY-SECRET-CANARY-555",
		Limit: 1,
	})
	if err != nil || errPage1.TotalCount != 2 || len(errPage1.Items) != 1 || errPage1.NextCursor == nil {
		t.Fatalf("HTTP 500 fallback page 1 = (%+v, %v), want TotalCount=2 with NextCursor", errPage1, err)
	}
	if embeddings.IsHybridCursor(*errPage1.NextCursor) {
		t.Fatalf("HTTP 500 fallback emitted hybrid cursor %q, want FTS5 cursor", *errPage1.NextCursor)
	}
	errPage2, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query:  "QUERY-SECRET-CANARY-555",
		Limit:  1,
		Cursor: *errPage1.NextCursor,
	})
	if err != nil || errPage2.TotalCount != 2 || len(errPage2.Items) != 1 || errPage2.NextCursor != nil || errPage2.Items[0].ID == errPage1.Items[0].ID {
		t.Fatalf("HTTP 500 fallback page 2 = (%+v, %v), want second distinct hit", errPage2, err)
	}
	logs := f.TI.Logs.String()
	for _, canary := range []string{"QUERY-SECRET-CANARY-555", "RAW-SECRET-ERR-BODY-999"} {
		if strings.Contains(logs, canary) {
			t.Fatalf("logs leaked sensitive canary %q:\n%s", canary, logs)
		}
	}
	if !strings.Contains(logs, "HTTP 500") {
		t.Fatalf("expected sanitized HTTP 500 summary in logs, got:\n%s", logs)
	}

	// 3b. Page-2 embed failure on an active hybrid cursor degrades cleanly without
	// re-emitting page 1's dual-matched item as a duplicate.
	embedHandler.setError(http.StatusOK, "")
	hybPage1, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query: "the tool Steve recommended",
		Limit: 1,
	})
	if err != nil || len(hybPage1.Items) != 1 || hybPage1.Items[0].ID != exactNote.ID || hybPage1.NextCursor == nil || !embeddings.IsHybridCursor(*hybPage1.NextCursor) {
		t.Fatalf("hybrid page 1 before outage = (%+v, %v), want [%s] + hybrid cursor", hybPage1, err, exactNote.ID)
	}
	embedHandler.setError(http.StatusInternalServerError, "PAGE2-OUTAGE-CANARY")
	hybPage2, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query:  "the tool Steve recommended",
		Limit:  2,
		Cursor: *hybPage1.NextCursor,
	})
	if err != nil || len(hybPage2.Items) != 1 || hybPage2.Items[0].ID != secondFallbackNote.ID || hybPage2.HasMore {
		t.Fatalf("hybrid page 2 during outage = (%+v, %v), want [%s] with no duplicate of %s", hybPage2, err, secondFallbackNote.ID, exactNote.ID)
	}

	// 4. Silent FTS5 fallback on interactive timeout: dedicated fixture with an
	// already-promoted active index and a blocking handler (<-r.Context().Done())
	// so happy-path tests never use a tight timeout under CPU load.
	timeoutHandler, timeoutSrv := newSemanticConceptEmbedServer(t, conceptVector4D)
	timeoutHandler.setBlockMarker("TIMEOUT-FALLBACK-MARKER")
	fTimeout := newSingleUserDriveFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   timeoutSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "hybrid-timeout-model",
		}),
		testutil.WithEmbeddingsInteractiveTimeout(100*time.Millisecond),
	)
	tIdx, _, err := fTimeout.TI.Embeddings.Store().EnsureBuildingIndex(ctx, embeddings.IndexSpec{
		Model:           "hybrid-timeout-model",
		Dimensions:      4,
		SimilarityFloor: embeddings.DefaultIndexSimilarityFloor,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex(timeout): %v", err)
	}
	if _, err := fTimeout.TI.Embeddings.Store().PromoteIndex(ctx, tIdx.ID); err != nil {
		t.Fatalf("PromoteIndex(timeout): %v", err)
	}
	createNoteHTTP(t, fTimeout, map[string]any{
		"name":    "TimeoutFallback1.md",
		"content": "TIMEOUT-FALLBACK-MARKER first note found via FTS5 fallback.",
	}, nil)
	createNoteHTTP(t, fTimeout, map[string]any{
		"name":    "TimeoutFallback2.md",
		"content": "TIMEOUT-FALLBACK-MARKER second note found via FTS5 fallback.",
	}, nil)
	timeoutPage1, err := fTimeout.TI.Instance.Drive().SearchNotes(ctx, fTimeout.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query: "TIMEOUT-FALLBACK-MARKER",
		Limit: 1,
	})
	if err != nil || timeoutPage1.TotalCount != 2 || len(timeoutPage1.Items) != 1 || timeoutPage1.NextCursor == nil {
		t.Fatalf("timeout fallback page 1 = (%+v, %v), want TotalCount=2 with NextCursor", timeoutPage1, err)
	}
	if embeddings.IsHybridCursor(*timeoutPage1.NextCursor) {
		t.Fatalf("timeout fallback emitted hybrid cursor %q, want FTS5 cursor", *timeoutPage1.NextCursor)
	}
	timeoutPage2, err := fTimeout.TI.Instance.Drive().SearchNotes(ctx, fTimeout.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query:  "TIMEOUT-FALLBACK-MARKER",
		Limit:  1,
		Cursor: *timeoutPage1.NextCursor,
	})
	if err != nil || timeoutPage2.TotalCount != 2 || len(timeoutPage2.Items) != 1 || timeoutPage2.NextCursor != nil || timeoutPage2.Items[0].ID == timeoutPage1.Items[0].ID {
		t.Fatalf("timeout fallback page 2 = (%+v, %v), want second distinct hit", timeoutPage2, err)
	}
	if strings.Contains(fTimeout.TI.Logs.String(), "TIMEOUT-FALLBACK-MARKER") {
		t.Fatalf("logs leaked timed-out query text:\n%s", fTimeout.TI.Logs.String())
	}

	// 5. Missing active index (e.g. model switch / dropped active index) stays
	// on the exact zero-overhead FTS5 path with ZERO /v1/embeddings calls.
	embedHandler.setBlockMarker("")
	embedHandler.setError(http.StatusOK, "")
	if err := f.TI.Embeddings.Store().DropIndex(ctx, active.ID); err != nil {
		t.Fatalf("DropIndex: %v", err)
	}
	embedHandler.resetCounts()
	noIdxRes, err := f.TI.Instance.Drive().SearchNotes(ctx, f.Alice.WorkspaceID, drive.NoteSearchOptions{
		Query: "the tool Steve recommended",
		Limit: 1,
	})
	if err != nil || noIdxRes.TotalCount != 2 || len(noIdxRes.Items) != 1 || noIdxRes.NextCursor == nil || embeddings.IsHybridCursor(*noIdxRes.NextCursor) {
		t.Fatalf("missing active index search = (%+v, %v), want FTS5-only TotalCount=2 with non-hybrid cursor", noIdxRes, err)
	}
	if calls := embedHandler.callCount(); calls != 0 {
		t.Fatalf("missing active index triggered %d /v1/embeddings calls, want 0", calls)
	}

	// 6. Unconfigured install parity: exact FTS5 behavior and non-hybrid cursors.
	unconfigured := newSingleUserDriveFixture(t)
	u1 := createNoteHTTP(t, unconfigured, map[string]any{"name": "U1.md", "content": "unconfigured parity alpha"}, nil)
	u2 := createNoteHTTP(t, unconfigured, map[string]any{"name": "U2.md", "content": "unconfigured parity beta"}, nil)
	p1 := searchNotesHTTP(t, unconfigured.TI, unconfigured.AliceCookie, nil, url.Values{"q": {"unconfigured parity"}, "limit": {"1"}})
	if p1.TotalCount != 2 || len(p1.Items) != 1 || p1.NextCursor == nil {
		t.Fatalf("unconfigured page 1 = %+v", p1)
	}
	if embeddings.IsHybridCursor(*p1.NextCursor) {
		t.Fatalf("unconfigured install emitted hybrid cursor %q", *p1.NextCursor)
	}
	p2 := searchNotesHTTP(t, unconfigured.TI, unconfigured.AliceCookie, nil, url.Values{
		"q": {"unconfigured parity"}, "limit": {"1"}, "cursor": {*p1.NextCursor},
	})
	if p2.TotalCount != 2 || len(p2.Items) != 1 || p2.NextCursor != nil {
		t.Fatalf("unconfigured page 2 = %+v", p2)
	}
	gotPair := []string{p1.Items[0].ID, p2.Items[0].ID}
	wantPair := []string{u1.ID, u2.ID}
	slices.Sort(gotPair)
	slices.Sort(wantPair)
	if !slices.Equal(gotPair, wantPair) {
		t.Fatalf("unconfigured paginated hits = %v, want %v", gotPair, wantPair)
	}
}

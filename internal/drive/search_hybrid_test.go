package drive_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

type topicEmbedServer struct {
	mu         sync.Mutex
	statusCode int
	errorBody  string
	calls      int
	inputs     []string
}

func newTopicEmbedServer(t testing.TB) (*topicEmbedServer, *httptest.Server) {
	t.Helper()
	h := &topicEmbedServer{statusCode: http.StatusOK}
	srv := httptest.NewServer(http.HandlerFunc(h.serveHTTP))
	t.Cleanup(srv.Close)
	return h, srv
}

func (h *topicEmbedServer) serveHTTP(w http.ResponseWriter, r *http.Request) {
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
	for i, text := range req.Input {
		resp.Data[i] = datum{Index: i, Embedding: topicVectorForText(text)}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func (h *topicEmbedServer) setFailure(statusCode int, body string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.statusCode = statusCode
	h.errorBody = body
}

func (h *topicEmbedServer) resetCounts() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.calls = 0
	h.inputs = nil
}

func (h *topicEmbedServer) callCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.calls
}

// topicVectorForText maps semantic topics to orthogonal 4D unit vectors so
// related documents have cosine similarity >= 0.90 while unrelated and
// nonsense inputs have similarity 0.0 (< 0.30 floor).
func topicVectorForText(text string) []float32 {
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(lower, "fiscal") ||
		strings.Contains(lower, "revenue") ||
		strings.Contains(lower, "earnings") ||
		strings.Contains(lower, "money") ||
		strings.Contains(lower, "ledger") ||
		strings.Contains(lower, "quarterly"):
		if strings.Contains(lower, "secondary") {
			return []float32{0.92, 0.39, 0, 0}
		}
		if strings.Contains(lower, "tertiary") {
			return []float32{0.85, 0.52, 0, 0}
		}
		return []float32{1, 0, 0, 0}
	case strings.Contains(lower, "orchard") ||
		strings.Contains(lower, "botany") ||
		strings.Contains(lower, "pruning") ||
		strings.Contains(lower, "apple"):
		return []float32{0, 1, 0, 0}
	case strings.Contains(lower, "server") ||
		strings.Contains(lower, "cluster") ||
		strings.Contains(lower, "kubernetes"):
		return []float32{0, 0, 1, 0}
	default:
		// Nonsense or unrelated text lands on the 4th orthogonal axis (cos = 0.0).
		return []float32{0, 0, 0, 1}
	}
}

func TestDriveHybridSearchSemanticExactPriorityNonsenseAndZeroOverheadPaths(t *testing.T) {
	t.Parallel()
	embedHandler, embedSrv := newTopicEmbedServer(t)

	f := newSingleUserDriveFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
		"OUTPOST_AI_EMBEDDINGS_MODEL": "drive-hybrid-model",
	}))
	ctx := t.Context()
	active := waitNoteActiveIndex(t, f.TI)
	driveSvc := f.TI.Instance.Drive()

	files := driveCreateFolder(t, f, "", "Files", nil)

	// semanticOnly shares ZERO words with the query "earnings" or "annual money outlook".
	semanticOnly := successfulUpload(t, f, files.ID, "q4-summary.txt",
		[]byte("Revenue projections and fiscal balance sheet reconciliation for closing."), nil)
	exactMatch := successfulUpload(t, f, files.ID, "earnings-call.txt",
		[]byte("Earnings metrics and investor remarks from Q4."), nil)
	unrelated := successfulUpload(t, f, files.ID, "orchard.txt",
		[]byte("Pruning apple trees before autumn frost."), nil)

	waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, semanticOnly.ID, "")
	waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, exactMatch.ID, "")
	waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, unrelated.ID, "")

	// 1. Vague semantic query (zero shared words with q4-summary.txt) finds
	// semantic hits and populates a plain-text excerpt with spans: [].
	vague, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query: "annual money outlook",
	})
	if err != nil {
		t.Fatalf("Search(vague): %v", err)
	}
	if vague.TotalCount != 2 || len(vague.Items) != 2 {
		t.Fatalf("vague search = (total=%d, items=%+v), want 2 finance-topic semantic hits", vague.TotalCount, vague.Items)
	}
	foundSemantic := false
	for _, hit := range vague.Items {
		if hit.ID == unrelated.ID {
			t.Fatalf("vague finance search leaked unrelated orchard hit: %+v", hit)
		}
		if hit.ID == semanticOnly.ID {
			foundSemantic = true
			if hit.BodySnippet == nil || hit.BodySnippet.Text == "" {
				t.Fatalf("semantic-only hit missing plain-text BodySnippet: %+v", hit)
			}
			if hit.BodySnippet.Spans == nil || len(hit.BodySnippet.Spans) != 0 {
				t.Fatalf("semantic-only BodySnippet.Spans = %#v, want non-nil empty slice", hit.BodySnippet.Spans)
			}
		}
	}
	if !foundSemantic {
		t.Fatalf("vague search did not return semanticOnly item %s: %+v", semanticOnly.ID, vague.Items)
	}

	// 2. Exact-word & filename match ranks strictly ahead of purely semantic hits.
	blended, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query: "earnings",
	})
	if err != nil {
		t.Fatalf("Search(earnings): %v", err)
	}
	if blended.TotalCount != 2 || len(blended.Items) != 2 {
		t.Fatalf("blended search = (total=%d, len=%d), want 2", blended.TotalCount, len(blended.Items))
	}
	if blended.Items[0].ID != exactMatch.ID {
		t.Fatalf("first hit = %s (%s), want exact filename/word match %s first", blended.Items[0].ID, blended.Items[0].Name, exactMatch.ID)
	}
	if len(blended.Items[0].NameHighlight.Spans) == 0 {
		t.Fatalf("exact hit lost FTS NameHighlight spans: %+v", blended.Items[0].NameHighlight)
	}
	if blended.Items[1].ID != semanticOnly.ID {
		t.Fatalf("second hit = %s, want semantic-only %s", blended.Items[1].ID, semanticOnly.ID)
	}
	if blended.Items[1].BodySnippet == nil || len(blended.Items[1].BodySnippet.Spans) != 0 {
		t.Fatalf("semantic-only hit BodySnippet = %+v, want plain-text excerpt with empty spans", blended.Items[1].BodySnippet)
	}

	// 3. Nonsense query falls below the 0.30 cosine-similarity floor and returns zero hits.
	nonsense, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query: "zqxjkvp flibberty",
	})
	if err != nil {
		t.Fatalf("Search(nonsense): %v", err)
	}
	if nonsense.TotalCount != 0 || len(nonsense.Items) != 0 {
		t.Fatalf("nonsense search = (total=%d, items=%+v), want 0 hits", nonsense.TotalCount, nonsense.Items)
	}

	// 4. Pre-embedded QueryVector pass-through skips EmbedQuery (0 HTTP calls).
	embedHandler.resetCounts()
	passedThrough, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query:              "annual money outlook",
		QueryVector:        []float32{1, 0, 0, 0},
		QueryVectorIndexID: active.ID,
		QueryVectorModel:   active.Model,
	})
	if err != nil {
		t.Fatalf("Search(QueryVector pass-through): %v", err)
	}
	if embedHandler.callCount() != 0 {
		t.Fatalf("QueryVector pass-through made %d embed calls, want 0", embedHandler.callCount())
	}
	if passedThrough.TotalCount != 2 {
		t.Fatalf("QueryVector pass-through TotalCount = %d, want 2", passedThrough.TotalCount)
	}

	// 5. Operator-only queries, short (<3 char) queries, non-relevance sorts,
	// and Trash queries stay strictly on the zero-overhead FTS5 path (0 embed calls).
	embedHandler.resetCounts()
	zeroOverheadCases := []drive.SearchOptions{
		{Query: "type:text"},
		{Query: "ext:txt"},
		{Query: "folder:Files"},
		{Query: "ab"},
		{Query: "annual money outlook", Sort: "newest"},
		{Query: "annual money outlook", Sort: "oldest"},
		{Query: "annual money outlook", Sort: "name"},
		{Query: "annual money outlook", Sort: "size"},
		{Query: "annual money outlook", InTrash: true},
		{Query: "annual money outlook", SkipSemantic: true},
	}
	for _, opts := range zeroOverheadCases {
		if _, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, opts); err != nil {
			t.Fatalf("zero-overhead Search(%+v): %v", opts, err)
		}
	}
	if got := embedHandler.callCount(); got != 0 {
		t.Fatalf("zero-overhead queries made %d embed calls, want 0", got)
	}
}

func TestDriveHybridSearchFiltersPaginationIsolationAndFallback(t *testing.T) {
	t.Parallel()
	embedHandler, embedSrv := newTopicEmbedServer(t)

	f := newDriveFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "drive-hybrid-filter-model",
		}),
	)
	ctx := t.Context()
	active := waitNoteActiveIndex(t, f.TI)
	driveSvc := f.TI.Instance.Drive()

	finance := driveCreateFolder(t, f, "", "Finance", nil)
	archive := driveCreateFolder(t, f, "", "Archive", nil)

	// Alice files in Finance and Archive (various extensions, star/hidden/exclude states).
	finExact := successfulUpload(t, f, finance.ID, "earnings-q4.txt",
		[]byte("Earnings statement for Q4 closing."), nil)
	finCSV := successfulUpload(t, f, finance.ID, "ledger.csv",
		[]byte("item,amount\nfiscal revenue secondary,1200"), nil)
	finDraft := successfulUpload(t, f, finance.ID, "notes-draft.txt",
		[]byte("Preliminary draft fiscal ledger tertiary notes."), nil)
	archTxt := successfulUpload(t, f, archive.ID, "old-fiscal.txt",
		[]byte("Historical fiscal revenue archive report."), nil)
	hiddenTxt := successfulUpload(t, f, finance.ID, ".secret-fiscal.txt",
		[]byte("Hidden fiscal revenue worksheet."), nil)

	// Star finCSV for is:starred filter check.
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, driveItemsPath+"/stars",
		map[string]any{"item_ids": []string{finCSV.ID}, "starred": true},
		f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")

	// Bob uploads a finance-topic file in Bob's Workspace (must never leak to Alice).
	bobFiles := apiclient.Decode[drive.Item](t, func() []byte {
		r, b := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/folders",
			map[string]string{"name": "BobFinance"}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, r, b, http.StatusCreated, "")
		return b
	}())
	bobUpResp, bobUpRaw := uploadBytes(t, f.TI, uploadURL(bobFiles.ID, "bob-fiscal.txt", ""),
		[]byte("Bob confidential fiscal revenue ledger."), f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, bobUpResp, bobUpRaw, http.StatusCreated, "")
	bobFile := apiclient.Decode[drive.UploadResult](t, bobUpRaw)

	for _, id := range []string{finExact.ID, finCSV.ID, finDraft.ID, archTxt.ID, hiddenTxt.ID} {
		waitDriveEmbedded(t, f.TI, active.ID, f.Alice.WorkspaceID, id, "")
	}
	waitDriveEmbedded(t, f.TI, active.ID, f.Bob.WorkspaceID, bobFile.ID, "")

	// 1. Workspace isolation: Alice's semantic query never returns Bob's file,
	// and default hidden exclusion keeps .secret-fiscal.txt out.
	allAlice, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query: "earnings",
	})
	if err != nil {
		t.Fatalf("Search(alice earnings): %v", err)
	}
	aliceIDs := make([]string, len(allAlice.Items))
	for i, hit := range allAlice.Items {
		aliceIDs[i] = hit.ID
		if hit.ID == bobFile.ID {
			t.Fatalf("Alice search leaked Bob's file %s", bobFile.ID)
		}
		if hit.ID == hiddenTxt.ID {
			t.Fatalf("default search leaked hidden dotfile %s", hiddenTxt.ID)
		}
	}
	if allAlice.TotalCount != 4 || len(allAlice.Items) != 4 {
		t.Fatalf("Alice visible earnings hits = (total=%d, ids=%v), want 4", allAlice.TotalCount, aliceIDs)
	}
	if allAlice.Items[0].ID != finExact.ID {
		t.Fatalf("exact hit %s must rank first, got %s", finExact.ID, allAlice.Items[0].ID)
	}

	// 2. FolderID scope + ext:csv + is:starred + -draft exclusion + IncludeHidden.
	byFolderID, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query:    "annual money outlook",
		FolderID: finance.ID,
	})
	if err != nil {
		t.Fatalf("Search(FolderID): %v", err)
	}
	for _, hit := range byFolderID.Items {
		if hit.ID == archTxt.ID {
			t.Fatalf("FolderID=Finance leaked Archive hit %s", archTxt.ID)
		}
	}
	if byFolderID.TotalCount != 3 {
		t.Fatalf("FolderID=Finance TotalCount = %d, want 3", byFolderID.TotalCount)
	}

	byExt, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query: "annual money outlook ext:csv",
	})
	if err != nil {
		t.Fatalf("Search(ext:csv): %v", err)
	}
	if byExt.TotalCount != 1 || len(byExt.Items) != 1 || byExt.Items[0].ID != finCSV.ID {
		t.Fatalf("ext:csv hybrid hits = %+v, want only %s", byExt, finCSV.ID)
	}

	byStarred, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query: "annual money outlook is:starred",
	})
	if err != nil {
		t.Fatalf("Search(is:starred): %v", err)
	}
	if byStarred.TotalCount != 1 || len(byStarred.Items) != 1 || byStarred.Items[0].ID != finCSV.ID {
		t.Fatalf("is:starred hybrid hits = %+v, want only %s", byStarred, finCSV.ID)
	}

	byExcluded, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query:    "annual money outlook -draft",
		FolderID: finance.ID,
	})
	if err != nil {
		t.Fatalf("Search(-draft): %v", err)
	}
	for _, hit := range byExcluded.Items {
		if hit.ID == finDraft.ID {
			t.Fatalf("-draft exclusion failed to exclude semantic hit %s", finDraft.ID)
		}
	}
	if byExcluded.TotalCount != 2 {
		t.Fatalf("-draft TotalCount = %d, want 2", byExcluded.TotalCount)
	}

	withHidden, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query:         "annual money outlook",
		FolderID:      finance.ID,
		IncludeHidden: true,
	})
	if err != nil {
		t.Fatalf("Search(IncludeHidden): %v", err)
	}
	if withHidden.TotalCount != 4 {
		t.Fatalf("IncludeHidden TotalCount = %d, want 4", withHidden.TotalCount)
	}

	// 3. Deterministic HybridCursor pagination across pages (limit=2).
	page1, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query: "earnings",
		Limit: 2,
	})
	if err != nil {
		t.Fatalf("Search(page1): %v", err)
	}
	if !page1.HasMore || page1.NextCursor == nil || !embeddings.IsHybridCursor(*page1.NextCursor) || page1.TotalCount != 4 || len(page1.Items) != 2 {
		t.Fatalf("unexpected page1: total=%d hasMore=%v cursor=%v len=%d", page1.TotalCount, page1.HasMore, page1.NextCursor, len(page1.Items))
	}
	page2, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query:  "earnings",
		Limit:  2,
		Cursor: *page1.NextCursor,
	})
	if err != nil {
		t.Fatalf("Search(page2): %v", err)
	}
	if page2.HasMore || page2.NextCursor != nil || page2.TotalCount != 4 || len(page2.Items) != 2 {
		t.Fatalf("unexpected page2: total=%d hasMore=%v cursor=%v len=%d", page2.TotalCount, page2.HasMore, page2.NextCursor, len(page2.Items))
	}
	pagedIDs := []string{page1.Items[0].ID, page1.Items[1].ID, page2.Items[0].ID, page2.Items[1].ID}
	if !slices.Equal(pagedIDs, aliceIDs) {
		t.Fatalf("paginated IDs = %v, want exact unpaginated order %v", pagedIDs, aliceIDs)
	}

	// Cross-query and cross-workspace hybrid cursor reuse must fail with ErrInvalidCursor.
	if _, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query:  "different query",
		Cursor: *page1.NextCursor,
	}); !errors.Is(err, pagination.ErrInvalidCursor) {
		t.Fatalf("cross-query hybrid cursor err = %v, want ErrInvalidCursor", err)
	}
	if _, err := driveSvc.Search(ctx, f.Bob.WorkspaceID, drive.SearchOptions{
		Query:  "earnings",
		Cursor: *page1.NextCursor,
	}); !errors.Is(err, pagination.ErrInvalidCursor) {
		t.Fatalf("cross-workspace hybrid cursor err = %v, want ErrInvalidCursor", err)
	}

	// 4. Endpoint failure falls back silently to FTS5 without logging query
	// text or raw endpoint error bodies.
	const querySecret = "earnings-query-secret-canary"
	const rawErrSecret = "RAW-ENDPOINT-ERROR-BODY-CANARY-9911"
	embedHandler.setFailure(http.StatusInternalServerError, rawErrSecret)

	fallback, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query: "earnings",
	})
	if err != nil {
		t.Fatalf("Search fallback on 500: %v", err)
	}
	if fallback.TotalCount != 1 || len(fallback.Items) != 1 || fallback.Items[0].ID != finExact.ID {
		t.Fatalf("FTS5 fallback = %+v, want exact hit %s", fallback, finExact.ID)
	}

	if _, err := driveSvc.Search(ctx, f.Alice.WorkspaceID, drive.SearchOptions{
		Query: querySecret,
	}); err != nil {
		t.Fatalf("Search(querySecret) fallback: %v", err)
	}
	logs := f.TI.Logs.String()
	if strings.Contains(logs, querySecret) {
		t.Fatalf("logs leaked user query text %q", querySecret)
	}
	if strings.Contains(logs, rawErrSecret) {
		t.Fatalf("logs leaked raw endpoint error body %q", rawErrSecret)
	}
}

func TestDriveHybridSearchPaginatesPast500FTSMatches(t *testing.T) {
	t.Parallel()
	_, embedSrv := newTopicEmbedServer(t)

	f := newSingleUserDriveFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
		"OUTPOST_AI_EMBEDDINGS_MODEL": "drive-hybrid-many-model",
	}))
	ctx := t.Context()
	active := waitNoteActiveIndex(t, f.TI)
	driveSvc := f.TI.Instance.Drive()

	// Wait for the workspace monitor's initial filesystem sweep to finish before
	// seeding SQLite-only test rows directly, so reconcile does not mark them
	// missing mid-pagination under CPU load.
	wsID := f.Alice.WorkspaceID
	eventuallyDrive(t, "drive workspace monitor ready", func() bool {
		st, err := driveSvc.WatchStatus(ctx, wsID)
		return err == nil && st.State == "ready"
	})

	// Seed 505 FTS-matching Drive files in one transaction plus 1 semantic-only
	// file so hybrid pagination must traverse past the 500th FTS match without
	// dropping items or truncating before TotalCount.
	const ftsCount = 505
	wsToken := fts.WorkspaceToken(wsID)
	seededFTSIDs := make([]string, ftsCount)
	semanticOnlyID := id.MustNew(id.PrefixItem)

	if err := f.TI.DB.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for i := range ftsCount {
			itemID := id.MustNew(id.PrefixItem)
			seededFTSIDs[i] = itemID
			name := fmt.Sprintf("earnings-%04d.txt", i)
			relPath := "Bulk/" + name
			if _, err := q.DB().ExecContext(ctx, `
				INSERT INTO drive_items (id, workspace_id, rel_path, name, kind, size_bytes, modified_ns, classification)
				VALUES (?, ?, ?, ?, 'file', 64, 1700000000000000000, 'visible')
			`, itemID, wsID, relPath, name); err != nil {
				return err
			}
			rowID, err := q.InsertDriveFTSEntry(ctx, sqlcgen.InsertDriveFTSEntryParams{
				WorkspaceID: wsID,
				ItemID:      itemID,
			})
			if err != nil {
				return err
			}
			if _, err := q.DB().ExecContext(ctx, `
				INSERT INTO drive_fts (rowid, ws_token, item_id, name, rel_path, extension, media_category, body_text)
				VALUES (?, ?, ?, ?, ?, 'txt', 'text', 'earnings statement body')
			`, rowID, wsToken, itemID, name, relPath); err != nil {
				return err
			}
		}
		if _, err := q.DB().ExecContext(ctx, `
			INSERT INTO drive_items (id, workspace_id, rel_path, name, kind, size_bytes, modified_ns, classification)
			VALUES (?, ?, 'Bulk/fiscal-only.txt', 'fiscal-only.txt', 'file', 64, 1700000000000000000, 'visible')
		`, semanticOnlyID, wsID); err != nil {
			return err
		}
		semRowID, err := q.InsertDriveFTSEntry(ctx, sqlcgen.InsertDriveFTSEntryParams{
			WorkspaceID: wsID,
			ItemID:      semanticOnlyID,
		})
		if err != nil {
			return err
		}
		_, err = q.DB().ExecContext(ctx, `
			INSERT INTO drive_fts (rowid, ws_token, item_id, name, rel_path, extension, media_category, body_text)
			VALUES (?, ?, ?, 'fiscal-only.txt', 'Bulk/fiscal-only.txt', 'txt', 'text', 'revenue projections fiscal balance sheet')
		`, semRowID, wsToken, semanticOnlyID)
		return err
	}); err != nil {
		t.Fatalf("seed 505 FTS + 1 semantic Drive rows: %v", err)
	}

	// Embed both the last FTS item (rank > 500) and the semantic-only item so
	// both late FTS+vector overlap and semantic-only tail pagination are exercised.
	lateOverlapID := seededFTSIDs[ftsCount-1]
	for _, spec := range []struct {
		id, hash, excerpt string
	}{
		{lateOverlapID, "hash_late_overlap", "Bulk/earnings-0504.txt earnings statement body"},
		{semanticOnlyID, "hash_semantic_only", "Bulk/fiscal-only.txt revenue projections fiscal balance sheet"},
	} {
		if err := f.TI.Embeddings.Store().UpsertItemChunks(ctx, active.ID, wsID, embeddings.ItemKindDrive, spec.id, spec.hash, []embeddings.ChunkInput{{
			ChunkIndex:  0,
			ChunkHash:   spec.hash + "_c0",
			ExcerptText: spec.excerpt,
			Vector:      []float32{1, 0, 0, 0},
		}}); err != nil {
			t.Fatalf("UpsertItemChunks(%s): %v", spec.id, err)
		}
	}

	seen := make(map[string]bool, ftsCount+1)
	var cursor string
	pages := 0
	for {
		pages++
		res, err := driveSvc.Search(ctx, wsID, drive.SearchOptions{
			Query:  "earnings",
			Limit:  200,
			Cursor: cursor,
		})
		if err != nil {
			t.Fatalf("Search(page %d): %v", pages, err)
		}
		if res.TotalCount != ftsCount+1 {
			t.Fatalf("page %d TotalCount = %d, want %d", pages, res.TotalCount, ftsCount+1)
		}
		for _, hit := range res.Items {
			if seen[hit.ID] {
				t.Fatalf("duplicate hit %s on page %d", hit.ID, pages)
			}
			seen[hit.ID] = true
		}
		if !res.HasMore {
			if res.NextCursor != nil {
				t.Fatalf("final page %d returned non-nil NextCursor", pages)
			}
			// Semantic-only hit must land strictly after all 505 exact FTS hits.
			if len(res.Items) == 0 || res.Items[len(res.Items)-1].ID != semanticOnlyID {
				t.Fatalf("last item on final page = %+v, want semanticOnlyID %s", res.Items[len(res.Items)-1], semanticOnlyID)
			}
			break
		}
		if res.NextCursor == nil {
			t.Fatalf("page %d HasMore=true with nil NextCursor", pages)
		}
		cursor = *res.NextCursor
		if pages > 10 {
			t.Fatalf("pagination did not terminate after %d pages", pages)
		}
	}

	if len(seen) != ftsCount+1 {
		t.Fatalf("paginated unique hits = %d, want %d (missing %d items)", len(seen), ftsCount+1, ftsCount+1-len(seen))
	}
	if !seen[lateOverlapID] {
		t.Fatalf("late FTS+vector overlap item %s was missing from paginated results", lateOverlapID)
	}
	if !seen[semanticOnlyID] {
		t.Fatalf("semantic-only item %s was missing from paginated results", semanticOnlyID)
	}
}

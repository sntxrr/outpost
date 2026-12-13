package mail

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// controlledEmbedServer maps input strings to deterministic unit vectors in R^4
// so tests prove semantic retrieval, similarity-floor cutoffs, RRF precedence,
// and failure/timeout fallback cleanly without relying on a live model.
type controlledEmbedServer struct {
	srv *httptest.Server

	mu         sync.Mutex
	vectors    map[string][]float32
	fallback   []float32
	statusCode int
	errorBody  string
	blockUntil <-chan struct{}
	calls      int
	inputs     []string
}

func newControlledEmbedServer(t *testing.T, fallback []float32) *controlledEmbedServer {
	t.Helper()
	s := &controlledEmbedServer{
		vectors:    make(map[string][]float32),
		fallback:   slices.Clone(fallback),
		statusCode: http.StatusOK,
	}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/embeddings" {
			http.NotFound(w, r)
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

		s.mu.Lock()
		s.calls++
		s.inputs = append(s.inputs, req.Input...)
		status := s.statusCode
		errBody := s.errorBody
		block := s.blockUntil
		s.mu.Unlock()

		if block != nil {
			select {
			case <-block:
			case <-r.Context().Done():
				return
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

		s.mu.Lock()
		for i, text := range req.Input {
			vec := s.fallback
			if v, ok := s.vectors[text]; ok {
				vec = v
			}
			resp.Data[i] = datum{Index: i, Embedding: slices.Clone(vec)}
		}
		s.mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(s.srv.Close)
	return s
}

func (s *controlledEmbedServer) setVector(text string, vec []float32) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.vectors[text] = slices.Clone(vec)
}

func (s *controlledEmbedServer) setError(status int, body string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.statusCode = status
	s.errorBody = body
}

func (s *controlledEmbedServer) setBlock(ch <-chan struct{}) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.blockUntil = ch
}

func (s *controlledEmbedServer) callCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls
}

func (s *controlledEmbedServer) resetCalls() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = 0
	s.inputs = nil
}

type hybridSearchFixture struct {
	*threadFixture
	embSvc   *embeddings.Service
	embedSrv *controlledEmbedServer
	idx      embeddings.Index
	logs     *bytes.Buffer
	logMu    sync.Mutex
}

type syncBuffer struct {
	mu  *sync.Mutex
	buf *bytes.Buffer
}

func (sb *syncBuffer) Write(p []byte) (int, error) {
	sb.mu.Lock()
	defer sb.mu.Unlock()
	return sb.buf.Write(p)
}

func (hf *hybridSearchFixture) logString() string {
	hf.logMu.Lock()
	defer hf.logMu.Unlock()
	return hf.logs.String()
}

func newHybridSearchFixture(t *testing.T, interactiveTimeout time.Duration) *hybridSearchFixture {
	t.Helper()
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})
	clk := clock.NewFake(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC))

	hf := &hybridSearchFixture{
		logs: &bytes.Buffer{},
	}
	logger := slog.New(slog.NewJSONHandler(&syncBuffer{mu: &hf.logMu, buf: hf.logs}, &slog.HandlerOptions{
		Level: slog.LevelDebug,
	}))

	// Orthogonal default vector [0,0,0,1] ensures unmapped queries stay below floor 0.30.
	hf.embedSrv = newControlledEmbedServer(t, []float32{0, 0, 0, 1})

	embSvc, err := embeddings.NewService(embeddings.ServiceOptions{
		DB:                 store,
		Config:             config.AIEmbeddingsSettings{URL: hf.embedSrv.srv.URL, Model: "test-mail-embed"},
		Clock:              clk,
		Logger:             logger,
		InteractiveTimeout: interactiveTimeout,
	})
	if err != nil {
		t.Fatalf("embeddings.NewService: %v", err)
	}
	if err := embSvc.SyncRuntimeState(t.Context()); err != nil {
		t.Fatalf("SyncRuntimeState: %v", err)
	}
	t.Cleanup(func() { _ = embSvc.Close(context.Background()) })

	idx, _, err := embSvc.Store().EnsureBuildingIndex(t.Context(), embeddings.IndexSpec{
		Model:           "test-mail-embed",
		Dimensions:      4,
		SimilarityFloor: embeddings.DefaultIndexSimilarityFloor,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex: %v", err)
	}
	if _, err := embSvc.Store().PromoteIndex(t.Context(), idx.ID); err != nil {
		t.Fatalf("PromoteIndex: %v", err)
	}
	idx.Status = embeddings.IndexStatusActive

	svc, err := NewService(Options{
		Store:      store,
		Clock:      clk,
		Logger:     logger,
		Embeddings: embSvc,
	})
	if err != nil {
		t.Fatalf("mail.NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	tf := &threadFixture{t: t, svc: svc, store: store, at: time.Date(2026, 11, 1, 9, 0, 0, 0, time.UTC)}
	tf.ws = tf.workspace()
	hf.threadFixture = tf
	hf.embSvc = embSvc
	hf.idx = idx
	return hf
}

type hybridSeedMsg struct {
	accountID      string
	folderID       string
	subject        string
	body           string
	snippet        string
	fromName       string
	fromAddress    string
	toJSON         string
	ccJSON         string
	receivedAt     time.Time
	isRead         int64
	isFlagged      int64
	hasAttachments int64
	messageIDHdr   string
}

func (hf *hybridSearchFixture) seedMessage(ws string, m hybridSeedMsg) string {
	hf.t.Helper()
	hf.uid++
	msgID := id.MustNew(id.PrefixMessage)
	if m.receivedAt.IsZero() {
		m.receivedAt = time.Date(2026, 11, 20, 10, 0, 0, 0, time.UTC)
	}
	if m.toJSON == "" {
		m.toJSON = `[{"name":"Alice","address":"alice@example.test"}]`
	}
	if m.ccJSON == "" {
		m.ccJSON = `[]`
	}
	if m.snippet == "" {
		m.snippet = m.body
	}
	ts := db.FormatTime(m.receivedAt)
	hf.exec(`INSERT INTO mail_messages (
		id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		message_id_header, subject, from_name, from_address, to_json, cc_json,
		text_body, snippet, is_read, is_flagged, has_attachments, is_draft,
		body_fetched, received_at, created_at, updated_at, sort_at
	) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?)`,
		msgID, ws, m.accountID, m.folderID, hf.uid,
		m.messageIDHdr, m.subject, m.fromName, m.fromAddress, m.toJSON, m.ccJSON,
		m.body, m.snippet, m.isRead, m.isFlagged, m.hasAttachments,
		ts, ts, ts, ts,
	)
	return msgID
}

func (hf *hybridSearchFixture) seedNamedAccount(ws, name, email string) string {
	hf.t.Helper()
	acct := id.MustNew(id.PrefixMailAccount)
	hf.exec(`INSERT INTO mail_accounts (id, workspace_id, name, email, imap_host, imap_port, imap_security, imap_username, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'imap.example.test', 993, 'tls', ?, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
		acct, ws, name, email, email)
	return acct
}

func (hf *hybridSearchFixture) indexMessageChunks(ws, msgID string, chunks ...embeddings.ChunkInput) {
	hf.t.Helper()
	var subject, textBody, snippet string
	if err := hf.store.Reader().QueryRowContext(hf.t.Context(), `
		SELECT subject, text_body, snippet
		FROM mail_messages
		WHERE workspace_id = ? AND id = ?
	`, ws, msgID).Scan(&subject, &textBody, &snippet); err != nil {
		hf.t.Fatalf("load mail message %s for indexing: %v", msgID, err)
	}
	contentHash, ok := embeddings.MailContentHash(subject, textBody, snippet)
	if !ok {
		hf.t.Fatalf("MailContentHash(%s) returned false", msgID)
	}
	for i := range chunks {
		if chunks[i].ChunkHash == "" {
			chunks[i].ChunkHash = embeddings.ContentHash(fmt.Sprintf("%s:%d:%s", msgID, chunks[i].ChunkIndex, chunks[i].ExcerptText))
		}
	}
	if err := hf.embSvc.Store().UpsertItemChunks(hf.t.Context(), hf.idx.ID, ws, embeddings.ItemKindMail, msgID, contentHash, chunks); err != nil {
		hf.t.Fatalf("UpsertItemChunks(%s): %v", msgID, err)
	}
}

func (hf *hybridSearchFixture) plantStaleMailVector(ws, msgID, excerpt string, vec []float32) {
	hf.t.Helper()
	encoded, err := embeddings.EncodeFloat32Vector(vec, hf.idx.Dimensions)
	if err != nil {
		hf.t.Fatalf("EncodeFloat32Vector: %v", err)
	}
	contentHash := embeddings.ContentHash("stale:" + msgID + ":" + excerpt)
	now := "2026-11-28T09:00:00.000000Z"
	res, err := hf.store.Writer().ExecContext(hf.t.Context(), `
		INSERT INTO embedding_chunks (index_id, workspace_id, content_hash, chunk_index, chunk_hash, excerpt_text, created_at)
		VALUES (?, ?, ?, 0, ?, ?, ?)
	`, hf.idx.ID, ws, contentHash, contentHash, excerpt, now)
	if err != nil {
		hf.t.Fatalf("plant stale chunk: %v", err)
	}
	rowID, err := res.LastInsertId()
	if err != nil {
		hf.t.Fatalf("plant stale chunk rowid: %v", err)
	}
	if _, err := hf.store.Writer().ExecContext(hf.t.Context(),
		fmt.Sprintf("INSERT INTO %s (rowid, workspace_id, embedding) VALUES (?, ?, ?)", hf.idx.VecTableName),
		rowID, ws, encoded,
	); err != nil {
		hf.t.Fatalf("plant stale vec0 row: %v", err)
	}
	if _, err := hf.store.Writer().ExecContext(hf.t.Context(), `
		INSERT INTO embedding_item_refs (index_id, workspace_id, item_kind, item_id, content_hash, mail_message_id, updated_at)
		VALUES (?, ?, 'mail', ?, ?, ?, ?)
	`, hf.idx.ID, ws, msgID, contentHash, msgID, now); err != nil {
		hf.t.Fatalf("plant stale item ref: %v", err)
	}
}

func TestMailHybridSearchVagueQueryBestChunkAndPassThrough(t *testing.T) {
	t.Parallel()
	hf := newHybridSearchFixture(t, 30*time.Second)
	acct := hf.seedNamedAccount(hf.ws, "Work", "alice@example.test")
	inbox := hf.folder(hf.ws, acct, "INBOX", RoleInbox)

	// Message shares ZERO words with query "the tool Steve recommended".
	msgID := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID:   acct,
		folderID:    inbox,
		subject:     "CLI notes",
		fromName:    "Samira",
		fromAddress: "samira@studio.example",
		body:        "Intro paragraph about meeting logistics.\n\nSteve suggested trying Ripgrep for fast repository searches.",
	})
	// Chunk 0 has lower similarity (0.50); Chunk 1 has higher similarity (1.0).
	hf.indexMessageChunks(hf.ws, msgID,
		embeddings.ChunkInput{
			ChunkIndex:  0,
			ExcerptText: "Intro paragraph about meeting logistics.",
			Vector:      []float32{0.5, 0.8660254, 0, 0},
		},
		embeddings.ChunkInput{
			ChunkIndex:  1,
			ExcerptText: "Steve suggested trying Ripgrep for fast repository searches.",
			Vector:      []float32{1, 0, 0, 0},
		},
	)
	hf.embedSrv.setVector("the tool Steve recommended", []float32{1, 0, 0, 0})

	// 1. Standalone search calls EmbedQuery directly.
	res, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{
		Query: "the tool Steve recommended",
	})
	if err != nil {
		t.Fatalf("Search standalone: %v", err)
	}
	if res.TotalCount != 1 || len(res.Items) != 1 || res.Items[0].ID != msgID {
		t.Fatalf("standalone vague search = %+v, want 1 semantic hit %s", res, msgID)
	}
	if hf.embedSrv.callCount() != 1 {
		t.Fatalf("standalone embed call count = %d, want 1", hf.embedSrv.callCount())
	}
	hit := res.Items[0]
	if hit.SubjectHighlight.Text != "CLI notes" || hit.SubjectHighlight.Spans == nil || len(hit.SubjectHighlight.Spans) != 0 {
		t.Fatalf("semantic hit SubjectHighlight = %+v, want non-nil empty spans", hit.SubjectHighlight)
	}
	if hit.Excerpt == nil || hit.Excerpt.Text != "Steve suggested trying Ripgrep for fast repository searches." ||
		hit.Excerpt.Spans == nil || len(hit.Excerpt.Spans) != 0 {
		t.Fatalf("semantic hit Excerpt = %+v, want best-matching chunk 1 excerpt with non-nil empty spans", hit.Excerpt)
	}
	rawJSON, err := json.Marshal(hit)
	if err != nil {
		t.Fatalf("marshal hit: %v", err)
	}
	if !strings.Contains(string(rawJSON), `"spans":[]`) {
		t.Fatalf("expected non-null empty spans [] in JSON, got %s", rawJSON)
	}

	// 2. Unified search pass-through uses supplied QueryVector with ZERO network calls.
	hf.embedSrv.resetCalls()
	passRes, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{
		Query:              "the tool Steve recommended",
		QueryVector:        []float32{1, 0, 0, 0},
		QueryVectorIndexID: hf.idx.ID,
		QueryVectorModel:   hf.idx.Model,
	})
	if err != nil {
		t.Fatalf("Search pass-through: %v", err)
	}
	if passRes.TotalCount != 1 || len(passRes.Items) != 1 || passRes.Items[0].ID != msgID {
		t.Fatalf("pass-through vague search = %+v, want 1 semantic hit %s", passRes, msgID)
	}
	if hf.embedSrv.callCount() != 0 {
		t.Fatalf("pass-through unexpectedly called EmbedQuery: calls=%d", hf.embedSrv.callCount())
	}

	// 2b. SkipSemantic skips EmbedQuery and vector lookup completely (0 HTTP calls).
	skipRes, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{
		Query:        "the tool Steve recommended",
		SkipSemantic: true,
	})
	if err != nil {
		t.Fatalf("Search SkipSemantic: %v", err)
	}
	if skipRes.TotalCount != 0 || len(skipRes.Items) != 0 {
		t.Fatalf("SkipSemantic vague search = %+v, want 0 FTS-only hits", skipRes)
	}
	if hf.embedSrv.callCount() != 0 {
		t.Fatalf("SkipSemantic unexpectedly called EmbedQuery: calls=%d", hf.embedSrv.callCount())
	}

	// 3. Mismatched QueryVectorModel or QueryVectorIndexID never queries the active index.
	for _, tc := range []struct {
		name    string
		indexID int64
		model   string
	}{
		{"wrong_index", hf.idx.ID + 99, hf.idx.Model},
		{"wrong_model", hf.idx.ID, "other-model"},
	} {
		mismatchRes, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{
			Query:              "the tool Steve recommended",
			QueryVector:        []float32{1, 0, 0, 0},
			QueryVectorIndexID: tc.indexID,
			QueryVectorModel:   tc.model,
		})
		if err != nil {
			t.Fatalf("Search %s: %v", tc.name, err)
		}
		if mismatchRes.TotalCount != 0 || len(mismatchRes.Items) != 0 {
			t.Fatalf("%s unexpectedly returned semantic hits: %+v", tc.name, mismatchRes)
		}
		if hf.embedSrv.callCount() != 0 {
			t.Fatalf("%s unexpectedly called EmbedQuery", tc.name)
		}
	}
}

func TestMailHybridSearchExactAndSubjectPrecedenceAndDrafts(t *testing.T) {
	t.Parallel()
	hf := newHybridSearchFixture(t, 30*time.Second)
	acct := hf.seedNamedAccount(hf.ws, "Work", "alice@example.test")
	inbox := hf.folder(hf.ws, acct, "INBOX", RoleInbox)

	// 1. Exact subject match (no semantic vector).
	subjMsg := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID:   acct,
		folderID:    inbox,
		subject:     "Ripgrep benchmark results",
		fromAddress: "samira@studio.example",
		body:        "Numbers attached for the quarter.",
		receivedAt:  time.Date(2026, 11, 10, 10, 0, 0, 0, time.UTC),
	})
	// 2. Exact body match (no semantic vector).
	bodyMsg := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID:   acct,
		folderID:    inbox,
		subject:     "Weekly engineering digest",
		fromAddress: "samira@studio.example",
		body:        "We switched the code search step to ripgrep yesterday.",
		receivedAt:  time.Date(2026, 11, 25, 10, 0, 0, 0, time.UTC),
	})
	// 3. Purely semantic hit (cosine similarity 1.0, shares no words with "ripgrep").
	semMsg := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID:   acct,
		folderID:    inbox,
		subject:     "Fast code search utility",
		fromAddress: "steve@studio.example",
		body:        "Try the Rust regex line matcher written by Andrew Gallant.",
		receivedAt:  time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC),
	})
	hf.indexMessageChunks(hf.ws, semMsg, embeddings.ChunkInput{
		ChunkIndex:  0,
		ExcerptText: "Try the Rust regex line matcher written by Andrew Gallant.",
		Vector:      []float32{1, 0, 0, 0},
	})
	// 4. Local draft matching exact word via FTS5 (exercises negative fts_rowid hydration).
	draftID := id.MustNew(id.PrefixMailDraft)
	hf.exec(`INSERT INTO mail_drafts (
		id, workspace_id, mail_account_id, subject, to_json, cc_json, bcc_json,
		body_html, body_text, snippet, version, created_at, updated_at
	) VALUES (?, ?, ?, 'Draft about ripgrep', '[]', '[]', '[]', '', 'Testing ripgrep draft.', 'Testing ripgrep draft.', 1, '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z')`,
		draftID, hf.ws, acct)

	hf.embedSrv.setVector("ripgrep", []float32{1, 0, 0, 0})

	res, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{Query: "ripgrep"})
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if res.TotalCount != 4 || len(res.Items) != 4 {
		t.Fatalf("TotalCount=%d len=%d, want 4/4: %+v", res.TotalCount, len(res.Items), res.Items)
	}
	// Exact subject match ranks ahead of body match; all exact FTS hits (including draft)
	// rank strictly ahead of the purely semantic hit (even at similarity 1.0).
	if res.Items[0].ID != subjMsg && res.Items[0].ID != draftID {
		t.Fatalf("top hit = %s (%q), want a subject match", res.Items[0].ID, res.Items[0].Subject)
	}
	if res.Items[3].ID != semMsg {
		t.Fatalf("last hit = %s (%q), want purely semantic hit %s strictly after all FTS hits", res.Items[3].ID, res.Items[3].Subject, semMsg)
	}
	// Verify subject match outranks body-only FTS match.
	subjPos, bodyPos, draftPos := -1, -1, -1
	for i, it := range res.Items {
		switch it.ID {
		case subjMsg:
			subjPos = i
		case bodyMsg:
			bodyPos = i
		case draftID:
			draftPos = i
			if !it.IsDraft || len(it.SubjectHighlight.Spans) == 0 {
				t.Fatalf("draft hit = %+v, want IsDraft=true with subject highlight spans", it)
			}
		}
	}
	if subjPos < 0 || bodyPos < 0 || draftPos < 0 || subjPos > bodyPos {
		t.Fatalf("unexpected positions subj=%d body=%d draft=%d", subjPos, bodyPos, draftPos)
	}
	if res.Items[3].Excerpt == nil || len(res.Items[3].Excerpt.Spans) != 0 {
		t.Fatalf("semantic hit excerpt = %+v, want plain-text excerpt with empty spans", res.Items[3].Excerpt)
	}
}

func TestMailHybridSearchNonsenseQueryBelowSimilarityFloor(t *testing.T) {
	t.Parallel()
	hf := newHybridSearchFixture(t, 30*time.Second)
	acct := hf.seedNamedAccount(hf.ws, "Work", "alice@example.test")
	inbox := hf.folder(hf.ws, acct, "INBOX", RoleInbox)

	msgID := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID: acct,
		folderID:  inbox,
		subject:   "Quarterly tax filing",
		body:      "Estimated tax payment receipt for Q3.",
	})
	hf.indexMessageChunks(hf.ws, msgID, embeddings.ChunkInput{
		ChunkIndex:  0,
		ExcerptText: "Estimated tax payment receipt for Q3.",
		Vector:      []float32{1, 0, 0, 0},
	})
	// Cosine similarity = 0.20 < DefaultIndexSimilarityFloor (0.30).
	hf.embedSrv.setVector("florbazoid quuxblat", []float32{0.20, 0.9797959, 0, 0})

	res, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{Query: "florbazoid quuxblat"})
	if err != nil {
		t.Fatalf("Search nonsense: %v", err)
	}
	if res.TotalCount != 0 || len(res.Items) != 0 {
		t.Fatalf("nonsense query returned hits above floor: %+v", res)
	}
}

func TestMailHybridSearchCanonicalFiltersTrashSpamDraftShadowAndOperators(t *testing.T) {
	t.Parallel()
	hf := newHybridSearchFixture(t, 30*time.Second)
	workAcct := hf.seedNamedAccount(hf.ws, "Work", "work@example.test")
	personalAcct := hf.seedNamedAccount(hf.ws, "Personal", "personal@example.test")

	workInbox := hf.folder(hf.ws, workAcct, "INBOX", RoleInbox)
	workArchive := hf.folder(hf.ws, workAcct, "Archive", RoleArchive)
	workTrash := hf.folder(hf.ws, workAcct, "Trash", RoleTrash)
	workSpam := hf.folder(hf.ws, workAcct, "Junk", RoleSpam)
	workDrafts := hf.folder(hf.ws, workAcct, "Drafts", RoleDrafts)
	personalInbox := hf.folder(hf.ws, personalAcct, "INBOX", RoleInbox)

	qVec := []float32{1, 0, 0, 0}
	hf.embedSrv.setVector("deployment guide", qVec)

	seedAndIndex := func(m hybridSeedMsg) string {
		t.Helper()
		id := hf.seedMessage(hf.ws, m)
		hf.indexMessageChunks(hf.ws, id, embeddings.ChunkInput{
			ChunkIndex:  0,
			ExcerptText: m.body,
			Vector:      qVec,
		})
		return id
	}

	// All messages below share ZERO words with "deployment guide" so every hit is purely semantic.
	mInboxSamira := seedAndIndex(hybridSeedMsg{
		accountID:      workAcct,
		folderID:       workInbox,
		subject:        "Rollout checklist",
		fromName:       "Samira",
		fromAddress:    "samira@studio.example",
		toJSON:         `[{"name":"Ranger Ode","address":"ode@parks.example"}]`,
		body:           "Step-by-step release runbook for production servers.",
		receivedAt:     time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC),
		isRead:         0,
		isFlagged:      1,
		hasAttachments: 1,
	})
	mArchiveLee := seedAndIndex(hybridSeedMsg{
		accountID:   workAcct,
		folderID:    workArchive,
		subject:     "Server handbook",
		fromName:    "Lee",
		fromAddress: "lee@ledger.example",
		toJSON:      `[{"name":"Alice","address":"alice@example.test"}]`,
		body:        "Legacy release runbook marked deprecated.",
		receivedAt:  time.Date(2026, 10, 5, 9, 0, 0, 0, time.UTC),
		isRead:      1,
	})
	mPersonal := seedAndIndex(hybridSeedMsg{
		accountID:   personalAcct,
		folderID:    personalInbox,
		subject:     "Home lab notes",
		fromName:    "Pat",
		fromAddress: "pat@home.example",
		toJSON:      `[{"name":"Alice","address":"personal@example.test"}]`,
		body:        "Container startup instructions for the garage box.",
		receivedAt:  time.Date(2026, 11, 20, 9, 0, 0, 0, time.UTC),
		isRead:      0,
	})
	mTrash := seedAndIndex(hybridSeedMsg{
		accountID:   workAcct,
		folderID:    workTrash,
		subject:     "Discarded runbook",
		fromName:    "Samira",
		fromAddress: "samira@studio.example",
		body:        "Old server push procedure thrown away.",
		receivedAt:  time.Date(2026, 11, 25, 9, 0, 0, 0, time.UTC),
	})
	mSpam := seedAndIndex(hybridSeedMsg{
		accountID:   workAcct,
		folderID:    workSpam,
		subject:     "Cloud promo",
		fromName:    "Promo",
		fromAddress: "promo@spam.example",
		body:        "Cheap hosting rollout automation offer.",
		receivedAt:  time.Date(2026, 11, 25, 9, 0, 0, 0, time.UTC),
	})
	// Synced message in Drafts folder shadowed by a local mail_drafts row, with a stale vector.
	mShadowedDraft := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID:    workAcct,
		folderID:     workDrafts,
		subject:      "Shadowed remote draft",
		fromName:     "Alice",
		fromAddress:  "work@example.test",
		body:         "Unfinished server rollout instructions.",
		receivedAt:   time.Date(2026, 11, 28, 9, 0, 0, 0, time.UTC),
		messageIDHdr: "<shadowed-draft@example.test>",
	})
	hf.plantStaleMailVector(hf.ws, mShadowedDraft, "Unfinished server rollout instructions.", qVec)
	hf.exec(`INSERT INTO mail_drafts (
		id, workspace_id, mail_account_id, remote_account_id, remote_folder_name,
		remote_uid, remote_uidvalidity, remote_message_id, subject, to_json, cc_json, bcc_json,
		body_html, body_text, snippet, version, created_at, updated_at
	) VALUES (?, ?, ?, ?, 'Drafts', 0, 0, '<shadowed-draft@example.test>', 'Local draft', '[]', '[]', '[]', '', '', '', 1, '2026-11-28T09:00:00Z', '2026-11-28T09:00:00Z')`,
		id.MustNew(id.PrefixMailDraft), hf.ws, workAcct, workAcct)
	_ = mShadowedDraft

	assertIDs := func(q, tz string, want ...string) {
		t.Helper()
		res, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{Query: q, Timezone: tz})
		if err != nil {
			t.Fatalf("Search(%q, tz=%q): %v", q, tz, err)
		}
		got := make([]string, 0, len(res.Items))
		for _, it := range res.Items {
			got = append(got, it.ID)
		}
		slices.Sort(got)
		wantSorted := append([]string(nil), want...)
		slices.Sort(wantSorted)
		if !slices.Equal(got, wantSorted) || res.TotalCount != len(wantSorted) {
			t.Fatalf("Search(%q, tz=%q) ids=%v total=%d, want ids=%v total=%d",
				q, tz, got, res.TotalCount, wantSorted, len(wantSorted))
		}
	}

	// Default excludes Trash, Spam, and shadowed Drafts.
	assertIDs("deployment guide", "UTC", mInboxSamira, mArchiveLee, mPersonal)
	// Explicit opt-in to Trash, Spam, Anywhere.
	assertIDs("deployment guide in:trash", "UTC", mTrash)
	assertIDs("deployment guide in:spam", "UTC", mSpam)
	assertIDs("deployment guide folder:Trash", "UTC", mTrash)
	assertIDs("deployment guide in:anywhere", "UTC", mInboxSamira, mArchiveLee, mPersonal, mTrash, mSpam)
	// Draft-shadowing holds even under in:drafts and in:anywhere.
	assertIDs("deployment guide in:drafts", "UTC")
	// Sender and recipient operators (positive + negated).
	assertIDs("deployment guide from:samira", "UTC", mInboxSamira)
	assertIDs("deployment guide -from:samira", "UTC", mArchiveLee, mPersonal)
	assertIDs("deployment guide to:ode", "UTC", mInboxSamira)
	assertIDs("deployment guide -to:ode", "UTC", mArchiveLee, mPersonal)
	// Account, folder, and in:<account> operators.
	assertIDs("deployment guide account:work@example.test", "UTC", mInboxSamira, mArchiveLee)
	assertIDs("deployment guide -account:work@example.test", "UTC", mPersonal)
	assertIDs("deployment guide in:personal", "UTC", mPersonal)
	assertIDs("deployment guide folder:Archive", "UTC", mArchiveLee)
	assertIDs("deployment guide -in:inbox", "UTC", mArchiveLee)
	// Flags, attachments, and with: operator.
	assertIDs("deployment guide has:attachment", "UTC", mInboxSamira)
	assertIDs("deployment guide is:flagged", "UTC", mInboxSamira)
	assertIDs("deployment guide is:read", "UTC", mArchiveLee)
	assertIDs("deployment guide with:ode@parks.example", "UTC", mInboxSamira)
	// Date operators including timezone boundary (2026-11-30 10:00 UTC is 2026-12-01 in Pacific/Kiritimati).
	assertIDs("deployment guide before:2026-11-01", "UTC", mArchiveLee)
	assertIDs("deployment guide after:2026-12-01", "UTC")
	assertIDs("deployment guide after:2026-12-01", "Pacific/Kiritimati", mInboxSamira)
	// Text exclusions (single word and quoted phrase).
	assertIDs("deployment guide -deprecated", "UTC", mInboxSamira, mPersonal)
	assertIDs(`deployment guide -"garage box"`, "UTC", mInboxSamira, mArchiveLee)
}

func TestMailHybridSearchZeroOverheadOffPaths(t *testing.T) {
	t.Parallel()

	t.Run("unconfigured_and_disabled_embeddings", func(t *testing.T) {
		t.Parallel()
		tf := newThreadFixture(t)
		acct := tf.account(tf.ws)
		inbox := tf.folder(tf.ws, acct, "INBOX", RoleInbox)
		seedMailMessageRow(t, tf, tf.ws, acct, inbox, "Quarterly invoice", "Invoice body text", "Invoice", 0)
		seedMailMessageRow(t, tf, tf.ws, acct, inbox, "Quarterly invoice 2", "Second invoice body", "Second", 0)

		// 1. nil embeddings service
		res, err := tf.svc.Search(t.Context(), tf.ws, SearchParams{Query: "invoice", Limit: 1})
		if err != nil {
			t.Fatalf("Search nil embeddings: %v", err)
		}
		if res.TotalCount != 2 || len(res.Items) != 1 || res.NextCursor == nil {
			t.Fatalf("unexpected nil-embeddings result: %+v", res)
		}
		if embeddings.IsHybridCursor(*res.NextCursor) {
			t.Fatalf("unconfigured install emitted hybrid cursor %q", *res.NextCursor)
		}

		// 2. Explicitly disabled embeddings service
		disabledEmb, err := embeddings.NewService(embeddings.ServiceOptions{
			DB:     tf.store,
			Config: config.AIEmbeddingsSettings{},
		})
		if err != nil {
			t.Fatalf("disabled NewService: %v", err)
		}
		tf.svc.SetEmbeddings(disabledEmb)
		res2, err := tf.svc.Search(t.Context(), tf.ws, SearchParams{Query: "invoice", Limit: 1})
		if err != nil {
			t.Fatalf("Search disabled embeddings: %v", err)
		}
		if res2.TotalCount != 2 || res2.NextCursor == nil || embeddings.IsHybridCursor(*res2.NextCursor) {
			t.Fatalf("disabled embeddings emitted hybrid cursor or wrong count: %+v", res2)
		}
	})

	t.Run("operator_only_short_queries_and_no_active_index", func(t *testing.T) {
		t.Parallel()
		hf := newHybridSearchFixture(t, 30*time.Second)
		acct := hf.seedNamedAccount(hf.ws, "Work", "alice@example.test")
		inbox := hf.folder(hf.ws, acct, "INBOX", RoleInbox)
		hf.seedMessage(hf.ws, hybridSeedMsg{
			accountID:   acct,
			folderID:    inbox,
			subject:     "Go update",
			fromName:    "Samira",
			fromAddress: "samira@studio.example",
			body:        "Quick note about go tooling.",
		})
		hf.seedMessage(hf.ws, hybridSeedMsg{
			accountID:   acct,
			folderID:    inbox,
			subject:     "Go release",
			fromName:    "Samira",
			fromAddress: "samira@studio.example",
			body:        "Another go release update.",
		})

		for _, q := range []string{
			"in:inbox",
			"is:unread",
			"from:samira",
			"to:alice",
			"before:2026-12-31",
			"-newsletter in:inbox",
			"go",        // < 3 chars
			"from:a go", // operator + < 3 chars
			"tag:work",  // shared Note filter stripped by ExtractPositiveFreeText
			"#work",     // shared bare #tag shorthand stripped by ExtractPositiveFreeText
			"-#archive", // shared negated -#tag shorthand stripped by ExtractPositiveFreeText
			"#work/q2",  // nested bare #tag shorthand stripped by ExtractPositiveFreeText
			"status = done",
		} {
			res, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{Query: q, Limit: 1})
			if err != nil {
				t.Fatalf("Search(%q): %v", q, err)
			}
			if res.NextCursor != nil && embeddings.IsHybridCursor(*res.NextCursor) {
				t.Fatalf("query %q unexpectedly used hybrid cursor", q)
			}
		}
		if calls := hf.embedSrv.callCount(); calls != 0 {
			t.Fatalf("operator-only/short queries made %d embed calls, want 0", calls)
		}

		// Regression check: Mail still searches #work as plain FTS text without embedding,
		// embeds only free text on mixed "#work tooling", and keeps numeric #828, invalid
		// #foo!, and quoted "#work" intact for hybrid embedding.
		mailHashMsg := hf.seedMessage(hf.ws, hybridSeedMsg{
			accountID:   acct,
			folderID:    inbox,
			subject:     "Issue #828 and #work update",
			fromName:    "Samira",
			fromAddress: "samira@studio.example",
			body:        "Discussing #work tooling, #828, and #foo! in plain email.",
		})
		hashOnlyRes, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{Query: "#work", Limit: 5})
		if err != nil {
			t.Fatalf("Search(#work): %v", err)
		}
		if hashOnlyRes.TotalCount != 1 || len(hashOnlyRes.Items) != 1 || hashOnlyRes.Items[0].ID != mailHashMsg {
			t.Fatalf("Mail FTS Search(#work) = %+v, want %s", hashOnlyRes, mailHashMsg)
		}
		if calls := hf.embedSrv.callCount(); calls != 0 {
			t.Fatalf("Mail Search(#work) made %d embed calls, want 0", calls)
		}

		mixedRes, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{Query: "#work tooling", Limit: 5})
		if err != nil {
			t.Fatalf("Search(#work tooling): %v", err)
		}
		if mixedRes.TotalCount != 1 || len(mixedRes.Items) != 1 || mixedRes.Items[0].ID != mailHashMsg {
			t.Fatalf("Mail Search(#work tooling) = %+v, want %s", mixedRes, mailHashMsg)
		}
		if calls := hf.embedSrv.callCount(); calls != 1 {
			t.Fatalf("Mail Search(#work tooling) embed calls = %d, want 1", calls)
		}
		for _, plainHashQ := range []string{"#828", "#foo!", `"#work"`} {
			before := hf.embedSrv.callCount()
			res, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{Query: plainHashQ, Limit: 5})
			if err != nil {
				t.Fatalf("Search(%q): %v", plainHashQ, err)
			}
			if res.TotalCount == 0 || len(res.Items) == 0 || res.Items[0].ID != mailHashMsg {
				t.Fatalf("Mail Search(%q) = %+v, want %s", plainHashQ, res, mailHashMsg)
			}
			if gotCalls := hf.embedSrv.callCount() - before; gotCalls != 1 {
				t.Fatalf("Mail Search(%q) embed calls = %d, want 1 (plain text kept intact)", plainHashQ, gotCalls)
			}
		}
		beforeDropCalls := hf.embedSrv.callCount()

		// Drop active index -> enabled install with no active index stays on zero-overhead FTS5 path.
		if err := hf.embSvc.Store().DropIndex(t.Context(), hf.idx.ID); err != nil {
			t.Fatalf("DropIndex: %v", err)
		}
		res, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{Query: "tooling", Limit: 1})
		if err != nil {
			t.Fatalf("Search without active index: %v", err)
		}
		if res.TotalCount != 2 || len(res.Items) != 1 {
			t.Fatalf("Search without active index = %+v, want 2 total FTS hits (limit 1)", res)
		}
		if calls := hf.embedSrv.callCount() - beforeDropCalls; calls != 0 {
			t.Fatalf("missing active index made %d embed calls, want 0", calls)
		}
	})
}

func TestMailHybridSearchPaginationAndCursorFingerprint(t *testing.T) {
	t.Parallel()
	hf := newHybridSearchFixture(t, 30*time.Second)
	acct := hf.seedNamedAccount(hf.ws, "Work", "alice@example.test")
	inbox := hf.folder(hf.ws, acct, "INBOX", RoleInbox)

	// 2 FTS hits + 3 semantic-only hits = 5 total hits.
	fts1 := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID: acct, folderID: inbox, subject: "Orbit launch plan", body: "Orbit schedule details.",
	})
	fts2 := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID: acct, folderID: inbox, subject: "Weekly status", body: "Orbit telemetry check.",
	})
	sem1 := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID: acct, folderID: inbox, subject: "Satellite memo A", body: "Trajectory notes alpha.",
	})
	sem2 := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID: acct, folderID: inbox, subject: "Satellite memo B", body: "Trajectory notes beta.",
	})
	sem3 := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID: acct, folderID: inbox, subject: "Satellite memo C", body: "Trajectory notes gamma.",
	})

	hf.indexMessageChunks(hf.ws, sem1, embeddings.ChunkInput{ChunkIndex: 0, ExcerptText: "Trajectory notes alpha.", Vector: []float32{1, 0, 0, 0}})
	hf.indexMessageChunks(hf.ws, sem2, embeddings.ChunkInput{ChunkIndex: 0, ExcerptText: "Trajectory notes beta.", Vector: []float32{0.9, 0.4358899, 0, 0}})
	hf.indexMessageChunks(hf.ws, sem3, embeddings.ChunkInput{ChunkIndex: 0, ExcerptText: "Trajectory notes gamma.", Vector: []float32{0.7, 0.7141428, 0, 0}})
	hf.embedSrv.setVector("orbit", []float32{1, 0, 0, 0})

	var (
		seen      []string
		cursor    string
		firstCur  string
		pageCount int
	)
	for {
		pageCount++
		if pageCount > 5 {
			t.Fatal("pagination did not terminate")
		}
		res, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{
			Query:    "orbit",
			Timezone: "UTC",
			Limit:    2,
			Cursor:   cursor,
		})
		if err != nil {
			t.Fatalf("page %d: %v", pageCount, err)
		}
		if res.TotalCount != 5 {
			t.Fatalf("page %d TotalCount = %d, want 5", pageCount, res.TotalCount)
		}
		for _, it := range res.Items {
			seen = append(seen, it.ID)
		}
		if !res.HasMore {
			if res.NextCursor != nil {
				t.Fatalf("final page has NextCursor=%v", *res.NextCursor)
			}
			break
		}
		if res.NextCursor == nil || !embeddings.IsHybridCursor(*res.NextCursor) {
			t.Fatalf("page %d missing hybrid cursor: %+v", pageCount, res.NextCursor)
		}
		cursor = *res.NextCursor
		if firstCur == "" {
			firstCur = cursor
		}
	}

	wantOrder := []string{fts1, fts2, sem1, sem2, sem3}
	if !slices.Equal(seen, wantOrder) {
		t.Fatalf("paginated order = %v, want %v", seen, wantOrder)
	}

	// Cursor bound to query, timezone, workspace, and active index ID.
	otherWS := hf.workspace()
	for _, tc := range []struct {
		name   string
		ws     string
		params SearchParams
	}{
		{"different_query", hf.ws, SearchParams{Query: "rocket", Timezone: "UTC", Cursor: firstCur}},
		{"different_timezone", hf.ws, SearchParams{Query: "orbit", Timezone: "America/New_York", Cursor: firstCur}},
		{"different_workspace", otherWS, SearchParams{Query: "orbit", Timezone: "UTC", Cursor: firstCur}},
		{"operator_only_query", hf.ws, SearchParams{Query: "in:inbox", Timezone: "UTC", Cursor: firstCur}},
		{"corrupted_cursor", hf.ws, SearchParams{Query: "orbit", Timezone: "UTC", Cursor: "not-a-cursor"}},
	} {
		if _, err := hf.svc.Search(t.Context(), tc.ws, tc.params); !errors.Is(err, ErrInvalidSearchCursor) {
			t.Fatalf("%s: err = %v, want ErrInvalidSearchCursor", tc.name, err)
		}
	}

	// Promoting a new index invalidates cursors bound to the old index generation.
	newIdx, _, err := hf.embSvc.Store().EnsureBuildingIndex(t.Context(), embeddings.IndexSpec{
		Model:           "test-mail-embed",
		Dimensions:      4,
		SimilarityFloor: embeddings.DefaultIndexSimilarityFloor,
	})
	if err != nil {
		t.Fatalf("EnsureBuildingIndex(2): %v", err)
	}
	if _, err := hf.embSvc.Store().PromoteIndex(t.Context(), newIdx.ID); err != nil {
		t.Fatalf("PromoteIndex(2): %v", err)
	}
	if _, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{
		Query: "orbit", Timezone: "UTC", Cursor: firstCur,
	}); !errors.Is(err, ErrInvalidSearchCursor) {
		t.Fatalf("old-index cursor after promote: err = %v, want ErrInvalidSearchCursor", err)
	}
}

func TestMailHybridSearchSilentFallbackOnErrorAndTimeout(t *testing.T) {
	t.Parallel()

	t.Run("endpoint_500_falls_back_silently_without_leaking_query_or_body", func(t *testing.T) {
		t.Parallel()
		hf := newHybridSearchFixture(t, 30*time.Second)
		acct := hf.seedNamedAccount(hf.ws, "Work", "alice@example.test")
		inbox := hf.folder(hf.ws, acct, "INBOX", RoleInbox)

		queryCanary := "SECRET-MAIL-QUERY-CANARY-441"
		bodyCanary := "RAW-ENDPOINT-BODY-CANARY-992"
		msg1 := hf.seedMessage(hf.ws, hybridSeedMsg{
			accountID: acct, folderID: inbox, subject: "Fallback 1 " + queryCanary, body: "First match.",
		})
		msg2 := hf.seedMessage(hf.ws, hybridSeedMsg{
			accountID: acct, folderID: inbox, subject: "Fallback 2 " + queryCanary, body: "Second match.",
		})
		hf.embedSrv.setError(http.StatusInternalServerError, bodyCanary)

		res, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{Query: queryCanary, Limit: 1})
		if err != nil {
			t.Fatalf("Search on HTTP 500: %v", err)
		}
		if res.TotalCount != 2 || len(res.Items) != 1 || res.NextCursor == nil {
			t.Fatalf("fallback page 1 = %+v, want TotalCount=2 with 1 item", res)
		}
		if embeddings.IsHybridCursor(*res.NextCursor) {
			t.Fatalf("fallback page 1 should return FTS5 cursor, got hybrid cursor")
		}

		// Endpoint recovers before page 2; FTS5 cursor from page 1 continues cleanly without error.
		hf.embedSrv.setError(http.StatusOK, "")
		page2, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{
			Query:  queryCanary,
			Limit:  1,
			Cursor: *res.NextCursor,
		})
		if err != nil {
			t.Fatalf("page 2 with fallback FTS5 cursor: %v", err)
		}
		gotIDs := []string{res.Items[0].ID, page2.Items[0].ID}
		slices.Sort(gotIDs)
		wantIDs := []string{msg1, msg2}
		slices.Sort(wantIDs)
		if !slices.Equal(gotIDs, wantIDs) {
			t.Fatalf("fallback paginated IDs = %v, want %v", gotIDs, wantIDs)
		}

		logs := hf.logString()
		for _, canary := range []string{queryCanary, bodyCanary} {
			if strings.Contains(logs, canary) {
				t.Fatalf("logs leaked canary %q:\n%s", canary, logs)
			}
		}
		if !strings.Contains(logs, "HTTP 500") {
			t.Fatalf("expected sanitized HTTP 500 summary in logs, got:\n%s", logs)
		}
	})

	t.Run("interactive_timeout_falls_back_silently_without_leaking_query", func(t *testing.T) {
		t.Parallel()
		hf := newHybridSearchFixture(t, 25*time.Millisecond)
		acct := hf.seedNamedAccount(hf.ws, "Work", "alice@example.test")
		inbox := hf.folder(hf.ws, acct, "INBOX", RoleInbox)

		queryCanary := "SECRET-TIMEOUT-QUERY-CANARY-553"
		msgID := hf.seedMessage(hf.ws, hybridSeedMsg{
			accountID: acct, folderID: inbox, subject: "Timeout fallback " + queryCanary, body: "Found by FTS5.",
		})

		// Block the fake embedding server until the interactive timeout cancels the HTTP request.
		unblock := make(chan struct{})
		t.Cleanup(func() { close(unblock) })
		hf.embedSrv.setBlock(unblock)

		res, err := hf.svc.Search(t.Context(), hf.ws, SearchParams{Query: queryCanary})
		if err != nil {
			t.Fatalf("Search on embed timeout: %v", err)
		}
		if res.TotalCount != 1 || len(res.Items) != 1 || res.Items[0].ID != msgID {
			t.Fatalf("timeout fallback = %+v, want FTS5 hit %s", res, msgID)
		}
		logs := hf.logString()
		if strings.Contains(logs, queryCanary) {
			t.Fatalf("logs leaked query canary on timeout:\n%s", logs)
		}
		if !strings.Contains(logs, "error_summary") {
			t.Fatalf("expected sanitized error_summary in logs on timeout, got:\n%s", logs)
		}
	})
}

func TestMailHybridSearchTwoWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	hf := newHybridSearchFixture(t, 30*time.Second)
	wsA := hf.ws
	wsB := hf.workspace()

	acctA := hf.seedNamedAccount(wsA, "Alice", "alice@example.test")
	inboxA := hf.folder(wsA, acctA, "INBOX", RoleInbox)
	acctB := hf.seedNamedAccount(wsB, "Bob", "bob@example.test")
	inboxB := hf.folder(wsB, acctB, "INBOX", RoleInbox)

	qVec := []float32{1, 0, 0, 0}
	hf.embedSrv.setVector("secret acquisition", qVec)

	// Workspace A has one relevant email at similarity 0.60.
	msgA := hf.seedMessage(wsA, hybridSeedMsg{
		accountID: acctA, folderID: inboxA, subject: "Alice merger memo", body: "Confidential buyout terms for Alice.",
	})
	hf.indexMessageChunks(wsA, msgA, embeddings.ChunkInput{
		ChunkIndex:  0,
		ExcerptText: "Confidential buyout terms for Alice.",
		Vector:      []float32{0.6, 0.8, 0, 0},
	})

	// Workspace B adds 10 perfect-match vectors (similarity 1.0) that must never leak
	// into Workspace A or crowd out Workspace A's vec0 partition.
	for i := range 10 {
		msgB := hf.seedMessage(wsB, hybridSeedMsg{
			accountID: acctB, folderID: inboxB,
			subject: fmt.Sprintf("Bob merger memo %d", i),
			body:    fmt.Sprintf("Bob private deal %d.", i),
		})
		hf.indexMessageChunks(wsB, msgB, embeddings.ChunkInput{
			ChunkIndex:  0,
			ExcerptText: fmt.Sprintf("Bob private deal %d.", i),
			Vector:      qVec,
		})
	}

	resA, err := hf.svc.Search(t.Context(), wsA, SearchParams{Query: "secret acquisition"})
	if err != nil {
		t.Fatalf("Search wsA: %v", err)
	}
	if resA.TotalCount != 1 || len(resA.Items) != 1 || resA.Items[0].ID != msgA {
		t.Fatalf("wsA search = %+v, want only Alice's message %s", resA, msgA)
	}
	resB, err := hf.svc.Search(t.Context(), wsB, SearchParams{Query: "secret acquisition"})
	if err != nil {
		t.Fatalf("Search wsB: %v", err)
	}
	if resB.TotalCount != 10 || len(resB.Items) != 10 {
		t.Fatalf("wsB search total=%d len=%d, want 10", resB.TotalCount, len(resB.Items))
	}
	for _, it := range resB.Items {
		if it.ID == msgA {
			t.Fatalf("wsB search leaked wsA message %s", msgA)
		}
	}
}

func TestMailHybridFTSCandidateQueryPlan(t *testing.T) {
	t.Parallel()
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})
	wsID := id.MustNew(id.PrefixUser)
	ref := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)

	for _, raw := range []string{
		"quarterly invoice",
		"from:alice to:bob roadmap",
		"budget is:unread has:attachment after:2026-01-01 -newsletter",
	} {
		parsed := parseMailSearch(raw, time.UTC)
		built := buildMailSearchSQL(wsID, parsed, ref, nil, hybridFTSCandidateLimit)
		qSQL, qArgs := buildMailHybridFTSCandidateSQL(built, ref, hybridFTSCandidateLimit)
		assertMailSearchFTSQueryPlan(t, store, "hybrid_fts_"+raw, 2, false, qSQL, qArgs...)
	}
}

func TestMailHybridSearchOverFTSCapPaginationAndHighlights(t *testing.T) {
	t.Parallel()
	hf := newHybridSearchFixture(t, 30*time.Second)
	acct := hf.seedNamedAccount(hf.ws, "Work", "alice@example.test")
	inbox := hf.folder(hf.ws, acct, "INBOX", RoleInbox)

	// 5 exact FTS5 matches for "invoice" (ordered by recency since all match body/subject).
	// With ftsCap=3, fts4 and fts5 lie past the top-K FTS fusion cap.
	ftsIDs := make([]string, 5)
	for i := range 5 {
		ftsIDs[i] = hf.seedMessage(hf.ws, hybridSeedMsg{
			accountID:  acct,
			folderID:   inbox,
			subject:    fmt.Sprintf("Invoice batch %d", i+1),
			body:       fmt.Sprintf("Payment invoice record number %d.", i+1),
			receivedAt: time.Date(2026, 11, 25-i, 10, 0, 0, 0, time.UTC),
		})
	}
	// Also index ftsIDs[3] (rank #4, past ftsCap=3) with a matching vector to prove
	// it stays in the FTS5 tail with FTS5 highlights and is neither double-counted
	// nor mislabeled as semantic-only.
	qVec := []float32{1, 0, 0, 0}
	hf.indexMessageChunks(hf.ws, ftsIDs[3], embeddings.ChunkInput{
		ChunkIndex:  0,
		ExcerptText: "Payment invoice record number 4.",
		Vector:      qVec,
	})

	// 2 genuinely semantic-only hits (no "invoice" word).
	sem1 := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID: acct, folderID: inbox, subject: "Billing statement A", body: "Vendor charge summary alpha.",
	})
	sem2 := hf.seedMessage(hf.ws, hybridSeedMsg{
		accountID: acct, folderID: inbox, subject: "Billing statement B", body: "Vendor charge summary beta.",
	})
	hf.indexMessageChunks(hf.ws, sem1, embeddings.ChunkInput{
		ChunkIndex:  0,
		ExcerptText: "Vendor charge summary alpha.",
		Vector:      []float32{0.95, 0.3122499, 0, 0},
	})
	hf.indexMessageChunks(hf.ws, sem2, embeddings.ChunkInput{
		ChunkIndex:  0,
		ExcerptText: "Vendor charge summary beta.",
		Vector:      []float32{0.80, 0.60, 0, 0},
	})
	hf.embedSrv.setVector("invoice", qVec)

	const testFTSCap = 3
	var (
		allHits []MailSearchHit
		cursor  string
	)
	for page := 1; ; page++ {
		if page > 6 {
			t.Fatal("over-cap pagination did not terminate")
		}
		res, err := hf.svc.searchWithHybridFTSCap(t.Context(), hf.ws, SearchParams{
			Query:    "invoice",
			Timezone: "UTC",
			Limit:    2,
			Cursor:   cursor,
		}, testFTSCap)
		if err != nil {
			t.Fatalf("page %d: %v", page, err)
		}
		if res.TotalCount != 7 {
			t.Fatalf("page %d TotalCount = %d, want 7 (5 exact + 2 semantic-only)", page, res.TotalCount)
		}
		allHits = append(allHits, res.Items...)
		if !res.HasMore {
			if res.NextCursor != nil {
				t.Fatalf("final page returned non-nil cursor")
			}
			break
		}
		if res.NextCursor == nil || !embeddings.IsHybridCursor(*res.NextCursor) {
			t.Fatalf("page %d missing hybrid cursor", page)
		}
		cursor = *res.NextCursor
	}

	if len(allHits) != 7 {
		t.Fatalf("got %d total paginated hits, want 7", len(allHits))
	}
	seenIDs := make(map[string]bool, len(allHits))
	for i, h := range allHits {
		if seenIDs[h.ID] {
			t.Fatalf("duplicate hit %s at position %d", h.ID, i)
		}
		seenIDs[h.ID] = true
	}

	// First 5 hits must be all 5 exact FTS matches with FTS5 subject highlights (including rank #4 & #5 past ftsCap=3).
	for i := range 5 {
		h := allHits[i]
		if !slices.Contains(ftsIDs, h.ID) {
			t.Fatalf("position %d = %s (%q), want an exact FTS match ahead of semantic-only hits", i, h.ID, h.Subject)
		}
		if len(h.SubjectHighlight.Spans) == 0 {
			t.Fatalf("exact FTS hit at position %d (%s) lost subject highlight spans: %+v", i, h.ID, h.SubjectHighlight)
		}
	}
	// Last 2 hits must be the semantic-only hits in similarity order with empty spans [].
	if allHits[5].ID != sem1 || allHits[6].ID != sem2 {
		t.Fatalf("semantic-only tail = [%s, %s], want [%s, %s]", allHits[5].ID, allHits[6].ID, sem1, sem2)
	}
	for _, h := range allHits[5:] {
		if h.Excerpt == nil || h.Excerpt.Spans == nil || len(h.Excerpt.Spans) != 0 {
			t.Fatalf("semantic-only hit %s excerpt = %+v, want plain-text excerpt with empty spans", h.ID, h.Excerpt)
		}
	}

	// When zero vector hits survive filtering (e.g. -billing or orthogonal query),
	// page 1 falls back to the exact FTS5 path with a standard FTS5 cursor and
	// paginates through all 5 exact matches past ftsCap=3.
	hf.embedSrv.setVector("invoice", []float32{0, 0, 0, 1})
	noSemPage1, err := hf.svc.searchWithHybridFTSCap(t.Context(), hf.ws, SearchParams{
		Query: "invoice", Limit: 2,
	}, testFTSCap)
	if err != nil {
		t.Fatalf("no-semantic-hits search: %v", err)
	}
	if noSemPage1.TotalCount != 5 || noSemPage1.NextCursor == nil {
		t.Fatalf("no-semantic-hits page 1 = %+v, want 2 of 5 with cursor", noSemPage1)
	}
	if embeddings.IsHybridCursor(*noSemPage1.NextCursor) {
		t.Fatalf("zero surviving semantic hits should return standard FTS5 cursor, got hybrid cursor")
	}
}

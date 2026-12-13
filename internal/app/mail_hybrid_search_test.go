package app_test

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// mailAndLoopbackProviderNetwork combines fakemail's hermetic IMAP/SMTP network
// with loopback resolution/dialing for local httptest /v1/embeddings servers.
func mailAndLoopbackProviderNetwork(fake *fakemail.Server) outbound.Network {
	base := fake.ProviderNetwork(true, "imap.example.test")
	return outbound.Network{
		RootCAs: base.RootCAs,
		LookupIP: func(ctx context.Context, network, host string) ([]netip.Addr, error) {
			if host == "127.0.0.1" || host == "localhost" {
				return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
			}
			return base.LookupIP(ctx, network, host)
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, _, err := net.SplitHostPort(address)
			if err == nil && (host == "127.0.0.1" || host == "localhost") {
				return (&net.Dialer{}).DialContext(ctx, network, address)
			}
			return base.Dial(ctx, network, address)
		},
	}
}

// mailHybridEmbedHandler is a deterministic concept-based fake /v1/embeddings
// server for HTTP integration tests. Inputs matching a registered substring
// receive that concept vector; everything else receives orthogonal fallback
// [0,0,0,1] (similarity 0.0 against concept vectors, well below the 0.30 floor).
type mailHybridEmbedHandler struct {
	mu         sync.Mutex
	rules      []conceptVectorRule
	statusCode int
	errorBody  string
	blockUntil <-chan struct{}
	calls      int
	inputs     []string
}

type conceptVectorRule struct {
	contains string
	vector   []float32
}

func newMailHybridEmbedHandler(rules ...conceptVectorRule) *mailHybridEmbedHandler {
	return &mailHybridEmbedHandler{
		rules:      rules,
		statusCode: http.StatusOK,
	}
}

func (h *mailHybridEmbedHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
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

	h.mu.Lock()
	h.calls++
	h.inputs = append(h.inputs, req.Input...)
	status := h.statusCode
	errBody := h.errorBody
	block := h.blockUntil
	rules := slices.Clone(h.rules)
	h.mu.Unlock()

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

	for i, text := range req.Input {
		lower := strings.ToLower(text)
		vec := []float32{0, 0, 0, 1}
		for _, rule := range rules {
			if strings.Contains(lower, strings.ToLower(rule.contains)) {
				vec = rule.vector
				break
			}
		}
		resp.Data[i] = datum{Index: i, Embedding: slices.Clone(vec)}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func (h *mailHybridEmbedHandler) setError(status int, body string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.statusCode = status
	h.errorBody = body
}

func (h *mailHybridEmbedHandler) setBlock(ch <-chan struct{}) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.blockUntil = ch
}

func (h *mailHybridEmbedHandler) callCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.calls
}

func (h *mailHybridEmbedHandler) exactInputCount(want string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, in := range h.inputs {
		if in == want {
			n++
		}
	}
	return n
}

func watchEmbeddingJobsOption(t *testing.T) (testutil.Option, <-chan jobs.Job) {
	t.Helper()
	updates := make(chan jobs.Job, 512)
	opt := testutil.WithJobRegistrar(func(m *jobs.Manager) error {
		m.SetOnAdminJobUpdated(func(j jobs.Job) {
			if j.Kind == embeddings.JobKindBackfill || j.Kind == embeddings.JobKindDrainDirty {
				select {
				case updates <- j:
				default:
				}
			}
		})
		return nil
	})
	return opt, updates
}

// waitMailEmbeddingsIndexed waits on observable job update events until an
// active embedding index exists and at least wantEmbedded Mail messages have
// embedding_item_refs rows with zero pending dirty mail items.
func waitMailEmbeddingsIndexed(t *testing.T, f isolationFixture, updates <-chan jobs.Job, wantEmbedded int) embeddings.Index {
	t.Helper()
	ctx := t.Context()
	for {
		active, hasActive, err := f.ti.Embeddings.ActiveIndex(ctx)
		if err != nil {
			t.Fatalf("ActiveIndex: %v", err)
		}
		var embeddedCount int
		if hasActive {
			if err := f.ti.DB.Reader().QueryRowContext(ctx, `
				SELECT COUNT(*)
				FROM embedding_item_refs
				WHERE index_id = ? AND item_kind = 'mail'
			`, active.ID).Scan(&embeddedCount); err != nil {
				t.Fatalf("count embedded mail refs: %v", err)
			}
		}
		dirty, err := f.ti.Embeddings.Store().ListDirtyItemsByKind(ctx, embeddings.ItemKindMail, 10)
		if err != nil {
			t.Fatalf("ListDirtyItemsByKind: %v", err)
		}
		var activeJobs int
		if err := f.ti.DB.Reader().QueryRowContext(ctx, `
			SELECT COUNT(*)
			FROM jobs
			WHERE kind IN (?, ?) AND status IN ('queued', 'running')
		`, embeddings.JobKindBackfill, embeddings.JobKindDrainDirty).Scan(&activeJobs); err != nil {
			t.Fatalf("count active embedding jobs: %v", err)
		}

		if hasActive && embeddedCount >= wantEmbedded && len(dirty) == 0 && activeJobs == 0 {
			return active
		}

		// If a previous drain_dirty job finished just as another synced folder
		// wrote dirty rows (hitting the single-job DedupeKey window), wake a
		// fresh job immediately rather than waiting forever for an idle queue.
		if activeJobs == 0 {
			if !hasActive || (len(dirty) == 0 && embeddedCount < wantEmbedded) {
				if err := f.ti.Embeddings.EnqueueBackfill(ctx); err != nil {
					t.Fatalf("EnqueueBackfill: %v", err)
				}
			} else if len(dirty) > 0 {
				if err := f.ti.Embeddings.WakeDirtyWorker(ctx); err != nil {
					t.Fatalf("WakeDirtyWorker: %v", err)
				}
			}
		}

		select {
		case j := <-updates:
			if j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled {
				lastErr := ""
				if j.LastError != nil {
					lastErr = *j.LastError
				}
				t.Fatalf("embedding job %s ended with status %s: %s", j.Kind, j.Status, lastErr)
			}
		case <-ctx.Done():
			t.Fatalf("context cancelled waiting for %d mail embeddings to index (hasActive=%v embedded=%d dirty=%d activeJobs=%d): %v",
				wantEmbedded, hasActive, embeddedCount, len(dirty), activeJobs, ctx.Err())
		}
	}
}

func TestMailHybridSearchEndToEndHTTP(t *testing.T) {
	t.Parallel()

	embedHandler := newMailHybridEmbedHandler(
		// Concept 2 first: hardware/wrench emails stay orthogonal to concept 1 even though
		// they contain the word "recommended" (which matches them via exact FTS5, not vectors).
		conceptVectorRule{contains: "hardware", vector: []float32{0, 1, 0, 0}},
		conceptVectorRule{contains: "wrench", vector: []float32{0, 1, 0, 0}},
		// Concept 1: vague query "the tool Steve recommended" <-> email mentioning "Ripgrep".
		// Also map standalone query "recommended" to concept 1 so exact-word hits and semantic-only hits compete.
		conceptVectorRule{contains: "the tool steve recommended", vector: []float32{1, 0, 0, 0}},
		conceptVectorRule{contains: "ripgrep", vector: []float32{1, 0, 0, 0}},
		conceptVectorRule{contains: "recommended", vector: []float32{1, 0, 0, 0}},
	)
	embedSrv := httptest.NewServer(embedHandler)
	t.Cleanup(embedSrv.Close)

	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		Subject: "CLI suggestion",
		Body:    "Steve suggested trying Ripgrep for searching large codebases quickly.",
		Date:    localCopyRecent,
	})
	deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
		From:    "Lee <lee@ledger.example>",
		Subject: "Recommended hardware checklist",
		Body:    "Review the hardware items before ordering laptops.",
		Date:    localCopyRecent.Add(-2 * time.Hour),
	})
	deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
		From:    "Lee <lee@ledger.example>",
		Subject: "Weekly workshop notes",
		Body:    "Please bring your recommended wrench set on Friday.",
		Date:    localCopyRecent.Add(-time.Hour),
	})
	deliverSeed(t, fakeAcct, "Trash", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		Subject: "Old CLI trash note",
		Body:    "Steve suggested trying Ripgrep months ago.",
		Date:    localCopyRecent,
	})
	deliverSeed(t, fakeAcct, "Junk", fakemail.SeedMessage{
		From:    "Promo <promo@spam.example>",
		Subject: "Spam CLI deal",
		Body:    "Steve suggested trying Ripgrep pro discount.",
		Date:    localCopyRecent,
	})

	jobOpt, jobUpdates := watchEmbeddingJobsOption(t)
	f := newIsolationFixture(t,
		testutil.WithProviderNetwork(mailAndLoopbackProviderNetwork(fake)),
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "test-mail-hybrid",
		}),
		testutil.WithEmbeddingsInteractiveTimeout(30*time.Second),
		jobOpt,
	)

	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	waitMailEmbeddingsIndexed(t, f, jobUpdates, 5)

	// 1. Vague meaning-based query on standalone GET /api/v1/mail/search finds cached email
	// sharing zero words, with plain-text excerpt and explicit empty spans [].
	resp, rawBody := doJSONReq(t, f.ti, http.MethodGet,
		mailSearchPath+"?"+url.Values{"q": {"the tool Steve recommended"}}.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, rawBody, http.StatusOK, "")
	var vagueRes mail.MailSearchResults
	if err := json.Unmarshal(rawBody, &vagueRes); err != nil {
		t.Fatalf("decode vague search: %v", err)
	}
	if vagueRes.TotalCount != 1 || len(vagueRes.Items) != 1 || vagueRes.Items[0].Subject != "CLI suggestion" {
		t.Fatalf("vague search = %+v, want only CLI suggestion", vagueRes)
	}
	if vagueRes.Items[0].Excerpt == nil || !strings.Contains(vagueRes.Items[0].Excerpt.Text, "Ripgrep") ||
		vagueRes.Items[0].Excerpt.Spans == nil || len(vagueRes.Items[0].Excerpt.Spans) != 0 {
		t.Fatalf("vague semantic excerpt = %+v, want Ripgrep text with empty spans []", vagueRes.Items[0].Excerpt)
	}
	if !strings.Contains(string(rawBody), `"spans":[]`) {
		t.Fatalf("expected non-null empty spans [] in JSON response: %s", rawBody)
	}

	// 2. Unified Workspace Header search embeds the query ONCE and passes the vector into Mail.
	beforeUnified := embedHandler.exactInputCount("the tool Steve recommended")
	unified := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"the tool Steve recommended"}})
	afterUnified := embedHandler.exactInputCount("the tool Steve recommended")
	if afterUnified-beforeUnified != 1 {
		t.Fatalf("unified search embed calls delta = %d, want 1", afterUnified-beforeUnified)
	}
	if len(unified.Mail) != 1 || unified.Mail[0].Subject != "CLI suggestion" {
		t.Fatalf("unified search mail = %+v, want CLI suggestion", unified.Mail)
	}

	// 3. Exact-word and subject matches rank ahead of purely semantic hits.
	exactRes := searchMailHTTP(t, f, f.aliceCookie, "recommended")
	if exactRes.TotalCount != 3 || len(exactRes.Items) != 3 {
		t.Fatalf("search recommended = %+v, want 3 hits", exactRes)
	}
	wantPrecedence := []string{"Recommended hardware checklist", "Weekly workshop notes", "CLI suggestion"}
	if got := hitSubjects(exactRes); !slices.Equal(got, wantPrecedence) {
		t.Fatalf("recommended order = %q, want %q (subject > body > semantic-only)", got, wantPrecedence)
	}
	if len(exactRes.Items[0].SubjectHighlight.Spans) == 0 {
		t.Fatalf("expected subject highlight span on exact subject match: %+v", exactRes.Items[0].SubjectHighlight)
	}
	if exactRes.Items[2].Excerpt == nil || len(exactRes.Items[2].Excerpt.Spans) != 0 {
		t.Fatalf("expected semantic-only hit excerpt with empty spans: %+v", exactRes.Items[2].Excerpt)
	}

	// 4. Nonsense query below similarity floor returns zero semantic hits.
	nonsense := searchMailHTTP(t, f, f.aliceCookie, "xylophobian quuxblat")
	if nonsense.TotalCount != 0 || len(nonsense.Items) != 0 {
		t.Fatalf("nonsense query = %+v, want 0 hits", nonsense)
	}

	// 5. Default Trash/Spam exclusion and Mail operators apply to semantic hits.
	for _, tc := range []struct {
		q    string
		want []string
	}{
		{"the tool Steve recommended", []string{"CLI suggestion"}},
		{"the tool Steve recommended in:trash", []string{"Old CLI trash note"}},
		{"the tool Steve recommended in:spam", []string{"Spam CLI deal"}},
		{"the tool Steve recommended in:anywhere", []string{"CLI suggestion", "Old CLI trash note", "Spam CLI deal"}},
		{"the tool Steve recommended from:samira", []string{"CLI suggestion"}},
		{"the tool Steve recommended from:lee", []string{}},
		{"the tool Steve recommended -ripgrep", []string{}},
	} {
		assertSearchSubjects(t, f, f.aliceCookie, tc.q, tc.want...)
	}

	// 6. Operator-only and <3-char queries stay on zero-overhead FTS5 path.
	callsBeforeSkipped := embedHandler.callCount()
	for _, q := range []string{"in:inbox", "is:unread", "from:samira", "ab"} {
		res := searchMailParamsHTTP(t, f, f.aliceCookie, url.Values{"q": {q}, "limit": {"1"}})
		if res.NextCursor != nil && embeddings.IsHybridCursor(*res.NextCursor) {
			t.Fatalf("skipped query %q returned hybrid cursor", q)
		}
	}
	if embedHandler.callCount() != callsBeforeSkipped {
		t.Fatalf("operator-only/short queries called /v1/embeddings: before=%d after=%d",
			callsBeforeSkipped, embedHandler.callCount())
	}

	// 7. Deterministic hybrid pagination and cursor fingerprint enforcement.
	page1 := searchMailParamsHTTP(t, f, f.aliceCookie, url.Values{
		"q": {"the tool Steve recommended in:anywhere"}, "limit": {"2"}, "timezone": {"UTC"},
	})
	if page1.TotalCount != 3 || len(page1.Items) != 2 || !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("hybrid page 1 = %+v, want 2 of 3 with cursor", page1)
	}
	if !embeddings.IsHybridCursor(*page1.NextCursor) {
		t.Fatalf("expected hybrid cursor on page 1, got %q", *page1.NextCursor)
	}
	page2 := searchMailParamsHTTP(t, f, f.aliceCookie, url.Values{
		"q": {"the tool Steve recommended in:anywhere"}, "limit": {"2"}, "timezone": {"UTC"}, "cursor": {*page1.NextCursor},
	})
	if page2.TotalCount != 3 || len(page2.Items) != 1 || page2.HasMore || page2.NextCursor != nil {
		t.Fatalf("hybrid page 2 = %+v, want final 1 of 3", page2)
	}
	allPaged := append(hitSubjects(page1), hitSubjects(page2)...)
	slices.Sort(allPaged)
	wantPaged := []string{"CLI suggestion", "Old CLI trash note", "Spam CLI deal"}
	if !slices.Equal(allPaged, wantPaged) {
		t.Fatalf("hybrid paginated subjects = %q, want %q", allPaged, wantPaged)
	}

	// Mismatched query or timezone rejects hybrid cursor with HTTP 400 invalid_cursor.
	for _, bad := range []url.Values{
		{"q": {"the tool Steve recommended"}, "timezone": {"UTC"}, "cursor": {*page1.NextCursor}},
		{"q": {"the tool Steve recommended in:anywhere"}, "timezone": {"America/New_York"}, "cursor": {*page1.NextCursor}},
	} {
		badResp, badBody := doJSONReq(t, f.ti, http.MethodGet, mailSearchPath+"?"+bad.Encode(), nil, f.aliceCookie, nil)
		assertAccountStatus(t, badResp, badBody, http.StatusBadRequest, "invalid_cursor")
	}
}

func TestMailHybridSearchFallbackAndUnconfiguredParityHTTP(t *testing.T) {
	t.Parallel()

	t.Run("silent_fts5_fallback_on_error_and_timeout", func(t *testing.T) {
		t.Parallel()
		embedHandler := newMailHybridEmbedHandler(
			conceptVectorRule{contains: "fallback", vector: []float32{1, 0, 0, 0}},
		)
		embedSrv := httptest.NewServer(embedHandler)
		t.Cleanup(embedSrv.Close)

		fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
		queryCanary := "SECRET-HTTP-MAIL-QUERY-707"
		deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
			From:    "Samira <samira@studio.example>",
			Subject: "Audit " + queryCanary,
			Body:    "Fallback confirmation message.",
			Date:    localCopyRecent,
		})

		jobOpt, jobUpdates := watchEmbeddingJobsOption(t)
		f := newIsolationFixture(t,
			testutil.WithProviderNetwork(mailAndLoopbackProviderNetwork(fake)),
			testutil.WithEnv(map[string]string{
				"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
				"OUTPOST_AI_EMBEDDINGS_MODEL": "test-mail-fallback",
			}),
			testutil.WithEmbeddingsInteractiveTimeout(25*time.Millisecond),
			jobOpt,
		)
		stream := openMailSSE(t, f, f.aliceCookie)
		acct := createLocalCopyAccount(t, f)
		triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
		waitMailEmbeddingsIndexed(t, f, jobUpdates, 1)

		// 1. HTTP 500 from endpoint falls back silently to FTS5 without logging query or body.
		rawBodyCanary := "RAW-EMBED-ERROR-SECRET-808"
		embedHandler.setError(http.StatusInternalServerError, rawBodyCanary)
		res500 := searchMailHTTP(t, f, f.aliceCookie, queryCanary)
		if res500.TotalCount != 1 || len(res500.Items) != 1 || res500.Items[0].Subject != "Audit "+queryCanary {
			t.Fatalf("HTTP 500 fallback = %+v, want exact FTS5 hit", res500)
		}

		// 2. Slow endpoint hitting interactive timeout falls back silently to FTS5.
		unblock := make(chan struct{})
		t.Cleanup(func() { close(unblock) })
		embedHandler.setError(http.StatusOK, "")
		embedHandler.setBlock(unblock)
		resTimeout := searchMailHTTP(t, f, f.aliceCookie, queryCanary)
		if resTimeout.TotalCount != 1 || len(resTimeout.Items) != 1 || resTimeout.Items[0].Subject != "Audit "+queryCanary {
			t.Fatalf("timeout fallback = %+v, want exact FTS5 hit", resTimeout)
		}

		logs := f.ti.Logs.String()
		for _, canary := range []string{queryCanary, rawBodyCanary} {
			if strings.Contains(logs, canary) {
				t.Fatalf("Instance logs leaked canary %q:\n%s", canary, logs)
			}
		}
		if !strings.Contains(logs, "HTTP 500") {
			t.Fatalf("expected sanitized HTTP 500 summary in logs, got:\n%s", logs)
		}
	})

	t.Run("unconfigured_install_stays_on_exact_fts5_path", func(t *testing.T) {
		t.Parallel()
		fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
		deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", Subject: "Unconfigured invoice one", Date: localCopyRecent,
		})
		deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", Subject: "Unconfigured invoice two", Date: localCopyRecent.Add(-time.Hour),
		})

		f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
		if f.ti.Embeddings.Enabled() {
			t.Fatal("expected embeddings disabled on unconfigured install")
		}
		stream := openMailSSE(t, f, f.aliceCookie)
		acct := createLocalCopyAccount(t, f)
		triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

		page1 := searchMailParamsHTTP(t, f, f.aliceCookie, url.Values{"q": {"invoice"}, "limit": {"1"}})
		if page1.TotalCount != 2 || len(page1.Items) != 1 || page1.NextCursor == nil {
			t.Fatalf("unconfigured page 1 = %+v, want 1 of 2 with cursor", page1)
		}
		if embeddings.IsHybridCursor(*page1.NextCursor) {
			t.Fatalf("unconfigured install emitted hybrid cursor %q", *page1.NextCursor)
		}
		page2 := searchMailParamsHTTP(t, f, f.aliceCookie, url.Values{
			"q": {"invoice"}, "limit": {"1"}, "cursor": {*page1.NextCursor},
		})
		if page2.TotalCount != 2 || len(page2.Items) != 1 || page2.HasMore {
			t.Fatalf("unconfigured page 2 = %+v, want final 1 of 2", page2)
		}
	})
}

func TestMailHybridSearchTwoWorkspaceIsolationHTTP(t *testing.T) {
	t.Parallel()

	embedHandler := newMailHybridEmbedHandler(
		conceptVectorRule{contains: "secret merger terms", vector: []float32{1, 0, 0, 0}},
		conceptVectorRule{contains: "acquisition", vector: []float32{1, 0, 0, 0}},
	)
	embedSrv := httptest.NewServer(embedHandler)
	t.Cleanup(embedSrv.Close)

	fake, aliceMail := seedFolderAccount(t, fakemail.Options{})
	bobMail, err := fake.AddAccount("bob@example.test", "bob-hybrid-pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := bobMail.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
		t.Fatal(err)
	}
	deliverSeed(t, aliceMail, "INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		Subject: "Alice memo",
		Body:    "Confidential acquisition valuation for Alice.",
		Date:    localCopyRecent,
	})
	deliverSeed(t, aliceMail, "INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		Subject: "Alice memo 2",
		Body:    "Follow-up acquisition milestones for Alice.",
		Date:    localCopyRecent.Add(-time.Hour),
	})
	deliverSeed(t, bobMail, "INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"bob@example.test"},
		Subject: "Bob memo",
		Body:    "Confidential acquisition valuation for Bob.",
		Date:    localCopyRecent,
	})

	jobOpt, jobUpdates := watchEmbeddingJobsOption(t)
	f := newIsolationFixture(t,
		testutil.WithProviderNetwork(mailAndLoopbackProviderNetwork(fake)),
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "test-mail-iso",
		}),
		testutil.WithEmbeddingsInteractiveTimeout(30*time.Second),
		jobOpt,
	)

	aliceStream := openMailSSE(t, f, f.aliceCookie)
	aliceAcct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, aliceStream, f.aliceCookie, aliceAcct.ID, "succeeded")

	bobStream := openMailSSE(t, f, f.bobCookie)
	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name": "Bob mail", "email": "bob@example.test", "imap_host": "imap.example.test", "imap_port": 993,
		"imap_security": "tls", "imap_username": "bob@example.test", "imap_password": "bob-hybrid-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, bobStream, f.bobCookie, bobAcct.ID, "succeeded")

	waitMailEmbeddingsIndexed(t, f, jobUpdates, 3)

	// Alice sees only Alice's 2 semantic hits (standalone + unified).
	aliceRes := searchMailParamsHTTP(t, f, f.aliceCookie, url.Values{"q": {"secret merger terms"}, "limit": {"1"}})
	if aliceRes.TotalCount != 2 || len(aliceRes.Items) != 1 || aliceRes.Items[0].AccountID != aliceAcct.ID || aliceRes.NextCursor == nil {
		t.Fatalf("alice hybrid search = %+v, want 1 of 2 from Alice's account with cursor", aliceRes)
	}
	aliceUnified := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"secret merger terms"}})
	if len(aliceUnified.Mail) != 2 {
		t.Fatalf("alice unified hybrid mail = %+v, want 2 hits", aliceUnified.Mail)
	}
	for _, hit := range aliceUnified.Mail {
		if hit.AccountID != aliceAcct.ID {
			t.Fatalf("alice unified search leaked non-Alice mail: %+v", hit)
		}
	}

	// Bob sees only Bob's 1 semantic hit (standalone + unified).
	bobRes := searchMailHTTP(t, f, f.bobCookie, "secret merger terms")
	if bobRes.TotalCount != 1 || len(bobRes.Items) != 1 || bobRes.Items[0].AccountID != bobAcct.ID || bobRes.Items[0].Subject != "Bob memo" {
		t.Fatalf("bob hybrid search = %+v, want only Bob memo", bobRes)
	}
	bobUnified := searchWorkspace(t, f, f.bobCookie, nil, url.Values{"q": {"secret merger terms"}})
	if len(bobUnified.Mail) != 1 || bobUnified.Mail[0].AccountID != bobAcct.ID {
		t.Fatalf("bob unified hybrid mail = %+v, want only Bob memo", bobUnified.Mail)
	}

	// Admin sees neither Workspace's emails.
	adminRes := searchMailHTTP(t, f, f.adminCookie, "secret merger terms")
	if adminRes.TotalCount != 0 || len(adminRes.Items) != 0 {
		t.Fatalf("admin hybrid search leaked mail: %+v", adminRes)
	}

	// Cross-Workspace hybrid cursor is rejected with HTTP 400 invalid_cursor.
	resp, body := doJSONReq(t, f.ti, http.MethodGet,
		mailSearchPath+"?"+url.Values{"q": {"secret merger terms"}, "cursor": {*aliceRes.NextCursor}}.Encode(),
		nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusBadRequest, "invalid_cursor")
}

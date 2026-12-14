package embeddings_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

func TestClientEmbedQueryDocumentsAndKeepAlive(t *testing.T) {
	t.Parallel()

	type capturedReq struct {
		path  string
		auth  string
		model string
		input []string
	}
	var mu sync.Mutex
	var captured []capturedReq

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rawBody, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read body: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if !utf8.Valid(rawBody) {
			t.Errorf("request body contained invalid UTF-8")
		}
		var payload struct {
			Model string   `json:"model"`
			Input []string `json:"input"`
		}
		if err := json.Unmarshal(rawBody, &payload); err != nil {
			t.Errorf("decode request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		captured = append(captured, capturedReq{
			path:  r.URL.Path,
			auth:  r.Header.Get("Authorization"),
			model: payload.Model,
			input: payload.Input,
		})
		mu.Unlock()

		// Return embeddings in reverse index order to verify reordering.
		type datum struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		}
		data := make([]datum, len(payload.Input))
		for i := range payload.Input {
			idx := len(payload.Input) - 1 - i
			data[i] = datum{
				Index:     idx,
				Embedding: []float32{float32(idx + 1), 0.5, -0.25},
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"data": data})
	}))
	t.Cleanup(srv.Close)

	var dials atomic.Int32
	client, err := embeddings.NewClient(embeddings.ClientOptions{
		BaseURL: srv.URL,
		Model:   "embeddinggemma-300M-Q8_0",
		APIKey:  "local-random-key",
		Network: outbound.Network{
			Dial: func(ctx context.Context, network, addr string) (net.Conn, error) {
				dials.Add(1)
				return (&net.Dialer{}).DialContext(ctx, network, addr)
			},
		},
	})
	if err != nil {
		t.Fatalf("NewClient() error = %v", err)
	}
	t.Cleanup(client.CloseIdleConnections)

	if !client.IsLoopback() {
		t.Fatal("IsLoopback() = false, want true")
	}
	if got, err := client.IsRemotePublicHost(t.Context()); err != nil || got {
		t.Fatalf("IsRemotePublicHost() = (%v, %v), want (false, nil)", got, err)
	}
	if !strings.HasSuffix(client.EndpointURL(), "/v1/embeddings") {
		t.Fatalf("EndpointURL() = %q, want /v1/embeddings suffix", client.EndpointURL())
	}

	// 1. EmbedQuery applies EmbeddingGemma prefix and returns float32 vector.
	qVec, err := client.EmbedQuery(t.Context(), "tool Steve recommended")
	if err != nil {
		t.Fatalf("EmbedQuery() error = %v", err)
	}
	if len(qVec) != 3 || qVec[0] != 1 {
		t.Fatalf("EmbedQuery() vec = %v, want [1 0.5 -0.25]", qVec)
	}

	// 2. EmbedDocuments sanitizes invalid UTF-8, omits query prefix, and reorders by index.
	docVecs, err := client.EmbedDocuments(t.Context(), []string{"first \xff\xfe doc", "second doc"})
	if err != nil {
		t.Fatalf("EmbedDocuments() error = %v", err)
	}
	if len(docVecs) != 2 || docVecs[0][0] != 1 || docVecs[1][0] != 2 {
		t.Fatalf("EmbedDocuments() = %v, want index-ordered [[1 ...] [2 ...]]", docVecs)
	}

	// 3. Probe returns vector dimension.
	dim, err := client.Probe(t.Context())
	if err != nil || dim != 3 {
		t.Fatalf("Probe() = (%d, %v), want (3, nil)", dim, err)
	}

	// 4. Keep-alive transport should reuse the single TCP connection across all 3 calls.
	if got := dials.Load(); got != 1 {
		t.Fatalf("TCP dials across 3 calls = %d, want 1 (keep-alive reuse)", got)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(captured) != 3 {
		t.Fatalf("captured %d requests, want 3", len(captured))
	}
	if captured[0].auth != "Bearer local-random-key" || captured[0].path != "/v1/embeddings" {
		t.Fatalf("req 0 auth/path = (%q, %q)", captured[0].auth, captured[0].path)
	}
	if captured[0].input[0] != "task: search result | query: tool Steve recommended" {
		t.Fatalf("req 0 query input = %q, want EmbeddingGemma prefix", captured[0].input[0])
	}
	if captured[1].input[0] != "first  doc" || captured[1].input[1] != "second doc" {
		t.Fatalf("req 1 doc inputs = %q, want sanitized UTF-8 without query prefix", captured[1].input)
	}
}

func TestClientSeparateInteractiveAndBatchTimeouts(t *testing.T) {
	t.Parallel()

	// Verify exact timeout budgets attached to outgoing requests using the
	// monotonic bracket [before+timeout, after+timeout], with no wall-clock assumptions.
	var observed []time.Time
	rt := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		dl, ok := req.Context().Deadline()
		if !ok {
			t.Fatal("request context missing deadline")
		}
		observed = append(observed, dl)
		rec := httptest.NewRecorder()
		rec.Header().Set("Content-Type", "application/json")
		_, _ = rec.WriteString(`{"data":[{"index":0,"embedding":[0.25,0.75]}]}`)
		return rec.Result(), nil
	})

	const (
		interactiveBudget = 2 * time.Second
		batchBudget       = 60 * time.Second
	)
	client, err := embeddings.NewClient(embeddings.ClientOptions{
		BaseURL:            "https://api.openai.com/v1",
		Model:              "text-embedding-3-small",
		InteractiveTimeout: interactiveBudget,
		BatchTimeout:       batchBudget,
		HTTPClient:         &http.Client{Transport: rt},
	})
	if err != nil {
		t.Fatalf("NewClient() error = %v", err)
	}
	if client.EndpointURL() != "https://api.openai.com/v1/embeddings" {
		t.Fatalf("EndpointURL() = %q, want /v1/embeddings without duplicate /v1", client.EndpointURL())
	}

	beforeInteractive := time.Now()
	if _, err := client.EmbedQuery(t.Context(), "hello"); err != nil {
		t.Fatalf("EmbedQuery() error = %v", err)
	}
	afterInteractive := time.Now()

	beforeBatch := time.Now()
	if _, err := client.EmbedDocuments(t.Context(), []string{"hello"}); err != nil {
		t.Fatalf("EmbedDocuments() error = %v", err)
	}
	afterBatch := time.Now()

	if len(observed) != 2 {
		t.Fatalf("observed %d requests, want 2", len(observed))
	}
	if observed[0].Before(beforeInteractive.Add(interactiveBudget)) || observed[0].After(afterInteractive.Add(interactiveBudget)) {
		t.Fatalf("interactive deadline %v outside [%v, %v]", observed[0], beforeInteractive.Add(interactiveBudget), afterInteractive.Add(interactiveBudget))
	}
	if observed[1].Before(beforeBatch.Add(batchBudget)) || observed[1].After(afterBatch.Add(batchBudget)) {
		t.Fatalf("batch deadline %v outside [%v, %v]", observed[1], beforeBatch.Add(batchBudget), afterBatch.Add(batchBudget))
	}

	// Default Probe uses DefaultProbeTimeout (15s), distinct from InteractiveTimeout (2s)
	// and BatchTimeout (60s).
	beforeProbe := time.Now()
	if dim, err := client.Probe(t.Context()); err != nil || dim != 2 {
		t.Fatalf("Probe() = (%d, %v), want (2, nil)", dim, err)
	}
	afterProbe := time.Now()
	if len(observed) != 3 {
		t.Fatalf("observed %d requests, want 3", len(observed))
	}
	if observed[2].Before(beforeProbe.Add(embeddings.DefaultProbeTimeout)) || observed[2].After(afterProbe.Add(embeddings.DefaultProbeTimeout)) {
		t.Fatalf("probe deadline %v outside [%v, %v]", observed[2], beforeProbe.Add(embeddings.DefaultProbeTimeout), afterProbe.Add(embeddings.DefaultProbeTimeout))
	}
	if client.InteractiveTimeoutForTest() != interactiveBudget ||
		client.ProbeTimeoutForTest() != embeddings.DefaultProbeTimeout ||
		client.BatchTimeoutForTest() != batchBudget {
		t.Fatalf("client timeouts = (interactive=%v, probe=%v, batch=%v), want (%v, %v, %v)",
			client.InteractiveTimeoutForTest(), client.ProbeTimeoutForTest(), client.BatchTimeoutForTest(),
			interactiveBudget, embeddings.DefaultProbeTimeout, batchBudget)
	}

	// Explicit ProbeTimeout override is respected independently of InteractiveTimeout.
	const customProbeBudget = 9 * time.Second
	var customProbeDeadline time.Time
	customClient, err := embeddings.NewClient(embeddings.ClientOptions{
		BaseURL:            "https://api.openai.com/v1",
		Model:              "text-embedding-3-small",
		InteractiveTimeout: 500 * time.Millisecond,
		ProbeTimeout:       customProbeBudget,
		HTTPClient: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			dl, ok := req.Context().Deadline()
			if !ok {
				t.Fatal("custom probe request missing deadline")
			}
			customProbeDeadline = dl
			rec := httptest.NewRecorder()
			rec.Header().Set("Content-Type", "application/json")
			_, _ = rec.WriteString(`{"data":[{"index":0,"embedding":[0.5,0.5]}]}`)
			return rec.Result(), nil
		})},
	})
	if err != nil {
		t.Fatalf("NewClient(custom probe) error = %v", err)
	}
	beforeCustomProbe := time.Now()
	if dim, err := customClient.Probe(t.Context()); err != nil || dim != 2 {
		t.Fatalf("customClient.Probe() = (%d, %v), want (2, nil)", dim, err)
	}
	afterCustomProbe := time.Now()
	if customProbeDeadline.Before(beforeCustomProbe.Add(customProbeBudget)) || customProbeDeadline.After(afterCustomProbe.Add(customProbeBudget)) {
		t.Fatalf("custom probe deadline %v outside [%v, %v]", customProbeDeadline, beforeCustomProbe.Add(customProbeBudget), afterCustomProbe.Add(customProbeBudget))
	}

	// Verify real cancellation when an interactive request blocks until its context deadline expires.
	handlerCanceled := make(chan struct{}, 1)
	release := make(chan struct{})
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Drain request body so net/http's background reader detects client disconnect.
		_, _ = io.Copy(io.Discard, r.Body)
		select {
		case <-r.Context().Done():
			select {
			case handlerCanceled <- struct{}{}:
			default:
			}
		case <-release:
		}
	}))
	t.Cleanup(func() {
		close(release)
		slowSrv.Close()
	})

	slowClient, err := embeddings.NewClient(embeddings.ClientOptions{
		BaseURL:            slowSrv.URL,
		Model:              "embeddinggemma-300M-Q8_0",
		InteractiveTimeout: 25 * time.Millisecond,
		BatchTimeout:       5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient(slow) error = %v", err)
	}
	t.Cleanup(slowClient.CloseIdleConnections)

	_, err = slowClient.EmbedQuery(t.Context(), "stalled query")
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("slow EmbedQuery error = %v, want context.DeadlineExceeded", err)
	}
	select {
	case <-handlerCanceled:
	case <-t.Context().Done():
		t.Fatal("server handler never observed request cancellation")
	}
}

func TestClientSanitizesErrorsAndValidatesResponses(t *testing.T) {
	t.Parallel()

	const (
		secretKey   = "sk-super-secret-api-key-999"
		secretQuery = "private note about project zephyr"
		rawErrBody  = "upstream error echoing sensitive token sk-super-secret-api-key-999"
	)

	cases := []struct {
		name    string
		status  int
		body    string
		wantErr error
	}{
		{name: "unauthorized", status: http.StatusUnauthorized, body: rawErrBody, wantErr: embeddings.ErrUnauthorized},
		{name: "rate limited", status: http.StatusTooManyRequests, body: rawErrBody, wantErr: embeddings.ErrRateLimited},
		{name: "server error", status: http.StatusInternalServerError, body: rawErrBody, wantErr: embeddings.ErrEndpointStatus},
		{name: "invalid json", status: http.StatusOK, body: `not-json`, wantErr: embeddings.ErrInvalidResponse},
		{name: "count mismatch", status: http.StatusOK, body: `{"data":[]}`, wantErr: embeddings.ErrInvalidResponse},
		{name: "duplicate index", status: http.StatusOK, body: `{"data":[{"index":0,"embedding":[1,2]},{"index":0,"embedding":[3,4]}]}`, wantErr: embeddings.ErrInvalidResponse},
		{name: "empty vector", status: http.StatusOK, body: `{"data":[{"index":0,"embedding":[]}]}`, wantErr: embeddings.ErrInvalidResponse},
		{name: "mismatched dimensions", status: http.StatusOK, body: `{"data":[{"index":0,"embedding":[1,2]},{"index":1,"embedding":[1,2,3]}]}`, wantErr: embeddings.ErrInvalidResponse},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			t.Cleanup(srv.Close)

			c, err := embeddings.NewClient(embeddings.ClientOptions{
				BaseURL: srv.URL,
				Model:   "nomic-embed-text",
				APIKey:  secretKey,
			})
			if err != nil {
				t.Fatalf("NewClient() error = %v", err)
			}
			t.Cleanup(c.CloseIdleConnections)

			var callErr error
			if tc.name == "duplicate index" || tc.name == "mismatched dimensions" {
				_, callErr = c.EmbedDocuments(t.Context(), []string{"a", "b"})
			} else {
				_, callErr = c.EmbedQuery(t.Context(), secretQuery)
			}
			if !errors.Is(callErr, tc.wantErr) {
				t.Fatalf("error = %v, want %v", callErr, tc.wantErr)
			}
			msg := callErr.Error()
			if strings.Contains(msg, secretKey) || strings.Contains(msg, secretQuery) || strings.Contains(msg, "upstream error") {
				t.Fatalf("error leaked secret, query, or raw body: %q", msg)
			}
		})
	}
}

func TestClientOptionBExternalOutboundAndRemoteWarning(t *testing.T) {
	t.Parallel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"data":[{"index":0,"embedding":[0.1,0.2,0.3]}]}`)
	}))
	t.Cleanup(srv.Close)

	netHook := outbound.Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			switch host {
			case "ollama":
				return []netip.Addr{netip.MustParseAddr("172.18.0.5")}, nil
			case "api.openai.com.":
				return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
			default:
				return nil, errors.New("unknown host")
			}
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		},
	}

	var approved atomic.Bool
	dockerClient, err := embeddings.NewClient(embeddings.ClientOptions{
		BaseURL: "http://ollama:11434",
		Model:   "embeddinggemma-300M-Q8_0",
		Network: netHook,
		LoadPrivateOrigins: func(context.Context) ([]string, error) {
			if approved.Load() {
				return []string{"http://ollama:11434"}, nil
			}
			return nil, nil
		},
	})
	if err != nil {
		t.Fatalf("NewClient(ollama) error = %v", err)
	}
	t.Cleanup(dockerClient.CloseIdleConnections)

	if _, err := dockerClient.EmbedQuery(t.Context(), "hello"); !errors.Is(err, outbound.ErrDestination) {
		t.Fatalf("unapproved ollama EmbedQuery error = %v, want outbound.ErrDestination", err)
	}

	approved.Store(true)
	vec, err := dockerClient.EmbedQuery(t.Context(), "hello")
	if err != nil || len(vec) != 3 {
		t.Fatalf("approved ollama EmbedQuery = (%v, %v), want 3-dim vector", vec, err)
	}
	if pub, err := dockerClient.IsRemotePublicHost(t.Context()); err != nil || pub {
		t.Fatalf("ollama IsRemotePublicHost = (%v, %v), want (false, nil)", pub, err)
	}

	remoteClient, err := embeddings.NewClient(embeddings.ClientOptions{
		BaseURL: "https://api.openai.com/v1",
		Model:   "text-embedding-3-small",
		Network: netHook,
	})
	if err != nil {
		t.Fatalf("NewClient(openai) error = %v", err)
	}
	t.Cleanup(remoteClient.CloseIdleConnections)
	if pub, err := remoteClient.IsRemotePublicHost(t.Context()); err != nil || !pub {
		t.Fatalf("openai IsRemotePublicHost = (%v, %v), want (true, nil)", pub, err)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestClientModelAwareQueryAndDocumentFormatting(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		model     string
		profile   *embeddings.ModelProfile
		wantQuery string
		wantDoc   string
	}{
		{
			name:      "embeddinggemma",
			model:     "embeddinggemma-300M-Q8_0",
			wantQuery: "task: search result | query: quarterly budget",
			wantDoc:   "Q3 budget notes",
		},
		{
			name:      "nomic external",
			model:     "nomic-embed-text:latest",
			wantQuery: "search_query: quarterly budget",
			wantDoc:   "search_document: Q3 budget notes",
		},
		{
			name:      "bge-small",
			model:     "bge-small-en-v1.5-q8_0",
			wantQuery: "Represent this sentence for searching relevant passages: quarterly budget",
			wantDoc:   "Q3 budget notes",
		},
		{
			name:      "all-minilm",
			model:     "all-MiniLM-L6-v2-Q8_0",
			wantQuery: "quarterly budget",
			wantDoc:   "Q3 budget notes",
		},
		{
			name:  "explicit profile override wins over custom alias",
			model: "my-custom-alias",
			profile: func() *embeddings.ModelProfile {
				p := embeddings.ResolveModelProfile("nomic-embed-text-v1.5.Q8_0.gguf")
				return &p
			}(),
			wantQuery: "search_query: quarterly budget",
			wantDoc:   "search_document: Q3 budget notes",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var mu sync.Mutex
			var inputs [][]string

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var payload struct {
					Input []string `json:"input"`
				}
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
					t.Errorf("decode request: %v", err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				mu.Lock()
				inputs = append(inputs, payload.Input)
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"data": []map[string]any{{"index": 0, "embedding": []float32{0.5, 0.5}}},
				})
			}))
			t.Cleanup(srv.Close)

			c, err := embeddings.NewClient(embeddings.ClientOptions{
				BaseURL: srv.URL,
				Model:   tc.model,
				Profile: tc.profile,
			})
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}
			t.Cleanup(c.CloseIdleConnections)

			if _, err := c.EmbedQuery(t.Context(), "quarterly budget"); err != nil {
				t.Fatalf("EmbedQuery: %v", err)
			}
			if _, err := c.EmbedDocuments(t.Context(), []string{"Q3 budget notes"}); err != nil {
				t.Fatalf("EmbedDocuments: %v", err)
			}

			mu.Lock()
			defer mu.Unlock()
			if len(inputs) != 2 {
				t.Fatalf("captured %d calls, want 2", len(inputs))
			}
			if inputs[0][0] != tc.wantQuery {
				t.Errorf("query input = %q, want %q", inputs[0][0], tc.wantQuery)
			}
			if inputs[1][0] != tc.wantDoc {
				t.Errorf("document input = %q, want %q", inputs[1][0], tc.wantDoc)
			}
		})
	}
}

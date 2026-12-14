package embeddings

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	// DefaultInteractiveTimeout caps search query embedding so slow or
	// unavailable endpoints degrade cleanly to FTS5 without stalling search.
	DefaultInteractiveTimeout = 2 * time.Second

	// DefaultProbeTimeout caps model-dimension and endpoint connectivity probes
	// so a cold or busy built-in AI helper does not fail index setup with
	// spurious timeouts while interactive search queries remain capped at 2s.
	DefaultProbeTimeout = 15 * time.Second

	// DefaultBatchTimeout caps external background indexing batch requests.
	DefaultBatchTimeout = 60 * time.Second

	// DefaultBuiltInBatchTimeout caps built-in AI helper background indexing
	// batch requests so low-core CPU hosts finish dense chunks without timing out.
	DefaultBuiltInBatchTimeout = 120 * time.Second

	maxEmbeddingResponseBytes = 32 << 20 // 32 MiB
	probeQueryText            = "outpost embeddings probe"
)

var (
	// ErrInvalidConfig reports an invalid ClientOptions configuration.
	ErrInvalidConfig = errors.New("embeddings: invalid client configuration")
	// ErrEmptyInput reports an empty embedding query after UTF-8 sanitization.
	ErrEmptyInput = errors.New("embeddings: empty input")
	// ErrEndpointStatus reports a non-2xx HTTP response from /v1/embeddings.
	ErrEndpointStatus = errors.New("embeddings: endpoint returned error status")
	// ErrUnauthorized reports an HTTP 401 or 403 response from /v1/embeddings.
	ErrUnauthorized = errors.New("embeddings: endpoint authentication failed")
	// ErrRateLimited reports an HTTP 429 response from /v1/embeddings.
	ErrRateLimited = errors.New("embeddings: endpoint rate limited")
	// ErrInvalidResponse reports a malformed or mismatched /v1/embeddings JSON body.
	ErrInvalidResponse = errors.New("embeddings: invalid endpoint response")
)

// ClientOptions configures an OpenAI-compatible /v1/embeddings client.
type ClientOptions struct {
	// BaseURL is the root URL of the OpenAI-compatible endpoint (for example
	// http://127.0.0.1:11434, http://ollama:11434, or https://api.openai.com/v1).
	BaseURL string
	// Model is the model name sent in each /v1/embeddings request.
	Model string
	// Profile optionally overrides the resolved ModelProfile (for example when
	// built-in mode resolves a catalog profile from model_file before model).
	// When nil, NewClient resolves the profile from Model.
	Profile *ModelProfile
	// APIKey is an optional Bearer token sent in the Authorization header.
	APIKey string
	// InteractiveTimeout caps EmbedQuery calls (defaults to DefaultInteractiveTimeout).
	InteractiveTimeout time.Duration
	// ProbeTimeout caps Probe calls (defaults to DefaultProbeTimeout).
	ProbeTimeout time.Duration
	// BatchTimeout caps EmbedDocuments calls (defaults to DefaultBatchTimeout).
	BatchTimeout time.Duration
	// LoadPrivateOrigins re-reads Admin-approved private origins on every
	// external request so updates take effect without restarting. Ignored for
	// loopback endpoints.
	LoadPrivateOrigins func(context.Context) ([]string, error)
	// PrivateOrigins supplies static private origins when LoadPrivateOrigins is nil.
	PrivateOrigins []string
	// Network supplies optional test DNS/dial/root-CA hooks.
	Network outbound.Network
	// HTTPClient optionally overrides the constructed HTTP client (for tests).
	HTTPClient *http.Client
}

// Client calls an OpenAI-compatible /v1/embeddings endpoint using a dedicated
// keep-alive HTTP transport backed by Option B outbound destination rules.
type Client struct {
	baseURL            string
	endpointURL        string
	model              string
	profile            ModelProfile
	apiKey             string
	loopback           bool
	interactiveTimeout time.Duration
	probeTimeout       time.Duration
	batchTimeout       time.Duration
	network            outbound.Network
	loadPrivateOrigins func(context.Context) ([]string, error)
	httpClient         *http.Client
}

// NewClient validates opts and constructs a keep-alive embeddings client.
// Loopback URLs use outbound.Policy.AILoopbackClient; non-loopback URLs use
// outbound.NewAIExternalClient so loopback access never leaks to external hosts.
func NewClient(opts ClientOptions) (*Client, error) {
	parsed, err := outbound.AIURL(opts.BaseURL)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidConfig, err)
	}
	model := strings.TrimSpace(opts.Model)
	if model == "" || strings.ContainsFunc(model, unicode.IsControl) {
		return nil, fmt.Errorf("%w: model is required and must not contain control characters", ErrInvalidConfig)
	}
	if strings.ContainsFunc(opts.APIKey, unicode.IsControl) {
		return nil, fmt.Errorf("%w: api key must not contain control characters", ErrInvalidConfig)
	}

	interactiveTimeout := opts.InteractiveTimeout
	if interactiveTimeout <= 0 {
		interactiveTimeout = DefaultInteractiveTimeout
	}
	probeTimeout := opts.ProbeTimeout
	if probeTimeout <= 0 {
		probeTimeout = DefaultProbeTimeout
	}
	batchTimeout := opts.BatchTimeout
	if batchTimeout <= 0 {
		batchTimeout = DefaultBatchTimeout
	}

	loopback := outbound.IsAILoopbackURL(parsed)
	loadOrigins := opts.LoadPrivateOrigins
	if loadOrigins == nil && len(opts.PrivateOrigins) > 0 {
		staticOrigins := append([]string(nil), opts.PrivateOrigins...)
		loadOrigins = func(context.Context) ([]string, error) {
			return staticOrigins, nil
		}
	}

	httpClient := opts.HTTPClient
	if httpClient == nil {
		if loopback {
			httpClient = (outbound.Policy{Network: opts.Network}).AILoopbackClient()
		} else {
			httpClient = outbound.NewAIExternalClient(opts.Network, loadOrigins)
		}
	}

	profile := ResolveModelProfile(model)
	if opts.Profile != nil {
		profile = *opts.Profile
	}

	return &Client{
		baseURL:            strings.TrimRight(parsed.String(), "/"),
		endpointURL:        embeddingsEndpointURL(parsed),
		model:              model,
		profile:            profile,
		apiKey:             opts.APIKey,
		loopback:           loopback,
		interactiveTimeout: interactiveTimeout,
		probeTimeout:       probeTimeout,
		batchTimeout:       batchTimeout,
		network:            opts.Network,
		loadPrivateOrigins: loadOrigins,
		httpClient:         httpClient,
	}, nil
}

func embeddingsEndpointURL(base *url.URL) string {
	u := *base
	path := strings.TrimRight(u.Path, "/")
	switch {
	case strings.HasSuffix(path, "/v1/embeddings"):
		u.Path = path
	case strings.HasSuffix(path, "/v1"):
		u.Path = path + "/embeddings"
	default:
		u.Path = path + "/v1/embeddings"
	}
	u.RawPath = ""
	return u.String()
}

// EndpointURL returns the normalized /v1/embeddings URL targeted by this client.
func (c *Client) EndpointURL() string { return c.endpointURL }

// Model returns the configured model name sent to /v1/embeddings.
func (c *Client) Model() string { return c.model }

// Profile returns the resolved prompt and chunking profile used by this client.
func (c *Client) Profile() ModelProfile { return c.profile }

// IsLoopback reports whether the client targets a same-host loopback address.
func (c *Client) IsLoopback() bool { return c.loopback }

// CloseIdleConnections closes any idle keep-alive connections held by the client.
func (c *Client) CloseIdleConnections() {
	if c.httpClient != nil {
		c.httpClient.CloseIdleConnections()
	}
}

// IsRemotePublicHost reports whether this client sends text to a remote public
// internet host (outside loopback and private LAN/Docker networks).
func (c *Client) IsRemotePublicHost(ctx context.Context) (bool, error) {
	if c.loopback {
		return false, nil
	}
	var origins []string
	if c.loadPrivateOrigins != nil {
		loaded, err := c.loadPrivateOrigins(ctx)
		if err != nil {
			return false, err
		}
		origins = loaded
	}
	return outbound.DetectRemotePublicAIHost(ctx, c.baseURL, outbound.Policy{
		PrivateOrigins: origins,
		Network:        c.network,
	})
}

// EmbedQuery embeds a single search query using the short interactive timeout
// and model-aware query formatting (such as EmbeddingGemma, Nomic, or BGE-small
// retrieval query prefixes).
func (c *Client) EmbedQuery(ctx context.Context, query string) ([]float32, error) {
	formatted := FormatQueryForProfile(c.profile, query)
	if formatted == "" {
		return nil, ErrEmptyInput
	}
	vecs, err := c.embed(ctx, []string{formatted}, c.interactiveTimeout)
	if err != nil {
		return nil, err
	}
	return vecs[0], nil
}

// EmbedDocuments embeds a batch of document chunks using the batch timeout.
// Every input string is sanitized for valid UTF-8 and formatted with any
// model-required document prefix (such as Nomic's "search_document: ") before
// JSON encoding.
func (c *Client) EmbedDocuments(ctx context.Context, texts []string) ([][]float32, error) {
	if len(texts) == 0 {
		return nil, nil
	}
	formatted := make([]string, len(texts))
	for i, text := range texts {
		formatted[i] = FormatDocumentForProfile(c.profile, text)
	}
	return c.embed(ctx, formatted, c.batchTimeout)
}

// Probe embeds a short fixed string using the probe timeout to verify endpoint
// connectivity and discover the model's vector dimension.
func (c *Client) Probe(ctx context.Context) (int, error) {
	formatted := FormatQueryForProfile(c.profile, probeQueryText)
	if formatted == "" {
		return 0, ErrEmptyInput
	}
	vecs, err := c.embed(ctx, []string{formatted}, c.probeTimeout)
	if err != nil {
		return 0, err
	}
	return len(vecs[0]), nil
}

type embeddingRequest struct {
	Model string   `json:"model"`
	Input []string `json:"input"`
}

type embeddingResponse struct {
	Data []embeddingDatum `json:"data"`
}

type embeddingDatum struct {
	Index     int       `json:"index"`
	Embedding []float32 `json:"embedding"`
}

func (c *Client) embed(ctx context.Context, inputs []string, timeout time.Duration) ([][]float32, error) {
	reqCtx, cancel := withBoundedTimeout(ctx, timeout)
	defer cancel()

	payload, err := json.Marshal(embeddingRequest{
		Model: c.model,
		Input: inputs,
	})
	if err != nil {
		return nil, fmt.Errorf("embeddings: encode request: %w", err)
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.endpointURL, bytes.NewReader(payload))
	if err != nil {
		return nil, fmt.Errorf("embeddings: build request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	if c.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// Never include raw endpoint error bodies, query text, or API keys in errors.
		switch resp.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden:
			return nil, fmt.Errorf("%w: HTTP %d", ErrUnauthorized, resp.StatusCode)
		case http.StatusTooManyRequests:
			return nil, fmt.Errorf("%w: HTTP %d", ErrRateLimited, resp.StatusCode)
		default:
			return nil, fmt.Errorf("%w: HTTP %d", ErrEndpointStatus, resp.StatusCode)
		}
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxEmbeddingResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("embeddings: read response: %w", err)
	}
	if len(body) > maxEmbeddingResponseBytes {
		return nil, fmt.Errorf("%w: response exceeded %d bytes", ErrInvalidResponse, maxEmbeddingResponseBytes)
	}

	var parsed embeddingResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("%w: decode JSON", ErrInvalidResponse)
	}
	if len(parsed.Data) != len(inputs) {
		return nil, fmt.Errorf("%w: got %d vectors for %d inputs", ErrInvalidResponse, len(parsed.Data), len(inputs))
	}

	out := make([][]float32, len(inputs))
	seen := make([]bool, len(inputs))
	dims := 0
	for _, item := range parsed.Data {
		if item.Index < 0 || item.Index >= len(inputs) || seen[item.Index] {
			return nil, fmt.Errorf("%w: invalid or duplicate embedding index %d", ErrInvalidResponse, item.Index)
		}
		if len(item.Embedding) == 0 {
			return nil, fmt.Errorf("%w: empty embedding vector at index %d", ErrInvalidResponse, item.Index)
		}
		if dims == 0 {
			dims = len(item.Embedding)
		} else if len(item.Embedding) != dims {
			return nil, fmt.Errorf("%w: mismatched embedding dimensions (%d vs %d)", ErrInvalidResponse, len(item.Embedding), dims)
		}
		for _, v := range item.Embedding {
			if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
				return nil, fmt.Errorf("%w: non-finite value in embedding vector", ErrInvalidResponse)
			}
		}
		seen[item.Index] = true
		out[item.Index] = item.Embedding
	}
	return out, nil
}

func withBoundedTimeout(ctx context.Context, timeout time.Duration) (context.Context, context.CancelFunc) {
	if timeout <= 0 {
		return ctx, func() {}
	}
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) <= timeout {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, timeout)
}

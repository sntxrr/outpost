package httpx

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const (
	// IdempotencyTTL is the default retention window for cached idempotent responses.
	IdempotencyTTL = 24 * time.Hour

	// IdempotencyResponsePurpose is the AEAD purpose string for encrypted cached
	// responses. Must stay byte-identical across releases.
	IdempotencyResponsePurpose = "idempotency_response"

	// IdempotencyRequestHashPurpose is the AEAD purpose string for sealed request
	// hashes. Must stay byte-identical across releases.
	IdempotencyRequestHashPurpose = "idempotency_request_hash"

	// SealedRequestHashPrefix marks encrypted request digests stored in
	// idempotency_keys.request_hash. Must stay byte-identical across releases.
	SealedRequestHashPrefix = "sealed:"

	// timestampFormat matches db.TimestampFormat (UTC fixed-width microseconds)
	// so lexicographical SQLite comparisons match chronological order without
	// importing internal/db.
	timestampFormat = "2006-01-02T15:04:05.000000Z"
)

type creationTxContextKey struct{}

// WithCreationTx attaches a transactional sqlcgen.Queries handle to ctx.
func WithCreationTx(ctx context.Context, q *sqlcgen.Queries) context.Context {
	return context.WithValue(ctx, creationTxContextKey{}, q)
}

// CreationTx retrieves the transactional sqlcgen.Queries handle attached by
// TransactionalCreation middleware. When called outside a transactional-creation
// route (or when no handle is present), it logs an invariant violation and
// returns an RFC 9457 HTTP 500 Problem instead of returning a silent nil handle.
func CreationTx(ctx context.Context, logger *slog.Logger) (*sqlcgen.Queries, error) {
	if ctx != nil {
		if q, ok := ctx.Value(creationTxContextKey{}).(*sqlcgen.Queries); ok && q != nil {
			return q, nil
		}
	}
	logCtx := ctx
	if logCtx == nil {
		logCtx = context.Background()
	}
	if logger == nil {
		logger = slog.Default()
	}
	logging.FromContext(logCtx, logger).ErrorContext(logCtx, "invariant violation: creation transaction missing from context")
	return nil, NewProblemWithContext(ctx, http.StatusInternalServerError, "internal_error", "an internal error occurred")
}

// ParseIdempotencyKey parses an optional single UUID Idempotency-Key header.
// When no header is supplied, it returns ("", true). When malformed or repeated,
// it returns ("", false).
func ParseIdempotencyKey(values []string) (string, bool) {
	if len(values) == 0 {
		return "", true
	}
	if len(values) != 1 || len(values[0]) != 36 {
		return "", false
	}
	key, err := uuid.Parse(values[0])
	if err != nil {
		return "", false
	}
	return key.String(), true
}

// IdempotencyCipher encrypts and decrypts per-user idempotency envelopes.
// *crypto.Service satisfies this interface directly.
type IdempotencyCipher interface {
	EncryptWithExistingUserDEK(ctx context.Context, userID, recordID, purpose string, plaintext []byte) (string, error)
	DecryptForUser(ctx context.Context, userID, recordID, purpose, envelope string) ([]byte, error)
}

// IdempotencyKey uniquely identifies an entry in idempotency_keys.
type IdempotencyKey struct {
	WorkspaceID string
	Method      string
	Path        string
	Key         string
}

// RecordID returns the canonical NUL-delimited AEAD record identifier for k.
func (k IdempotencyKey) RecordID() string {
	return strings.Join([]string{k.WorkspaceID, k.Method, k.Path, k.Key}, "\x00")
}

// IdempotencyReplay holds a decrypted cached response returned by LoadReplay.
type IdempotencyReplay struct {
	Status  int
	Headers http.Header
	Body    []byte
}

// ReplayRequest configures a lookup against idempotency_keys.
type ReplayRequest struct {
	UserID      string
	Key         IdempotencyKey
	RequestHash string

	// ReuseDetail overrides the 422 Problem detail returned when RequestHash
	// does not match the cached entry.
	ReuseDetail string

	// BeforeVerify is invoked on a non-expired hit before unsealing or comparing
	// RequestHash (for example, to re-check active session authorization).
	BeforeVerify func(ctx context.Context) error
}

// RememberRequest configures persisting an encrypted response in idempotency_keys.
type RememberRequest struct {
	UserID             string
	Key                IdempotencyKey
	RequestHash        string
	ProtectRequestHash bool
	Status             int
	Headers            http.Header
	Body               []byte
	TTL                time.Duration
}

// IdempotencyEngine implements Outpost's unified idempotency replay and
// persistence logic over sqlcgen.Queries and per-user AEAD encryption.
type IdempotencyEngine struct {
	Cipher IdempotencyCipher
	Clock  clock.Clock
}

func (e IdempotencyEngine) now() time.Time {
	if e.Clock != nil {
		return e.Clock.Now().UTC()
	}
	return time.Now().UTC()
}

// LoadReplay looks up a live (non-expired) cached response for req. It returns
// (nil, nil) on cache miss or expiry so callers may proceed on either a read-only
// or transactional sqlcgen.Queries handle.
func (e IdempotencyEngine) LoadReplay(ctx context.Context, q *sqlcgen.Queries, req ReplayRequest) (*IdempotencyReplay, error) {
	if req.Key.Key == "" {
		return nil, nil
	}
	row, err := q.GetIdempotencyKey(ctx, sqlcgen.GetIdempotencyKeyParams{
		WorkspaceID: req.Key.WorkspaceID,
		Method:      req.Key.Method,
		Path:        req.Key.Path,
		Key:         req.Key.Key,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	nowStr := formatTimestamp(e.now())
	if row.ExpiresAt <= nowStr {
		return nil, nil
	}
	if req.BeforeVerify != nil {
		if err := req.BeforeVerify(ctx); err != nil {
			return nil, err
		}
	}
	recordID := req.Key.RecordID()
	requestHash := row.RequestHash
	if envelope, encrypted := strings.CutPrefix(requestHash, SealedRequestHashPrefix); encrypted {
		if e.Cipher == nil {
			return nil, NewProblemWithContext(ctx, http.StatusConflict, "idempotency_response_unavailable", "The request completed, but its saved response could not be recovered")
		}
		plain, err := e.Cipher.DecryptForUser(ctx, req.UserID, recordID, IdempotencyRequestHashPurpose, envelope)
		if err != nil {
			return nil, NewProblemWithContext(ctx, http.StatusConflict, "idempotency_response_unavailable", "The request completed, but its saved response could not be recovered")
		}
		requestHash = string(plain)
		clear(plain)
	}
	if requestHash != req.RequestHash {
		detail := req.ReuseDetail
		if detail == "" {
			detail = "Idempotency-Key was already used with a different request body"
		}
		return nil, NewProblemWithContext(ctx, http.StatusUnprocessableEntity, "idempotency_key_reused", detail)
	}
	if len(row.ResponseBody) == 0 || e.Cipher == nil {
		return nil, NewProblemWithContext(ctx, http.StatusConflict, "idempotency_response_unavailable", "The request completed, but its saved response could not be recovered")
	}
	var headers http.Header
	if row.ResponseHeadersJson != "" {
		if err := json.Unmarshal([]byte(row.ResponseHeadersJson), &headers); err != nil {
			return nil, err
		}
	}
	body, err := e.Cipher.DecryptForUser(ctx, req.UserID, recordID, IdempotencyResponsePurpose, string(row.ResponseBody))
	if err != nil {
		return nil, NewProblemWithContext(ctx, http.StatusConflict, "idempotency_response_unavailable", "The request completed, but its saved response could not be recovered")
	}
	return &IdempotencyReplay{
		Status:  int(row.ResponseStatus),
		Headers: headers,
		Body:    body,
	}, nil
}

// Remember prunes any expired record for req.Key and inserts the encrypted
// response and (optionally sealed) request hash inside the caller's transaction.
func (e IdempotencyEngine) Remember(ctx context.Context, q *sqlcgen.Queries, req RememberRequest) error {
	if req.Key.Key == "" {
		return nil
	}
	if e.Cipher == nil {
		return errors.New("httpx: idempotency cipher unavailable")
	}
	now := e.now()
	nowStr := formatTimestamp(now)
	ttl := req.TTL
	if ttl <= 0 {
		ttl = IdempotencyTTL
	}
	headersJSON := "{}"
	if req.Headers != nil {
		encoded, err := json.Marshal(req.Headers)
		if err != nil {
			return err
		}
		headersJSON = string(encoded)
	}
	recordID := req.Key.RecordID()
	sealedBody, err := e.Cipher.EncryptWithExistingUserDEK(ctx, req.UserID, recordID, IdempotencyResponsePurpose, req.Body)
	if err != nil {
		return err
	}
	// A bare request digest can serve as an offline password verifier when the
	// other fields are known. Seal digests for secret inputs.
	storedHash := req.RequestHash
	if req.ProtectRequestHash {
		encrypted, err := e.Cipher.EncryptWithExistingUserDEK(ctx, req.UserID, recordID, IdempotencyRequestHashPurpose, []byte(req.RequestHash))
		if err != nil {
			return err
		}
		storedHash = SealedRequestHashPrefix + encrypted
	}
	if err := q.DeleteExpiredIdempotencyKey(ctx, sqlcgen.DeleteExpiredIdempotencyKeyParams{
		WorkspaceID: req.Key.WorkspaceID,
		Method:      req.Key.Method,
		Path:        req.Key.Path,
		Key:         req.Key.Key,
		ExpiresAt:   nowStr,
	}); err != nil {
		return err
	}
	return q.InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
		WorkspaceID:         req.Key.WorkspaceID,
		Method:              req.Key.Method,
		Path:                req.Key.Path,
		Key:                 req.Key.Key,
		RequestHash:         storedHash,
		ResponseStatus:      int64(req.Status),
		ResponseHeadersJson: headersJSON,
		ResponseBody:        []byte(sealedBody),
		CreatedAt:           nowStr,
		ExpiresAt:           formatTimestamp(now.Add(ttl)),
	})
}

// UpdateResponse re-encrypts and replaces the cached response status, headers,
// and body for an existing idempotency key (for example, to include post-commit
// incoming wikilink rewrite summaries once they finish under the workspace lock).
func (e IdempotencyEngine) UpdateResponse(ctx context.Context, q *sqlcgen.Queries, req RememberRequest) error {
	if req.Key.Key == "" {
		return nil
	}
	if e.Cipher == nil {
		return errors.New("httpx: idempotency cipher unavailable")
	}
	headersJSON := "{}"
	if req.Headers != nil {
		encoded, err := json.Marshal(req.Headers)
		if err != nil {
			return err
		}
		headersJSON = string(encoded)
	}
	recordID := req.Key.RecordID()
	sealedBody, err := e.Cipher.EncryptWithExistingUserDEK(ctx, req.UserID, recordID, IdempotencyResponsePurpose, req.Body)
	if err != nil {
		return err
	}
	return q.UpdateIdempotencyKeyResponse(ctx, sqlcgen.UpdateIdempotencyKeyResponseParams{
		ResponseStatus:      int64(req.Status),
		ResponseHeadersJson: headersJSON,
		ResponseBody:        []byte(sealedBody),
		WorkspaceID:         req.Key.WorkspaceID,
		Method:              req.Key.Method,
		Path:                req.Key.Path,
		Key:                 req.Key.Key,
	})
}

// WriteTxFunc runs fn inside a single SQLite write transaction.
type WriteTxFunc func(ctx context.Context, fn func(context.Context, *sqlcgen.Queries) error) error

// TransactionalCreationConfig wires Huma's TransactionalCreation middleware
// without coupling httpx to domain services.
type TransactionalCreationConfig struct {
	// PreCheck runs after principal extraction and before body reading or
	// transaction start (e.g. step-up AuthKind and dependency availability).
	PreCheck func(ctx context.Context, principal *authctx.Principal) *Problem

	// Cipher resolves the per-user AEAD cipher for the request.
	Cipher func() IdempotencyCipher

	// Clock supplies the current time for expiry checks and TTL computation.
	Clock clock.Clock

	// WriteTx resolves the transactional runner for workspaceID. Returning nil
	// produces HTTP 503 storage_unavailable.
	WriteTx func(workspaceID string) WriteTxFunc

	// ReadQueries supplies a read-only sqlcgen.Queries handle used to check for
	// an existing idempotency replay before running BeforeTx.
	ReadQueries func() *sqlcgen.Queries

	// BeforeTx runs after reading the request body and strictly before WriteTx
	// opens, and only when no live idempotency replay matched in ReadQueries.
	// Returning a non-nil context replaces ctx for WriteTx and the handler.
	BeforeTx func(ctx context.Context, principal *authctx.Principal, r *http.Request, rawBody []byte) (context.Context, error)

	// AuthorizeReplay runs on a live idempotency hit before verifying the hash
	// or decrypting the cached response.
	AuthorizeReplay func(ctx context.Context, q *sqlcgen.Queries, principal *authctx.Principal) error

	// AuthorizeReplayRequest, when set, runs instead of AuthorizeReplay and
	// receives the HTTP request and raw body (for example, conditional step-up).
	AuthorizeReplayRequest func(ctx context.Context, q *sqlcgen.Queries, principal *authctx.Principal, r *http.Request, rawBody []byte) error

	// AuthorizeMutation runs before invoking the handler for a new creation.
	AuthorizeMutation func(ctx context.Context, q *sqlcgen.Queries, principal *authctx.Principal) error

	// AuthorizeMutationRequest, when set, runs instead of AuthorizeMutation and
	// receives the HTTP request and raw body.
	AuthorizeMutationRequest func(ctx context.Context, q *sqlcgen.Queries, principal *authctx.Principal, r *http.Request, rawBody []byte) error

	// MapError translates unexpected non-Problem errors returned from BeforeTx or
	// the transaction (such as authorization or database errors) into a Problem.
	MapError func(ctx context.Context, err error) *Problem

	// ProtectRequestHash seals the request SHA-256 digest with SealedRequestHashPrefix.
	ProtectRequestHash bool
}

var errCreationRejected = errors.New("creation rejected")

// TransactionalCreation returns a Huma middleware that runs a creation handler
// and its idempotency persistence inside a single write transaction. The
// mutation and encrypted success response commit together before any bytes are
// sent; non-2xx responses roll the transaction back.
func TransactionalCreation(cfg TransactionalCreationConfig) func(huma.Context, func(huma.Context)) {
	return func(hc huma.Context, next func(huma.Context)) {
		r, w := humachi.Unwrap(hc)
		ctx := hc.Context()

		principal, err := RequirePrincipal(ctx)
		if err != nil {
			WriteProblem(w, r, err.(*Problem))
			return
		}
		if cfg.PreCheck != nil {
			if prob := cfg.PreCheck(ctx, principal); prob != nil {
				WriteProblem(w, r, prob)
				return
			}
		}
		var cipher IdempotencyCipher
		if cfg.Cipher != nil {
			cipher = cfg.Cipher()
		}
		if cipher == nil {
			WriteProblem(w, r, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "storage unavailable"))
			return
		}

		key, valid := ParseIdempotencyKey(r.Header.Values("Idempotency-Key"))
		if !valid {
			WriteProblem(w, r, NewProblem(http.StatusUnprocessableEntity, "invalid_idempotency_key", "supply one Idempotency-Key in UUID format"))
			return
		}

		if hc.Operation().BodyReadTimeout > 0 {
			_ = hc.SetReadDeadline(time.Now().Add(hc.Operation().BodyReadTimeout))
		}
		var raw []byte
		if r.Body != nil {
			if maxBytes := hc.Operation().MaxBodyBytes; maxBytes > 0 {
				r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
			}
			raw, err = io.ReadAll(r.Body)
			_ = r.Body.Close()
		}
		_ = hc.SetReadDeadline(time.Time{})
		if err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				WriteProblem(w, r, NewProblem(http.StatusRequestEntityTooLarge, "body_too_large", err.Error()))
			} else {
				WriteProblem(w, r, NewProblem(http.StatusBadRequest, "invalid_body", "could not read request body"))
			}
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(raw))
		digest := sha256.Sum256(raw)
		hash := hex.EncodeToString(digest[:])

		var write WriteTxFunc
		if cfg.WriteTx != nil {
			write = cfg.WriteTx(principal.WorkspaceID)
		}
		if write == nil {
			WriteProblem(w, r, NewProblem(http.StatusServiceUnavailable, "storage_unavailable", "storage unavailable"))
			return
		}

		engine := IdempotencyEngine{Cipher: cipher, Clock: cfg.Clock}
		cacheKey := IdempotencyKey{
			WorkspaceID: principal.WorkspaceID,
			Method:      r.Method,
			Path:        r.URL.Path,
			Key:         key,
		}

		writeErr := func(err error) {
			var problem *Problem
			switch {
			case errors.As(err, &problem):
				WriteProblem(w, r, problem)
			case cfg.MapError != nil:
				WriteProblem(w, r, cfg.MapError(ctx, err))
			default:
				WriteProblem(w, r, NewProblemWithContext(ctx, http.StatusInternalServerError, "internal_error", "an internal error occurred"))
			}
		}

		hasReplayAuth := cfg.AuthorizeReplayRequest != nil || cfg.AuthorizeReplay != nil
		authorizeReplay := func(ctx context.Context, q *sqlcgen.Queries) error {
			if cfg.AuthorizeReplayRequest != nil {
				return cfg.AuthorizeReplayRequest(ctx, q, principal, r, raw)
			}
			if cfg.AuthorizeReplay != nil {
				return cfg.AuthorizeReplay(ctx, q, principal)
			}
			return nil
		}
		authorizeMutation := func(ctx context.Context, q *sqlcgen.Queries) error {
			if cfg.AuthorizeMutationRequest != nil {
				return cfg.AuthorizeMutationRequest(ctx, q, principal, r, raw)
			}
			if cfg.AuthorizeMutation != nil {
				return cfg.AuthorizeMutation(ctx, q, principal)
			}
			return nil
		}

		if cfg.BeforeTx != nil {
			if key != "" && cfg.ReadQueries != nil {
				if rq := cfg.ReadQueries(); rq != nil {
					var beforeVerify func(context.Context) error
					if hasReplayAuth {
						beforeVerify = func(ctx context.Context) error {
							return authorizeReplay(ctx, rq)
						}
					}
					loaded, err := engine.LoadReplay(ctx, rq, ReplayRequest{
						UserID:       principal.UserID,
						Key:          cacheKey,
						RequestHash:  hash,
						BeforeVerify: beforeVerify,
					})
					if err != nil {
						writeErr(err)
						return
					}
					if loaded != nil {
						writeCreationResponse(w, loaded.Status, loaded.Headers, loaded.Body)
						return
					}
				}
			}
			nextCtx, err := cfg.BeforeTx(ctx, principal, r, raw)
			if err != nil {
				writeErr(err)
				return
			}
			if nextCtx != nil {
				ctx = nextCtx
			}
		}

		var response *creationResponse
		var replay *IdempotencyReplay
		err = write(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if key != "" {
				var beforeVerify func(context.Context) error
				if hasReplayAuth {
					beforeVerify = func(ctx context.Context) error {
						return authorizeReplay(ctx, q)
					}
				}
				loaded, err := engine.LoadReplay(ctx, q, ReplayRequest{
					UserID:       principal.UserID,
					Key:          cacheKey,
					RequestHash:  hash,
					BeforeVerify: beforeVerify,
				})
				if err != nil {
					return err
				}
				if loaded != nil {
					replay = loaded
					return nil
				}
			}
			if err := authorizeMutation(ctx, q); err != nil {
				return err
			}
			response = &creationResponse{headers: make(http.Header), status: http.StatusOK}
			next(humachi.NewContext(hc.Operation(), r.WithContext(WithCreationTx(ctx, q)), response))
			if response.status < 200 || response.status >= 300 {
				return errCreationRejected
			}
			if key == "" {
				return nil
			}
			return engine.Remember(ctx, q, RememberRequest{
				UserID:             principal.UserID,
				Key:                cacheKey,
				RequestHash:        hash,
				ProtectRequestHash: cfg.ProtectRequestHash,
				Status:             response.status,
				Headers:            response.headers,
				Body:               response.body.Bytes(),
			})
		})

		switch {
		case err != nil && !errors.Is(err, errCreationRejected):
			writeErr(err)
		case replay != nil:
			writeCreationResponse(w, replay.Status, replay.Headers, replay.Body)
		default:
			writeCreationResponse(w, response.status, response.headers, response.body.Bytes())
		}
	}
}

func formatTimestamp(t time.Time) string {
	return t.UTC().Format(timestampFormat)
}

type creationResponse struct {
	headers http.Header
	status  int
	body    bytes.Buffer
}

func (r *creationResponse) Header() http.Header         { return r.headers }
func (r *creationResponse) WriteHeader(status int)      { r.status = status }
func (r *creationResponse) Write(p []byte) (int, error) { return r.body.Write(p) }

func writeCreationResponse(w http.ResponseWriter, status int, headers http.Header, body []byte) {
	for name, values := range headers {
		for _, value := range values {
			w.Header().Add(name, value)
		}
	}
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

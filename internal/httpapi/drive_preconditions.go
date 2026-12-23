package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"slices"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

type driveMutationReplayEnvelope[T any] struct {
	JobID     string `json:"job_id,omitempty"`
	Immediate *T     `json:"immediate,omitempty"`
}

func driveMutationHeadersMiddleware(api huma.API, allowIfMatch bool) func(huma.Context, func(huma.Context)) {
	return func(hc huma.Context, next func(huma.Context)) {
		r, _ := humachi.Unwrap(hc)
		if r != nil {
			if _, valid := httpx.ParseIdempotencyKey(r.Header.Values("Idempotency-Key")); !valid {
				p := NewProblem(http.StatusUnprocessableEntity, "invalid_idempotency_key", "Supply one Idempotency-Key in UUID format.")
				p.RequestID = logging.RequestIDFromContext(hc.Context())
				_ = huma.WriteErr(api, hc, p.Status, p.Detail, p)
				return
			}
			if allowIfMatch {
				match := r.Header.Values("If-Match")
				if len(match) > 0 && (len(match) != 1 || !strongUploadETag(match[0])) {
					p := NewProblem(http.StatusUnprocessableEntity, "invalid_if_match", "Supply one strong ETag.")
					p.RequestID = logging.RequestIDFromContext(hc.Context())
					_ = huma.WriteErr(api, hc, p.Status, p.Detail, p)
					return
				}
			}
		}
		next(hc)
	}
}

func validateExpectedWriteETags(ctx context.Context, itemIDs []string, expected map[string]string) *Problem {
	if len(expected) == 0 {
		return nil
	}
	allowed := make(map[string]struct{}, len(itemIDs))
	for _, id := range itemIDs {
		allowed[id] = struct{}{}
	}
	keys := make([]string, 0, len(expected))
	for k := range expected {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, itemID := range keys {
		if _, ok := allowed[itemID]; !ok {
			return httpx.NewProblemWithContext(ctx, http.StatusUnprocessableEntity, "invalid_expected_write_etag", "Every expected_write_etag key must match an item in item_ids.")
		}
		if !strongUploadETag(expected[itemID]) {
			return httpx.NewProblemWithContext(ctx, http.StatusUnprocessableEntity, "invalid_if_match", "Supply one strong ETag per expected_write_etag entry.")
		}
	}
	return nil
}

func nonEmptyStringMap(m map[string]string) map[string]string {
	if len(m) == 0 {
		return nil
	}
	return m
}

func driveMutationIdempotencyOptions[T any](
	ctx context.Context,
	deps Dependencies,
	principal *authctx.Principal,
	method, path, rawKey string,
	requestPayload any,
	successStatus int,
	reuseDetail string,
) (drive.MutationOptions[T], error) {
	var opts drive.MutationOptions[T]
	if rawKey == "" {
		return opts, nil
	}
	idemKey, valid := httpx.ParseIdempotencyKey([]string{rawKey})
	if !valid {
		return opts, httpx.NewProblemWithContext(ctx, http.StatusUnprocessableEntity, "invalid_idempotency_key", "Supply one Idempotency-Key in UUID format.")
	}
	accounts, err := availableAuth(deps)
	if err != nil {
		return opts, err
	}
	if deps.Store == nil || deps.Store() == nil || deps.Crypto == nil || deps.Crypto() == nil {
		return opts, httpx.NewProblemWithContext(ctx, http.StatusServiceUnavailable, "storage_unavailable", "Drive storage is unavailable.")
	}
	encodedReq, err := json.Marshal(requestPayload)
	if err != nil {
		return opts, err
	}
	sum := sha256.Sum256(encodedReq)
	requestHash := hex.EncodeToString(sum[:])
	cacheKey := httpx.IdempotencyKey{
		WorkspaceID: principal.WorkspaceID,
		Method:      method,
		Path:        path,
		Key:         idemKey,
	}
	store := deps.Store()
	engine := idempotencyEngine(deps)

	opts.Before = func(ctx context.Context) (*drive.MutationOutcome[T], error) {
		replay, err := engine.LoadReplay(ctx, store.Queries(), httpx.ReplayRequest{
			UserID:      principal.UserID,
			Key:         cacheKey,
			RequestHash: requestHash,
			ReuseDetail: reuseDetail,
			BeforeVerify: func(ctx context.Context) error {
				if err := accounts.AuthorizeMutation(ctx, store.Queries(), principal, false, false); err != nil {
					return mapAuthError(ctx, deps.Logger, err)
				}
				return nil
			},
		})
		if err != nil || replay == nil {
			return nil, err
		}
		var env driveMutationReplayEnvelope[T]
		if err := json.Unmarshal(replay.Body, &env); err != nil {
			return nil, httpx.NewProblemWithContext(ctx, http.StatusConflict, "idempotency_response_unavailable", "The request completed, but its saved response could not be recovered.")
		}
		if env.JobID != "" {
			return &drive.MutationOutcome[T]{JobID: env.JobID}, nil
		}
		if env.Immediate != nil {
			return &drive.MutationOutcome[T]{Immediate: *env.Immediate}, nil
		}
		return &drive.MutationOutcome[T]{}, nil
	}

	buildRememberReq := func(outcome drive.MutationOutcome[T]) (httpx.RememberRequest, error) {
		var (
			status  int
			headers http.Header
			env     driveMutationReplayEnvelope[T]
		)
		if outcome.Queued() {
			status = http.StatusAccepted
			headers = http.Header{"Location": {"/api/v1/jobs/" + outcome.JobID}}
			env.JobID = outcome.JobID
		} else {
			status = successStatus
			imm := outcome.Immediate
			env.Immediate = &imm
		}
		raw, err := json.Marshal(env)
		if err != nil {
			return httpx.RememberRequest{}, err
		}
		return httpx.RememberRequest{
			UserID:             principal.UserID,
			Key:                cacheKey,
			RequestHash:        requestHash,
			ProtectRequestHash: true,
			Status:             status,
			Headers:            headers,
			Body:               raw,
		}, nil
	}

	opts.Remember = func(ctx context.Context, q *sqlcgen.Queries, outcome drive.MutationOutcome[T]) error {
		req, err := buildRememberReq(outcome)
		if err != nil {
			return err
		}
		return engine.Remember(ctx, q, req)
	}

	opts.UpdateRemember = func(ctx context.Context, q *sqlcgen.Queries, outcome drive.MutationOutcome[T]) error {
		req, err := buildRememberReq(outcome)
		if err != nil {
			return err
		}
		return engine.UpdateResponse(ctx, q, req)
	}

	return opts, nil
}

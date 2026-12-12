package httpx_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

func TestProblemSerializationAndWriteProblem(t *testing.T) {
	t.Parallel()

	t.Run("DefaultCodeForStatus", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			status int
			want   string
		}{
			{http.StatusBadRequest, "bad_request"},
			{http.StatusUnauthorized, "unauthenticated"},
			{http.StatusForbidden, "forbidden"},
			{http.StatusNotFound, "not_found"},
			{http.StatusMethodNotAllowed, "method_not_allowed"},
			{http.StatusConflict, "conflict"},
			{http.StatusGone, "gone"},
			{http.StatusPreconditionFailed, "version_conflict"},
			{http.StatusUnprocessableEntity, "validation_failed"},
			{http.StatusPreconditionRequired, "precondition_required"},
			{http.StatusTooManyRequests, "rate_limited"},
			{http.StatusServiceUnavailable, "service_unavailable"},
			{http.StatusInternalServerError, "internal_error"},
			{http.StatusBadGateway, "internal_error"},
			{http.StatusTeapot, "http_418"},
		}
		for _, tc := range cases {
			if got := httpx.DefaultCodeForStatus(tc.status); got != tc.want {
				t.Errorf("DefaultCodeForStatus(%d) = %q, want %q", tc.status, got, tc.want)
			}
		}
	})

	t.Run("MarshalJSON", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name        string
			problem     *httpx.Problem
			wantFields  map[string]any
			absentKeys  []string
			wantErrText string
		}{
			{
				name:    "plain problem without extensions",
				problem: httpx.NewProblem(http.StatusNotFound, "", "item missing"),
				wantFields: map[string]any{
					"type":   "urn:outpost:error:not_found",
					"title":  "Not Found",
					"status": float64(404),
					"detail": "item missing",
					"code":   "not_found",
				},
				absentKeys:  []string{"request_id", "errors", "Extensions", "Headers"},
				wantErrText: "item missing",
			},
			{
				name: "problem with extensions and field errors",
				problem: func() *httpx.Problem {
					p := httpx.NewProblem(http.StatusPreconditionFailed, "version_conflict", "stale etag").
						WithExtension("current_etag", `"abc"`).
						WithExtension("status", 999). // standard fields must win over colliding extensions
						WithHeader("ETag", `"abc"`)
					p.RequestID = "req_123"
					p.Errors = []httpx.FieldError{{Location: "header.If-Match", Message: "mismatch", Code: "stale"}}
					return p
				}(),
				wantFields: map[string]any{
					"type":         "urn:outpost:error:version_conflict",
					"title":        "Precondition Failed",
					"status":       float64(412),
					"detail":       "stale etag",
					"request_id":   "req_123",
					"code":         "version_conflict",
					"current_etag": `"abc"`,
				},
				absentKeys:  []string{"Extensions", "Headers"},
				wantErrText: "stale etag",
			},
			{
				name:    "empty detail falls back to title for Error()",
				problem: httpx.NewProblem(http.StatusForbidden, "forbidden", ""),
				wantFields: map[string]any{
					"type":   "urn:outpost:error:forbidden",
					"title":  "Forbidden",
					"status": float64(403),
					"code":   "forbidden",
				},
				absentKeys:  []string{"detail", "request_id", "errors"},
				wantErrText: "Forbidden",
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				if got := tc.problem.Error(); got != tc.wantErrText {
					t.Fatalf("Error() = %q, want %q", got, tc.wantErrText)
				}
				if got := tc.problem.ContentType("application/json"); got != httpx.ProblemContentType {
					t.Fatalf("ContentType() = %q, want %q", got, httpx.ProblemContentType)
				}
				if got := tc.problem.GetStatus(); got != tc.problem.Status {
					t.Fatalf("GetStatus() = %d, want %d", got, tc.problem.Status)
				}

				raw, err := json.Marshal(tc.problem)
				if err != nil {
					t.Fatalf("json.Marshal: %v", err)
				}
				var decoded map[string]any
				if err := json.Unmarshal(raw, &decoded); err != nil {
					t.Fatalf("json.Unmarshal: %v", err)
				}
				for k, want := range tc.wantFields {
					if got := decoded[k]; got != want {
						t.Errorf("json[%q] = %#v, want %#v (raw=%s)", k, got, want, raw)
					}
				}
				for _, k := range tc.absentKeys {
					if _, exists := decoded[k]; exists {
						t.Errorf("unexpected json key %q present in %s", k, raw)
					}
				}
			})
		}
	})

	t.Run("WriteProblem", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name        string
			problem     *httpx.Problem
			wantStatus  int
			wantCode    string
			wantHeaders map[string]string
		}{
			{
				name:       "nil problem writes 500 internal_error",
				problem:    nil,
				wantStatus: http.StatusInternalServerError,
				wantCode:   "internal_error",
			},
			{
				name:       "zero status defaults to 500",
				problem:    &httpx.Problem{},
				wantStatus: http.StatusInternalServerError,
				wantCode:   "internal_error",
			},
			{
				name:       "custom headers and request id preserved",
				problem:    httpx.NewProblem(http.StatusTooManyRequests, "rate_limited", "slow down").WithHeader("Retry-After", "30"),
				wantStatus: http.StatusTooManyRequests,
				wantCode:   "rate_limited",
				wantHeaders: map[string]string{
					"Retry-After": "30",
				},
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				var rec *httptest.ResponseRecorder
				h := logging.RequestIDMiddleware(nil, nil)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					httpx.WriteProblem(w, r, tc.problem)
				}))
				rec = httptest.NewRecorder()
				req := httptest.NewRequest(http.MethodGet, "/api/v1/test", nil)
				h.ServeHTTP(rec, req)

				if rec.Code != tc.wantStatus {
					t.Fatalf("status = %d, want %d", rec.Code, tc.wantStatus)
				}
				if ct := rec.Header().Get("Content-Type"); ct != httpx.ProblemContentType {
					t.Fatalf("Content-Type = %q, want %q", ct, httpx.ProblemContentType)
				}
				if nosniff := rec.Header().Get("X-Content-Type-Options"); nosniff != "nosniff" {
					t.Fatalf("X-Content-Type-Options = %q, want nosniff", nosniff)
				}
				for k, want := range tc.wantHeaders {
					if got := rec.Header().Get(k); got != want {
						t.Errorf("header %q = %q, want %q", k, got, want)
					}
				}
				var got httpx.Problem
				if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
					t.Fatalf("decode problem: %v", err)
				}
				if got.Code != tc.wantCode {
					t.Errorf("code = %q, want %q", got.Code, tc.wantCode)
				}
				if got.RequestID == "" {
					t.Errorf("expected request_id populated from middleware context")
				}
			})
		}
	})
}

func TestHumaErrorHooks(t *testing.T) {
	httpx.ConfigureHumaErrors()

	existing := httpx.NewProblem(http.StatusConflict, "already_exists", "duplicate").
		WithExtension("existing_name", "report.pdf").
		WithHeader("ETag", `"v1"`)

	cases := []struct {
		name       string
		requestID  string
		status     int
		msg        string
		errs       []error
		wantStatus int
		wantCode   string
		wantDetail string
		wantReqID  string
		wantErrLen int
		wantHeader string
	}{
		{
			name:       "422 validation with huma.ErrorDetail",
			requestID:  "req_val",
			status:     http.StatusUnprocessableEntity,
			msg:        "validation failed",
			errs:       []error{&huma.ErrorDetail{Location: "body.email", Message: "invalid email"}},
			wantStatus: http.StatusUnprocessableEntity,
			wantCode:   "validation_failed",
			wantDetail: "validation failed",
			wantReqID:  "req_val",
			wantErrLen: 1,
		},
		{
			name:       "400 with plain error includes FieldError",
			requestID:  "req_bad",
			status:     http.StatusBadRequest,
			msg:        "bad input",
			errs:       []error{errors.New("unexpected EOF")},
			wantStatus: http.StatusBadRequest,
			wantCode:   "bad_request",
			wantDetail: "bad input",
			wantReqID:  "req_bad",
			wantErrLen: 1,
		},
		{
			name:       "500 redacts internal message and drops underlying errors",
			requestID:  "req_500",
			status:     http.StatusInternalServerError,
			msg:        "sqlite constraint violation on secret_table",
			errs:       []error{errors.New("stack trace detail")},
			wantStatus: http.StatusInternalServerError,
			wantCode:   "internal_error",
			wantDetail: "an internal error occurred",
			wantReqID:  "req_500",
			wantErrLen: 0,
		},
		{
			name:       "existing Problem is preserved without mutating original",
			requestID:  "req_existing",
			status:     http.StatusBadRequest,
			msg:        "ignored",
			errs:       []error{existing},
			wantStatus: http.StatusConflict,
			wantCode:   "already_exists",
			wantDetail: "duplicate",
			wantReqID:  "req_existing",
			wantErrLen: 0,
			wantHeader: `"v1"`,
		},
		{
			name:       "wrapped Problem is unwrapped via errors.As",
			requestID:  "req_wrapped",
			status:     http.StatusInternalServerError,
			msg:        "ignored",
			errs:       []error{fmt.Errorf("wrap: %w", existing)},
			wantStatus: http.StatusConflict,
			wantCode:   "already_exists",
			wantDetail: "duplicate",
			wantReqID:  "req_wrapped",
			wantErrLen: 0,
			wantHeader: `"v1"`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			statusErr := httpx.BuildHumaProblem(tc.requestID, tc.status, tc.msg, tc.errs...)
			p, ok := statusErr.(*httpx.Problem)
			if !ok {
				t.Fatalf("expected *httpx.Problem, got %T", statusErr)
			}
			if p.Status != tc.wantStatus || p.Code != tc.wantCode || p.Detail != tc.wantDetail {
				t.Fatalf("got (%d, %q, %q), want (%d, %q, %q)", p.Status, p.Code, p.Detail, tc.wantStatus, tc.wantCode, tc.wantDetail)
			}
			if p.RequestID != tc.wantReqID {
				t.Errorf("RequestID = %q, want %q", p.RequestID, tc.wantReqID)
			}
			if len(p.Errors) != tc.wantErrLen {
				t.Errorf("len(Errors) = %d, want %d", len(p.Errors), tc.wantErrLen)
			}
			if tc.wantHeader != "" && p.GetHeaders().Get("ETag") != tc.wantHeader {
				t.Errorf("ETag header = %q, want %q", p.GetHeaders().Get("ETag"), tc.wantHeader)
			}
		})
	}
	if existing.RequestID != "" {
		t.Errorf("existing Problem was mutated: RequestID = %q", existing.RequestID)
	}

	// Verify installed global Huma hooks work end-to-end on a real Huma route.
	root := chi.NewRouter()
	root.Use(logging.RequestIDMiddleware(nil, nil))
	cfg := huma.DefaultConfig("Test", "1.0.0")
	cfg.CreateHooks = nil
	cfg.Transformers = nil
	api := humachi.New(root, cfg)

	type sampleInput struct {
		Body struct {
			Count int `json:"count" minimum:"1"`
		}
	}
	huma.Register(api, huma.Operation{
		OperationID: "testHook",
		Method:      http.MethodPost,
		Path:        "/test-hook",
	}, func(_ context.Context, _ *sampleInput) (*struct{}, error) {
		return nil, errors.New("db password leak")
	})

	// Trigger Huma 422 validation error via installed NewErrorWithContext.
	rec422 := httptest.NewRecorder()
	req422 := httptest.NewRequest(http.MethodPost, "/test-hook", strings.NewReader(`{"count":0}`))
	req422.Header.Set("Content-Type", "application/json")
	root.ServeHTTP(rec422, req422)
	if rec422.Code != http.StatusUnprocessableEntity {
		t.Fatalf("validation status = %d, want 422 (body=%s)", rec422.Code, rec422.Body.String())
	}
	if ct := rec422.Header().Get("Content-Type"); ct != httpx.ProblemContentType {
		t.Fatalf("validation Content-Type = %q, want %q", ct, httpx.ProblemContentType)
	}
	var prob422 httpx.Problem
	if err := json.Unmarshal(rec422.Body.Bytes(), &prob422); err != nil {
		t.Fatalf("unmarshal 422: %v", err)
	}
	if prob422.Code != "validation_failed" || prob422.RequestID == "" || len(prob422.Errors) == 0 {
		t.Fatalf("unexpected 422 problem: %+v", prob422)
	}

	// Trigger handler 500 error and ensure internal detail is redacted.
	rec500 := httptest.NewRecorder()
	req500 := httptest.NewRequest(http.MethodPost, "/test-hook", strings.NewReader(`{"count":5}`))
	req500.Header.Set("Content-Type", "application/json")
	root.ServeHTTP(rec500, req500)
	if rec500.Code != http.StatusInternalServerError {
		t.Fatalf("500 status = %d, want 500", rec500.Code)
	}
	if strings.Contains(rec500.Body.String(), "db password leak") {
		t.Fatalf("500 response leaked internal error: %s", rec500.Body.String())
	}
}

func TestHumaHelpersAndTrustedProxy(t *testing.T) {
	t.Parallel()

	t.Run("RequirePrincipal", func(t *testing.T) {
		t.Parallel()
		if _, err := httpx.RequirePrincipal(context.Background()); err == nil {
			t.Fatal("expected error when principal missing")
		} else {
			var prob *httpx.Problem
			if !errors.As(err, &prob) || prob.Status != http.StatusUnauthorized || prob.Code != "unauthenticated" {
				t.Fatalf("unexpected error: %v", err)
			}
		}

		want := &authctx.Principal{UserID: "usr_1", WorkspaceID: "ws_1"}
		ctx := authctx.WithPrincipal(context.Background(), want)
		got, err := httpx.RequirePrincipal(ctx)
		if err != nil || got != want {
			t.Fatalf("RequirePrincipal = (%v, %v), want (%v, nil)", got, err, want)
		}
	})

	t.Run("OpenAPIHelpersAndETag", func(t *testing.T) {
		t.Parallel()
		oas := &huma.OpenAPI{Components: &huma.Components{Schemas: huma.NewMapRegistry("#/components/schemas/", huma.DefaultSchemaNamer)}}
		httpx.RegisterSecuritySchemes(oas)
		if oas.Components.SecuritySchemes["hostSessionCookie"] == nil || oas.Components.SecuritySchemes["sessionCookie"] == nil || oas.Components.SecuritySchemes["oauthBearer"] == nil {
			t.Fatalf("security schemes not registered: %+v", oas.Components.SecuritySchemes)
		}
		if oas.Components.SecuritySchemes["hostSessionCookie"].Name != "__Host-outpost_session" {
			t.Fatalf("hostSessionCookie name = %q", oas.Components.SecuritySchemes["hostSessionCookie"].Name)
		}
		if oas.Components.SecuritySchemes["sessionCookie"].Name != "outpost_session" {
			t.Fatalf("sessionCookie name = %q", oas.Components.SecuritySchemes["sessionCookie"].Name)
		}

		type widget struct {
			ID string `json:"id"`
		}
		ref := httpx.RegisterNamedSchema[widget](oas.Components.Schemas, "Widget")
		if ref.Ref != "#/components/schemas/Widget" || oas.Components.Schemas.Map()["Widget"] == nil {
			t.Fatalf("unexpected schema registration: ref=%+v", ref)
		}

		op := httpx.AuthenticatedOperation("getWidget", http.MethodGet, "/api/v1/widgets", "Get widget", "Widgets")
		if op.OperationID != "getWidget" || op.MaxBodyBytes != 64<<10 || len(op.Security) != 3 {
			t.Fatalf("unexpected operation: %+v", op)
		}

		etag1 := httpx.ResourceETag(widget{ID: "w1"})
		etag2 := httpx.ResourceETag(widget{ID: "w2"})
		if !strings.HasPrefix(etag1, `"`) || !strings.HasSuffix(etag1, `"`) || etag1 == etag2 {
			t.Fatalf("unexpected etags: %q vs %q", etag1, etag2)
		}
	})

	t.Run("TrustedProxyMiddleware", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name        string
			remoteAddr  string
			prefixes    []netip.Prefix
			xff         string
			xfp         string
			xfh         string
			wantTrusted bool
			wantIP      string
			wantScheme  string
			wantHost    string
		}{
			{
				name:        "untrusted peer ignores forwarded headers",
				remoteAddr:  "198.51.100.10:1234",
				prefixes:    []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")},
				xff:         "203.0.113.5",
				xfp:         "https",
				xfh:         "evil.example",
				wantTrusted: false,
				wantIP:      "198.51.100.10",
				wantScheme:  "http",
				wantHost:    "origin.local",
			},
			{
				name:        "trusted peer picks right-most untrusted XFF hop",
				remoteAddr:  "10.0.0.2:443",
				prefixes:    []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")},
				xff:         "198.51.100.1, 203.0.113.9, 10.0.0.5",
				xfp:         "https, http",
				xfh:         "outpost.example.com",
				wantTrusted: true,
				wantIP:      "203.0.113.9",
				wantScheme:  "https",
				wantHost:    "outpost.example.com",
			},
			{
				name:        "trusted peer rejects unsafe host and scheme",
				remoteAddr:  "10.0.0.2:443",
				prefixes:    []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")},
				xfp:         "javascript",
				xfh:         "bad/host@evil",
				wantTrusted: true,
				wantIP:      "10.0.0.2",
				wantScheme:  "http",
				wantHost:    "origin.local",
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				var got httpx.ClientInfo
				h := httpx.TrustedProxyMiddleware(func() []netip.Prefix { return tc.prefixes })(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					got = httpx.ClientInfoFromContext(r.Context())
					w.WriteHeader(http.StatusOK)
				}))
				req := httptest.NewRequest(http.MethodGet, "http://origin.local/test", nil)
				req.RemoteAddr = tc.remoteAddr
				req.Host = "origin.local"
				if tc.xff != "" {
					req.Header.Set("X-Forwarded-For", tc.xff)
				}
				if tc.xfp != "" {
					req.Header.Set("X-Forwarded-Proto", tc.xfp)
				}
				if tc.xfh != "" {
					req.Header.Set("X-Forwarded-Host", tc.xfh)
				}
				h.ServeHTTP(httptest.NewRecorder(), req)
				if got.FromTrustedProxy != tc.wantTrusted || got.IP != tc.wantIP || got.Scheme != tc.wantScheme || got.Host != tc.wantHost {
					t.Fatalf("got %+v, want trusted=%v ip=%q scheme=%q host=%q", got, tc.wantTrusted, tc.wantIP, tc.wantScheme, tc.wantHost)
				}
			})
		}

		if empty := httpx.ClientInfoFromContext(context.Background()); empty != (httpx.ClientInfo{}) {
			t.Fatalf("expected zero ClientInfo, got %+v", empty)
		}
	})
}

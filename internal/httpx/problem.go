package httpx

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const ProblemContentType = "application/problem+json"

// FieldError describes a field-level validation failure on 422 responses.
type FieldError struct {
	Location string `json:"location,omitempty" doc:"JSON/query/path location of the invalid field."`
	Message  string `json:"message" doc:"Human-readable validation message."`
	Code     string `json:"code,omitempty" doc:"Machine-readable field validation error code."`
}

// Problem is Outpost's unified RFC 9457 Problem Details payload shared across
// both Huma JSON routes and raw chi handlers.
type Problem struct {
	Type      string `json:"type" doc:"URI identifying the error class."`
	Title     string `json:"title" doc:"Short HTTP status summary."`
	Status    int    `json:"status" doc:"HTTP status code."`
	Detail    string `json:"detail,omitempty" doc:"Human-readable explanation without internal stack/SQL leaks."`
	RequestID string `json:"request_id,omitempty" doc:"Correlation ID for the failing request."`
	Code      string `json:"code" doc:"Stable snake_case machine-readable error code."`
	// Typed fields (rather than WithExtension) so Huma emits them in api/openapi.json.
	MinMobileProtocolRevision int            `json:"min_mobile_protocol_revision,omitempty" doc:"Lowest mobile protocol revision accepted by this Instance when code is app_too_old."`
	MinDriveProtocolRevision  int            `json:"min_drive_protocol_revision,omitempty" doc:"Lowest Outpost Drive protocol revision accepted by this Instance when code is app_too_old."`
	Errors                    []FieldError   `json:"errors,omitempty" doc:"Field-level validation errors for 422 responses."`
	Extensions                map[string]any `json:"-"`
	Headers                   http.Header    `json:"-"`
}

// GetHeaders satisfies huma.HeadersError so custom response headers (such as Retry-After)
// are sent alongside RFC 9457 Problem Details responses.
func (p *Problem) GetHeaders() http.Header {
	return p.Headers
}

// WithHeader attaches an HTTP response header to the Problem response.
func (p *Problem) WithHeader(key, val string) *Problem {
	if p.Headers == nil {
		p.Headers = make(http.Header)
	}
	p.Headers.Set(key, val)
	return p
}

// GetStatus satisfies huma.StatusError.
func (p *Problem) GetStatus() int {
	return p.Status
}

// Error satisfies the error interface.
func (p *Problem) Error() string {
	if p.Detail != "" {
		return p.Detail
	}
	return p.Title
}

// ContentType satisfies huma.ContentTypeFilter so Huma emits application/problem+json.
func (p *Problem) ContentType(_ string) string {
	return ProblemContentType
}

// MarshalJSON encodes standard RFC 9457 members and flattens any Extensions at
// the top level of the JSON object (e.g. current_etag on 412 responses).
func (p Problem) MarshalJSON() ([]byte, error) {
	if len(p.Extensions) == 0 {
		type plain Problem
		return json.Marshal(plain(p))
	}
	obj := make(map[string]any, 7+len(p.Extensions))
	for k, v := range p.Extensions {
		obj[k] = v
	}
	obj["type"] = p.Type
	obj["title"] = p.Title
	obj["status"] = p.Status
	if p.Detail != "" {
		obj["detail"] = p.Detail
	}
	if p.RequestID != "" {
		obj["request_id"] = p.RequestID
	}
	obj["code"] = p.Code
	if p.MinMobileProtocolRevision > 0 {
		obj["min_mobile_protocol_revision"] = p.MinMobileProtocolRevision
	}
	if p.MinDriveProtocolRevision > 0 {
		obj["min_drive_protocol_revision"] = p.MinDriveProtocolRevision
	}
	if len(p.Errors) > 0 {
		obj["errors"] = p.Errors
	}
	return json.Marshal(obj)
}

// NewProblem constructs an RFC 9457 Problem with a canonical code and type URI.
func NewProblem(status int, code, detail string) *Problem {
	if code == "" {
		code = DefaultCodeForStatus(status)
	}
	title := http.StatusText(status)
	if title == "" {
		title = "Error"
	}
	return &Problem{
		Type:   "urn:outpost:error:" + code,
		Title:  title,
		Status: status,
		Detail: detail,
		Code:   code,
	}
}

// NewProblemWithContext constructs an RFC 9457 Problem and populates RequestID
// from ctx when present.
func NewProblemWithContext(ctx context.Context, status int, code, detail string) *Problem {
	p := NewProblem(status, code, detail)
	p.RequestID = logging.RequestIDFromContext(ctx)
	return p
}

// WithExtension attaches a contextual RFC 9457 extension member.
func (p *Problem) WithExtension(key string, val any) *Problem {
	if p.Extensions == nil {
		p.Extensions = make(map[string]any)
	}
	p.Extensions[key] = val
	return p
}

// DefaultCodeForStatus maps standard HTTP status codes to stable snake_case codes.
func DefaultCodeForStatus(status int) string {
	switch status {
	case http.StatusBadRequest:
		return "bad_request"
	case http.StatusUnauthorized:
		return "unauthenticated"
	case http.StatusForbidden:
		return "forbidden"
	case http.StatusNotFound:
		return "not_found"
	case http.StatusMethodNotAllowed:
		return "method_not_allowed"
	case http.StatusConflict:
		return "conflict"
	case http.StatusGone:
		return "gone"
	case http.StatusPreconditionFailed:
		return "version_conflict"
	case http.StatusUnprocessableEntity:
		return "validation_failed"
	case http.StatusPreconditionRequired:
		return "precondition_required"
	case http.StatusTooManyRequests:
		return "rate_limited"
	case http.StatusServiceUnavailable:
		return "service_unavailable"
	default:
		if status >= 500 {
			return "internal_error"
		}
		return fmt.Sprintf("http_%d", status)
	}
}

// WriteProblem writes an RFC 9457 application/problem+json response on raw chi handlers.
func WriteProblem(w http.ResponseWriter, r *http.Request, p *Problem) {
	if p == nil {
		p = NewProblem(http.StatusInternalServerError, "internal_error", "an unexpected error occurred")
	}
	cp := *p
	if cp.RequestID == "" && r != nil {
		cp.RequestID = logging.RequestIDFromContext(r.Context())
	}
	if cp.Status == 0 {
		cp.Status = http.StatusInternalServerError
	}
	if cp.Code == "" {
		cp.Code = DefaultCodeForStatus(cp.Status)
	}
	if cp.Type == "" {
		cp.Type = "urn:outpost:error:" + cp.Code
	}
	if cp.Title == "" {
		cp.Title = http.StatusText(cp.Status)
		if cp.Title == "" {
			cp.Title = "Error"
		}
	}

	for k, vals := range cp.Headers {
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.Header().Set("Content-Type", ProblemContentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(cp.Status)
	_ = json.NewEncoder(w).Encode(cp)
}

// WriteJSON writes a JSON payload with UTF-8 content type and nosniff headers.
func WriteJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

var configureHumaErrorsOnce sync.Once

func init() {
	ConfigureHumaErrors()
}

// ConfigureHumaErrors installs Outpost's RFC 9457 Problem Details constructors
// into Huma's global error hooks once per process.
func ConfigureHumaErrors() {
	configureHumaErrorsOnce.Do(func() {
		huma.NewError = func(status int, msg string, errs ...error) huma.StatusError {
			return BuildHumaProblem("", status, msg, errs...)
		}
		huma.NewErrorWithContext = func(ctx huma.Context, status int, msg string, errs ...error) huma.StatusError {
			reqID := ""
			if ctx != nil && ctx.Context() != nil {
				reqID = logging.RequestIDFromContext(ctx.Context())
			}
			return BuildHumaProblem(reqID, status, msg, errs...)
		}
	})
}

// BuildHumaProblem translates Huma framework or handler errors into Outpost's
// RFC 9457 Problem payload, redacting internal details on 5xx responses.
func BuildHumaProblem(requestID string, status int, msg string, errs ...error) huma.StatusError {
	code := DefaultCodeForStatus(status)
	detail := msg
	if status >= http.StatusInternalServerError {
		// Never leak internal SQL/runtime errors in 5xx API responses.
		detail = "an internal error occurred"
	}

	p := NewProblem(status, code, detail)
	p.RequestID = requestID

	for _, err := range errs {
		if err == nil {
			continue
		}
		var existing *Problem
		if errors.As(err, &existing) {
			cp := *existing
			if cp.RequestID == "" {
				cp.RequestID = requestID
			}
			return &cp
		}
		var ed *huma.ErrorDetail
		if errors.As(err, &ed) {
			p.Errors = append(p.Errors, FieldError{
				Location: ed.Location,
				Message:  ed.Message,
				Code:     "invalid_value",
			})
			continue
		}
		if status < http.StatusInternalServerError {
			p.Errors = append(p.Errors, FieldError{
				Message: err.Error(),
			})
		}
	}
	return p
}

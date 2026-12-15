package logging

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

const RedactedValue = "[REDACTED]"

type ctxKey struct{}

// Options configures the structured Outpost logger.
type Options struct {
	Writer io.Writer
	Level  string      // debug, info, warn, error (default info)
	Format string      // json, text (default json)
	Tail   *TailBuffer // Optional bounded in-memory ring buffer receiving already-redacted records.
}

// ParseLevel parses a log level string into a slog.Level.
func ParseLevel(raw string) (slog.Level, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "info":
		return slog.LevelInfo, nil
	case "debug":
		return slog.LevelDebug, nil
	case "warn", "warning":
		return slog.LevelWarn, nil
	case "error":
		return slog.LevelError, nil
	default:
		return slog.LevelInfo, fmt.Errorf("invalid log level %q (expected debug, info, warn, or error)", raw)
	}
}

// New constructs a structured slog.Logger with automatic secret redaction.
func New(opts Options) (*slog.Logger, error) {
	w := opts.Writer
	if w == nil {
		w = os.Stdout
	}
	lvl, err := ParseLevel(opts.Level)
	if err != nil {
		return nil, err
	}
	hOpts := &slog.HandlerOptions{Level: lvl}

	var base slog.Handler
	switch strings.ToLower(strings.TrimSpace(opts.Format)) {
	case "", "json":
		base = slog.NewJSONHandler(w, hOpts)
	case "text":
		base = slog.NewTextHandler(w, hOpts)
	default:
		return nil, fmt.Errorf("invalid log format %q (expected json or text)", opts.Format)
	}

	if opts.Tail != nil {
		base = &teeHandler{
			primary: base,
			tail:    newTailHandler(opts.Tail),
		}
	}

	return slog.New(&redactingHandler{next: base}), nil
}

// WithRequestID returns a child context containing requestID.
func WithRequestID(ctx context.Context, requestID string) context.Context {
	return context.WithValue(ctx, ctxKey{}, requestID)
}

// RequestIDFromContext returns the request ID stored in ctx, or "".
func RequestIDFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	if v, ok := ctx.Value(ctxKey{}).(string); ok {
		return v
	}
	return ""
}

// FromContext attaches request_id from ctx to logger when present.
func FromContext(ctx context.Context, logger *slog.Logger) *slog.Logger {
	if reqID := RequestIDFromContext(ctx); reqID != "" {
		return logger.With("request_id", reqID)
	}
	return logger
}

// NewRequestID generates a fresh time-ordered request correlation ID.
func NewRequestID() string {
	u, err := uuid.NewV7()
	if err != nil {
		return "req_" + uuid.NewString()
	}
	return "req_" + u.String()
}

// RequestIDMiddleware assigns a unique request ID to every HTTP request, sets
// X-Request-Id on the response, and emits a structured completion log without
// logging raw headers or query parameters.
func RequestIDMiddleware(logger *slog.Logger, nowFn func() time.Time) func(http.Handler) http.Handler {
	if nowFn == nil {
		nowFn = time.Now
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			reqID := NewRequestID()
			ctx := WithRequestID(r.Context(), reqID)
			w.Header().Set("X-Request-Id", reqID)

			start := nowFn()
			sw := &statusWriter{ResponseWriter: w, status: http.StatusOK}
			next.ServeHTTP(sw, r.WithContext(ctx))

			if logger != nil {
				logger.InfoContext(ctx, "http request",
					"subsystem", "http",
					"request_id", reqID,
					"method", r.Method,
					"route", requestRoute(r),
					"path", requestLogPath(r.URL.Path),
					"status", sw.status,
					"bytes", sw.bytes,
					"duration_ms", nowFn().Sub(start).Milliseconds(),
				)
			}
		})
	}
}

// requestRoute names the route that served r without any value taken from the
// path: the matched chi pattern ("/api/v1/drive/items/{id}"), or a fixed name
// for the families served outside chi's routing table. The Admin log tail shows
// this in place of the raw path, which can carry a calendar name, a DAV
// resource name or a file name.
func requestRoute(r *http.Request) string {
	if rctx := chi.RouteContext(r.Context()); rctx != nil {
		if pattern := rctx.RoutePattern(); pattern != "" {
			return pattern
		}
	}
	switch p := r.URL.Path; {
	case p == "/dav" || strings.HasPrefix(p, "/dav/"):
		return "/dav/*"
	case p == "/.well-known/caldav" || p == "/.well-known/carddav":
		return p
	default:
		return "/*"
	}
}

// Share Link URLs and OAuth consent approval paths carry single-use or bearer
// tokens. Keep route names in access logs without recording the raw token.
func requestLogPath(path string) string {
	for _, prefix := range []string{"/s/", "/api/v1/public/shares/"} {
		suffix, share := strings.CutPrefix(path, prefix)
		if !share || suffix == "" {
			continue
		}
		_, operation, _ := strings.Cut(suffix, "/")
		switch operation {
		case "download", "unlock":
			return prefix + RedactedValue + "/" + operation
		default:
			return prefix + RedactedValue
		}
	}
	if suffix, ok := strings.CutPrefix(path, "/api/v1/oauth/consent/"); ok && suffix != "" {
		return "/api/v1/oauth/consent/" + RedactedValue
	}
	return path
}

type statusWriter struct {
	http.ResponseWriter
	status      int
	bytes       int
	wroteHeader bool
}

func (s *statusWriter) WriteHeader(code int) {
	if !s.wroteHeader {
		s.status = code
		s.wroteHeader = true
		s.ResponseWriter.WriteHeader(code)
	}
}

func (s *statusWriter) Write(p []byte) (int, error) {
	if !s.wroteHeader {
		s.WriteHeader(http.StatusOK)
	}
	n, err := s.ResponseWriter.Write(p)
	s.bytes += n
	return n, err
}

func (s *statusWriter) Unwrap() http.ResponseWriter {
	return s.ResponseWriter
}

var sensitiveKeySubstrings = []string{
	"password",
	"passwd",
	"secret",
	"token",
	"authorization",
	"cookie",
	"master_key",
	"masterkey",
	"api_key",
	"apikey",
	"private_key",
	"privatekey",
	"credential",
	"bearer",
	"totp",
	"recovery_code",
	"session_id",
}

func isSensitiveKey(key string) bool {
	norm := strings.ToLower(strings.TrimSpace(key))
	if norm == "" {
		return false
	}
	// Opaque MCP credential metadata fields carry only the credential kind
	// ("connection"/"token") and opaque row ID ("mcn_..."/"mkt_..."), never
	// secrets; their values still pass through sanitizeValue.
	if norm == "credential_type" || norm == "credential_id" {
		return false
	}
	for _, sub := range sensitiveKeySubstrings {
		if strings.Contains(norm, sub) {
			return true
		}
	}
	return false
}

func sanitizeValue(val slog.Value) slog.Value {
	val = val.Resolve()
	switch val.Kind() {
	case slog.KindString:
		if isSensitiveString(val.String()) {
			return slog.StringValue(RedactedValue)
		}
	case slog.KindAny:
		if err, ok := val.Any().(error); ok && err != nil && isSensitiveString(err.Error()) {
			return slog.StringValue(RedactedValue)
		}
	}
	return val
}

func isSensitiveString(s string) bool {
	lower := strings.ToLower(strings.TrimSpace(s))
	return strings.HasPrefix(lower, "bearer ") ||
		strings.HasPrefix(lower, "basic ") ||
		strings.Contains(s, "op_dav_") ||
		strings.Contains(s, "op_mcp_")
}

func redactAttr(a slog.Attr, parentSensitive bool) slog.Attr {
	if parentSensitive || isSensitiveKey(a.Key) {
		if a.Value.Kind() == slog.KindGroup {
			attrs := a.Value.Group()
			redacted := make([]slog.Attr, len(attrs))
			for i, child := range attrs {
				redacted[i] = redactAttr(child, true)
			}
			return slog.Attr{Key: a.Key, Value: slog.GroupValue(redacted...)}
		}
		return slog.String(a.Key, RedactedValue)
	}

	val := a.Value.Resolve()
	if val.Kind() == slog.KindGroup {
		attrs := val.Group()
		redacted := make([]slog.Attr, len(attrs))
		for i, child := range attrs {
			redacted[i] = redactAttr(child, false)
		}
		return slog.Attr{Key: a.Key, Value: slog.GroupValue(redacted...)}
	}
	return slog.Attr{Key: a.Key, Value: sanitizeValue(val)}
}

type redactingHandler struct {
	next           slog.Handler
	sensitiveGroup bool
}

func (h *redactingHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.next.Enabled(ctx, level)
}

func (h *redactingHandler) Handle(ctx context.Context, r slog.Record) error {
	clone := slog.NewRecord(r.Time, r.Level, r.Message, r.PC)
	r.Attrs(func(a slog.Attr) bool {
		clone.AddAttrs(redactAttr(a, h.sensitiveGroup))
		return true
	})
	return h.next.Handle(ctx, clone)
}

func (h *redactingHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	redacted := make([]slog.Attr, len(attrs))
	for i, a := range attrs {
		redacted[i] = redactAttr(a, h.sensitiveGroup)
	}
	return &redactingHandler{
		next:           h.next.WithAttrs(redacted),
		sensitiveGroup: h.sensitiveGroup,
	}
}

func (h *redactingHandler) WithGroup(name string) slog.Handler {
	return &redactingHandler{
		next:           h.next.WithGroup(name),
		sensitiveGroup: h.sensitiveGroup || isSensitiveKey(name),
	}
}

func (h *redactingHandler) tailBuffer() *TailBuffer {
	if p, ok := h.next.(tailBufferProvider); ok {
		return p.tailBuffer()
	}
	return nil
}

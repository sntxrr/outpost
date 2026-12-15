package logging_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/logging"
)

func TestLoggerRedactsSensitiveKeysAndValues(t *testing.T) {
	t.Parallel()

	var buf bytes.Buffer
	logger, err := logging.New(logging.Options{
		Writer: &buf,
		Level:  "debug",
		Format: "json",
	})
	if err != nil {
		t.Fatalf("logging.New() error = %v", err)
	}

	logger.With("master_key", "super-secret-master-key").Info("auth check",
		"password", "hunter2",
		"access_token", "tok_12345",
		"authorization", "Bearer eyJabc",
		"cookie", "outpost_session=xyz",
		"client_secret", "oidc-secret-val",
		"header_val", "Bearer leaked-bearer-token",
		"dav_val", "op_dav_abc_def",
		"mcp_val", "op_mcp_0123456789abcdef01234567_supersecretvalue",
		"mcp_err", errors.New("rejected credential op_mcp_fedcba9876543210fedcba98_errsecret"),
		"credential_type", "token",
		"credential_id", "mkt_01960000000070008000000000000001",
		"credential", "raw-credential-secret",
		"user_id", "usr_safe",
		slog.Group("oidc",
			"issuer", "https://idp.example.com",
			"client_secret", "nested-secret",
		),
		slog.Group("mcp",
			"raw_hint", "prefix op_mcp_111122223333444455556666_groupsecret suffix",
		),
	)

	raw := buf.String()
	for _, leaked := range []string{
		"super-secret-master-key",
		"hunter2",
		"tok_12345",
		"eyJabc",
		"outpost_session=xyz",
		"oidc-secret-val",
		"leaked-bearer-token",
		"op_dav_abc_def",
		"op_mcp_0123456789abcdef01234567_supersecretvalue",
		"op_mcp_fedcba9876543210fedcba98_errsecret",
		"op_mcp_111122223333444455556666_groupsecret",
		"nested-secret",
		"raw-credential-secret",
	} {
		if strings.Contains(raw, leaked) {
			t.Fatalf("log output leaked sensitive value %q: %s", leaked, raw)
		}
	}

	var parsed map[string]any
	if err := json.Unmarshal(buf.Bytes(), &parsed); err != nil {
		t.Fatalf("invalid JSON log line: %v", err)
	}
	if parsed["user_id"] != "usr_safe" {
		t.Fatalf("expected non-sensitive field user_id to survive, got %v", parsed["user_id"])
	}
	if parsed["credential_type"] != "token" {
		t.Fatalf("expected credential_type=token to survive, got %v", parsed["credential_type"])
	}
	if parsed["credential_id"] != "mkt_01960000000070008000000000000001" {
		t.Fatalf("expected opaque credential_id to survive, got %v", parsed["credential_id"])
	}
	if parsed["credential"] != logging.RedactedValue {
		t.Fatalf("expected credential=%q, got %v", logging.RedactedValue, parsed["credential"])
	}
	if parsed["password"] != logging.RedactedValue {
		t.Fatalf("expected password=%q, got %v", logging.RedactedValue, parsed["password"])
	}
	if parsed["mcp_val"] != logging.RedactedValue {
		t.Fatalf("expected mcp_val=%q, got %v", logging.RedactedValue, parsed["mcp_val"])
	}
	if parsed["mcp_err"] != logging.RedactedValue {
		t.Fatalf("expected mcp_err=%q, got %v", logging.RedactedValue, parsed["mcp_err"])
	}
	mcpMap, ok := parsed["mcp"].(map[string]any)
	if !ok || mcpMap["raw_hint"] != logging.RedactedValue {
		t.Fatalf("unexpected mcp group: %#v", parsed["mcp"])
	}
	oidcMap, ok := parsed["oidc"].(map[string]any)
	if !ok {
		t.Fatalf("expected oidc group in log, got %T", parsed["oidc"])
	}
	if oidcMap["issuer"] != "https://idp.example.com" || oidcMap["client_secret"] != logging.RedactedValue {
		t.Fatalf("unexpected oidc group: %#v", oidcMap)
	}
}

func TestRequestIDMiddlewareAttachesHeaderContextAndLogs(t *testing.T) {
	t.Parallel()

	var buf bytes.Buffer
	logger, err := logging.New(logging.Options{Writer: &buf, Level: "info", Format: "json"})
	if err != nil {
		t.Fatalf("logging.New() error = %v", err)
	}

	var seenCtxID string
	h := logging.RequestIDMiddleware(logger, nil)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenCtxID = logging.RequestIDFromContext(r.Context())
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte("ok"))
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/meta?secret=should-not-appear", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	headerID := rec.Header().Get("X-Request-Id")
	if headerID == "" || !strings.HasPrefix(headerID, "req_") {
		t.Fatalf("unexpected X-Request-Id header: %q", headerID)
	}
	if seenCtxID != headerID {
		t.Fatalf("context request_id %q != header %q", seenCtxID, headerID)
	}

	var parsed map[string]any
	if err := json.Unmarshal(buf.Bytes(), &parsed); err != nil {
		t.Fatalf("invalid JSON log: %v (%s)", err, buf.String())
	}
	if parsed["request_id"] != headerID {
		t.Fatalf("logged request_id = %v, want %q", parsed["request_id"], headerID)
	}
	if strings.Contains(buf.String(), "should-not-appear") {
		t.Fatalf("query string leaked into request log: %s", buf.String())
	}

	// OAuth consent approval path tokens are redacted in request logs.
	buf.Reset()
	consentReq := httptest.NewRequest(http.MethodGet, "/api/v1/oauth/consent/secret-approval-token-value", nil)
	consentRec := httptest.NewRecorder()
	h.ServeHTTP(consentRec, consentReq)
	if strings.Contains(buf.String(), "secret-approval-token-value") {
		t.Fatalf("OAuth consent approval token leaked into request log: %s", buf.String())
	}
	var consentLog map[string]any
	if err := json.Unmarshal(buf.Bytes(), &consentLog); err != nil {
		t.Fatalf("invalid consent JSON log: %v (%s)", err, buf.String())
	}
	if consentLog["path"] != "/api/v1/oauth/consent/"+logging.RedactedValue {
		t.Fatalf("logged consent path = %v, want /api/v1/oauth/consent/%s", consentLog["path"], logging.RedactedValue)
	}
}

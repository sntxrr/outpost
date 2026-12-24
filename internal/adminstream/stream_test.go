package adminstream_test

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

type sseFrame struct {
	ID      string
	Event   string
	Data    string
	Comment string
}

func readNextFrame(t *testing.T, br *bufio.Reader) (sseFrame, error) {
	t.Helper()
	var frame sseFrame
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return frame, err
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			if frame.Event != "" || frame.Data != "" || frame.ID != "" || frame.Comment != "" {
				return frame, nil
			}
			continue
		}
		switch {
		case strings.HasPrefix(line, ":"):
			frame.Comment = strings.TrimSpace(strings.TrimPrefix(line, ":"))
		case strings.HasPrefix(line, "id:"):
			frame.ID = strings.TrimSpace(strings.TrimPrefix(line, "id:"))
		case strings.HasPrefix(line, "event:"):
			frame.Event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			if frame.Data != "" {
				frame.Data += "\n"
			}
			frame.Data += strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		}
	}
}

func withPrincipal(p *authctx.Principal, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if p != nil {
			r = r.WithContext(authctx.WithPrincipal(r.Context(), p))
		}
		next.ServeHTTP(w, r)
	})
}

func TestAdminStreamRejectsUnauthenticatedAndNonAdmin(t *testing.T) {
	t.Parallel()

	hub := adminstream.NewHub(adminstream.HubOptions{})
	t.Cleanup(hub.Shutdown)

	// Unauthenticated -> 401
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/admin/events", nil)
	hub.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status = %d, want 401: %s", rec.Code, rec.Body.String())
	}

	// Non-Admin -> 403
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/v1/admin/events", nil)
	req = req.WithContext(authctx.WithPrincipal(req.Context(), &authctx.Principal{
		UserID:      "usr_bob",
		WorkspaceID: "ws_bob",
		TokenID:     "ses_bob",
		IsAdmin:     false,
	}))
	hub.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-admin status = %d, want 403: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "admin_required") {
		t.Fatalf("expected admin_required problem code, got %s", rec.Body.String())
	}
}

func TestAdminStreamPublishesEventsAndPingsAndShutsDownCleanly(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC))
	hub := adminstream.NewHub(adminstream.HubOptions{
		Clock:        fc,
		PingInterval: 10 * time.Second,
	})
	admin := &authctx.Principal{
		UserID:      "usr_admin",
		WorkspaceID: "ws_admin",
		TokenID:     "ses_admin",
		IsAdmin:     true,
	}
	srv := httptest.NewServer(withPrincipal(admin, hub))
	t.Cleanup(func() {
		hub.Shutdown()
		srv.Close()
	})

	resp, err := srv.Client().Get(srv.URL + "/api/v1/admin/events")
	if err != nil {
		t.Fatalf("GET admin stream: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream", ct)
	}
	if hub.ActiveConnections() != 1 {
		t.Fatalf("ActiveConnections = %d, want 1", hub.ActiveConnections())
	}

	br := bufio.NewReader(resp.Body)

	// 1. Publish a log entry via PublishLog.
	hub.PublishLog(logging.LogEntry{
		Seq:       42,
		Time:      fc.Now(),
		Level:     "warn",
		Subsystem: "mail",
		Message:   "smtp auth failed",
		Attrs:     map[string]string{"password": logging.RedactedValue},
	})
	f, err := readNextFrame(t, br)
	if err != nil {
		t.Fatalf("read log frame: %v", err)
	}
	if f.Event != adminstream.EventLogEntry || f.ID != "42" {
		t.Fatalf("unexpected log frame header: %+v", f)
	}
	var gotLog logging.LogEntry
	if err := json.Unmarshal([]byte(f.Data), &gotLog); err != nil {
		t.Fatalf("unmarshal log frame: %v", err)
	}
	if gotLog.Seq != 42 || gotLog.Subsystem != "mail" || gotLog.Attrs["password"] != logging.RedactedValue {
		t.Fatalf("unexpected log payload: %+v", gotLog)
	}

	// 2. Publish a custom event type for downstream consumers (#364/#365/#366).
	hub.Publish(adminstream.EventSystemReading, "r-1", map[string]any{"cpu_pct": 12.5})
	f, err = readNextFrame(t, br)
	if err != nil {
		t.Fatalf("read reading frame: %v", err)
	}
	if f.Event != adminstream.EventSystemReading || f.ID != "r-1" || !strings.Contains(f.Data, `"cpu_pct":12.5`) {
		t.Fatalf("unexpected reading frame: %+v", f)
	}

	// 2b. Publish an ai.status event (with backfill and download fields) and verify wire format.
	hub.Publish(adminstream.EventAIStatus, "", adminstream.AIStatusEvent{
		Reason: "download",
		Mode:   "built_in",
		State:  "running",
		Model:  "bge-small-en-v1.5-q8_0",
		Download: &adminstream.AIDownloadStatus{
			JobID:           "job_dl_1",
			ModelID:         "bge-small-en-v1.5-q8",
			Stage:           "downloading",
			BytesDownloaded: 1024,
			TotalBytes:      4096,
		},
		UpdatedAt: fc.Now().UTC(),
	})
	f, err = readNextFrame(t, br)
	if err != nil {
		t.Fatalf("read ai.status frame: %v", err)
	}
	if f.Event != adminstream.EventAIStatus {
		t.Fatalf("ai.status event = %q, want %q", f.Event, adminstream.EventAIStatus)
	}
	var gotAI adminstream.AIStatusEvent
	if err := json.Unmarshal([]byte(f.Data), &gotAI); err != nil {
		t.Fatalf("unmarshal ai.status: %v", err)
	}
	if gotAI.Reason != "download" || gotAI.Download == nil || gotAI.Download.ModelID != "bge-small-en-v1.5-q8" || gotAI.Download.BytesDownloaded != 1024 || gotAI.Download.TotalBytes != 4096 {
		t.Fatalf("unexpected ai.status payload: %+v", gotAI)
	}

	// 3. Advance fake clock to trigger keepalive ping.
	fc.Advance(10 * time.Second)
	f, err = readNextFrame(t, br)
	if err != nil {
		t.Fatalf("read ping frame: %v", err)
	}
	if f.Comment != "ping" {
		t.Fatalf("expected ping comment, got %+v", f)
	}

	// 4. Shutdown closes active stream so client hits EOF and httptest.Server.Close never hangs.
	hub.Shutdown()
	if _, err := readNextFrame(t, br); err != io.EOF {
		t.Fatalf("expected EOF after Shutdown, got err=%v", err)
	}
	if hub.ActiveConnections() != 0 {
		t.Fatalf("ActiveConnections after Shutdown = %d, want 0", hub.ActiveConnections())
	}

	// Subsequent stream open returns 503.
	resp2, err := srv.Client().Get(srv.URL + "/api/v1/admin/events")
	if err != nil {
		t.Fatalf("GET after shutdown: %v", err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("post-shutdown status = %d, want 503", resp2.StatusCode)
	}
}

func TestAdminStreamDisconnectsOnExpiryRevocationAndBackpressure(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC))
	hub := adminstream.NewHub(adminstream.HubOptions{
		Clock:        fc,
		PingInterval: time.Hour,
		BufferSize:   2,
	})
	exp := fc.Now().Add(30 * time.Second)
	admin := &authctx.Principal{
		UserID:      "usr_admin",
		WorkspaceID: "ws_admin",
		TokenID:     "ses_expiring",
		IsAdmin:     true,
		ExpiresAt:   &exp,
	}
	srv := httptest.NewServer(withPrincipal(admin, hub))
	t.Cleanup(func() {
		hub.Shutdown()
		srv.Close()
	})

	// 1. Token expiry emits auth.expired and closes.
	resp, err := srv.Client().Get(srv.URL + "/api/v1/admin/events")
	if err != nil {
		t.Fatalf("GET stream: %v", err)
	}
	br := bufio.NewReader(resp.Body)
	fc.Advance(30 * time.Second)
	f, err := readNextFrame(t, br)
	if err != nil {
		t.Fatalf("read auth.expired: %v", err)
	}
	if f.Event != adminstream.EventAuthExpired {
		t.Fatalf("event = %q, want %q", f.Event, adminstream.EventAuthExpired)
	}
	if _, err := readNextFrame(t, br); err != io.EOF {
		t.Fatalf("expected EOF after auth.expired, got %v", err)
	}
	resp.Body.Close()

	// 2. DisconnectToken terminates stream cleanly.
	noExpAdmin := &authctx.Principal{
		UserID:      "usr_admin",
		WorkspaceID: "ws_admin",
		TokenID:     "ses_revoke_me",
		IsAdmin:     true,
	}
	srv2 := httptest.NewServer(withPrincipal(noExpAdmin, hub))
	t.Cleanup(func() {
		hub.Shutdown()
		srv2.Close()
	})
	resp2, err := srv2.Client().Get(srv2.URL + "/api/v1/admin/events")
	if err != nil {
		t.Fatalf("GET stream 2: %v", err)
	}
	hub.DisconnectToken("ses_revoke_me", "session_revoked")
	if _, err := readNextFrame(t, bufio.NewReader(resp2.Body)); err != io.EOF {
		t.Fatalf("expected EOF after DisconnectToken, got %v", err)
	}
	resp2.Body.Close()

	// 3. Slow subscriber exceeding bounded buffer (2) is disconnected without blocking Publish.
	bw := &blockingResponseWriter{
		header:  make(http.Header),
		flushed: make(chan struct{}),
		unblock: make(chan struct{}),
	}
	reqCtx, reqCancel := context.WithCancel(context.Background())
	defer reqCancel()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/admin/events", nil).WithContext(
		authctx.WithPrincipal(reqCtx, noExpAdmin),
	)
	done := make(chan struct{})
	go func() {
		defer close(done)
		hub.ServeHTTP(bw, req)
	}()
	// Wait until HTTP 200 has flushed and the subscriber is registered.
	<-bw.flushed
	// First event enters Write and blocks; next 2 fill buffer; 4th triggers backpressure disconnect.
	for i := range 4 {
		hub.Publish(adminstream.EventLogEntry, "", map[string]int{"i": i})
	}
	if hub.ActiveConnections() != 0 {
		t.Fatalf("ActiveConnections after backpressure overflow = %d, want 0", hub.ActiveConnections())
	}
	close(bw.unblock)
	<-done
}

type blockingResponseWriter struct {
	header      http.Header
	flushed     chan struct{}
	flushedOnce bool
	unblock     chan struct{}
}

func (w *blockingResponseWriter) Header() http.Header { return w.header }
func (w *blockingResponseWriter) WriteHeader(int)     {}
func (w *blockingResponseWriter) Flush() {
	if !w.flushedOnce {
		w.flushedOnce = true
		close(w.flushed)
	}
}
func (w *blockingResponseWriter) Write(p []byte) (int, error) {
	<-w.unblock
	return len(p), nil
}

func TestAdminStreamRechecksSessionStillActive(t *testing.T) {
	t.Parallel()

	hub := adminstream.NewHub(adminstream.HubOptions{
		SessionStillActive: func(context.Context, *authctx.Principal) bool { return false },
	})
	t.Cleanup(hub.Shutdown)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/admin/events", nil)
	req = req.WithContext(authctx.WithPrincipal(req.Context(), &authctx.Principal{
		UserID:      "usr_admin",
		WorkspaceID: "ws_admin",
		TokenID:     "ses_revoked",
		IsAdmin:     true,
	}))
	hub.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("inactive session status = %d, want 401", rec.Code)
	}
}

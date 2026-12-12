package app

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
)

func TestHTTPServerTimeoutsDefaults(t *testing.T) {
	t.Parallel()

	inst, err := New(Options{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":            t.TempDir(),
			"OUTPOST_LISTEN_ADDR":         "127.0.0.1:0",
			"OUTPOST_METRICS_ENABLED":     "true",
			"OUTPOST_METRICS_LISTEN_ADDR": "127.0.0.1:0",
		},
		LogSink: io.Discard,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = inst.Close() })

	cfg := inst.Config()
	for _, tc := range []struct {
		name string
		srv  *http.Server
	}{
		{name: "main_server", srv: inst.newHTTPServer(cfg)},
		{name: "metrics_server", srv: inst.newMetricsServer(cfg)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.srv.ReadHeaderTimeout != 10*time.Second {
				t.Fatalf("ReadHeaderTimeout = %v, want %v", tc.srv.ReadHeaderTimeout, 10*time.Second)
			}
			if tc.srv.IdleTimeout != 120*time.Second {
				t.Fatalf("IdleTimeout = %v, want %v", tc.srv.IdleTimeout, 120*time.Second)
			}
			if tc.srv.ReadTimeout != 0 {
				t.Fatalf("ReadTimeout = %v, want 0", tc.srv.ReadTimeout)
			}
			if tc.srv.WriteTimeout != 0 {
				t.Fatalf("WriteTimeout = %v, want 0", tc.srv.WriteTimeout)
			}
		})
	}
}

func TestHTTPServerIdleTimeoutClosesIdleKeepAliveConnections(t *testing.T) {
	t.Parallel()

	const shortIdle = 50 * time.Millisecond

	t.Run("main_server", func(t *testing.T) {
		t.Parallel()

		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen: %v", err)
		}
		t.Cleanup(func() { _ = ln.Close() })

		dir := t.TempDir()
		dbtest.SeedMigratedDB(t, dir)

		inst, err := New(Options{
			Env: map[string]string{
				"OUTPOST_DATA_DIR":   dir,
				"OUTPOST_PUBLIC_URL": "http://" + ln.Addr().String(),
			},
			LogSink:         io.Discard,
			HTTPIdleTimeout: shortIdle,
		})
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		t.Cleanup(func() { _ = inst.Close() })

		serveCtx, cancelServe := context.WithCancel(t.Context())
		serveDone := make(chan error, 1)
		go func() {
			serveDone <- inst.serveListener(serveCtx, ln)
		}()
		t.Cleanup(func() {
			cancelServe()
			if err := <-serveDone; err != nil {
				t.Errorf("serveListener: %v", err)
			}
		})

		waitForIdleKeepAliveClose(t, ln.Addr().String(), "/healthz")
	})

	t.Run("metrics_server", func(t *testing.T) {
		t.Parallel()

		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen metrics: %v", err)
		}
		t.Cleanup(func() { _ = ln.Close() })

		dir := t.TempDir()
		dbtest.SeedMigratedDB(t, dir)

		inst, err := New(Options{
			Env: map[string]string{
				"OUTPOST_DATA_DIR":            dir,
				"OUTPOST_METRICS_ENABLED":     "true",
				"OUTPOST_METRICS_LISTEN_ADDR": ln.Addr().String(),
			},
			LogSink:         io.Discard,
			HTTPIdleTimeout: shortIdle,
		})
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		t.Cleanup(func() { _ = inst.Close() })

		metricsSrv := inst.startMetricsServerListener(inst.Config(), ln)
		t.Cleanup(func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := metricsSrv.shutdown(shutdownCtx); err != nil {
				t.Errorf("metrics shutdown: %v", err)
			}
			if err := serveError(<-metricsSrv.errCh); err != nil {
				t.Errorf("metrics serve: %v", err)
			}
		})

		waitForIdleKeepAliveClose(t, ln.Addr().String(), "/metrics")
	})
}

func TestHTTPServerIdleTimeoutPreservesSSEAndMultiChunkTUSUpload(t *testing.T) {
	t.Parallel()

	const shortIdle = 50 * time.Millisecond

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	addr := ln.Addr().String()
	baseURL := "http://" + addr

	dir := t.TempDir()
	dbtest.SeedMigratedDB(t, dir)
	argon := TestArgon2Params()

	inst, err := New(Options{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":   dir,
			"OUTPOST_PUBLIC_URL": baseURL,
		},
		Argon2Params:    &argon,
		LogSink:         io.Discard,
		HTTPIdleTimeout: shortIdle,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := inst.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = inst.Close() })

	serveCtx, cancelServe := context.WithCancel(t.Context())
	serveDone := make(chan error, 1)
	go func() {
		serveDone <- inst.serveListener(serveCtx, ln)
	}()
	t.Cleanup(func() {
		cancelServe()
		if err := <-serveDone; err != nil {
			t.Errorf("serveListener: %v", err)
		}
	})

	// Disable keep-alive pooling on the API client so non-idempotent POST/PATCH
	// requests cannot race with the injected 50ms server IdleTimeout closing an
	// idle pooled socket; idle-connection eviction is tested explicitly via
	// probeIdleKeepAliveClose on raw TCP sockets.
	transport := &http.Transport{DisableKeepAlives: true}
	t.Cleanup(transport.CloseIdleConnections)
	client := &http.Client{Transport: transport}

	// Bootstrap Admin session over the live server.
	setupResp, err := client.Post(
		baseURL+"/api/v1/auth/setup",
		"application/json",
		strings.NewReader(`{"email":"timeouts@example.test","username":"timeouts","password":"a long test password"}`),
	)
	if err != nil {
		t.Fatalf("setup: %v", err)
	}
	setupBody, _ := io.ReadAll(setupResp.Body)
	setupResp.Body.Close()
	if setupResp.StatusCode != http.StatusCreated {
		t.Fatalf("setup status = %d, want 201: %s", setupResp.StatusCode, setupBody)
	}
	var sessionCookie *http.Cookie
	for _, c := range setupResp.Cookies() {
		if c.Name == auth.SessionCookieName {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatal("setup did not issue a session cookie")
	}

	// 1. Open SSE stream, observe IdleTimeout firing on a separate idle
	// keep-alive connection, then verify the SSE stream is still open and
	// delivers a live item.changed event.
	streamCtx, cancelStream := context.WithCancel(t.Context())
	defer cancelStream()
	sseReq, err := http.NewRequestWithContext(streamCtx, http.MethodGet, baseURL+"/api/v1/events", nil)
	if err != nil {
		t.Fatalf("new SSE req: %v", err)
	}
	sseReq.AddCookie(sessionCookie)
	sseResp, err := client.Do(sseReq)
	if err != nil {
		t.Fatalf("open SSE: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK || sseResp.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("SSE status=%d content-type=%q", sseResp.StatusCode, sseResp.Header.Get("Content-Type"))
	}

	// Wait for the server's IdleTimeout to actually close an idle keep-alive
	// connection while the SSE stream remains open.
	waitForIdleKeepAliveClose(t, addr, "/healthz")

	folderReq, err := http.NewRequestWithContext(t.Context(), http.MethodPost, baseURL+"/api/v1/drive/items/folders",
		strings.NewReader(`{"name":"idle-timeout-sse-probe"}`))
	if err != nil {
		t.Fatalf("new folder req: %v", err)
	}
	folderReq.Header.Set("Content-Type", "application/json")
	folderReq.Header.Set("Origin", baseURL)
	folderReq.AddCookie(sessionCookie)
	folderResp, err := client.Do(folderReq)
	if err != nil {
		t.Fatalf("create folder: %v", err)
	}
	folderBody, _ := io.ReadAll(folderResp.Body)
	folderResp.Body.Close()
	if folderResp.StatusCode != http.StatusCreated {
		t.Fatalf("create folder status = %d, want 201: %s", folderResp.StatusCode, folderBody)
	}
	var createdFolder struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(folderBody, &createdFolder); err != nil || createdFolder.ID == "" {
		t.Fatalf("decode created folder: %v (%s)", err, folderBody)
	}

	readSSEForItem(t, sseResp.Body, createdFolder.ID)
	cancelStream()
	sseResp.Body.Close()

	// 2. Complete a 3-chunk tus upload where chunk 2's request body stays open
	// across an observed IdleTimeout firing, verifying that IdleTimeout does not
	// interrupt active streaming uploads (TestHTTPServerTimeoutsDefaults asserts
	// ReadTimeout == 0 and WriteTimeout == 0 directly).
	chunk1 := bytes.Repeat([]byte("A"), 4096)
	chunk2 := bytes.Repeat([]byte("B"), 4096)
	chunk3 := bytes.Repeat([]byte("C"), 4096)
	expected := make([]byte, 0, len(chunk1)+len(chunk2)+len(chunk3))
	expected = append(expected, chunk1...)
	expected = append(expected, chunk2...)
	expected = append(expected, chunk3...)

	createReq, err := http.NewRequestWithContext(t.Context(), http.MethodPost, baseURL+"/api/v1/uploads", nil)
	if err != nil {
		t.Fatalf("new tus create: %v", err)
	}
	createReq.Header.Set("Origin", baseURL)
	createReq.Header.Set("Tus-Resumable", "1.0.0")
	createReq.Header.Set("Upload-Length", strconv.Itoa(len(expected)))
	createReq.Header.Set("Upload-Metadata", "filename "+base64.StdEncoding.EncodeToString([]byte("chunked-idle-test.bin")))
	createReq.AddCookie(sessionCookie)
	createResp, err := client.Do(createReq)
	if err != nil {
		t.Fatalf("tus create: %v", err)
	}
	createBody, _ := io.ReadAll(createResp.Body)
	createResp.Body.Close()
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("tus create status = %d, want 201: %s", createResp.StatusCode, createBody)
	}
	uploadLoc := createResp.Header.Get("Location")
	if uploadLoc == "" {
		t.Fatal("tus create returned empty Location")
	}

	patchChunk := func(offset int64, length int64, body io.Reader) *http.Response {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPatch, baseURL+uploadLoc, body)
		if err != nil {
			t.Fatalf("new tus patch at %d: %v", offset, err)
		}
		req.ContentLength = length
		req.Header.Set("Origin", baseURL)
		req.Header.Set("Tus-Resumable", "1.0.0")
		req.Header.Set("Content-Type", "application/offset+octet-stream")
		req.Header.Set("Upload-Offset", strconv.FormatInt(offset, 10))
		req.AddCookie(sessionCookie)
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("tus patch at %d: %v", offset, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusNoContent {
			t.Fatalf("tus patch at %d status = %d, want 204: %s", offset, resp.StatusCode, raw)
		}
		wantOffset := strconv.FormatInt(offset+length, 10)
		if got := resp.Header.Get("Upload-Offset"); got != wantOffset {
			t.Fatalf("tus patch Upload-Offset = %q, want %q", got, wantOffset)
		}
		return resp
	}

	// Chunk 1: normal patch.
	patchChunk(0, int64(len(chunk1)), bytes.NewReader(chunk1))

	// Chunk 2: pause mid-body until IdleTimeout fires on another connection.
	pr, pw := io.Pipe()
	pipeErrCh := make(chan error, 1)
	go func() {
		mid := len(chunk2) / 2
		if _, err := pw.Write(chunk2[:mid]); err != nil {
			_ = pw.CloseWithError(err)
			pipeErrCh <- err
			return
		}
		if err := probeIdleKeepAliveClose(addr, "/healthz"); err != nil {
			_ = pw.CloseWithError(err)
			pipeErrCh <- err
			return
		}
		if _, err := pw.Write(chunk2[mid:]); err != nil {
			_ = pw.CloseWithError(err)
			pipeErrCh <- err
			return
		}
		pipeErrCh <- pw.Close()
	}()
	patchChunk(int64(len(chunk1)), int64(len(chunk2)), pr)
	if err := <-pipeErrCh; err != nil {
		t.Fatalf("chunk 2 streaming writer: %v", err)
	}

	// Chunk 3: final patch commits the Drive item.
	finalResp := patchChunk(int64(len(chunk1)+len(chunk2)), int64(len(chunk3)), bytes.NewReader(chunk3))
	itemID := finalResp.Header.Get("X-Outpost-Item-Id")
	if itemID == "" {
		t.Fatal("final tus patch did not return X-Outpost-Item-Id")
	}

	dlReq, err := http.NewRequestWithContext(t.Context(), http.MethodGet, baseURL+"/api/v1/drive/items/"+itemID+"/download", nil)
	if err != nil {
		t.Fatalf("new download req: %v", err)
	}
	dlReq.AddCookie(sessionCookie)
	dlResp, err := client.Do(dlReq)
	if err != nil {
		t.Fatalf("download uploaded item: %v", err)
	}
	gotBytes, err := io.ReadAll(dlResp.Body)
	dlResp.Body.Close()
	if err != nil {
		t.Fatalf("read downloaded item: %v", err)
	}
	if dlResp.StatusCode != http.StatusOK {
		t.Fatalf("download status = %d, want 200", dlResp.StatusCode)
	}
	if !bytes.Equal(gotBytes, expected) {
		t.Fatalf("downloaded %d bytes, want %d matching bytes", len(gotBytes), len(expected))
	}
}

func waitForIdleKeepAliveClose(t *testing.T, addr, path string) {
	t.Helper()
	if err := probeIdleKeepAliveClose(addr, path); err != nil {
		t.Fatal(err)
	}
}

// probeIdleKeepAliveClose sends one HTTP/1.1 keep-alive request over a raw TCP
// connection and blocks on the socket until the server's IdleTimeout closes
// the idle connection with io.EOF.
func probeIdleKeepAliveClose(addr, path string) error {
	conn, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err != nil {
		return fmt.Errorf("dial %s: %w", addr, err)
	}
	defer conn.Close()
	// Generous hang-guard safety net only; the probe waits on the server's
	// actual TCP close (io.EOF) triggered by the injected short IdleTimeout.
	if err := conn.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
		return fmt.Errorf("set deadline: %w", err)
	}

	rawReq := fmt.Sprintf("GET %s HTTP/1.1\r\nHost: %s\r\nConnection: keep-alive\r\n\r\n", path, addr)
	if _, err := io.WriteString(conn, rawReq); err != nil {
		return fmt.Errorf("write request %s: %w", path, err)
	}

	req, err := http.NewRequest(http.MethodGet, "http://"+addr+path, nil)
	if err != nil {
		return err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		return fmt.Errorf("read response %s: %w", path, err)
	}
	_, drainErr := io.Copy(io.Discard, resp.Body)
	closeErr := resp.Body.Close()
	if drainErr != nil {
		return fmt.Errorf("drain response %s: %w", path, drainErr)
	}
	if closeErr != nil {
		return fmt.Errorf("close response %s: %w", path, closeErr)
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s status = %d, want 200", path, resp.StatusCode)
	}
	if resp.Close {
		return fmt.Errorf("GET %s returned Connection: close; expected keep-alive", path)
	}

	b, err := br.ReadByte()
	if err == nil {
		return fmt.Errorf("expected idle connection EOF on %s, got byte %q", path, b)
	}
	if !errors.Is(err, io.EOF) {
		return fmt.Errorf("expected io.EOF when idle connection closes on %s, got %v", path, err)
	}
	return nil
}

func readSSEForItem(t *testing.T, body io.Reader, wantResourceID string) {
	t.Helper()
	scanner := bufio.NewScanner(body)
	var eventName string
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "event:") {
			eventName = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			continue
		}
		if strings.HasPrefix(line, "data:") && eventName == "item.changed" {
			data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			if strings.Contains(data, wantResourceID) {
				return
			}
		}
		if line == "" {
			eventName = ""
		}
	}
	t.Fatalf("SSE stream ended before item.changed for %s (err=%v)", wantResourceID, scanner.Err())
}

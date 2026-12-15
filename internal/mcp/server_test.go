package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
)

func TestReceivingMiddlewareFilteringStampingAndPermissionDenied(t *testing.T) {
	t.Parallel()

	var capturedReq authctx.MCPPermissionRequirement
	var capturedPrincipal *authctx.Principal

	type writeIn struct {
		Value string `json:"value"`
	}
	type writeOut struct {
		OK string `json:"ok"`
	}

	h := NewHandler(Dependencies{
		Clock: clock.NewFake(time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)),
		ExtraToolSets: []ToolSet{
			func(r *ToolRegistrar) {
				AddTool(r, ToolSpec{
					Name: "test_notes_write",
					App:  "notes",
					Tier: "write",
				}, &sdkmcp.Tool{
					Name:        "test_notes_write",
					Title:       "Test Notes Write",
					Description: "Test write tool for verifying principal stamping",
					Annotations: &sdkmcp.ToolAnnotations{
						Title:           "Test Notes Write",
						ReadOnlyHint:    false,
						DestructiveHint: BoolPtr(false),
						IdempotentHint:  false,
						OpenWorldHint:   BoolPtr(false),
					},
				}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in writeIn) (*sdkmcp.CallToolResult, writeOut, error) {
					p, _ := authctx.FromContext(ctx)
					capturedPrincipal = p
					if p != nil {
						capturedReq = p.MCPRequired
					}
					return nil, writeOut{OK: in.Value}, nil
				})
			},
		},
	})

	principal := &authctx.Principal{
		UserID:            "usr_test",
		WorkspaceID:       "ws_test",
		AuthKind:          authctx.AuthKindMCP,
		MCPCredentialKind: authctx.MCPCredentialToken,
		MCPCredentialID:   "mkt_test",
	}

	postStreamable := func(t *testing.T, grant auth.MCPGrant, protoVersion string, payload any) (int, map[string]any) {
		t.Helper()
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload: %v", err)
		}
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mcp", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if protoVersion != "" {
			req.Header.Set("MCP-Protocol-Version", protoVersion)
		}
		if protoVersion >= "2026-07-28" {
			if m, ok := payload.(map[string]any); ok {
				if method, ok := m["method"].(string); ok && method != "" {
					req.Header.Set("Mcp-Method", method)
				}
			}
		}
		ctx := authctx.WithPrincipal(req.Context(), principal)
		ctx = WithGrant(ctx, grant)
		rec := httptest.NewRecorder()
		h.streamable.ServeHTTP(rec, req.WithContext(ctx))

		var decoded map[string]any
		if rec.Body.Len() > 0 {
			if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
				t.Fatalf("decode response (%d): %v\nbody: %s", rec.Code, err, rec.Body.String())
			}
		}
		return rec.Code, decoded
	}

	// 1. Initialize on legacy 2025-11-25 and 2025-03-26 advertises tools capability without listChanged=true.
	for _, pv := range []string{"2025-03-26", "2025-06-18", "2025-11-25"} {
		code, resp := postStreamable(t, auth.MCPGrant{}, pv, map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "initialize",
			"params": map[string]any{
				"protocolVersion": pv,
				"capabilities":    map[string]any{},
				"clientInfo":      map[string]any{"name": "test-client", "version": "1.0.0"},
			},
		})
		if code != http.StatusOK {
			t.Fatalf("initialize(%s) status = %d, want 200", pv, code)
		}
		result, _ := resp["result"].(map[string]any)
		if result == nil || result["protocolVersion"] != pv {
			t.Fatalf("initialize(%s) result = %#v, want protocolVersion=%s", pv, result, pv)
		}
		caps, _ := result["capabilities"].(map[string]any)
		toolsCap, _ := caps["tools"].(map[string]any)
		if toolsCap == nil {
			t.Fatalf("initialize(%s) missing tools capability: %#v", pv, caps)
		}
		if lc, ok := toolsCap["listChanged"].(bool); ok && lc {
			t.Fatalf("initialize(%s) advertised listChanged=true, want false", pv)
		}
	}

	// 2. MCP 2026-07-28 server/discover works statelessly without initialize
	//    and advertises tools.listChanged=true (deliverable via subscriptions/listen).
	code, discResp := postStreamable(t, auth.MCPGrant{}, "2026-07-28", map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "server/discover",
		"params": map[string]any{
			"_meta": map[string]any{
				sdkmcp.MetaKeyProtocolVersion:    "2026-07-28",
				sdkmcp.MetaKeyClientInfo:         map[string]any{"name": "test-client", "version": "1.0.0"},
				sdkmcp.MetaKeyClientCapabilities: map[string]any{},
			},
		},
	})
	if code != http.StatusOK {
		t.Fatalf("server/discover(2026-07-28) status = %d, want 200: %#v", code, discResp)
	}
	if discResp["error"] != nil {
		t.Fatalf("server/discover(2026-07-28) error = %#v", discResp["error"])
	}
	discResult, _ := discResp["result"].(map[string]any)
	discCaps, _ := discResult["capabilities"].(map[string]any)
	discToolsCap, _ := discCaps["tools"].(map[string]any)
	if lc, _ := discToolsCap["listChanged"].(bool); !lc {
		t.Fatalf("server/discover(2026-07-28) tools.listChanged = %#v, want true", discToolsCap)
	}

	// 3. tools/list with Notes:Read only hides get_agenda and test_notes_write, shows search (and Notes:Read tools).
	readNotesOnly := auth.MCPGrant{
		Effective: auth.MCPPermissions{Notes: auth.MCPAppPermissions{Read: true}},
	}
	code, listResp := postStreamable(t, readNotesOnly, "2025-11-25", map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/list",
		"params":  map[string]any{},
	})
	if code != http.StatusOK {
		t.Fatalf("tools/list status = %d, want 200", code)
	}
	toolsList := listResp["result"].(map[string]any)["tools"].([]any)
	listedNames := make(map[string]bool, len(toolsList))
	for _, rawTool := range toolsList {
		name, _ := rawTool.(map[string]any)["name"].(string)
		listedNames[name] = true
	}
	if !listedNames["search"] || !listedNames["list_notes"] || !listedNames["get_note"] ||
		listedNames["get_agenda"] || listedNames["test_notes_write"] ||
		listedNames["create_note"] || listedNames["trash_note"] || listedNames["list_drive_items"] {
		t.Fatalf("tools/list(notes:read) = %v, want search+notes:read present and write/delete/other-app tools hidden", listedNames)
	}

	// 4. Calling disallowed test_notes_write returns CallToolResult{IsError: true}
	// with exact canonical message (never JSON-RPC -32602).
	code, deniedResp := postStreamable(t, readNotesOnly, "2025-11-25", map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "test_notes_write",
			"arguments": map[string]any{"value": "hello"},
		},
	})
	if code != http.StatusOK {
		t.Fatalf("disallowed tools/call HTTP status = %d, want 200", code)
	}
	if deniedResp["error"] != nil {
		t.Fatalf("disallowed tools/call must NOT return JSON-RPC error, got %#v", deniedResp["error"])
	}
	deniedResult := deniedResp["result"].(map[string]any)
	if deniedResult["isError"] != true {
		t.Fatalf("disallowed tools/call isError = %#v, want true", deniedResult["isError"])
	}
	content := deniedResult["content"].([]any)
	gotMsg := content[0].(map[string]any)["text"].(string)
	wantMsg := "Permission denied: test_notes_write is not enabled for this connection"
	if gotMsg != wantMsg {
		t.Fatalf("disallowed message = %q, want %q", gotMsg, wantMsg)
	}

	// 5. Calling allowed test_notes_write stamps (app="notes", tier="write") onto
	// authctx.Principal via WithMCPRequired and returns StructuredContent + JSON text fallback.
	writeNotesGrant := auth.MCPGrant{
		Effective: auth.MCPPermissions{Notes: auth.MCPAppPermissions{Write: true}},
	}
	code, okResp := postStreamable(t, writeNotesGrant, "2025-11-25", map[string]any{
		"jsonrpc": "2.0",
		"id":      5,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "test_notes_write",
			"arguments": map[string]any{"value": "stamped"},
		},
	})
	if code != http.StatusOK || okResp["error"] != nil {
		t.Fatalf("allowed tools/call failed: status=%d resp=%#v", code, okResp)
	}
	if capturedPrincipal == nil || capturedReq.App != "notes" || capturedReq.Tier != "write" {
		t.Fatalf("captured MCPRequired = %+v (principal=%v), want {notes write}", capturedReq, capturedPrincipal)
	}
	okResult := okResp["result"].(map[string]any)
	structured, _ := okResult["structuredContent"].(map[string]any)
	if structured == nil || structured["ok"] != "stamped" {
		t.Fatalf("structuredContent = %#v, want {ok: stamped}", okResult["structuredContent"])
	}
	textFallback := okResult["content"].([]any)[0].(map[string]any)["text"].(string)
	if textFallback != `{"ok":"stamped"}` {
		t.Fatalf("compact JSON text fallback = %q, want %q", textFallback, `{"ok":"stamped"}`)
	}
}

func TestHandlerMaxBodySizeAndTimeoutEnforcement(t *testing.T) {
	t.Parallel()

	// Verify fixed production defaults (1 MiB body, 10s read deadline, 30s handler timeout).
	defaultH := NewHandler(Dependencies{})
	if defaultH.readDeadline != 10*time.Second {
		t.Fatalf("default readDeadline = %v, want 10s", defaultH.readDeadline)
	}
	if defaultH.handlerTimeout != 30*time.Second {
		t.Fatalf("default handlerTimeout = %v, want 30s", defaultH.handlerTimeout)
	}

	started := make(chan struct{})
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })

	type slowIn struct{}
	type slowOut struct {
		Done bool `json:"done"`
	}

	h := NewHandler(Dependencies{
		ExtraToolSets: []ToolSet{
			func(r *ToolRegistrar) {
				AddTool(r, ToolSpec{
					Name: "test_slow_tool",
					App:  "notes",
					Tier: "read",
				}, &sdkmcp.Tool{
					Name:        "test_slow_tool",
					Description: "Blocks until context cancellation",
				}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, _ slowIn) (*sdkmcp.CallToolResult, slowOut, error) {
					close(started)
					select {
					case <-ctx.Done():
						return nil, slowOut{}, context.Cause(ctx)
					case <-release:
						return nil, slowOut{Done: true}, nil
					}
				})
			},
		},
	})

	principal := &authctx.Principal{
		UserID:            "usr_1",
		WorkspaceID:       "ws_1",
		AuthKind:          authctx.AuthKindMCP,
		MCPCredentialKind: authctx.MCPCredentialToken,
		MCPCredentialID:   "mkt_1",
	}
	grant := auth.MCPGrant{
		Effective: auth.MCPPermissions{Notes: auth.MCPAppPermissions{Read: true}},
	}

	// 1. Body > 1 MiB returns 413 Request Entity Too Large.
	oversized := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"query":"` +
		strings.Repeat("a", int(MaxRequestBodyBytes)+64) + `"}}}`
	reqBig := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mcp", strings.NewReader(oversized))
	reqBig.Header.Set("Content-Type", "application/json")
	reqBig.Header.Set("Accept", "application/json, text/event-stream")
	recBig := httptest.NewRecorder()
	h.streamable.ServeHTTP(recBig, reqBig)
	if recBig.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body status = %d, want 413: %s", recBig.Code, recBig.Body.String())
	}

	// 2. Exercise Handler's real serveStreamableWithLimits timeout/504 code path:
	//    wait for the tool to start, cancel with context.DeadlineExceeded (zero
	//    wall-clock race), and verify serveStreamableWithLimits returns 504 or a
	//    non-empty error response without hanging.
	reqSlow := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"test_slow_tool","arguments":{}}}`))
	reqSlow.Header.Set("Content-Type", "application/json")
	reqSlow.Header.Set("Accept", "application/json, text/event-stream")
	ctx, cancel := context.WithCancelCause(reqSlow.Context())
	defer cancel(nil)

	recSlow := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.serveStreamableWithLimits(recSlow, reqSlow.WithContext(ctx), principal, grant, time.Now())
	}()
	<-started
	cancel(context.DeadlineExceeded)
	<-done

	if recSlow.Code != http.StatusGatewayTimeout && (recSlow.Code == http.StatusOK && recSlow.Body.Len() == 0) {
		t.Fatalf("timed-out MCP request returned unexpected status=%d body=%q", recSlow.Code, recSlow.Body.String())
	}

	// 3. Exercise Handler's real applyReadDeadline path on a live HTTP server
	//    with a stalled body (negative test readDeadline sets immediate past deadline,
	//    zero wall-clock wait).
	stalledH := NewHandler(Dependencies{})
	stalledH.readDeadline = -time.Second
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer stalledH.applyReadDeadline(w)()
		_, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "request timeout", http.StatusRequestTimeout)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer ts.Close()

	conn, err := net.Dial("tcp", ts.Listener.Addr().String())
	if err != nil {
		t.Fatalf("dial test server: %v", err)
	}
	defer conn.Close()
	if _, err := fmt.Fprintf(conn, "POST /mcp HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{", ts.Listener.Addr().String()); err != nil {
		t.Fatalf("write partial request: %v", err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("read response from stalled body: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusRequestTimeout {
		t.Fatalf("stalled body status = %d, want 408", resp.StatusCode)
	}
}

func TestSubscriptionsListenToolListChangedAndIsolation(t *testing.T) {
	t.Parallel()

	h := NewHandler(Dependencies{
		Clock:          clock.NewFake(time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)),
		HandlerTimeout: 200 * time.Millisecond,
	})
	t.Cleanup(h.Shutdown)

	// Wrap h.streamable with synthetic per-credential auth headers so we exercise
	// the full stateless 2026-07-28 subscriptions/listen + NotifyCredentialToolsChanged
	// + DisconnectCredential + Shutdown lifecycle directly against *Handler.
	httpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		credID := r.Header.Get("X-Test-Cred")
		wsID := r.Header.Get("X-Test-WS")
		p := &authctx.Principal{
			UserID:            "usr_" + wsID,
			WorkspaceID:       wsID,
			AuthKind:          authctx.AuthKindMCP,
			MCPCredentialKind: authctx.MCPCredentialToken,
			MCPCredentialID:   credID,
		}
		grant := auth.MCPGrant{
			Effective: auth.MCPPermissions{Notes: auth.MCPAppPermissions{Read: true}},
		}
		body, ok := h.readBoundedBody(w, r, p, time.Now())
		if !ok {
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		if isSubscriptionsListenRequest(r, body) {
			h.serveStreamableListen(w, r, p, grant, time.Now())
			return
		}
		h.serveStreamableWithLimits(w, r, p, grant, time.Now())
	}))
	t.Cleanup(httpSrv.Close)

	makeClient := func(t *testing.T, credID, wsID string) (*sdkmcp.ClientSession, chan struct{}, chan struct{}) {
		t.Helper()
		acked := make(chan struct{}, 1)
		changed := make(chan struct{}, 8)
		c := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "test-" + credID, Version: "1.0.0"}, &sdkmcp.ClientOptions{
			ToolListChangedHandler: func(context.Context, *sdkmcp.ToolListChangedRequest) {
				select {
				case changed <- struct{}{}:
				default:
				}
			},
		})
		c.AddReceivingMiddleware(func(next sdkmcp.MethodHandler) sdkmcp.MethodHandler {
			return func(ctx context.Context, method string, req sdkmcp.Request) (sdkmcp.Result, error) {
				if method == "notifications/subscriptions/acknowledged" {
					select {
					case acked <- struct{}{}:
					default:
					}
				}
				return next(ctx, method, req)
			}
		})
		transport := &sdkmcp.StreamableClientTransport{
			Endpoint: httpSrv.URL,
			HTTPClient: &http.Client{
				Transport: roundTripperFunc(func(req *http.Request) (*http.Response, error) {
					clone := req.Clone(req.Context())
					clone.Header.Set("X-Test-Cred", credID)
					clone.Header.Set("X-Test-WS", wsID)
					return http.DefaultTransport.RoundTrip(clone)
				}),
			},
		}
		cs, err := c.Connect(t.Context(), transport, &sdkmcp.ClientSessionOptions{
			ProtocolVersion: mcpProtocolVersion20260728,
		})
		if err != nil {
			t.Fatalf("connect %s: %v", credID, err)
		}
		t.Cleanup(func() { _ = cs.Close() })
		select {
		case <-acked:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for subscriptions/acknowledged on %s", credID)
		}
		return cs, acked, changed
	}

	_, _, chA := makeClient(t, "mct_a", "ws_a")
	_, _, chB := makeClient(t, "mct_b", "ws_b")

	// Wait slightly past HandlerTimeout (200ms) to confirm subscriptions/listen is
	// exempt from the 30s RPC handler timeout and stays registered.
	time.Sleep(250 * time.Millisecond)
	if got := h.listeners.count(); got != 2 {
		t.Fatalf("active listener count after HandlerTimeout = %d, want 2", got)
	}

	// 1. Targeted notification reaches only mct_a.
	h.NotifyCredentialToolsChanged("mct_a")
	select {
	case <-chA:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for tool list changed notification on mct_a")
	}
	select {
	case <-chB:
		t.Fatal("mct_b received unexpected tool list changed notification for mct_a")
	case <-time.After(150 * time.Millisecond):
	}

	// 2. Broadcast notification reaches both mct_a and mct_b.
	h.NotifyAllToolsChanged()
	for _, tc := range []struct {
		name string
		ch   chan struct{}
	}{
		{"mct_a", chA},
		{"mct_b", chB},
	} {
		select {
		case <-tc.ch:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for broadcast notification on %s", tc.name)
		}
	}

	// 3. DisconnectCredential tears down mct_a while leaving mct_b active.
	h.DisconnectCredential("mct_a")
	deadline := time.Now().Add(5 * time.Second)
	for h.listeners.count() != 1 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := h.listeners.count(); got != 1 {
		t.Fatalf("active listener count after DisconnectCredential(mct_a) = %d, want 1", got)
	}

	h.NotifyAllToolsChanged()
	select {
	case <-chB:
	case <-time.After(5 * time.Second):
		t.Fatal("mct_b should still receive notifications after mct_a disconnected")
	}
}

type roundTripperFunc func(*http.Request) (*http.Response, error)

func (f roundTripperFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestTrafficLimiterSeparateListenConcurrency(t *testing.T) {
	t.Parallel()

	lim := newTrafficLimiter(clock.NewFake(time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)))

	// Fill all 4 listen slots for cred_1; a 5th listen is rejected, but normal
	// RPC Acquire still has all 4 RPC concurrency slots available.
	releases := make([]func(), 0, MaxListenersPerCredential)
	for i := range MaxListenersPerCredential {
		rel, ok, _, reason := lim.AcquireListen("cred_1", "ws_1")
		if !ok {
			t.Fatalf("AcquireListen #%d rejected unexpectedly: %s", i+1, reason)
		}
		releases = append(releases, rel)
	}
	if _, ok, retry, reason := lim.AcquireListen("cred_1", "ws_1"); ok || reason != "credential_concurrency" || retry < time.Second {
		t.Fatalf("5th AcquireListen = (ok=%v, retry=%v, reason=%q), want rejected credential_concurrency", ok, retry, reason)
	}

	rpcReleases := make([]func(), 0, MaxConcurrentPerCredential)
	for i := range MaxConcurrentPerCredential {
		rel, ok, _, reason := lim.Acquire("cred_1", "ws_1")
		if !ok {
			t.Fatalf("RPC Acquire #%d starved by listeners: %s", i+1, reason)
		}
		rpcReleases = append(rpcReleases, rel)
	}
	for _, rel := range rpcReleases {
		rel()
	}
	for _, rel := range releases {
		rel()
	}
}

func TestIsSubscriptionsListenRequest(t *testing.T) {
	t.Parallel()

	mkReq := func(protoHeader string) *http.Request {
		r := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mcp", nil)
		if protoHeader != "" {
			r.Header.Set("MCP-Protocol-Version", protoHeader)
		}
		return r
	}

	listenBody := []byte(`{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"notifications":{"toolsListChanged":true}}}`)
	listenMetaBody := []byte(`{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"},"notifications":{"toolsListChanged":true}}}`)
	callBody := []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{}}}`)

	if !isSubscriptionsListenRequest(mkReq("2026-07-28"), listenBody) {
		t.Fatal("expected 2026-07-28 header subscriptions/listen to be detected")
	}
	if !isSubscriptionsListenRequest(mkReq(""), listenMetaBody) {
		t.Fatal("expected 2026-07-28 _meta subscriptions/listen to be detected")
	}
	if isSubscriptionsListenRequest(mkReq("2025-11-25"), listenBody) {
		t.Fatal("legacy protocol version subscriptions/listen must not bypass RPC timeout")
	}
	if isSubscriptionsListenRequest(mkReq("2026-07-28"), callBody) {
		t.Fatal("tools/call must not be classified as subscriptions/listen")
	}
	if isSubscriptionsListenRequest(mkReq("2026-07-28"), []byte(`[`+string(listenBody)+`]`)) {
		t.Fatal("JSON batch array must not be classified as subscriptions/listen")
	}
}

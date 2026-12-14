package app_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const mcpEndpointPath = "/mcp"

// mcpJSONRPCResponse decodes one JSON-RPC 2.0 response returned by POST /mcp.
type mcpJSONRPCResponse struct {
	JSONRPC string           `json:"jsonrpc"`
	ID      any              `json:"id"`
	Result  json.RawMessage  `json:"result,omitempty"`
	Error   *mcpJSONRPCError `json:"error,omitempty"`
}

// mcpJSONRPCError is the wire JSON-RPC 2.0 error object.
type mcpJSONRPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

// mcpContentBlock mirrors one text content item in CallToolResult.
type mcpContentBlock struct {
	Type string `json:"type"`
	Text string `json:"text,omitempty"`
}

// mcpCallToolResult mirrors MCP's CallToolResult payload for integration tests.
type mcpCallToolResult struct {
	Content           []mcpContentBlock `json:"content"`
	StructuredContent json.RawMessage   `json:"structuredContent,omitempty"`
	IsError           bool              `json:"isError,omitempty"`
}

// mcpToolAnnotations mirrors MCP's ToolAnnotations hints.
type mcpToolAnnotations struct {
	Title           string `json:"title,omitempty"`
	ReadOnlyHint    bool   `json:"readOnlyHint"`
	DestructiveHint *bool  `json:"destructiveHint,omitempty"`
	IdempotentHint  bool   `json:"idempotentHint"`
	OpenWorldHint   *bool  `json:"openWorldHint,omitempty"`
}

// mcpListedTool mirrors one Tool entry returned by tools/list.
type mcpListedTool struct {
	Name         string              `json:"name"`
	Title        string              `json:"title,omitempty"`
	Description  string              `json:"description,omitempty"`
	InputSchema  map[string]any      `json:"inputSchema,omitempty"`
	OutputSchema map[string]any      `json:"outputSchema,omitempty"`
	Annotations  *mcpToolAnnotations `json:"annotations,omitempty"`
}

// mcpListToolsResult mirrors the result of tools/list.
type mcpListToolsResult struct {
	Tools      []mcpListedTool `json:"tools"`
	NextCursor string          `json:"nextCursor,omitempty"`
}

// ToolNames returns the sorted list of tool names in r.
func (r mcpListToolsResult) ToolNames() []string {
	names := make([]string, 0, len(r.Tools))
	for _, tool := range r.Tools {
		names = append(names, tool.Name)
	}
	slices.Sort(names)
	return names
}

// FindTool returns the named tool entry from tools/list, if present.
func (r mcpListToolsResult) FindTool(name string) (mcpListedTool, bool) {
	for _, tool := range r.Tools {
		if tool.Name == name {
			return tool, true
		}
	}
	return mcpListedTool{}, false
}

// Text returns the concatenated text blocks from a CallToolResult.
func (r mcpCallToolResult) Text() string {
	var b strings.Builder
	for _, block := range r.Content {
		if block.Text != "" {
			b.WriteString(block.Text)
		}
	}
	return b.String()
}

// mcpClient sends stateless Streamable HTTP JSON-RPC requests to /mcp on a
// TestInstance. Shared across #888, #890, #891, and #892 integration suites.
type mcpClient struct {
	ti              *testutil.TestInstance
	bearer          string
	protocolVersion string
	extraHeaders    map[string]string
	nextID          int
}

func newMCPClient(ti *testutil.TestInstance, bearer string) *mcpClient {
	return &mcpClient{
		ti:              ti,
		bearer:          bearer,
		protocolVersion: "2025-11-25",
	}
}

func (c *mcpClient) WithProtocolVersion(pv string) *mcpClient {
	cp := *c
	cp.protocolVersion = pv
	return &cp
}

func (c *mcpClient) WithBearer(bearer string) *mcpClient {
	cp := *c
	cp.bearer = bearer
	return &cp
}

func (c *mcpClient) PostRaw(t *testing.T, body []byte, overrideHeaders map[string]string) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, c.ti.URL+mcpEndpointPath, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("new /mcp request: %v", err)
	}
	// TestInstance binds an ephemeral loopback port while OUTPOST_PUBLIC_URL
	// defaults to http://127.0.0.1:8080; send the canonical public Host by default.
	if cfg := c.ti.Instance.Config(); cfg != nil {
		if pub := cfg.ParsedPublicURL(); pub != nil && pub.Host != "" {
			req.Host = pub.Host
		}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if c.protocolVersion != "" {
		req.Header.Set("MCP-Protocol-Version", c.protocolVersion)
	}
	if c.bearer != "" {
		req.Header.Set("Authorization", "Bearer "+c.bearer)
	}
	for k, v := range c.extraHeaders {
		req.Header.Set(k, v)
	}
	for k, v := range overrideHeaders {
		if strings.EqualFold(k, "Host") {
			req.Host = v
			continue
		}
		if v == "" {
			req.Header.Del(k)
		} else {
			req.Header.Set(k, v)
		}
	}
	resp, err := c.ti.Client.Do(req)
	if err != nil {
		t.Fatalf("POST /mcp: %v", err)
	}
	raw, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read /mcp response: %v", err)
	}
	return resp, raw
}

func (c *mcpClient) CallJSONRPC(t *testing.T, method string, params any) (*http.Response, mcpJSONRPCResponse) {
	t.Helper()
	c.nextID++
	reqBody := map[string]any{
		"jsonrpc": "2.0",
		"id":      c.nextID,
		"method":  method,
	}
	if params != nil {
		reqBody["params"] = params
	}
	rawReq, err := json.Marshal(reqBody)
	if err != nil {
		t.Fatalf("marshal JSON-RPC %s: %v", method, err)
	}
	var hdrs map[string]string
	if c.protocolVersion >= "2026-07-28" {
		hdrs = map[string]string{"Mcp-Method": method}
	}
	resp, rawResp := c.PostRaw(t, rawReq, hdrs)
	var decoded mcpJSONRPCResponse
	if resp.StatusCode == http.StatusOK && len(rawResp) > 0 {
		if err := json.Unmarshal(rawResp, &decoded); err != nil {
			t.Fatalf("unmarshal JSON-RPC %s response: %v\nbody: %s", method, err, rawResp)
		}
	}
	return resp, decoded
}

func (c *mcpClient) Initialize(t *testing.T, protocolVersion string) map[string]any {
	t.Helper()
	client := c.WithProtocolVersion(protocolVersion)
	resp, rpc := client.CallJSONRPC(t, "initialize", map[string]any{
		"protocolVersion": protocolVersion,
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "outpost-test-client", "version": "1.0.0"},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("initialize(%s) HTTP status = %d, want 200", protocolVersion, resp.StatusCode)
	}
	if rpc.Error != nil {
		t.Fatalf("initialize(%s) JSON-RPC error = %+v", protocolVersion, rpc.Error)
	}
	var out map[string]any
	if err := json.Unmarshal(rpc.Result, &out); err != nil {
		t.Fatalf("decode initialize result: %v", err)
	}
	return out
}

func mcp2026Meta(protocolVersion string) map[string]any {
	return map[string]any{
		"io.modelcontextprotocol/protocolVersion":    protocolVersion,
		"io.modelcontextprotocol/clientInfo":         map[string]any{"name": "outpost-test-client", "version": "1.0.0"},
		"io.modelcontextprotocol/clientCapabilities": map[string]any{},
	}
}

func (c *mcpClient) ListTools(t *testing.T) mcpListToolsResult {
	t.Helper()
	params := map[string]any{}
	if c.protocolVersion >= "2026-07-28" {
		params["_meta"] = mcp2026Meta(c.protocolVersion)
	}
	resp, rpc := c.CallJSONRPC(t, "tools/list", params)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("tools/list HTTP status = %d, want 200", resp.StatusCode)
	}
	if rpc.Error != nil {
		t.Fatalf("tools/list JSON-RPC error = %+v", rpc.Error)
	}
	var out mcpListToolsResult
	if err := json.Unmarshal(rpc.Result, &out); err != nil {
		t.Fatalf("decode tools/list result: %v", err)
	}
	return out
}

func (c *mcpClient) CallTool(t *testing.T, name string, args any) mcpCallToolResult {
	t.Helper()
	if args == nil {
		args = map[string]any{}
	}
	params := map[string]any{
		"name":      name,
		"arguments": args,
	}
	if c.protocolVersion >= "2026-07-28" {
		params["_meta"] = mcp2026Meta(c.protocolVersion)
	}
	resp, rpc := c.CallJSONRPC(t, "tools/call", params)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("tools/call(%s) HTTP status = %d, want 200", name, resp.StatusCode)
	}
	if rpc.Error != nil {
		t.Fatalf("tools/call(%s) returned JSON-RPC error %+v (expected CallToolResult)", name, rpc.Error)
	}
	var out mcpCallToolResult
	if err := json.Unmarshal(rpc.Result, &out); err != nil {
		t.Fatalf("decode tools/call(%s) result: %v\nraw: %s", name, err, rpc.Result)
	}
	return out
}

// CallToolInto calls name, asserts !IsError, and decodes StructuredContent into dst.
func (c *mcpClient) CallToolInto(t *testing.T, name string, args any, dst any) mcpCallToolResult {
	t.Helper()
	res := c.CallTool(t, name, args)
	if res.IsError {
		t.Fatalf("tools/call(%s) returned tool error: %s", name, res.Text())
	}
	if dst != nil {
		if len(res.StructuredContent) == 0 {
			t.Fatalf("tools/call(%s) returned empty structuredContent (content=%q)", name, res.Text())
		}
		if err := json.Unmarshal(res.StructuredContent, dst); err != nil {
			t.Fatalf("decode tools/call(%s) structuredContent: %v\nraw: %s", name, err, res.StructuredContent)
		}
	}
	return res
}

// AssertToolDenied calls name and asserts the server returns CallToolResult{IsError: true}
// with the canonical permission-denied message (never JSON-RPC -32602).
func (c *mcpClient) AssertToolDenied(t *testing.T, name string, args any) {
	t.Helper()
	res := c.CallTool(t, name, args)
	if !res.IsError {
		t.Fatalf("tools/call(%s) unexpectedly succeeded: %s", name, res.StructuredContent)
	}
	want := fmt.Sprintf("Permission denied: %s is not enabled for this connection", name)
	if got := res.Text(); got != want {
		t.Fatalf("tools/call(%s) denied message = %q, want %q", name, got, want)
	}
}

// mcpTestFixture bundles a single-user Outpost TestInstance with Instance MCP,
// User MCP, and an active MCP Access Token ready for /mcp JSON-RPC tests.
type mcpTestFixture struct {
	isolationFixture
	tokenID  string
	tokenRaw string
	client   *mcpClient
}

func (m *mcpTestFixture) headers() map[string]string {
	return apiclient.SameOriginHeaders(m.ti)
}

func setupMCPTestFixture(t *testing.T, ceiling, tokenPerms settings.MCPPermissions, opts ...testutil.Option) *mcpTestFixture {
	t.Helper()
	f := newSingleUserFixture(t, opts...)
	headers := apiclient.SameOriginHeaders(f.ti)

	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": ceiling,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{
		"enabled": true,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	created := createMCPTokenHTTP(t, f, "Test Assistant", tokenPerms, nil)
	return &mcpTestFixture{
		isolationFixture: f,
		tokenID:          created.ID,
		tokenRaw:         created.Token,
		client:           newMCPClient(f.ti, created.Token),
	}
}

func createMCPTokenHTTP(t *testing.T, f isolationFixture, label string, perms settings.MCPPermissions, allowedIDs []string) auth.CreatedMCPAccessToken {
	t.Helper()
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	payload := map[string]any{
		"label":       label,
		"expiry":      "90d",
		"permissions": perms,
	}
	if len(allowedIDs) > 0 {
		payload["allowed_identity_ids"] = allowedIDs
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, userMCPPath+"/tokens", payload, f.aliceCookie, apiclient.SameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[auth.CreatedMCPAccessToken](t, body)
}

func (m *mcpTestFixture) SetAdminCeiling(t *testing.T, ceiling settings.MCPPermissions) {
	t.Helper()
	stepUpAccount(t, m.ti, m.aliceCookie, isolationPassword)
	resp, body := doJSONReq(t, m.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"ceiling": ceiling,
	}, m.aliceCookie, m.headers())
	assertAccountStatus(t, resp, body, http.StatusOK, "")
}

func (m *mcpTestFixture) SetTokenPermissions(t *testing.T, perms settings.MCPPermissions) {
	t.Helper()
	resp, body := doJSONReq(t, m.ti, http.MethodPatch, userMCPPath+"/tokens/"+m.tokenID, map[string]any{
		"permissions": perms,
	}, m.aliceCookie, m.headers())
	assertAccountStatus(t, resp, body, http.StatusOK, "")
}

func fullMCPPermissions() settings.MCPPermissions {
	return settings.MCPPermissions{
		Mail:     settings.MCPMailPermissions{Read: true, Write: true, Delete: true, Send: true},
		Drive:    settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Notes:    settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Calendar: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Contacts: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Tasks:    settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
	}
}

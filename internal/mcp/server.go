package mcp

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

const (
	// ServerToolPageSize exceeds the complete v1 catalog (53 tools) so filtered
	// tools/list responses always fit cleanly in a single page.
	ServerToolPageSize = 200
)

// Dependencies supplies lazy runtime collaborators for the built-in MCP server
// and every per-App ToolSet.
type Dependencies struct {
	Config     func() *config.Config
	Logger     *slog.Logger
	Clock      clock.Clock
	Auth       func() *auth.Service
	Settings   func() *settings.Service
	Store      func() *db.Store
	Mail       func() *mail.Service
	Drive      func() *drive.Service
	Calendar   func() *calendar.Service
	Contacts   func() *contacts.Service
	Tasks      func() *tasks.Service
	Shares     func() *shares.Service
	Embeddings func() *embeddings.Service
	Metrics    *Metrics

	// Optional overrides for deterministic tests (zero uses fixed production limits).
	ReadDeadline        time.Duration
	HandlerTimeout      time.Duration
	StreamKeepAlive     time.Duration
	ResponseBudgetBytes int
	ExtraToolSets       []ToolSet
}

// ToolSpec describes one MCP tool's permission requirements and observability labels.
type ToolSpec struct {
	// Name is the canonical MCP tool name (e.g. "search", "get_agenda").
	Name string
	// App is the primary App name for metrics, logs, and AuthorizeMutation:
	// "cross_app", "mail", "drive", "notes", "calendar", "contacts", or "tasks".
	App string
	// Tier is the permission tier: "read", "write", "delete", or "send".
	Tier string
	// Allowed reports whether effective permissions permit listing and calling
	// this tool. When nil, defaults to effective.Allows(App, Tier).
	Allowed func(perms auth.MCPPermissions) bool
}

func (s ToolSpec) isAllowed(perms auth.MCPPermissions) bool {
	if s.Allowed != nil {
		return s.Allowed(perms)
	}
	return perms.Allows(s.App, s.Tier)
}

// ToolRegistrar is passed to every per-App ToolSet during server initialization.
type ToolRegistrar struct {
	server         *sdkmcp.Server
	deps           Dependencies
	specs          map[string]ToolSpec
	responseBudget int
}

// Deps returns the MCP server dependencies for tool handlers.
func (r *ToolRegistrar) Deps() Dependencies {
	return r.deps
}

// AddTool registers a typed MCP tool with automatic InputSchema, OutputSchema,
// StructuredContent, compact JSON text fallback, response size budget enforcement,
// and permission metadata.
func AddTool[In, Out any](
	r *ToolRegistrar,
	spec ToolSpec,
	tool *sdkmcp.Tool,
	handler func(ctx context.Context, req *sdkmcp.CallToolRequest, in In) (*sdkmcp.CallToolResult, Out, error),
) {
	if tool == nil {
		panic("mcp.AddTool: nil tool")
	}
	if spec.Name == "" {
		spec.Name = tool.Name
	}
	if tool.Name == "" {
		tool.Name = spec.Name
	}
	if _, dup := r.specs[spec.Name]; dup {
		panic("mcp.AddTool: duplicate tool name " + spec.Name)
	}
	r.specs[spec.Name] = spec

	budget := r.responseBudget
	if budget <= 0 {
		budget = AggregateResponseBudgetBytes
	}

	var toolLogger *slog.Logger
	if r.deps.Logger != nil {
		toolLogger = logging.WithSubsystem(r.deps.Logger, "mcp")
	}

	sdkmcp.AddTool(r.server, tool, func(ctx context.Context, req *sdkmcp.CallToolRequest, in In) (*sdkmcp.CallToolResult, Out, error) {
		res, out, err := handler(ctx, req, in)
		if err != nil {
			var zero Out
			return nil, zero, mapToolError(ctx, toolLogger, spec.Name, err)
		}
		if res != nil && res.IsError {
			return res, out, nil
		}
		if _, berr := EnforceResponseBudget(&out, budget); berr != nil {
			var zero Out
			return nil, zero, mapToolError(ctx, toolLogger, spec.Name, berr)
		}
		return res, out, nil
	})
}

// ToolSet registers one App's (or Cross-App's) tools onto an MCP Server.
type ToolSet func(r *ToolRegistrar)

var (
	toolSetsMu sync.Mutex
	toolSets   []ToolSet
)

// registerToolSet registers a per-App ToolSet from an init() function in a
// disjoint file so parallel App tool tickets add tools with zero edits to
// shared files.
func registerToolSet(ts ToolSet) {
	if ts == nil {
		return
	}
	toolSetsMu.Lock()
	toolSets = append(toolSets, ts)
	toolSetsMu.Unlock()
}

func registeredToolSets() []ToolSet {
	toolSetsMu.Lock()
	defer toolSetsMu.Unlock()
	out := make([]ToolSet, len(toolSets))
	copy(out, toolSets)
	return out
}

type grantCtxKey struct{}

type dispatchedCtxKey struct{}

type httpCancelCtxKey struct{}

func withDispatchedFlag(ctx context.Context, flag *atomic.Bool) context.Context {
	return context.WithValue(ctx, dispatchedCtxKey{}, flag)
}

func markDispatched(ctx context.Context) {
	if ctx == nil {
		return
	}
	if flag, ok := ctx.Value(dispatchedCtxKey{}).(*atomic.Bool); ok && flag != nil {
		flag.Store(true)
	}
}

// withHTTPCancelContext preserves the originating HTTP request context (and its
// 30s handler deadline) as a context value so receivingMiddleware can enforce
// cancellation even on legacy protocol versions (< 2026-07-28) where go-sdk
// detaches the handler context via context.WithoutCancel.
func withHTTPCancelContext(ctx context.Context) context.Context {
	return context.WithValue(ctx, httpCancelCtxKey{}, ctx)
}

func bindToHTTPCancelContext(ctx context.Context, timeout time.Duration) (context.Context, context.CancelFunc) {
	var (
		bound  context.Context
		cancel context.CancelFunc
	)
	if timeout > 0 {
		bound, cancel = context.WithTimeout(ctx, timeout)
	} else {
		bound, cancel = context.WithCancel(ctx)
	}
	if httpCtx, ok := ctx.Value(httpCancelCtxKey{}).(context.Context); ok && httpCtx != nil {
		stop := context.AfterFunc(httpCtx, cancel)
		origCancel := cancel
		cancel = func() {
			stop()
			origCancel()
		}
	}
	return bound, cancel
}

// WithGrant attaches the live per-request MCPGrant to ctx.
func WithGrant(ctx context.Context, grant auth.MCPGrant) context.Context {
	return context.WithValue(ctx, grantCtxKey{}, grant)
}

// GrantFromContext retrieves the live per-request MCPGrant from ctx.
func GrantFromContext(ctx context.Context) (auth.MCPGrant, bool) {
	if ctx == nil {
		return auth.MCPGrant{}, false
	}
	g, ok := ctx.Value(grantCtxKey{}).(auth.MCPGrant)
	return g, ok
}

// PrincipalFromContext retrieves the authenticated AuthKindMCP Principal from ctx.
func PrincipalFromContext(ctx context.Context) (*authctx.Principal, bool) {
	p, ok := authctx.FromContext(ctx)
	if !ok || p == nil || p.AuthKind != authctx.AuthKindMCP {
		return nil, false
	}
	return p, true
}

// Handler serves Outpost's stateless /mcp Streamable HTTP endpoint backed by a
// single shared *sdkmcp.Server and per-request live permission filtering.
type Handler struct {
	deps           Dependencies
	clk            clock.Clock
	logger         *slog.Logger
	metrics        *Metrics
	limiter        *trafficLimiter
	listeners      *listenerHub
	server         *sdkmcp.Server
	streamable     *sdkmcp.StreamableHTTPHandler
	specs          map[string]ToolSpec
	readDeadline   time.Duration
	handlerTimeout time.Duration
}

// NewHandler constructs the shared stateless /mcp Streamable HTTP handler.
func NewHandler(deps Dependencies) *Handler {
	clk := deps.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	var mcpLogger *slog.Logger
	if deps.Logger != nil {
		mcpLogger = logging.WithSubsystem(deps.Logger, "mcp")
	}
	m := deps.Metrics
	if m == nil {
		m = NewMetrics()
	}
	readDeadline := deps.ReadDeadline
	if readDeadline <= 0 {
		readDeadline = DefaultReadDeadline
	}
	handlerTimeout := deps.HandlerTimeout
	if handlerTimeout <= 0 {
		handlerTimeout = DefaultHandlerTimeout
	}
	budget := deps.ResponseBudgetBytes
	if budget <= 0 {
		budget = AggregateResponseBudgetBytes
	}

	// Advertise Tools.ListChanged=true on the shared server so 2026-07-28
	// server/discover responses and subscriptions/listen opt-ins allow
	// notifications/tools/list_changed. receivingMiddleware strips ListChanged
	// back to false on legacy initialize responses where stateless HTTP cannot
	// deliver server-to-client notifications.
	srv := sdkmcp.NewServer(
		&sdkmcp.Implementation{
			Name:    "outpost",
			Title:   "Outpost",
			Version: version.ServerVersion,
		},
		&sdkmcp.ServerOptions{
			PageSize: ServerToolPageSize,
			Capabilities: &sdkmcp.ServerCapabilities{
				Tools: &sdkmcp.ToolCapabilities{
					ListChanged: true,
				},
			},
		},
	)

	h := &Handler{
		deps:           deps,
		clk:            clk,
		logger:         mcpLogger,
		metrics:        m,
		limiter:        newTrafficLimiter(clk),
		listeners:      newListenerHub(),
		server:         srv,
		specs:          make(map[string]ToolSpec),
		readDeadline:   readDeadline,
		handlerTimeout: handlerTimeout,
	}

	reg := &ToolRegistrar{
		server:         srv,
		deps:           deps,
		specs:          h.specs,
		responseBudget: budget,
	}
	for _, ts := range registeredToolSets() {
		ts(reg)
	}
	for _, ts := range deps.ExtraToolSets {
		if ts != nil {
			ts(reg)
		}
	}

	srv.AddReceivingMiddleware(h.receivingMiddleware())
	srv.AddSendingMiddleware(h.sendingMiddleware())

	h.streamable = sdkmcp.NewStreamableHTTPHandler(
		func(_ *http.Request) *sdkmcp.Server { return h.server },
		&sdkmcp.StreamableHTTPOptions{
			Stateless:                    true,
			JSONResponse:                 true,
			DisableLocalhostProtection:   true,
			MaxRequestBodyBytes:          MaxRequestBodyBytes,
			PropagateRequestCancellation: true,
			StreamKeepAlive:              deps.StreamKeepAlive,
		},
	)

	return h
}

// NotifyCredentialToolsChanged signals open 2026-07-28 subscriptions/listen
// streams belonging to credID so they receive notifications/tools/list_changed
// when their effective tool list changed.
func (h *Handler) NotifyCredentialToolsChanged(credID string) {
	if h == nil {
		return
	}
	h.listeners.notifyCredential(credID)
}

// NotifyAllToolsChanged signals all open 2026-07-28 subscriptions/listen
// streams (for example after an Admin ceiling, max_tier, or allow_mail_send
// change) so every credential whose effective tool list changed receives
// notifications/tools/list_changed.
func (h *Handler) NotifyAllToolsChanged() {
	if h == nil {
		return
	}
	h.listeners.notifyAll()
}

// DisconnectCredential closes open subscriptions/listen streams for credID.
func (h *Handler) DisconnectCredential(credID string) {
	if h == nil {
		return
	}
	h.listeners.disconnectCredential(credID)
}

// DisconnectOAuthFamily closes open subscriptions/listen streams backed by
// oauthFamilyID.
func (h *Handler) DisconnectOAuthFamily(familyID string) {
	if h == nil {
		return
	}
	h.listeners.disconnectOAuthFamily(familyID)
}

// DisconnectWorkspace closes open subscriptions/listen streams for workspaceID.
func (h *Handler) DisconnectWorkspace(workspaceID string) {
	if h == nil {
		return
	}
	h.listeners.disconnectWorkspace(workspaceID)
}

// DisconnectAccessTokens closes open subscriptions/listen streams authenticated
// with static MCP Access Tokens.
func (h *Handler) DisconnectAccessTokens() {
	if h == nil {
		return
	}
	h.listeners.disconnectAccessTokens()
}

// DisconnectAll closes all open subscriptions/listen streams without
// permanently shutting down the Handler.
func (h *Handler) DisconnectAll() {
	if h == nil {
		return
	}
	h.listeners.disconnectAll()
}

// Shutdown permanently closes all open subscriptions/listen streams so HTTP
// server drain finishes cleanly.
func (h *Handler) Shutdown() {
	if h == nil {
		return
	}
	h.listeners.shutdown()
}

// Server returns the underlying shared *sdkmcp.Server (for unit testing or inspection).
func (h *Handler) Server() *sdkmcp.Server {
	return h.server
}

// Metrics returns the Handler's closed-enum MCP metrics recorder.
func (h *Handler) Metrics() *Metrics {
	return h.metrics
}

func (h *Handler) sendingMiddleware() sdkmcp.Middleware {
	return func(next sdkmcp.MethodHandler) sdkmcp.MethodHandler {
		return func(ctx context.Context, method string, req sdkmcp.Request) (sdkmcp.Result, error) {
			res, err := next(ctx, method, req)
			if err == nil && method == "notifications/subscriptions/acknowledged" {
				if l := listenerFromContext(ctx); l != nil {
					l.markAcked()
				}
			}
			return res, err
		}
	}
}

func (h *Handler) runListenerPump(ctx context.Context, l *toolListListener) {
	select {
	case <-ctx.Done():
		return
	case <-l.ackedCh:
	}

	for {
		select {
		case <-ctx.Done():
			return
		case <-l.notifyCh:
			if !h.shouldNotifyListener(ctx, l) {
				continue
			}
			notifyCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			err := l.session.NotifyToolListChanged(notifyCtx, nil)
			cancel()
			if err != nil {
				l.cancel()
				return
			}
		}
	}
}

func (h *Handler) shouldNotifyListener(ctx context.Context, l *toolListListener) bool {
	var authSvc *auth.Service
	if h.deps.Auth != nil {
		authSvc = h.deps.Auth()
	}
	if authSvc == nil || l.principal == nil {
		return true
	}
	checkCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	grant, err := authSvc.ResolveMCPGrant(checkCtx, l.principal)
	if err != nil {
		if errors.Is(err, auth.ErrMCPDisabled) ||
			errors.Is(err, auth.ErrMCPUserDisabled) ||
			errors.Is(err, auth.ErrMCPPermissionDenied) ||
			errors.Is(err, authctx.ErrUnauthenticated) {
			l.cancel()
		}
		return false
	}
	if grant.Effective == l.lastEffective {
		return false
	}
	l.lastEffective = grant.Effective
	return true
}

func (h *Handler) receivingMiddleware() sdkmcp.Middleware {
	return func(next sdkmcp.MethodHandler) sdkmcp.MethodHandler {
		return func(ctx context.Context, method string, req sdkmcp.Request) (sdkmcp.Result, error) {
			markDispatched(ctx)
			start := h.clk.Now()
			principal, _ := PrincipalFromContext(ctx)
			grant, hasGrant := GrantFromContext(ctx)

			if method == "subscriptions/listen" {
				listenCtx, listenCancel := bindToHTTPCancelContext(ctx, 0)
				defer listenCancel()

				listenReq, _ := req.(*sdkmcp.SubscriptionsListenRequest)
				wantsTools := listenReq != nil &&
					listenReq.Params != nil &&
					listenReq.Params.Notifications != nil &&
					listenReq.Params.Notifications.ToolsListChanged

				if wantsTools {
					if ss, ok := req.GetSession().(*sdkmcp.ServerSession); ok && ss != nil {
						l := newToolListListener(ss, listenCancel, principal, grant.Effective)
						if !h.listeners.add(l) {
							h.metrics.RecordRequest(method, OutcomeOK)
							h.logMCPEvent(listenCtx, principal, method, "", "", OutcomeOK, h.clk.Now().Sub(start))
							return nil, context.Canceled
						}
						defer h.listeners.remove(l)
						listenCtx = withListener(listenCtx, l)

						pumpDone := make(chan struct{})
						go func() {
							defer close(pumpDone)
							h.runListenerPump(listenCtx, l)
						}()
						defer func() {
							listenCancel()
							<-pumpDone
						}()
					}
				}

				res, err := next(listenCtx, method, req)
				outcome := OutcomeOK
				if err != nil && !errors.Is(err, context.Canceled) {
					outcome = OutcomeError
				}
				h.metrics.RecordRequest(method, outcome)
				h.logMCPEvent(listenCtx, principal, method, "", "", outcome, h.clk.Now().Sub(start))
				return res, err
			}

			ctx, cancel := bindToHTTPCancelContext(ctx, h.handlerTimeout)
			defer cancel()

			switch method {
			case "initialize":
				res, err := next(ctx, method, req)
				if err != nil {
					h.metrics.RecordRequest(method, OutcomeError)
					h.logMCPEvent(ctx, principal, method, "", "", OutcomeError, h.clk.Now().Sub(start))
					return nil, err
				}
				// Legacy (< 2026-07-28) clients rely on standalone GET SSE streams
				// that stateless HTTP rejects with 405, so listChanged notifications
				// cannot be delivered on legacy sessions.
				if initRes, ok := res.(*sdkmcp.InitializeResult); ok && initRes != nil && initRes.Capabilities != nil && initRes.Capabilities.Tools != nil {
					toolsCap := *initRes.Capabilities.Tools
					toolsCap.ListChanged = false
					initRes.Capabilities.Tools = &toolsCap
				}
				h.metrics.RecordRequest(method, OutcomeOK)
				h.logMCPEvent(ctx, principal, method, "", "", OutcomeOK, h.clk.Now().Sub(start))
				return res, nil

			case "tools/list":
				res, err := next(ctx, method, req)
				if err != nil {
					h.metrics.RecordRequest(method, OutcomeError)
					h.logMCPEvent(ctx, principal, method, "", "", OutcomeError, h.clk.Now().Sub(start))
					return nil, err
				}
				listRes, ok := res.(*sdkmcp.ListToolsResult)
				if !ok || listRes == nil {
					h.metrics.RecordRequest(method, OutcomeOK)
					h.logMCPEvent(ctx, principal, method, "", "", OutcomeOK, h.clk.Now().Sub(start))
					return res, nil
				}
				filtered := make([]*sdkmcp.Tool, 0, len(listRes.Tools))
				if hasGrant {
					for _, t := range listRes.Tools {
						if t == nil {
							continue
						}
						spec, known := h.specs[t.Name]
						if !known || !spec.isAllowed(grant.Effective) {
							continue
						}
						filtered = append(filtered, t)
					}
				}
				out := &sdkmcp.ListToolsResult{
					Meta:       listRes.Meta,
					Tools:      filtered,
					NextCursor: listRes.NextCursor,
				}
				h.metrics.RecordRequest(method, OutcomeOK)
				h.logMCPEvent(ctx, principal, method, "", "", OutcomeOK, h.clk.Now().Sub(start))
				return out, nil

			case "tools/call":
				callReq, _ := req.(*sdkmcp.CallToolRequest)
				toolName := ""
				if callReq != nil && callReq.Params != nil {
					toolName = callReq.Params.Name
				}
				spec, known := h.specs[toolName]
				if known {
					if !hasGrant || !spec.isAllowed(grant.Effective) {
						h.metrics.RecordRequest(method, OutcomeDenied)
						h.metrics.RecordToolCall(spec.App, spec.Tier, OutcomeDenied)
						h.logMCPEvent(ctx, principal, method, toolName, spec.App, OutcomeDenied, h.clk.Now().Sub(start))
						return &sdkmcp.CallToolResult{
							IsError: true,
							Content: []sdkmcp.Content{
								&sdkmcp.TextContent{Text: permissionDeniedMessage(toolName)},
							},
						}, nil
					}
					if principal != nil {
						stamped := principal.WithMCPRequired(spec.App, spec.Tier)
						ctx = authctx.WithPrincipal(ctx, stamped)
					}
				}

				res, err := next(ctx, method, req)
				dur := h.clk.Now().Sub(start)

				appLabel := "unknown"
				tierLabel := "unknown"
				if known {
					appLabel = spec.App
					tierLabel = spec.Tier
				}

				if err != nil {
					if errors.Is(err, auth.ErrMCPPermissionDenied) {
						h.metrics.RecordRequest(method, OutcomeDenied)
						h.metrics.RecordToolCall(appLabel, tierLabel, OutcomeDenied)
						h.logMCPEvent(ctx, principal, method, toolName, appLabel, OutcomeDenied, dur)
						return &sdkmcp.CallToolResult{
							IsError: true,
							Content: []sdkmcp.Content{
								&sdkmcp.TextContent{Text: permissionDeniedMessage(toolName)},
							},
						}, nil
					}
					h.metrics.RecordRequest(method, OutcomeError)
					h.metrics.RecordToolCall(appLabel, tierLabel, OutcomeError)
					h.logMCPEvent(ctx, principal, method, toolName, appLabel, OutcomeError, dur)
					return nil, err
				}

				outcome := OutcomeOK
				if ctr, ok := res.(*sdkmcp.CallToolResult); ok && ctr != nil && ctr.IsError {
					outcome = OutcomeError
					if known && isPermissionDeniedResult(ctr, toolName) {
						outcome = OutcomeDenied
					}
				}
				h.metrics.RecordRequest(method, outcome)
				h.metrics.RecordToolCall(appLabel, tierLabel, outcome)
				h.logMCPEvent(ctx, principal, method, toolName, appLabel, outcome, dur)
				return res, nil

			default:
				res, err := next(ctx, method, req)
				outcome := OutcomeOK
				if err != nil {
					outcome = OutcomeError
				}
				h.metrics.RecordRequest(method, outcome)
				h.logMCPEvent(ctx, principal, method, "", "", outcome, h.clk.Now().Sub(start))
				return res, err
			}
		}
	}
}

func isPermissionDeniedResult(res *sdkmcp.CallToolResult, toolName string) bool {
	if res == nil || !res.IsError || len(res.Content) == 0 {
		return false
	}
	tc, ok := res.Content[0].(*sdkmcp.TextContent)
	return ok && tc != nil && tc.Text == permissionDeniedMessage(toolName)
}

func (h *Handler) logMCPEvent(ctx context.Context, p *authctx.Principal, mcpMethod, tool, app, outcome string, dur time.Duration) {
	if h.logger == nil {
		return
	}
	reqID := logging.RequestIDFromContext(ctx)
	credType := ""
	credID := ""
	if p != nil {
		credType = string(p.MCPCredentialKind)
		credID = p.MCPCredentialID
	}
	h.logger.InfoContext(ctx, "mcp request",
		"request_id", reqID,
		"mcp_method", mcpMethod,
		"tool", tool,
		"app", app,
		"outcome", outcome,
		"duration_ms", dur.Milliseconds(),
		"credential_type", credType,
		"credential_id", credID,
	)
}

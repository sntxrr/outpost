package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
)

const (
	userMCPPath            = "/api/v1/me/mcp"
	userMCPDisablePath     = "/api/v1/me/mcp/disable"
	userMCPTokensPath      = "/api/v1/me/mcp/tokens"
	userMCPConnectionsPath = "/api/v1/me/mcp/connections"
)

type userMCPOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         auth.UserMCPResource
}

type patchUserMCPInput struct {
	Body auth.UserMCPPatch
}

type disableUserMCPInput struct {
	Body struct {
		Confirm bool `json:"confirm,omitempty" doc:"Must be true to irreversibly revoke all MCP Connections, MCP Access Tokens, and pending MCP approvals/codes. Omit or pass false to inspect live counts."`
	}
}

type disableUserMCPOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         auth.UserMCPDisableResponse
}

type MCPAccessTokenRepresentation struct {
	auth.MCPAccessTokenResource
	ETag string `json:"etag"`
}

type MCPConnectionRepresentation struct {
	auth.MCPConnectionResource
	ETag string `json:"etag"`
}

type listMCPTokensOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []MCPAccessTokenRepresentation `json:"items" nullable:"false"`
	}
}

type createMCPTokenInput struct {
	Body auth.CreateMCPAccessTokenInput
}

type createMCPTokenOutput struct {
	CacheControl string `header:"Cache-Control"`
	ETag         string `header:"ETag"`
	Body         struct {
		MCPAccessTokenRepresentation
		Token string `json:"token" doc:"Copy-once op_mcp_... Bearer secret for /mcp."`
	}
}

type updateMCPTokenInput struct {
	ID   string `path:"id" doc:"Type-prefixed MCP Access Token identifier (mct_...)."`
	Body auth.UpdateMCPAccessTokenInput
}

type mcpTokenOutput struct {
	CacheControl string `header:"Cache-Control"`
	ETag         string `header:"ETag"`
	Body         MCPAccessTokenRepresentation
}

type listMCPConnectionsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []MCPConnectionRepresentation `json:"items" nullable:"false"`
	}
}

type updateMCPConnectionInput struct {
	ID   string `path:"id" doc:"Type-prefixed MCP Connection identifier (mcc_...)."`
	Body auth.UpdateMCPConnectionInput
}

type mcpConnectionOutput struct {
	CacheControl string `header:"Cache-Control"`
	ETag         string `header:"ETag"`
	Body         MCPConnectionRepresentation
}

func mcpTokenRepresentationFrom(row auth.MCPAccessTokenResource) MCPAccessTokenRepresentation {
	return MCPAccessTokenRepresentation{MCPAccessTokenResource: row, ETag: resourceETag(row)}
}

func mcpConnectionRepresentationFrom(row auth.MCPConnectionResource) MCPConnectionRepresentation {
	return MCPConnectionRepresentation{MCPConnectionResource: row, ETag: resourceETag(row)}
}

// registerUserMCP mounts User-level MCP opt-in/opt-out, MCP Access Token, and
// MCP Connection management routes under /api/v1/me/mcp*.
func registerUserMCP(authedAPI, stepUpAPI huma.API, deps Dependencies) {
	const tag = "MCP"

	getOp := accountOperation("getMyMCP", http.MethodGet, userMCPPath, "Get Workspace AI assistants (MCP) status, ceiling, and connected credentials", tag)
	getOp.Errors = []int{http.StatusServiceUnavailable}
	huma.Register(authedAPI, getOp, func(ctx context.Context, _ *struct{}) (*userMCPOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.GetUserMCP(ctx, p)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return &userMCPOutput{CacheControl: "private, no-store", Body: res}, nil
	})

	patchOp := accountOperation("patchMyMCP", http.MethodPatch, userMCPPath, "Enable or disable Workspace AI assistants (MCP)", tag)
	patchOp.Description = "Enables MCP for the authenticated User's Workspace (requires Instance MCP enabled — 403 mcp_disabled otherwise — and fresh Step-up Re-authentication — 403 step_up_required otherwise) or irreversibly disables MCP and revokes all MCP Connections, MCP Access Tokens, and pending MCP approvals/codes when confirm_disable is true (returning 409 mcp_disable_confirmation_required with active counts when false)."
	patchOp.Errors = []int{http.StatusForbidden, http.StatusConflict, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(authedAPI, patchOp, func(ctx context.Context, input *patchUserMCPInput) (*userMCPOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.UpdateUserMCP(ctx, p, input.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return &userMCPOutput{CacheControl: "private, no-store", Body: res}, nil
	})

	disableOp := accountOperation("disableMyMCP", http.MethodPost, userMCPDisablePath, "Turn off Workspace AI assistants (MCP) and revoke all MCP credentials", tag)
	disableOp.Description = "Irreversibly turns off MCP for the authenticated User's Workspace and revokes all MCP Connections, MCP Access Tokens, and pending MCP approvals/codes while preserving already-queued pending_approval Mail Outbox rows. Returns 409 mcp_disable_confirmation_required with live counts when confirm is false."
	disableOp.Errors = []int{http.StatusConflict, http.StatusServiceUnavailable}
	huma.Register(authedAPI, disableOp, func(ctx context.Context, input *disableUserMCPInput) (*disableUserMCPOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.DisableUserMCP(ctx, p, input.Body.Confirm, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return &disableUserMCPOutput{CacheControl: "private, no-store", Body: res}, nil
	})

	listTokensOp := accountOperation("listMyMCPTokens", http.MethodGet, userMCPTokensPath, "List MCP Access Tokens", tag)
	huma.Register(authedAPI, listTokensOp, func(ctx context.Context, _ *struct{}) (*listMCPTokensOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		rows, err := svc.ListMCPAccessTokens(ctx, p)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		out := &listMCPTokensOutput{CacheControl: "private, no-store"}
		out.Body.Items = make([]MCPAccessTokenRepresentation, 0, len(rows))
		for _, r := range rows {
			out.Body.Items = append(out.Body.Items, mcpTokenRepresentationFrom(r))
		}
		return out, nil
	})

	createTokenOp := accountOperation("createMyMCPToken", http.MethodPost, userMCPTokensPath, "Create a copy-once MCP Access Token", tag)
	createTokenOp.DefaultStatus = http.StatusCreated
	createTokenOp.Description = "Creates a /mcp-only op_mcp_... Bearer token gated by Step-up Re-authentication. Permissions default to all-unchecked; expiry defaults to 90d (presets: 30d, 90d, 365d, none). The raw secret is returned once and never stored in plaintext."
	createTokenOp.Errors = []int{http.StatusForbidden, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(stepUpAPI, createTokenOp, func(ctx context.Context, input *createMCPTokenInput) (*createMCPTokenOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		created, err := svc.CreateMCPAccessToken(ctx, p, input.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		rep := mcpTokenRepresentationFrom(created.MCPAccessTokenResource)
		out := &createMCPTokenOutput{CacheControl: "no-store", ETag: rep.ETag}
		out.Body.MCPAccessTokenRepresentation = rep
		out.Body.Token = created.Token
		return out, nil
	})

	updateTokenOp := accountOperation("updateMyMCPToken", http.MethodPatch, userMCPTokensPath+"/{id}", "Update or rename an MCP Access Token", tag)
	updateTokenOp.Description = "Updates live permissions (preserving muted Disabled-by-Admin cells), Sending Identity allowlist, and/or label on an MCP Access Token. Changes apply on the next /mcp request."
	updateTokenOp.Errors = []int{http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(authedAPI, updateTokenOp, func(ctx context.Context, input *updateMCPTokenInput) (*mcpTokenOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		updated, err := svc.UpdateMCPAccessToken(ctx, p, input.ID, input.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		rep := mcpTokenRepresentationFrom(updated)
		return &mcpTokenOutput{CacheControl: "private, no-store", ETag: rep.ETag, Body: rep}, nil
	})

	revokeTokenOp := accountOperation("revokeMyMCPToken", http.MethodDelete, userMCPTokensPath+"/{id}", "Revoke an MCP Access Token", tag)
	revokeTokenOp.DefaultStatus = http.StatusNoContent
	revokeTokenOp.Errors = []int{http.StatusNotFound, http.StatusServiceUnavailable}
	huma.Register(authedAPI, revokeTokenOp, func(ctx context.Context, input *resourceIDInput) (*struct{}, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.RevokeMCPAccessToken(ctx, p, input.ID, ClientInfoFromContext(ctx).IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})

	listConnsOp := accountOperation("listMyMCPConnections", http.MethodGet, userMCPConnectionsPath, "List OAuth MCP Connections", tag)
	huma.Register(authedAPI, listConnsOp, func(ctx context.Context, _ *struct{}) (*listMCPConnectionsOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		rows, err := svc.ListMCPConnections(ctx, p)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		out := &listMCPConnectionsOutput{CacheControl: "private, no-store"}
		out.Body.Items = make([]MCPConnectionRepresentation, 0, len(rows))
		for _, r := range rows {
			out.Body.Items = append(out.Body.Items, mcpConnectionRepresentationFrom(r))
		}
		return out, nil
	})

	updateConnOp := accountOperation("updateMyMCPConnection", http.MethodPatch, userMCPConnectionsPath+"/{id}", "Update or rename an OAuth MCP Connection", tag)
	updateConnOp.Description = "Updates live permissions (preserving muted Disabled-by-Admin cells), Sending Identity allowlist, and/or display name on an OAuth MCP Connection. Changes apply on the next /mcp request."
	updateConnOp.Errors = []int{http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(authedAPI, updateConnOp, func(ctx context.Context, input *updateMCPConnectionInput) (*mcpConnectionOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		updated, err := svc.UpdateMCPConnection(ctx, p, input.ID, input.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		rep := mcpConnectionRepresentationFrom(updated)
		return &mcpConnectionOutput{CacheControl: "private, no-store", ETag: rep.ETag, Body: rep}, nil
	})

	revokeConnOp := accountOperation("revokeMyMCPConnection", http.MethodDelete, userMCPConnectionsPath+"/{id}", "Revoke an OAuth MCP Connection", tag)
	revokeConnOp.DefaultStatus = http.StatusNoContent
	revokeConnOp.Errors = []int{http.StatusNotFound, http.StatusServiceUnavailable}
	huma.Register(authedAPI, revokeConnOp, func(ctx context.Context, input *resourceIDInput) (*struct{}, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.RevokeMCPConnection(ctx, p, input.ID, ClientInfoFromContext(ctx).IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})
}

package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/settings"
)

const (
	adminAIMCPPath                    = "/api/v1/admin/ai/mcp"
	adminAIMCPDisablePath             = "/api/v1/admin/ai/mcp/disable"
	adminAIMCPPurgePath               = "/api/v1/admin/ai/mcp/purge"
	adminAIMCPDisableAccessTokensPath = "/api/v1/admin/ai/mcp/access-tokens/disable"
)

type adminAIMCPOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         settings.MCPAdminResource
}

type patchAdminAIMCPInput struct {
	Body settings.MCPAdminPatch
}

type confirmAdminAIMCPInput struct {
	Body settings.MCPConfirmRequest
}

type disableAdminAIMCPOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         settings.MCPDisableResponse
}

type disableAdminAIMCPAccessTokensOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         settings.MCPDisableAccessTokensResponse
}

// registerAdminMCP mounts Instance-level Admin AI assistants (MCP) settings,
// ceiling/allowlist controls, and destructive disable/purge routes.
//
// Mount read routes on adminAPI and all mutating/destructive routes on
// adminStepUpAPI (Step-up Re-authentication required).
func registerAdminMCP(adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
	getOp := accountOperation("getAdminAIMCP", http.MethodGet, adminAIMCPPath, "Get AI assistants (MCP) settings, ceiling, allowlists, active counts, and diagnostics", adminTag)
	getOp.Errors = []int{http.StatusServiceUnavailable}
	huma.Register(adminAPI, getOp, func(ctx context.Context, _ *struct{}) (*adminAIMCPOutput, error) {
		svc, _, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.GetAdminMCP(ctx)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &adminAIMCPOutput{
			CacheControl: "no-store",
			Body:         res,
		}, nil
	})

	patchOp := accountOperation("patchAdminAIMCP", http.MethodPatch, adminAIMCPPath, "Update AI assistants (MCP) settings, ceiling, and allowlists", adminTag)
	patchOp.Errors = []int{http.StatusConflict, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(adminStepUpAPI, patchOp, func(ctx context.Context, in *patchAdminAIMCPInput) (*adminAIMCPOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.UpdateAdminMCP(ctx, p, in.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &adminAIMCPOutput{
			CacheControl: "no-store",
			Body:         res,
		}, nil
	})

	disableOp := accountOperation("disableAdminAIMCP", http.MethodPost, adminAIMCPDisablePath, "Turn off Instance MCP and purge all MCP credentials", adminTag)
	disableOp.Description = "Turns Instance MCP off and hard-deletes all MCP Connections, MCP Access Tokens, pending MCP OAuth approvals/codes, dynamically registered MCP clients, and User MCP opt-ins while preserving already-queued pending_approval Mail Outbox rows. Returns 409 mcp_disable_confirmation_required with live counts when confirm is false, and 409 managed_by_config when [mcp] enabled is locked by environment or outpost.toml."
	disableOp.Errors = []int{http.StatusConflict, http.StatusServiceUnavailable}
	huma.Register(adminStepUpAPI, disableOp, func(ctx context.Context, in *confirmAdminAIMCPInput) (*disableAdminAIMCPOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.DisableAdminMCP(ctx, p, in.Body.Confirm, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &disableAdminAIMCPOutput{
			CacheControl: "no-store",
			Body:         res,
		}, nil
	})

	purgeOp := accountOperation("purgeAdminAIMCP", http.MethodPost, adminAIMCPPurgePath, "Purge all Instance MCP credentials and pending OAuth state", adminTag)
	purgeOp.Description = "Explicitly hard-deletes all MCP Connections, MCP Access Tokens, pending MCP OAuth approvals/codes, dynamically registered MCP clients, and User MCP opt-ins while preserving already-queued pending_approval Mail Outbox rows. Also works when OUTPOST_MCP_ENABLED=false is locked by config to tear down hidden credentials; returns 409 managed_by_config when [mcp] enabled is locked to true."
	purgeOp.Errors = []int{http.StatusConflict, http.StatusServiceUnavailable}
	huma.Register(adminStepUpAPI, purgeOp, func(ctx context.Context, in *confirmAdminAIMCPInput) (*disableAdminAIMCPOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.PurgeAdminMCP(ctx, p, in.Body.Confirm, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &disableAdminAIMCPOutput{
			CacheControl: "no-store",
			Body:         res,
		}, nil
	})

	disableTokensOp := accountOperation("disableAdminAIMCPAccessTokens", http.MethodPost, adminAIMCPDisableAccessTokensPath, "Turn off MCP Access Tokens and revoke all active tokens", adminTag)
	disableTokensOp.Description = "Disables static MCP Access Tokens on the Instance and revokes all active MCP Access Tokens while preserving already-queued pending_approval Mail Outbox rows. Returns 409 mcp_access_tokens_disable_confirmation_required with live counts when confirm is false."
	disableTokensOp.Errors = []int{http.StatusConflict, http.StatusServiceUnavailable}
	huma.Register(adminStepUpAPI, disableTokensOp, func(ctx context.Context, in *confirmAdminAIMCPInput) (*disableAdminAIMCPAccessTokensOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.DisableAdminMCPAccessTokens(ctx, p, in.Body.Confirm, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &disableAdminAIMCPAccessTokensOutput{
			CacheControl: "no-store",
			Body:         res,
		}, nil
	})
}

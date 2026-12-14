package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

const oauthConsentAPIPath = auth.OAuthConsentPath + "/{id}"

// Cross-Workspace isolation cases for session-bound OAuth consent JSON
// endpoints taking an opaque approval ID.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, oauthConsentAPIPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				approvalID := beginAliceMCPApprovalForIsolation(t, f)
				return isolationTarget{
					id: approvalID,
					assertUnchanged: func(t *testing.T) {
						assertOAuthConsentIntact(t, f, approvalID, "")
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPatch, oauthConsentAPIPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				approvalID := beginAliceMCPApprovalForIsolation(t, f)
				return isolationTarget{
					id: approvalID,
					payload: map[string]any{
						"permissions": settings.MCPPermissions{
							Tasks: settings.MCPAppPermissions{Read: true},
						},
						"display_name": "Alice Draft Assistant",
					},
					assertUnchanged: func(t *testing.T) {
						assertOAuthConsentIntact(t, f, approvalID, "Isolation MCP App")
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, oauthConsentAPIPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				approvalID := beginAliceMCPApprovalForIsolation(t, f)
				stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
				return isolationTarget{
					id: approvalID,
					payload: map[string]any{
						"decision": "allow",
						"permissions": settings.MCPPermissions{
							Tasks: settings.MCPAppPermissions{Read: true},
						},
					},
					assertUnchanged: func(t *testing.T) {
						assertOAuthConsentIntact(t, f, approvalID, "Isolation MCP App")
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}

func beginAliceMCPApprovalForIsolation(t *testing.T, f isolationFixture) string {
	t.Helper()
	enableUserMCPForIsolation(t, f)
	const clientID = "mcp-isolation-client"
	const redirectURI = "http://127.0.0.1/mcp/isolation-cb"
	seedRegisteredMCPOAuthClient(t, f.ti, clientID, "Isolation MCP App", []string{redirectURI}, []string{"authorization_code", "refresh_token"})
	canonicalResource := auth.CanonicalMCPResourceURL(f.ti.Instance.Config().PublicURL)
	q := mcpOAuthAuthorizeQuery(clientID, "http://127.0.0.1:49888/mcp/isolation-cb", auth.ScopeMCP, canonicalResource, "iso-state")
	form := oauthApproval(t, f.ti, f.aliceCookie, auth.OAuthAuthorizePath+"?"+q.Encode())
	approvalID := form.Get("approval")
	if approvalID == "" {
		t.Fatal("failed to extract approval token from GET /api/v1/oauth/authorize")
	}
	return approvalID
}

func assertOAuthConsentIntact(t *testing.T, f isolationFixture, approvalID, wantDisplayName string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, auth.OAuthConsentPath+"/"+approvalID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	view := decodeIsolation[auth.OAuthConsentResource](t, body)
	if view.SelectedPermissions.Tasks.Read {
		t.Fatalf("cross-Workspace request mutated approval %s permissions: %+v", approvalID, view.SelectedPermissions)
	}
	if wantDisplayName != "" && view.DisplayName != wantDisplayName {
		t.Fatalf("approval %s display_name = %q, want %q", approvalID, view.DisplayName, wantDisplayName)
	}
}

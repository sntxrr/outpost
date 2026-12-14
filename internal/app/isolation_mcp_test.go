package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

const (
	userMCPPath            = "/api/v1/me/mcp"
	userMCPDisablePath     = "/api/v1/me/mcp/disable"
	userMCPTokensPath      = "/api/v1/me/mcp/tokens"
	userMCPConnectionsPath = "/api/v1/me/mcp/connections"
)

// Cross-Workspace isolation cases for User MCP credential management endpoints
// taking resource IDs.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPatch, userMCPTokensPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				enableUserMCPForIsolation(t, f)
				tok := createMCPTokenForIsolation(t, f, f.aliceCookie, "Alice Bot")
				return isolationTarget{
					id:      tok.ID,
					payload: map[string]any{"label": "Renamed Bot"},
					assertUnchanged: func(t *testing.T) {
						assertMCPTokenStillPresent(t, f, tok.ID, "Alice Bot")
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, userMCPTokensPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				enableUserMCPForIsolation(t, f)
				tok := createMCPTokenForIsolation(t, f, f.aliceCookie, "Alice Revoke Target")
				return isolationTarget{
					id: tok.ID,
					assertUnchanged: func(t *testing.T) {
						assertMCPTokenStillPresent(t, f, tok.ID, "Alice Revoke Target")
					},
				}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPatch, userMCPConnectionsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				enableUserMCPForIsolation(t, f)
				connID := seedAliceMCPConnectionForIsolation(t, f, "Alice Claude")
				return isolationTarget{
					id:      connID,
					payload: map[string]any{"display_name": "Renamed Claude"},
					assertUnchanged: func(t *testing.T) {
						assertMCPConnectionStillPresent(t, f, connID, "Alice Claude")
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, userMCPConnectionsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				enableUserMCPForIsolation(t, f)
				connID := seedAliceMCPConnectionForIsolation(t, f, "Alice Claude Delete")
				return isolationTarget{
					id: connID,
					assertUnchanged: func(t *testing.T) {
						assertMCPConnectionStillPresent(t, f, connID, "Alice Claude Delete")
					},
				}
			},
			allowed: http.StatusNoContent,
		},
	})
}

func enableUserMCPForIsolation(t *testing.T, f isolationFixture) {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": settings.MCPPermissions{
			Mail:  settings.MCPMailPermissions{Read: true, Send: true},
			Tasks: settings.MCPAppPermissions{Read: true, Write: true},
		},
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	for _, cookie := range []*http.Cookie{f.aliceCookie, f.bobCookie, f.adminCookie} {
		stepUpAccount(t, f.ti, cookie, isolationPassword)
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{
			"enabled": true,
		}, cookie, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}
}

func createMailIdentityForMCPIsolation(t *testing.T, f isolationFixture, cookie *http.Cookie) string {
	t.Helper()
	acct := createMailAccountHTTP(t, f, cookie, map[string]any{
		"name":          "Alice MCP Mail",
		"email":         "alice-mcp@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-mcp@example.test",
		"imap_password": "alice-secret-password",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     465,
		"smtp_security": "tls",
	})
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/identities", nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	list := decodeIsolation[struct {
		Items []struct {
			ID        string `json:"id"`
			AccountID string `json:"account_id"`
		} `json:"items"`
	}](t, body)
	for _, it := range list.Items {
		if it.AccountID == acct.ID {
			return it.ID
		}
	}
	t.Fatalf("no Sending Identity found for account %s", acct.ID)
	return ""
}

func createMCPTokenForIsolation(t *testing.T, f isolationFixture, cookie *http.Cookie, label string) auth.CreatedMCPAccessToken {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, userMCPTokensPath, map[string]any{
		"label":  label,
		"expiry": "90d",
	}, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[auth.CreatedMCPAccessToken](t, body)
}

func seedAliceMCPConnectionForIsolation(t *testing.T, f isolationFixture, label string) string {
	t.Helper()
	connID := id.MustNew(id.PrefixMCPConnection)
	familyID := "oaf_iso_" + connID[len(connID)-8:]
	seedMCPFixtureRecords(t, f.ti, mcpSeedInput{
		userID:          f.alice.ID,
		workspaceID:     f.alice.WorkspaceID,
		email:           f.alice.Email,
		connectionID:    connID,
		familyID:        familyID,
		connectionLabel: label,
		withConnection:  true,
		enableUser:      true,
	})
	return connID
}

func assertMCPTokenStillPresent(t *testing.T, f isolationFixture, tokenID, wantLabel string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, userMCPTokensPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	list := decodeIsolation[struct {
		Items []httpapi.MCPAccessTokenRepresentation `json:"items"`
	}](t, body)
	for _, it := range list.Items {
		if it.ID == tokenID {
			if it.Label != wantLabel {
				t.Fatalf("token %s label changed to %q, want %q", tokenID, it.Label, wantLabel)
			}
			return
		}
	}
	t.Fatalf("token %s disappeared after cross-Workspace request", tokenID)
}

func assertMCPConnectionStillPresent(t *testing.T, f isolationFixture, connID, wantName string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, userMCPConnectionsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	list := decodeIsolation[struct {
		Items []httpapi.MCPConnectionRepresentation `json:"items"`
	}](t, body)
	for _, it := range list.Items {
		if it.ID == connID {
			if it.DisplayName != wantName {
				t.Fatalf("connection %s display_name changed to %q, want %q", connID, it.DisplayName, wantName)
			}
			return
		}
	}
	t.Fatalf("connection %s disappeared after cross-Workspace request", connID)
}

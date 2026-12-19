package app_test

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

type seededMCPOAuthConn struct {
	connectionID string
	familyID     string
	accessToken  string
}

// seedActiveMCPOAuthConnection inserts a realistic OAuth MCP Connection and
// active access token for userID/workspaceID with resource bound to ti's
// canonical /mcp resource URL.
func seedActiveMCPOAuthConnection(t *testing.T, ti *testutil.TestInstance, userID, workspaceID, label string, perms auth.MCPPermissions) seededMCPOAuthConn {
	t.Helper()

	connID := id.MustNew(id.PrefixMCPConnection)
	familyID := "oaf_mcp_" + connID[len(connID)-8:]
	rawAccess := base64.RawURLEncoding.EncodeToString([]byte("0123456789abcdef01234567" + connID[len(connID)-8:]))
	if !auth.ValidOpaqueToken(rawAccess) {
		t.Fatalf("generated test opaque token invalid: %q", rawAccess)
	}
	h := sha256.New()
	h.Write([]byte("outpost:v1:oauth.access:"))
	h.Write([]byte(rawAccess))
	accessHash := hex.EncodeToString(h.Sum(nil))

	now := ti.Clock.Now().UTC()
	nowStr := db.FormatTime(now)
	accessExp := db.FormatTime(now.Add(15 * time.Minute))
	idleExp := db.FormatTime(now.Add(30 * 24 * time.Hour))
	maxExp := db.FormatTime(now.Add(90 * 24 * time.Hour))
	resource := auth.CanonicalMCPResourceURL(ti.Instance.Config().PublicURL)

	err := ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.UpsertMCPOAuthClient(ctx, sqlcgen.UpsertMCPOAuthClientParams{
			ID:               "https://claude.ai/oauth/client.json",
			RedirectUri:      "https://claude.ai/api/mcp/auth_callback",
			Loopback:         0,
			RedirectUrisJson: `["https://claude.ai/api/mcp/auth_callback"]`,
			RegistrationType: "cimd",
			ClientName:       "Claude",
			MetadataOrigin:   "https://claude.ai",
			GrantTypesJson:   `["authorization_code","refresh_token"]`,
			CreatedAt:        nowStr,
		}); err != nil {
			return err
		}
		if err := q.InsertMCPOAuthFamily(ctx, sqlcgen.InsertMCPOAuthFamilyParams{
			ID:                familyID,
			ClientID:          "https://claude.ai/oauth/client.json",
			UserID:            userID,
			Resource:          resource,
			IdleExpiresAt:     sql.NullString{String: idleExp, Valid: true},
			AbsoluteExpiresAt: sql.NullString{String: maxExp, Valid: true},
			CreatedAt:         nowStr,
		}); err != nil {
			return err
		}
		if err := q.InsertOAuthToken(ctx, sqlcgen.InsertOAuthTokenParams{
			TokenHash: accessHash,
			FamilyID:  familyID,
			Kind:      "access",
			Scopes:    auth.ScopeMCP,
			ExpiresAt: accessExp,
		}); err != nil {
			return err
		}
		_, err := q.InsertMCPConnection(ctx, sqlcgen.InsertMCPConnectionParams{
			ID:                     connID,
			UserID:                 userID,
			WorkspaceID:            workspaceID,
			OauthFamilyID:          familyID,
			ClientID:               "https://claude.ai/oauth/client.json",
			DisplayName:            label,
			RedirectUri:            "https://claude.ai/api/mcp/auth_callback",
			PermissionsJson:        settings.MarshalMCPPermissions(perms),
			AllowedIdentityIdsJson: "[]",
			CreatedAt:              nowStr,
			UpdatedAt:              nowStr,
			MaxExpiresAt:           maxExp,
		})
		return err
	})
	if err != nil {
		t.Fatalf("seedActiveMCPOAuthConnection: %v", err)
	}
	return seededMCPOAuthConn{
		connectionID: connID,
		familyID:     familyID,
		accessToken:  rawAccess,
	}
}

func seedPendingMCPApprovalAndCode(t *testing.T, ti *testutil.TestInstance, userID, workspaceID, sessionID string) {
	t.Helper()
	now := ti.Clock.Now().UTC()
	nowStr := db.FormatTime(now)
	expStr := db.FormatTime(now.Add(10 * time.Minute))
	maxExp := db.FormatTime(now.Add(24 * time.Hour))
	err := ti.DB.WriteTxSQL(t.Context(), func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		if _, err := tx.ExecContext(ctx, `
INSERT OR IGNORE INTO sessions (id, user_id, workspace_id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			sessionID, userID, workspaceID, "tok_"+sessionID, nowStr, nowStr, maxExp, maxExp); err != nil {
			return err
		}
		if _, err := q.UpsertMCPOAuthClient(ctx, sqlcgen.UpsertMCPOAuthClientParams{
			ID:               "https://claude.ai/oauth/client.json",
			RedirectUri:      "https://claude.ai/api/mcp/auth_callback",
			Loopback:         0,
			RedirectUrisJson: `["https://claude.ai/api/mcp/auth_callback"]`,
			RegistrationType: "cimd",
			ClientName:       "Claude",
			MetadataOrigin:   "https://claude.ai",
			GrantTypesJson:   `["authorization_code","refresh_token"]`,
			CreatedAt:        nowStr,
		}); err != nil {
			return err
		}
		if err := q.InsertMCPOAuthApproval(ctx, sqlcgen.InsertMCPOAuthApprovalParams{
			ApprovalHash:            "apr_hash_" + sessionID,
			ClientID:                "https://claude.ai/oauth/client.json",
			SessionID:               sessionID,
			RedirectUri:             "https://claude.ai/api/mcp/auth_callback",
			Challenge:               "challenge123",
			Scopes:                  auth.ScopeMCP,
			State:                   "state123",
			Purpose:                 "mcp",
			Resource:                auth.CanonicalMCPResourceURL(ti.Instance.Config().PublicURL),
			SelectedPermissionsJson: `{"notes":{"read":true}}`,
			AllowedIdentityIdsJson:  "[]",
			DisplayName:             "Pending Claude",
			ExpiresAt:               expStr,
		}); err != nil {
			return err
		}
		return q.InsertMCPOAuthCode(ctx, sqlcgen.InsertMCPOAuthCodeParams{
			CodeHash:               "code_hash_" + sessionID,
			ClientID:               "https://claude.ai/oauth/client.json",
			SessionID:              sessionID,
			RedirectUri:            "https://claude.ai/api/mcp/auth_callback",
			Challenge:              "challenge123",
			Scopes:                 auth.ScopeMCP,
			Purpose:                "mcp",
			Resource:               auth.CanonicalMCPResourceURL(ti.Instance.Config().PublicURL),
			PermissionsJson:        `{"notes":{"read":true}}`,
			AllowedIdentityIdsJson: "[]",
			DisplayName:            "Pending Claude",
			ExpiresAt:              expStr,
		})
	})
	if err != nil {
		t.Fatalf("seedPendingMCPApprovalAndCode: %v", err)
	}
}

func TestMCPUserOptInOutTokensConnectionsAndSecurityActivity(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	// 1. Fresh User starts with MCP off and Instance MCP off.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, userMCPPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	initial := decodeIsolation[auth.UserMCPResource](t, body)
	if initial.InstanceEnabled || initial.Enabled || len(initial.Items) != 0 {
		t.Fatalf("initial GET /api/v1/me/mcp = %+v, want instance_enabled=false enabled=false items=[]", initial)
	}

	// Enabling User MCP while Instance MCP is off fails with 403 mcp_disabled.
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "mcp_disabled")

	// Enable Instance MCP with a ceiling allowing Mail:Read/Send, Notes:Read/Write, Tasks:Read/Write.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": settings.MCPPermissions{
			Mail:  settings.MCPMailPermissions{Read: true, Send: true},
			Notes: settings.MCPAppPermissions{Read: true, Write: true},
			Tasks: settings.MCPAppPermissions{Read: true, Write: true},
		},
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Advance past Step-up window so Alice must re-authenticate before opt-in.
	f.ti.Clock.Advance(auth.StepUpWindow + time.Minute)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	// Step-up and opt Alice in.
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	optedIn := decodeIsolation[auth.UserMCPResource](t, body)
	if !optedIn.InstanceEnabled || !optedIn.Enabled || !optedIn.AccessTokensEnabled {
		t.Fatalf("after opt-in = %+v, want instance_enabled=true enabled=true access_tokens_enabled=true", optedIn)
	}

	// 2. Token creation requires Step-up, supports 30d/90d/365d/none expiry presets,
	// defaults to all-unchecked and 90d, and returns copy-once op_mcp_<24-hex>_<43-b64url>.
	f.ti.Clock.Advance(auth.StepUpWindow + time.Minute)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, userMCPTokensPath, map[string]any{"label": "No StepUp"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, userMCPTokensPath, map[string]any{
		"label": "Hermes Default",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	if cc := resp.Header.Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Fatalf("create token Cache-Control = %q, want no-store", cc)
	}
	tokDefault := decodeIsolation[auth.CreatedMCPAccessToken](t, body)
	if _, _, ok := auth.ParseMCPAccessToken(tokDefault.Token); !ok {
		t.Fatalf("created token %q does not match op_mcp_<24-hex>_<43-b64url>", tokDefault.Token)
	}
	if !tokDefault.Permissions.IsAllZero() {
		t.Fatalf("default token permissions = %+v, want all-unchecked", tokDefault.Permissions)
	}
	if tokDefault.ExpiresAt == nil || tokDefault.ExpiresAt.Sub(tokDefault.CreatedAt) != 90*24*time.Hour {
		t.Fatalf("default expiry = %v (created=%v), want +90d", tokDefault.ExpiresAt, tokDefault.CreatedAt)
	}

	for _, tc := range []struct {
		preset  string
		wantDur time.Duration
	}{
		{"30d", 30 * 24 * time.Hour},
		{"365d", 365 * 24 * time.Hour},
		{"none", 0},
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, userMCPTokensPath, map[string]any{
			"label":  "Preset " + tc.preset,
			"expiry": tc.preset,
		}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusCreated, "")
		created := decodeIsolation[auth.CreatedMCPAccessToken](t, body)
		if tc.wantDur == 0 {
			if created.ExpiresAt != nil {
				t.Fatalf("expiry=none got ExpiresAt=%v, want nil", created.ExpiresAt)
			}
		} else if created.ExpiresAt == nil || created.ExpiresAt.Sub(created.CreatedAt) != tc.wantDur {
			t.Fatalf("expiry=%s got %v, want +%v", tc.preset, created.ExpiresAt, tc.wantDur)
		}
		// Clean up preset tokens so counts stay predictable below.
		resp, body = doJSONReq(t, f.ti, http.MethodDelete, userMCPTokensPath+"/"+created.ID, nil, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	}

	// 3. Sending Identity allowlist validation & persistence + live permission update preserving muted cells.
	aliceIdentityID := createMailIdentityForMCPIsolation(t, f, f.aliceCookie)
	bobIdentityID := createMailIdentityForMCPIsolation(t, f, f.bobCookie)

	// Invalid syntax -> 422; cross-workspace identity -> 404 (on both POST create and PATCH update).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, userMCPTokensPath, map[string]any{
		"label":                "Cross-Workspace Identity Create",
		"allowed_identity_ids": []string{bobIdentityID},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPTokensPath+"/"+tokDefault.ID, map[string]any{
		"allowed_identity_ids": []string{"not-a-sid"},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPTokensPath+"/"+tokDefault.ID, map[string]any{
		"allowed_identity_ids": []string{bobIdentityID},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Grant Mail:Read, Mail:Send, Notes:Write and restrict Sending Identity to Alice's identity.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPTokensPath+"/"+tokDefault.ID, map[string]any{
		"label": "Hermes Renamed Secret99",
		"permissions": auth.MCPPermissions{
			Mail:  auth.MCPMailPermissions{Read: true, Send: true},
			Notes: auth.MCPAppPermissions{Read: true, Write: true},
		},
		"allowed_identity_ids": []string{aliceIdentityID},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	updatedTok := decodeIsolation[httpapi.MCPAccessTokenRepresentation](t, body)
	if updatedTok.Label != "Hermes Renamed Secret99" || !updatedTok.Permissions.Mail.Send || !updatedTok.Permissions.Notes.Write ||
		len(updatedTok.AllowedIdentityIDs) != 1 || updatedTok.AllowedIdentityIDs[0] != aliceIdentityID {
		t.Fatalf("updated token = %+v", updatedTok)
	}

	// Seed an OAuth MCP Connection too so we verify unified list + connection rename/permissions/revoke.
	conn := seedActiveMCPOAuthConnection(t, f.ti, f.alice.ID, f.alice.WorkspaceID, "Claude Desktop", auth.MCPPermissions{
		Mail:  auth.MCPMailPermissions{Read: true, Send: true},
		Notes: auth.MCPAppPermissions{Read: true, Write: true},
	})

	// Admin tightens ceiling: turns OFF Mail:Send and Notes:Write, keeps Notes:Read and Tasks:Read on.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"ceiling": settings.MCPPermissions{
			Mail:  settings.MCPMailPermissions{Read: true, Send: false},
			Notes: settings.MCPAppPermissions{Read: true, Write: false},
			Tasks: settings.MCPAppPermissions{Read: true, Write: false},
		},
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Unified GET /api/v1/me/mcp must show both connection and token with muted_by_admin=true.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, userMCPPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	unified := decodeIsolation[auth.UserMCPResource](t, body)
	if unified.ActiveConnections != 1 || unified.ActiveAccessTokens != 1 || len(unified.Items) != 2 {
		t.Fatalf("unified counts = (conns=%d, tokens=%d, items=%d), want (1, 1, 2)", unified.ActiveConnections, unified.ActiveAccessTokens, len(unified.Items))
	}
	for _, item := range unified.Items {
		if !item.MutedByAdmin {
			t.Fatalf("expected item %s (%s) to have muted_by_admin=true", item.ID, item.Kind)
		}
		if item.EffectivePermissions.Notes.Write || item.EffectivePermissions.Mail.Send {
			t.Fatalf("expected Admin-disabled cells to be false in effective_permissions for %s: %+v", item.ID, item.EffectivePermissions)
		}
		if !item.Permissions.Notes.Write || !item.Permissions.Mail.Send {
			t.Fatalf("expected stored permissions to retain Admin-muted cells for %s: %+v", item.ID, item.Permissions)
		}
	}

	// Updating permissions on BOTH token and connection while Mail:Send & Notes:Write are muted
	// MUST preserve stored Mail:Send=true and Notes:Write=true even when request sends false for them.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPTokensPath+"/"+tokDefault.ID, map[string]any{
		"permissions": auth.MCPPermissions{
			Mail:  auth.MCPMailPermissions{Read: false, Send: false},
			Notes: auth.MCPAppPermissions{Read: true, Write: false},
			Tasks: auth.MCPAppPermissions{Read: true, Write: true}, // Write disabled by Admin -> cannot pre-grant
		},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tokMerged := decodeIsolation[httpapi.MCPAccessTokenRepresentation](t, body)
	if tokMerged.Permissions.Mail.Read || !tokMerged.Permissions.Mail.Send || !tokMerged.Permissions.Notes.Write ||
		!tokMerged.Permissions.Tasks.Read || tokMerged.Permissions.Tasks.Write || !tokMerged.MutedByAdmin {
		t.Fatalf("token permission merge did not preserve Admin-muted cells properly: %+v", tokMerged)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPConnectionsPath+"/"+conn.connectionID, map[string]any{
		"display_name": "Claude Work SecretConn99",
		"permissions": auth.MCPPermissions{
			Mail:  auth.MCPMailPermissions{Read: true, Send: false},
			Notes: auth.MCPAppPermissions{Read: true, Write: false},
			Tasks: auth.MCPAppPermissions{Read: true},
		},
		"allowed_identity_ids": []string{aliceIdentityID},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	connMerged := decodeIsolation[httpapi.MCPConnectionRepresentation](t, body)
	if connMerged.DisplayName != "Claude Work SecretConn99" || !connMerged.Permissions.Mail.Send ||
		!connMerged.Permissions.Notes.Write || !connMerged.Permissions.Tasks.Read || !connMerged.MutedByAdmin ||
		len(connMerged.AllowedIdentityIDs) != 1 || connMerged.AllowedIdentityIDs[0] != aliceIdentityID {
		t.Fatalf("connection permission merge/rename unexpected: %+v", connMerged)
	}

	// 4. Irreversible opt-out returns 409 with active counts unless confirmed,
	// then revokes all connections, tokens, and pending approvals/codes.
	seedPendingMCPApprovalAndCode(t, f.ti, f.alice.ID, f.alice.WorkspaceID, "ses_alice_pending_optout")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{
		"enabled":         false,
		"confirm_disable": false,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "mcp_disable_confirmation_required")
	var preview map[string]any
	if err := json.Unmarshal(body, &preview); err != nil {
		t.Fatalf("decode disable preview: %v", err)
	}
	if preview["active_connections"] != float64(1) || preview["active_access_tokens"] != float64(1) {
		t.Fatalf("disable preview counts = (%v, %v), want (1, 1)", preview["active_connections"], preview["active_access_tokens"])
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, userMCPDisablePath, map[string]any{
		"confirm": true,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	disabled := decodeIsolation[auth.UserMCPDisableResponse](t, body)
	if disabled.MCP.Enabled || disabled.Revoked.RevokedConnections != 1 || disabled.Revoked.RevokedAccessTokens != 1 ||
		disabled.Revoked.PendingApprovalsCleared != 1 || disabled.Revoked.PendingCodesCleared != 1 {
		t.Fatalf("disable response = %+v", disabled)
	}

	// Turning MCP back on restores nothing.
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	reEnabled := decodeIsolation[auth.UserMCPResource](t, body)
	if !reEnabled.Enabled || len(reEnabled.Items) != 0 || reEnabled.ActiveConnections != 0 || reEnabled.ActiveAccessTokens != 0 {
		t.Fatalf("re-enabled MCP should restore nothing, got %+v", reEnabled)
	}

	// 5. User Security Activity includes mcp.* events and never leaks user-typed labels.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/security/activity?limit=50", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), "Hermes Renamed Secret99") || strings.Contains(string(body), "Claude Work SecretConn99") {
		t.Fatalf("security activity leaked user-typed MCP label: %s", string(body))
	}
	activityPage := decodeIsolation[struct {
		Items []struct {
			Action string `json:"action"`
		} `json:"items"`
	}](t, body)
	seen := make(map[string]bool)
	for _, it := range activityPage.Items {
		seen[it.Action] = true
	}
	for _, want := range []string{
		auth.AuditActionMCPEnabled,
		auth.AuditActionMCPTokenCreated,
		auth.AuditActionMCPTokenRenamed,
		auth.AuditActionMCPTokenUpdated,
		auth.AuditActionMCPTokenRevoked,
		auth.AuditActionMCPConnectionRenamed,
		auth.AuditActionMCPConnectionUpdated,
		auth.AuditActionMCPDisabled,
	} {
		if !seen[want] {
			t.Errorf("User Security Activity missing expected audit action %q (seen=%v)", want, seen)
		}
	}
}

func TestMCPUserAuthKindMCPTransactionalReChecksAgainstRealDomainWrite(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	// Enable Instance MCP + Tasks:Write ceiling + Alice MCP opt-in.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": settings.MCPPermissions{
			Tasks: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		},
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Create a real Task for Alice so we can exercise real Tasks().UpdateTask domain writes.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/tasks", map[string]any{"title": "Initial Task"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	createdTask := decodeIsolation[tasks.TaskResource](t, body)

	// Create an MCP Access Token with Tasks:Write AND seed an OAuth MCP Connection with Tasks:Write.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, userMCPTokensPath, map[string]any{
		"label":       "Tasks Bot",
		"expiry":      "30d",
		"permissions": auth.MCPPermissions{Tasks: auth.MCPAppPermissions{Read: true, Write: true}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	tok := decodeIsolation[auth.CreatedMCPAccessToken](t, body)

	conn := seedActiveMCPOAuthConnection(t, f.ti, f.alice.ID, f.alice.WorkspaceID, "Claude Tasks", auth.MCPPermissions{
		Tasks: auth.MCPAppPermissions{Read: true, Write: true},
	})

	// Authenticate both credentials on /mcp via auth.Service.Authenticate.
	tokReq := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	tokReq.Header.Set("Authorization", "Bearer "+tok.Token)
	tokPrincipal, err := f.ti.Instance.Auth().Authenticate(t.Context(), tokReq)
	if err != nil || tokPrincipal == nil || tokPrincipal.AuthKind != authctx.AuthKindMCP || tokPrincipal.IsAdmin {
		t.Fatalf("Authenticate(token on /mcp) = (%+v, %v)", tokPrincipal, err)
	}

	connReq := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	connReq.Header.Set("Authorization", "Bearer "+conn.accessToken)
	connPrincipal, err := f.ti.Instance.Auth().Authenticate(t.Context(), connReq)
	if err != nil || connPrincipal == nil || connPrincipal.AuthKind != authctx.AuthKindMCP || connPrincipal.IsAdmin {
		t.Fatalf("Authenticate(connection on /mcp) = (%+v, %v)", connPrincipal, err)
	}

	// 1. Missing MCPRequired fails closed on real domain write.
	newTitle := "Should Fail Missing Required"
	if _, err := f.ti.Instance.Tasks().UpdateTask(t.Context(), tokPrincipal, createdTask.ID, tasks.UpdateTaskParams{
		IfMatch: createdTask.ETag,
		Title:   &newTitle,
	}); !errors.Is(err, auth.ErrMCPPermissionDenied) {
		t.Fatalf("UpdateTask without MCPRequired err = %v, want ErrMCPPermissionDenied", err)
	}

	// 2. Admin and step-up checks always fail closed for AuthKindMCP.
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return f.ti.Instance.Auth().AuthorizeMutation(ctx, q, tokPrincipal.WithMCPRequired("tasks", "write"), true, false)
	}); !errors.Is(err, auth.ErrAdminRequired) {
		t.Fatalf("AuthorizeMutation(admin=true) err = %v, want ErrAdminRequired", err)
	}
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return f.ti.Instance.Auth().AuthorizeMutation(ctx, q, tokPrincipal.WithMCPRequired("tasks", "write"), false, true)
	}); !errors.Is(err, auth.ErrStepUpRequired) {
		t.Fatalf("AuthorizeMutation(stepUp=true) err = %v, want ErrStepUpRequired", err)
	}

	// 3. Real domain write succeeds with live (tasks, write) for BOTH token and connection principals!
	title1 := "Updated By Token"
	updated1, err := f.ti.Instance.Tasks().UpdateTask(t.Context(), tokPrincipal.WithMCPRequired("tasks", "write"), createdTask.ID, tasks.UpdateTaskParams{
		IfMatch: createdTask.ETag,
		Title:   &title1,
	})
	if err != nil || updated1.Title != title1 {
		t.Fatalf("token UpdateTask = (%+v, %v), want title %q", updated1, err, title1)
	}

	title2 := "Updated By Connection"
	updated2, err := f.ti.Instance.Tasks().UpdateTask(t.Context(), connPrincipal.WithMCPRequired("tasks", "write"), createdTask.ID, tasks.UpdateTaskParams{
		IfMatch: updated1.ETag,
		Title:   &title2,
	})
	if err != nil || updated2.Title != title2 {
		t.Fatalf("connection UpdateTask = (%+v, %v), want title %q", updated2, err, title2)
	}

	// 4. Disallowed tier (tasks, delete) is rejected inside the SQLite write transaction.
	if err := f.ti.Instance.Tasks().DeleteTask(t.Context(), tokPrincipal.WithMCPRequired("tasks", "delete"), createdTask.ID, updated2.ETag); !errors.Is(err, auth.ErrMCPPermissionDenied) {
		t.Fatalf("DeleteTask without tasks:delete err = %v, want ErrMCPPermissionDenied", err)
	}

	// 5. Tightening Admin ceiling immediately blocks an already-authenticated Principal inside WriteTx.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"ceiling": settings.MCPPermissions{
			Tasks: settings.MCPAppPermissions{Read: true, Write: false},
		},
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	titleBlocked := "Blocked By Ceiling"
	if _, err := f.ti.Instance.Tasks().UpdateTask(t.Context(), tokPrincipal.WithMCPRequired("tasks", "write"), createdTask.ID, tasks.UpdateTaskParams{
		IfMatch: updated2.ETag,
		Title:   &titleBlocked,
	}); !errors.Is(err, auth.ErrMCPPermissionDenied) {
		t.Fatalf("UpdateTask after Admin ceiling tightened err = %v, want ErrMCPPermissionDenied", err)
	}

	// Restore ceiling, then tighten credential permissions -> blocked inside WriteTx.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"ceiling": settings.MCPPermissions{
			Tasks: settings.MCPAppPermissions{Read: true, Write: true},
		},
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPTokensPath+"/"+tok.ID, map[string]any{
		"permissions": auth.MCPPermissions{Tasks: auth.MCPAppPermissions{Read: true, Write: false}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	if _, err := f.ti.Instance.Tasks().UpdateTask(t.Context(), tokPrincipal.WithMCPRequired("tasks", "write"), createdTask.ID, tasks.UpdateTaskParams{
		IfMatch: updated2.ETag,
		Title:   &titleBlocked,
	}); !errors.Is(err, auth.ErrMCPPermissionDenied) {
		t.Fatalf("UpdateTask after token permission removed err = %v, want ErrMCPPermissionDenied", err)
	}

	// 6. Flipping users.mcp_enabled = 0 blocks already-authenticated connection inside WriteTx.
	if err := f.ti.DB.WriteQueries().SetUserMCPEnabled(t.Context(), sqlcgen.SetUserMCPEnabledParams{
		McpEnabled: 0,
		UpdatedAt:  db.FormatTime(f.ti.Clock.Now().UTC()),
		ID:         f.alice.ID,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.ti.Instance.Tasks().UpdateTask(t.Context(), connPrincipal.WithMCPRequired("tasks", "write"), createdTask.ID, tasks.UpdateTaskParams{
		IfMatch: updated2.ETag,
		Title:   &titleBlocked,
	}); !errors.Is(err, auth.ErrMCPUserDisabled) {
		t.Fatalf("UpdateTask while users.mcp_enabled=0 err = %v, want ErrMCPUserDisabled", err)
	}

	// 7. Re-enable User MCP, then suspend Alice -> blocked with ErrUnauthenticated.
	if err := f.ti.DB.WriteQueries().SetUserMCPEnabled(t.Context(), sqlcgen.SetUserMCPEnabledParams{
		McpEnabled: 1,
		UpdatedAt:  db.FormatTime(f.ti.Clock.Now().UTC()),
		ID:         f.alice.ID,
	}); err != nil {
		t.Fatal(err)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID, map[string]any{
		"status": "suspended",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	if _, err := f.ti.Instance.Tasks().UpdateTask(t.Context(), connPrincipal.WithMCPRequired("tasks", "write"), createdTask.ID, tasks.UpdateTaskParams{
		IfMatch: updated2.ETag,
		Title:   &titleBlocked,
	}); !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("UpdateTask after User suspended err = %v, want ErrUnauthenticated", err)
	}
}

func TestMCPUserSurfaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	// Enable Instance MCP + Alice MCP + create MCP Access Token + MCP OAuth Connection + DAV App Password.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": settings.ReadOnlyMCPPermissions(),
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, userMCPTokensPath, map[string]any{
		"label":       "Isolation Bot",
		"expiry":      "90d",
		"permissions": settings.ReadOnlyMCPPermissions(),
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	mcpToken := decodeIsolation[auth.CreatedMCPAccessToken](t, body)

	mcpConn := seedActiveMCPOAuthConnection(t, f.ti, f.alice.ID, f.alice.WorkspaceID, "Isolation Claude", settings.ReadOnlyMCPPermissions())

	appPwd, _ := f.createAppPassword(t, f.aliceCookie, "DAV Device", "")

	// Also mint a real REST/DAV OAuth access token (purpose='api', scopes='workspace:read workspace:write dav').
	apiRawToken := base64.RawURLEncoding.EncodeToString([]byte("api-token-32-bytes-for-isolation"))
	h := sha256.New()
	h.Write([]byte("outpost:v1:oauth.access:"))
	h.Write([]byte(apiRawToken))
	apiHash := hex.EncodeToString(h.Sum(nil))
	now := f.ti.Clock.Now().UTC()
	nowStr := db.FormatTime(now)
	expStr := db.FormatTime(now.Add(15 * time.Minute))
	if err := f.ti.DB.WriteTxSQL(t.Context(), func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO oauth_clients (id, redirect_uri, loopback, purpose, registration_type, created_at) VALUES ('native_api_iso', 'outpost://cb', 0, 'api', 'builtin', ?)`, nowStr); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO oauth_families (id, client_id, user_id, session_id, purpose, resource, idle_expires_at, absolute_expires_at) VALUES ('oaf_api_iso', 'native_api_iso', ?, NULL, 'api', '', ?, ?)`, f.alice.ID, expStr, expStr); err != nil {
			return err
		}
		return q.InsertOAuthToken(ctx, sqlcgen.InsertOAuthTokenParams{
			TokenHash: apiHash,
			FamilyID:  "oaf_api_iso",
			Kind:      "access",
			Scopes:    auth.ScopeRead + " " + auth.ScopeWrite + " " + auth.ScopeDAV,
			ExpiresAt: expStr,
		})
	}); err != nil {
		t.Fatalf("seed API OAuth token: %v", err)
	}

	// Also plant a poisoned 'api'-purpose family carrying an MCP resource and one carrying 'mcp' scope
	// to prove Authenticate checks all three isolation invariants (purpose, resource, scope).
	poisonedResourceRaw := base64.RawURLEncoding.EncodeToString([]byte("poison-resource-32-bytes-test001"))
	poisonedScopeRaw := base64.RawURLEncoding.EncodeToString([]byte("poison-scope-32-bytes-test000002"))
	seedPoisoned := func(famID, raw, resource, scopes string) {
		ph := sha256.New()
		ph.Write([]byte("outpost:v1:oauth.access:"))
		ph.Write([]byte(raw))
		if err := f.ti.DB.WriteTxSQL(t.Context(), func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
			if _, err := tx.ExecContext(ctx, `INSERT INTO oauth_families (id, client_id, user_id, session_id, purpose, resource, idle_expires_at, absolute_expires_at) VALUES (?, 'native_api_iso', ?, NULL, 'api', ?, ?, ?)`, famID, f.alice.ID, resource, expStr, expStr); err != nil {
				return err
			}
			return q.InsertOAuthToken(ctx, sqlcgen.InsertOAuthTokenParams{
				TokenHash: hex.EncodeToString(ph.Sum(nil)),
				FamilyID:  famID,
				Kind:      "access",
				Scopes:    scopes,
				ExpiresAt: expStr,
			})
		}); err != nil {
			t.Fatalf("seed poisoned token %s: %v", famID, err)
		}
	}
	seedPoisoned("oaf_poison_res", poisonedResourceRaw, auth.CanonicalMCPResourceURL(f.ti.Instance.Config().PublicURL), auth.ScopeRead)
	seedPoisoned("oaf_poison_scp", poisonedScopeRaw, "", auth.ScopeMCP)

	// 1. MCP credentials MUST be rejected on /api/v1/* (including scope-exempt /api/v1/auth/logout) AND /dav/*.
	davPath := "/dav/" + f.alice.Username + "/calendars/"
	mcpBearers := []struct {
		name  string
		token string
	}{
		{"op_mcp_token", mcpToken.Token},
		{"mcp_oauth_access_token", mcpConn.accessToken},
		{"mcp_resource_bound_token", poisonedResourceRaw},
		{"mcp_scope_token", poisonedScopeRaw},
	}
	for _, cred := range mcpBearers {
		for _, ep := range []struct {
			method string
			path   string
		}{
			{http.MethodGet, "/api/v1/me"},
			{http.MethodPost, "/api/v1/auth/logout"},
			{http.MethodGet, "/api/v1/tasks"},
			{"PROPFIND", davPath},
		} {
			req, err := http.NewRequestWithContext(t.Context(), ep.method, f.ti.Server.URL+ep.path, nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Authorization", "Bearer "+cred.token)
			res, err := f.ti.Server.Client().Do(req)
			if err != nil {
				t.Fatalf("%s %s with %s: %v", ep.method, ep.path, cred.name, err)
			}
			_ = res.Body.Close()
			if res.StatusCode != http.StatusUnauthorized {
				t.Fatalf("%s %s with %s returned %d, want 401", ep.method, ep.path, cred.name, res.StatusCode)
			}
		}
	}

	// Using op_mcp_... as Basic Auth password on /dav/* must also fail with 401.
	davBasicReq, err := http.NewRequestWithContext(t.Context(), "PROPFIND", f.ti.Server.URL+davPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	davBasicReq.SetBasicAuth(f.alice.Username, mcpToken.Token)
	davBasicResp, err := f.ti.Server.Client().Do(davBasicReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = davBasicResp.Body.Close()
	if davBasicResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("DAV Basic Auth with op_mcp_ token returned %d, want 401", davBasicResp.StatusCode)
	}

	// Sanity check: the real API OAuth token DOES work on /api/v1/me and /dav/*.
	apiReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, f.ti.Server.URL+"/api/v1/me", nil)
	apiReq.Header.Set("Authorization", "Bearer "+apiRawToken)
	apiResp, err := f.ti.Server.Client().Do(apiReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = apiResp.Body.Close()
	if apiResp.StatusCode != http.StatusOK {
		t.Fatalf("sanity check: REST OAuth token on /api/v1/me = %d, want 200", apiResp.StatusCode)
	}

	// 2. REST/DAV credentials MUST be rejected on /mcp inside auth.Service.Authenticate!
	// - Browser session cookie
	sessMCPReq := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	sessMCPReq.AddCookie(f.aliceCookie)
	if p, err := f.ti.Instance.Auth().Authenticate(t.Context(), sessMCPReq); p != nil || !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("session cookie on /mcp = (%+v, %v), want (nil, ErrUnauthenticated)", p, err)
	}

	// - DAV App Password (Basic and Bearer)
	davBasicMCP := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	davBasicMCP.SetBasicAuth(f.alice.Username, appPwd.Password)
	if p, err := f.ti.Instance.Auth().Authenticate(t.Context(), davBasicMCP); p != nil || !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("Basic DAV password on /mcp = (%+v, %v), want (nil, ErrUnauthenticated)", p, err)
	}
	davBearerMCP := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	davBearerMCP.Header.Set("Authorization", "Bearer "+appPwd.Password)
	if p, err := f.ti.Instance.Auth().Authenticate(t.Context(), davBearerMCP); p != nil || !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("Bearer DAV password on /mcp = (%+v, %v), want (nil, ErrUnauthenticated)", p, err)
	}

	// - REST/DAV OAuth Bearer token
	apiBearerMCP := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	apiBearerMCP.Header.Set("Authorization", "Bearer "+apiRawToken)
	if p, err := f.ti.Instance.Auth().Authenticate(t.Context(), apiBearerMCP); p != nil || !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("REST/DAV OAuth Bearer on /mcp = (%+v, %v), want (nil, ErrUnauthenticated)", p, err)
	}

	// 3. Valid MCP credentials on /mcp return 403 ErrMCPUserDisabled (without insufficient_scope)
	// when users.mcp_enabled = 0, while revoked/invalid tokens still return 401 ErrUnauthenticated.
	if err := f.ti.DB.WriteQueries().SetUserMCPEnabled(t.Context(), sqlcgen.SetUserMCPEnabledParams{
		McpEnabled: 0,
		UpdatedAt:  db.FormatTime(f.ti.Clock.Now().UTC()),
		ID:         f.alice.ID,
	}); err != nil {
		t.Fatal(err)
	}
	for _, raw := range []string{mcpToken.Token, mcpConn.accessToken} {
		req := httptest.NewRequest(http.MethodPost, "/mcp", nil)
		req.Header.Set("Authorization", "Bearer "+raw)
		_, err := f.ti.Instance.Auth().Authenticate(t.Context(), req)
		var authErr authctx.AuthError
		if !errors.Is(err, auth.ErrMCPUserDisabled) || !errors.As(err, &authErr) || authErr.HTTPStatus() != http.StatusForbidden || authErr.ProblemCode() == "insufficient_scope" {
			t.Fatalf("active MCP token with users.mcp_enabled=0 err = %v, want 403 ErrMCPUserDisabled without insufficient_scope", err)
		}
	}
	invalidMCPReq := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	invalidMCPReq.Header.Set("Authorization", "Bearer op_mcp_0123456789abcdef01234567_"+base64.RawURLEncoding.EncodeToString(make([]byte, 32)))
	if _, err := f.ti.Instance.Auth().Authenticate(t.Context(), invalidMCPReq); !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("invalid MCP token with users.mcp_enabled=0 err = %v, want ErrUnauthenticated (401)", err)
	}
}

func TestMCPUserSharedIPAuthFailureRateLimiter(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32,::1/128",
	}))

	const attackerIP = "203.0.113.99"
	const innocentIP = "198.51.100.55"

	postBadOAuthToken := func(clientIP string) *http.Response {
		form := url.Values{
			"grant_type":    {"authorization_code"},
			"client_id":     {"unknown-client"},
			"code":          {"invalid"},
			"redirect_uri":  {"http://127.0.0.1:9999/cb"},
			"code_verifier": {"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
		}
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.ti.Server.URL+auth.OAuthTokenPath, strings.NewReader(form.Encode()))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("X-Forwarded-For", clientIP)
		res, err := f.ti.Server.Client().Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", auth.OAuthTokenPath, err)
		}
		return res
	}

	// Spend 20 failures on /api/v1/oauth/token and 10 shared failures on /mcp -> 30 total.
	for i := 0; i < 20; i++ {
		res := postBadOAuthToken(attackerIP)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusBadRequest {
			t.Fatalf("failure %d on /oauth/token = %d, want 400", i+1, res.StatusCode)
		}
	}
	for i := 0; i < 10; i++ {
		f.ti.Instance.Auth().RecordMCPAuthFailure(attackerIP)
	}

	// Next request to /api/v1/oauth/token MUST return 429 + Retry-After.
	lockedResp := postBadOAuthToken(attackerIP)
	_ = lockedResp.Body.Close()
	if lockedResp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("31st attempt on /oauth/token = %d, want 429", lockedResp.StatusCode)
	}
	retryAfter, err := strconv.Atoi(lockedResp.Header.Get("Retry-After"))
	if err != nil || retryAfter < 1 {
		t.Fatalf("Retry-After header = %q, want positive integer seconds", lockedResp.Header.Get("Retry-After"))
	}

	// Shared /mcp check from the same IP is ALSO blocked immediately.
	if err := f.ti.Instance.Auth().CheckMCPAuthRateLimit(t.Context(), attackerIP, "mcp"); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("shared CheckMCPAuthRateLimit(mcp) err = %v, want ErrRateLimited", err)
	}
	// Repeat blocked calls in the same window must still emit ONLY ONE mcp.auth_rate_limited audit row.
	for i := 0; i < 3; i++ {
		res := postBadOAuthToken(attackerIP)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusTooManyRequests {
			t.Fatalf("repeat blocked attempt = %d, want 429", res.StatusCode)
		}
	}

	var auditCount int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM audit_logs WHERE action = ? AND client_ip = ?`, auth.AuditActionMCPAuthRateLimited, attackerIP).Scan(&auditCount); err != nil {
		t.Fatal(err)
	}
	if auditCount != 1 {
		t.Fatalf("mcp.auth_rate_limited audit count = %d, want 1 (once per window)", auditCount)
	}

	// A different IP is unaffected.
	otherResp := postBadOAuthToken(innocentIP)
	_ = otherResp.Body.Close()
	if otherResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unrelated IP returned %d, want 400 (not rate-limited)", otherResp.StatusCode)
	}

	// Advancing clock past 5 minutes clears the lockout cleanly.
	f.ti.Clock.Advance(auth.MCPAuthFailureWindow + time.Second)
	recovered := postBadOAuthToken(attackerIP)
	_ = recovered.Body.Close()
	if recovered.StatusCode != http.StatusBadRequest {
		t.Fatalf("after 5m window recovery returned %d, want 400", recovered.StatusCode)
	}
}

func TestMCPUserAccountLifecycleAndLiveOutboxRevocation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	// Enable Instance MCP + Alice MCP + Mail account so we can stage pending_approval Outbox rows.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": settings.MCPPermissions{
			Mail: settings.MCPMailPermissions{Read: true, Send: true},
		},
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Lifecycle Mail",
		"email":         "alice-life@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-life@example.test",
		"imap_password": "alice-secret-password",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     465,
		"smtp_security": "tls",
	})

	// Create 1 MCP Access Token and 1 MCP Connection for Alice.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, userMCPTokensPath, map[string]any{
		"label":       "Lifecycle Token",
		"expiry":      "90d",
		"permissions": auth.MCPPermissions{Mail: auth.MCPMailPermissions{Read: true, Send: true}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	tok := decodeIsolation[auth.CreatedMCPAccessToken](t, body)

	conn := seedActiveMCPOAuthConnection(t, f.ti, f.alice.ID, f.alice.WorkspaceID, "Lifecycle Claude", auth.MCPPermissions{
		Mail: auth.MCPMailPermissions{Read: true, Send: true},
	})

	// Stage pending_approval Outbox rows attributed to each credential.
	tokOutbox, _, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID: f.alice.WorkspaceID,
		UserID:      f.alice.ID,
		AccountID:   acct.ID,
		To:          []mail.MailAddress{{Address: "carol@example.test"}},
		Subject:     "Staged by Token",
		BodyText:    "Hello from token",
		SourceKind:  mail.MCPSourceKindToken,
		SourceID:    tok.ID,
		SourceLabel: "Lifecycle Token",
	})
	if err != nil {
		t.Fatalf("StageMCPOutbox(token): %v", err)
	}
	connOutbox, _, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID: f.alice.WorkspaceID,
		UserID:      f.alice.ID,
		AccountID:   acct.ID,
		To:          []mail.MailAddress{{Address: "dave@example.test"}},
		Subject:     "Staged by Connection",
		BodyText:    "Hello from connection",
		SourceKind:  mail.MCPSourceKindConnection,
		SourceID:    conn.connectionID,
		SourceLabel: "Lifecycle Claude",
	})
	if err != nil {
		t.Fatalf("StageMCPOutbox(connection): %v", err)
	}

	// While both credentials exist, live revocation resolution reports mcp_source_revoked=false.
	getOutbox := func(idVal string) mail.MailOutboxResource {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, mailOutboxPath+"/"+idVal, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[mail.MailOutboxResource](t, body)
	}
	if v := getOutbox(tokOutbox.ID); v.MCPSourceRevoked || v.MCPSourceLabel != "Lifecycle Token" {
		t.Fatalf("active token outbox = (revoked=%v, label=%q), want (false, Lifecycle Token)", v.MCPSourceRevoked, v.MCPSourceLabel)
	}
	if v := getOutbox(connOutbox.ID); v.MCPSourceRevoked || v.MCPSourceLabel != "Lifecycle Claude" {
		t.Fatalf("active connection outbox = (revoked=%v, label=%q), want (false, Lifecycle Claude)", v.MCPSourceRevoked, v.MCPSourceLabel)
	}

	// 1. ChangePassword with default revoke_mcp_connections=false preserves MCP Connections and Tokens.
	newPass1 := "changed-password-one-1234"
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/me/security/password", map[string]any{
		"current_password":      isolationPassword,
		"new_password":          newPass1,
		"revoke_other_sessions": true,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, userMCPPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterPW1 := decodeIsolation[auth.UserMCPResource](t, body)
	if afterPW1.ActiveConnections != 1 || afterPW1.ActiveAccessTokens != 1 {
		t.Fatalf("ChangePassword(revoke_mcp_connections=false) should preserve MCP creds, got %+v", afterPW1)
	}

	// 2. ChangePassword with revoke_mcp_connections=true revokes MCP Connections (and pending approvals/codes),
	// preserves MCP Access Tokens AND pending_approval Outbox rows, and live-resolves (revoked) on the connection Outbox row!
	seedPendingMCPApprovalAndCode(t, f.ti, f.alice.ID, f.alice.WorkspaceID, "ses_alice_pw_revoke")
	stepUpAccount(t, f.ti, f.aliceCookie, newPass1)
	newPass2 := "changed-password-two-5678"
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/me/security/password", map[string]any{
		"current_password":       newPass1,
		"new_password":           newPass2,
		"revoke_mcp_connections": true,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, userMCPPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterPW2 := decodeIsolation[auth.UserMCPResource](t, body)
	if afterPW2.ActiveConnections != 0 || afterPW2.ActiveAccessTokens != 1 {
		t.Fatalf("ChangePassword(revoke_mcp_connections=true) counts = (conns=%d, tokens=%d), want (0, 1)", afterPW2.ActiveConnections, afterPW2.ActiveAccessTokens)
	}
	if v := getOutbox(connOutbox.ID); !v.MCPSourceRevoked || v.MCPSourceLabel != "Lifecycle Claude" {
		t.Fatalf("revoked connection outbox = (revoked=%v, label=%q), want (true, Lifecycle Claude)", v.MCPSourceRevoked, v.MCPSourceLabel)
	}
	if v := getOutbox(tokOutbox.ID); v.MCPSourceRevoked {
		t.Fatalf("unrevoked token outbox should still have mcp_source_revoked=false: %+v", v)
	}

	// 3. Routine single-token revocation + Admin Mail:Send toggle-off preserve pending_approval Outbox rows
	// and live-resolve mcp_source_revoked=true on the revoked token's Outbox row.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, userMCPTokensPath+"/"+tok.ID, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	if v := getOutbox(tokOutbox.ID); !v.MCPSourceRevoked || v.MCPSourceLabel != "Lifecycle Token" {
		t.Fatalf("revoked token outbox = (revoked=%v, label=%q), want (true, Lifecycle Token)", v.MCPSourceRevoked, v.MCPSourceLabel)
	}

	// Admin toggling Mail:Send off preserves pending_approval rows.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"ceiling": settings.MCPPermissions{Mail: settings.MCPMailPermissions{Read: true, Send: false}},
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if v := getOutbox(tokOutbox.ID); v.Status != mail.OutboxPendingApproval {
		t.Fatalf("Admin Mail:Send toggle-off altered pending_approval outbox: %+v", v)
	}

	// 4. User suspension revokes all MCP credentials + pending approvals/codes, deletes ALL
	// pending_approval mail_outbox rows, and resets users.mcp_enabled = 0 in the suspend transaction!
	stepUpAccount(t, f.ti, f.aliceCookie, newPass2)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, userMCPTokensPath, map[string]any{"label": "Pre-Suspend Token"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	seedActiveMCPOAuthConnection(t, f.ti, f.alice.ID, f.alice.WorkspaceID, "Pre-Suspend Claude", auth.MCPPermissions{})
	seedPendingMCPApprovalAndCode(t, f.ti, f.alice.ID, f.alice.WorkspaceID, "ses_alice_suspend")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID, map[string]any{
		"status": "suspended",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	countRows := func(query string, args ...any) int {
		t.Helper()
		var n int
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(), query, args...).Scan(&n); err != nil {
			t.Fatalf("query %q: %v", query, err)
		}
		return n
	}
	if n := countRows(`SELECT mcp_enabled FROM users WHERE id = ?`, f.alice.ID); n != 0 {
		t.Fatalf("after suspend users.mcp_enabled = %d, want 0", n)
	}
	if n := countRows(`SELECT COUNT(*) FROM mcp_connections WHERE user_id = ?`, f.alice.ID); n != 0 {
		t.Fatalf("after suspend mcp_connections = %d, want 0", n)
	}
	if n := countRows(`SELECT COUNT(*) FROM mcp_access_tokens WHERE user_id = ?`, f.alice.ID); n != 0 {
		t.Fatalf("after suspend mcp_access_tokens = %d, want 0", n)
	}
	if n := countRows(`SELECT COUNT(*) FROM oauth_approvals WHERE purpose = 'mcp' AND session_id IN (SELECT id FROM sessions WHERE user_id = ?)`, f.alice.ID); n != 0 {
		t.Fatalf("after suspend pending MCP approvals = %d, want 0", n)
	}
	if n := countRows(`SELECT COUNT(*) FROM oauth_auth_codes WHERE purpose = 'mcp' AND session_id IN (SELECT id FROM sessions WHERE user_id = ?)`, f.alice.ID); n != 0 {
		t.Fatalf("after suspend pending MCP codes = %d, want 0", n)
	}
	if n := countRows(`SELECT COUNT(*) FROM mail_outbox WHERE workspace_id = ? AND status = 'pending_approval'`, f.alice.WorkspaceID); n != 0 {
		t.Fatalf("after suspend pending_approval mail_outbox = %d, want 0", n)
	}

	// 5. User deletion cleanly cascades all MCP records and Outbox rows for Bob while preserving audit_logs.
	stepUpAccount(t, f.ti, f.bobCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, f.bobCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, userMCPTokensPath, map[string]any{"label": "Bob Delete Token"}, f.bobCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobTok := decodeIsolation[auth.CreatedMCPAccessToken](t, body)
	seedActiveMCPOAuthConnection(t, f.ti, f.bob.ID, f.bob.WorkspaceID, "Bob Delete Claude", auth.MCPPermissions{})
	seedPendingMCPApprovalAndCode(t, f.ti, f.bob.ID, f.bob.WorkspaceID, "ses_bob_delete")
	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name":          "Bob Mail",
		"email":         "bob-del@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "bob-del@example.test",
		"imap_password": "bob-secret-password",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     465,
		"smtp_security": "tls",
	})
	if _, _, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID: f.bob.WorkspaceID,
		UserID:      f.bob.ID,
		AccountID:   bobAcct.ID,
		To:          []mail.MailAddress{{Address: "carol@example.test"}},
		Subject:     "Bob staged email",
		BodyText:    "To be cascaded",
		SourceKind:  mail.MCPSourceKindToken,
		SourceID:    bobTok.ID,
		SourceLabel: "Bob Delete Token",
	}); err != nil {
		t.Fatalf("StageMCPOutbox(bob): %v", err)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodDelete, adminUserPath+"/"+f.bob.ID, nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	if n := countRows(`SELECT COUNT(*) FROM mcp_connections WHERE user_id = ?`, f.bob.ID); n != 0 {
		t.Fatalf("after delete mcp_connections = %d, want 0", n)
	}
	if n := countRows(`SELECT COUNT(*) FROM mcp_access_tokens WHERE user_id = ?`, f.bob.ID); n != 0 {
		t.Fatalf("after delete mcp_access_tokens = %d, want 0", n)
	}
	if n := countRows(`SELECT COUNT(*) FROM oauth_families WHERE user_id = ?`, f.bob.ID); n != 0 {
		t.Fatalf("after delete oauth_families = %d, want 0", n)
	}
	if n := countRows(`SELECT COUNT(*) FROM mail_outbox WHERE workspace_id = ?`, f.bob.WorkspaceID); n != 0 {
		t.Fatalf("after delete mail_outbox = %d, want 0", n)
	}
	if n := countRows(`SELECT COUNT(*) FROM audit_logs WHERE action = 'admin.user_deleted' AND target_id = ?`, f.bob.ID); n != 1 {
		t.Fatalf("after delete admin.user_deleted audit count = %d, want 1", n)
	}
}

func TestMCPUserPermissionWideningRequiresStepUp(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	// Enable Instance MCP with full ceiling and User MCP for Alice.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": auth.MCPPermissions{
			Mail:  auth.MCPMailPermissions{Read: true, Write: true, Delete: true, Send: true},
			Notes: auth.MCPAppPermissions{Read: true, Write: true, Delete: true},
		},
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Seed a Mail Account with a primary Sending Identity.
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Mail",
		"email":         "alice-stepup@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-stepup@example.test",
		"imap_password": "secret",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     465,
		"smtp_security": "tls",
	})
	idents, err := f.ti.Instance.Mail().ListIdentities(t.Context(), f.alice.WorkspaceID)
	if err != nil || len(idents) == 0 {
		t.Fatalf("ListIdentities: %v", err)
	}
	identID := idents[0].ID
	_ = acct

	// Create a token with Notes:Read + Mail:Send restricted to identID, and a connection with Notes:Read.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, userMCPTokensPath, map[string]any{
		"label": "StepUp Token",
		"permissions": auth.MCPPermissions{
			Notes: auth.MCPAppPermissions{Read: true},
			Mail:  auth.MCPMailPermissions{Send: true},
		},
		"allowed_identity_ids": []string{identID},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	tok := decodeIsolation[auth.CreatedMCPAccessToken](t, body)

	conn := seedActiveMCPOAuthConnection(t, f.ti, f.alice.ID, f.alice.WorkspaceID, "StepUp Claude", auth.MCPPermissions{
		Notes: auth.MCPAppPermissions{Read: true},
	})
	connID := conn.connectionID

	// Expire Step-up freshness (past 10m window).
	f.ti.Clock.Advance(15 * time.Minute)

	// Widening token permissions (adding Mail:Delete) without Step-up -> 403 step_up_required.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPTokensPath+"/"+tok.ID, map[string]any{
		"permissions": auth.MCPPermissions{
			Notes: auth.MCPAppPermissions{Read: true},
			Mail:  auth.MCPMailPermissions{Send: true, Delete: true},
		},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	// Widening token Sending Identity allowlist (from [identID] to [] Any) without Step-up -> 403 step_up_required.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPTokensPath+"/"+tok.ID, map[string]any{
		"allowed_identity_ids": []string{},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	// Widening connection permissions without Step-up -> 403 step_up_required.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPConnectionsPath+"/"+connID, map[string]any{
		"permissions": auth.MCPPermissions{
			Notes: auth.MCPAppPermissions{Read: true, Write: true},
		},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	// Tightening permissions and renaming both token & connection still succeed WITHOUT Step-up.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPTokensPath+"/"+tok.ID, map[string]any{
		"label": "Renamed Token",
		"permissions": auth.MCPPermissions{
			Notes: auth.MCPAppPermissions{Read: true},
			Mail:  auth.MCPMailPermissions{Send: false},
		},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPConnectionsPath+"/"+connID, map[string]any{
		"display_name": "Renamed Claude",
		"permissions":  auth.MCPPermissions{},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// After Step-up, widening both token and connection succeeds.
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPTokensPath+"/"+tok.ID, map[string]any{
		"permissions": auth.MCPPermissions{
			Notes: auth.MCPAppPermissions{Read: true, Write: true},
			Mail:  auth.MCPMailPermissions{Send: true},
		},
		"allowed_identity_ids": []string{},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPConnectionsPath+"/"+connID, map[string]any{
		"permissions": auth.MCPPermissions{
			Notes: auth.MCPAppPermissions{Read: true, Write: true},
		},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
}

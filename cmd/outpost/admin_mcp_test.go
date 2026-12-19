package main

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

func TestAdminPurgeMCPCLI(t *testing.T) {
	t.Parallel()

	cli := newTestCLI(t)
	dbPath := filepath.Join(cli.DataDir, "outpost.db")
	dbtest.SeedMigratedDB(t, cli.DataDir)

	ctx := t.Context()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: cli.DataDir, DBPath: dbPath})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	now := time.Date(2026, 12, 13, 18, 0, 0, 0, time.UTC)
	nowStr := db.FormatTime(now)
	expStr := db.FormatTime(now.Add(24 * time.Hour))
	maxExpStr := db.FormatTime(now.Add(90 * 24 * time.Hour))

	// Seed two users, one active MCP Connection, two MCP Access Tokens, one
	// pending MCP approval, one pending MCP auth code, one non-MCP ('api')
	// OAuth family, and one pending_approval Mail Outbox row.
	err = store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		for _, u := range []struct {
			id, wsID, email, user string
			mcpOn                 int
		}{
			{"usr_mcp_1", "ws_mcp_1", "alice@example.test", "alice", 1},
			{"usr_mcp_2", "ws_mcp_2", "bob@example.test", "bob", 1},
		} {
			if _, err := tx.ExecContext(ctx, `
INSERT INTO users (id, email, username, display_name, password_hash, is_admin, status, storage_slug, mcp_enabled, created_at, updated_at)
VALUES (?, ?, ?, ?, 'hash', 0, 'active', ?, ?, ?, ?)`,
				u.id, u.email, u.user, u.user, u.user, u.mcpOn, nowStr, nowStr); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
INSERT INTO workspaces (id, user_id, created_at)
VALUES (?, ?, ?)`,
				u.wsID, u.id, nowStr); err != nil {
				return err
			}
		}

		// Browser session for pending approvals/codes and API family.
		if _, err := tx.ExecContext(ctx, `
INSERT INTO sessions (id, user_id, workspace_id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
VALUES ('ses_1', 'usr_mcp_1', 'ws_mcp_1', 'ses_hash_1', ?, ?, ?, ?)`,
			nowStr, nowStr, expStr, maxExpStr); err != nil {
			return err
		}

		// Built-in API client + API family (must survive purge).
		if _, err := tx.ExecContext(ctx, `
INSERT INTO oauth_clients (id, redirect_uri, loopback, purpose, registration_type, created_at)
VALUES ('api_client_1', 'outpost://cb', 0, 'api', 'builtin', ?)`, nowStr); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
INSERT INTO oauth_families (id, client_id, user_id, session_id, purpose, resource, idle_expires_at, absolute_expires_at)
VALUES ('fam_api_1', 'api_client_1', 'usr_mcp_1', 'ses_1', 'api', '', ?, ?)`, expStr, maxExpStr); err != nil {
			return err
		}

		// MCP CIMD client + MCP family + MCP connection + pending approval + pending code.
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
			ID:                "fam_mcp_1",
			ClientID:          "https://claude.ai/oauth/client.json",
			UserID:            "usr_mcp_1",
			Resource:          "https://outpost.example.test/mcp",
			IdleExpiresAt:     sql.NullString{String: expStr, Valid: true},
			AbsoluteExpiresAt: sql.NullString{String: maxExpStr, Valid: true},
			CreatedAt:         nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertMCPConnection(ctx, sqlcgen.InsertMCPConnectionParams{
			ID:                     "mc_1",
			UserID:                 "usr_mcp_1",
			WorkspaceID:            "ws_mcp_1",
			OauthFamilyID:          "fam_mcp_1",
			ClientID:               "https://claude.ai/oauth/client.json",
			DisplayName:            "Claude",
			RedirectUri:            "https://claude.ai/api/mcp/auth_callback",
			PermissionsJson:        `{"notes":{"read":true}}`,
			AllowedIdentityIdsJson: "[]",
			CreatedAt:              nowStr,
			UpdatedAt:              nowStr,
			MaxExpiresAt:           maxExpStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertMCPAccessToken(ctx, sqlcgen.InsertMCPAccessTokenParams{
			ID:                     "mtok_1",
			UserID:                 "usr_mcp_1",
			WorkspaceID:            "ws_mcp_1",
			Prefix:                 "0123456789abcdef01234567",
			SecretMac:              []byte("mac1"),
			KeyID:                  "k1",
			Label:                  "Hermes",
			PermissionsJson:        `{"mail":{"read":true}}`,
			AllowedIdentityIdsJson: "[]",
			CreatedAt:              nowStr,
			UpdatedAt:              nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertMCPAccessToken(ctx, sqlcgen.InsertMCPAccessTokenParams{
			ID:                     "mtok_2",
			UserID:                 "usr_mcp_2",
			WorkspaceID:            "ws_mcp_2",
			Prefix:                 "fedcba9876543210fedcba98",
			SecretMac:              []byte("mac2"),
			KeyID:                  "k1",
			Label:                  "Pi",
			PermissionsJson:        `{"tasks":{"read":true}}`,
			AllowedIdentityIdsJson: "[]",
			CreatedAt:              nowStr,
			UpdatedAt:              nowStr,
		}); err != nil {
			return err
		}
		if err := q.InsertMCPOAuthApproval(ctx, sqlcgen.InsertMCPOAuthApprovalParams{
			ApprovalHash:            "apr_mcp_1",
			ClientID:                "https://claude.ai/oauth/client.json",
			SessionID:               "ses_1",
			RedirectUri:             "https://claude.ai/api/mcp/auth_callback",
			Challenge:               "chal",
			Scopes:                  "mcp",
			State:                   "st",
			Purpose:                 "mcp",
			Resource:                "https://outpost.example.test/mcp",
			SelectedPermissionsJson: "{}",
			AllowedIdentityIdsJson:  "[]",
			DisplayName:             "Claude",
			ExpiresAt:               expStr,
		}); err != nil {
			return err
		}
		if err := q.InsertMCPOAuthCode(ctx, sqlcgen.InsertMCPOAuthCodeParams{
			CodeHash:               "code_mcp_1",
			ClientID:               "https://claude.ai/oauth/client.json",
			SessionID:              "ses_1",
			RedirectUri:            "https://claude.ai/api/mcp/auth_callback",
			Challenge:              "chal",
			Scopes:                 "mcp",
			Purpose:                "mcp",
			Resource:               "https://outpost.example.test/mcp",
			PermissionsJson:        "{}",
			AllowedIdentityIdsJson: "[]",
			DisplayName:            "Claude",
			ExpiresAt:              expStr,
		}); err != nil {
			return err
		}

		// Seed a pending_approval Mail Outbox row (must be preserved!).
		if _, err := tx.ExecContext(ctx, `
INSERT INTO mail_accounts (id, workspace_id, name, email, imap_host, imap_port, imap_security, imap_username, created_at, updated_at)
VALUES ('macc_1', 'ws_mcp_1', 'Alice', 'alice@example.test', 'imap.example.test', 993, 'tls', 'alice', ?, ?)`, nowStr, nowStr); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
INSERT INTO mail_outbox (
    id, workspace_id, mail_account_id, draft_id, message_id_header, subject,
    envelope_from, recipients_json, raw_message, status, deliver_at,
    mcp_source_kind, mcp_source_id, mcp_source_label, created_at, updated_at
) VALUES (
    'mob_1', 'ws_mcp_1', 'macc_1', '', '<mob_1@example.test>', 'Pending AI draft',
    'alice@example.test', '["bob@example.test"]', X'726177', 'pending_approval', ?,
    'connection', 'mc_1', 'Claude', ?, ?
)`, nowStr, nowStr, nowStr); err != nil {
			return err
		}

		if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
			Key:       config.MCPEnabledKey,
			Value:     "true",
			UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		return q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
			Key:       settings.MCPCeilingKey,
			Value:     settings.MarshalMCPPermissions(settings.ReadOnlyMCPPermissions()),
			UpdatedAt: nowStr,
		})
	})
	if err != nil {
		t.Fatalf("seed DB: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("store.Close: %v", err)
	}

	// 1. Without --confirm: prints live counts and exits non-zero without deleting anything.
	preview := cli.run("admin", "purge-mcp")
	if preview.ExitCode == 0 {
		t.Fatalf("purge-mcp without --confirm exited 0, stdout=%q", preview.Stdout)
	}
	for _, want := range []string{
		"Active MCP Connections: 1",
		"Active MCP Access Tokens: 2",
		"Affected Users: 2",
	} {
		if !strings.Contains(preview.Stdout, want) {
			t.Errorf("preview stdout missing %q:\n%s", want, preview.Stdout)
		}
	}
	if !strings.Contains(preview.Stderr, "--confirm") {
		t.Errorf("preview stderr should ask for --confirm, got %q", preview.Stderr)
	}

	// 2. With --confirm: purges all MCP state, preserves API OAuth + pending_approval Outbox, audits admin.mcp_disabled.
	res := cli.run("admin", "purge-mcp", "--confirm")
	if res.ExitCode != 0 {
		t.Fatalf("purge-mcp --confirm failed (exit %d): stderr=%q stdout=%q", res.ExitCode, res.Stderr, res.Stdout)
	}
	for _, want := range []string{"revoked 1 MCP Connections", "2 MCP Access Tokens", "affecting 2 Users"} {
		if !strings.Contains(res.Stdout, want) {
			t.Errorf("confirm stdout missing %q:\n%s", want, res.Stdout)
		}
	}

	store2, err := db.Open(ctx, db.OpenOptions{DataDir: cli.DataDir, DBPath: dbPath})
	if err != nil {
		t.Fatalf("reopen DB: %v", err)
	}
	defer store2.Close()

	counts, err := settings.CountMCPOffline(ctx, store2)
	if err != nil {
		t.Fatalf("CountMCPOffline: %v", err)
	}
	if counts.ActiveConnections != 0 || counts.ActiveAccessTokens != 0 || counts.EnabledUsers != 0 || counts.AffectedUsers != 0 {
		t.Fatalf("counts after purge = %+v, want all zero", counts)
	}

	var approvals, codes, mcpClients, apiFamilies, pendingOutbox, auditRows int
	if err := store2.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM oauth_approvals WHERE purpose = 'mcp'").Scan(&approvals); err != nil {
		t.Fatal(err)
	}
	if err := store2.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM oauth_auth_codes WHERE purpose = 'mcp'").Scan(&codes); err != nil {
		t.Fatal(err)
	}
	if err := store2.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM oauth_clients WHERE purpose = 'mcp'").Scan(&mcpClients); err != nil {
		t.Fatal(err)
	}
	if err := store2.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM oauth_families WHERE purpose = 'api'").Scan(&apiFamilies); err != nil {
		t.Fatal(err)
	}
	if err := store2.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM mail_outbox WHERE id = 'mob_1' AND status = 'pending_approval'").Scan(&pendingOutbox); err != nil {
		t.Fatal(err)
	}
	if err := store2.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM audit_logs WHERE action = 'admin.mcp_disabled' AND actor_type = 'cli'").Scan(&auditRows); err != nil {
		t.Fatal(err)
	}
	if approvals != 0 || codes != 0 || mcpClients != 0 {
		t.Fatalf("remaining MCP OAuth rows: approvals=%d codes=%d clients=%d, want 0", approvals, codes, mcpClients)
	}
	if apiFamilies != 1 {
		t.Fatalf("non-MCP API OAuth families = %d, want 1 preserved", apiFamilies)
	}
	if pendingOutbox != 1 {
		t.Fatalf("pending_approval Mail Outbox rows = %d, want 1 preserved", pendingOutbox)
	}
	if auditRows != 1 {
		t.Fatalf("admin.mcp_disabled CLI audit rows = %d, want 1", auditRows)
	}

	dbSettings, err := store2.LoadOperationalSettings(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if dbSettings[config.MCPEnabledKey] != "false" {
		t.Fatalf("mcp.enabled = %q, want false", dbSettings[config.MCPEnabledKey])
	}
	ceiling, err := settings.ParseMCPPermissions(dbSettings[settings.MCPCeilingKey])
	if err != nil || !ceiling.IsAllZero() {
		t.Fatalf("mcp.ceiling after purge = (%+v, %v), want all-zero", ceiling, err)
	}
	if err := store2.Close(); err != nil {
		t.Fatal(err)
	}

	// 3. When OUTPOST_MCP_ENABLED=true is locked in env, purge-mcp --confirm warns that config will re-enable MCP on next start.
	lockedRes := cli.runWith(cliRunOptions{
		Env: map[string]string{"OUTPOST_MCP_ENABLED": "true"},
	}, "admin", "purge-mcp", "--confirm")
	if lockedRes.ExitCode != 0 {
		t.Fatalf("purge-mcp --confirm with env lock failed (exit %d): %s", lockedRes.ExitCode, lockedRes.Stderr)
	}
	if !strings.Contains(lockedRes.Stdout, "[mcp] enabled is currently locked to true") {
		t.Errorf("expected config lock notice in stdout, got %q", lockedRes.Stdout)
	}
}

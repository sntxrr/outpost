package auth_test

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const testOAuthVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"

type recordedPushRelayHook struct {
	mu       sync.Mutex
	txEvents [][]auth.RevokedOAuthFamily
	post     []auth.RevokedOAuthFamily
	failTx   error
}

func (h *recordedPushRelayHook) OnOAuthFamiliesTeardownTx(_ context.Context, _ *sqlcgen.Queries, revoked []auth.RevokedOAuthFamily) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.failTx != nil {
		return h.failTx
	}
	cp := append([]auth.RevokedOAuthFamily(nil), revoked...)
	h.txEvents = append(h.txEvents, cp)
	return nil
}

func (h *recordedPushRelayHook) OnOAuthFamilyRevoked(revoked auth.RevokedOAuthFamily) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.post = append(h.post, revoked)
}

func (h *recordedPushRelayHook) snapshot() (tx [][]auth.RevokedOAuthFamily, post []auth.RevokedOAuthFamily) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, batch := range h.txEvents {
		tx = append(tx, append([]auth.RevokedOAuthFamily(nil), batch...))
	}
	post = append([]auth.RevokedOAuthFamily(nil), h.post...)
	return tx, post
}

type teardownFixture struct {
	t            *testing.T
	clk          *clock.FakeClock
	store        *db.Store
	svc          *auth.Service
	pushHook     *recordedPushRelayHook
	mu           sync.Mutex
	revokedIDs   []string
	revokedWS    []string
	admin        auth.User
	adminSess    auth.Session
	adminPrincip *authctx.Principal
}

func newTeardownFixture(t *testing.T) *teardownFixture {
	return newTeardownFixtureWithChanges(t, nil)
}

func newTeardownFixtureWithChanges(t *testing.T, onWorkspaceChange func(wsync.Change)) *teardownFixture {
	t.Helper()
	dir := t.TempDir()
	clk := clock.NewFake(time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{DataDir: dir, Clock: clk})
	ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", dir, true)
	if err != nil {
		t.Fatalf("LoadKeyRingWithAutoGenerate: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(t.Context()); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}
	cfg, err := config.Resolve(config.Input{Env: map[string]string{
		"OUTPOST_DATA_DIR":   dir,
		"OUTPOST_PUBLIC_URL": "https://outpost.example.test",
	}})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}

	f := &teardownFixture{
		t:        t,
		clk:      clk,
		store:    store,
		pushHook: &recordedPushRelayHook{},
	}
	svc, err := auth.NewService(auth.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Clock:             clk,
		Config:            func() *config.Config { return cfg },
		Argon2Params:      auth.Argon2Params{Memory: 64, Iterations: 1, Parallelism: 1, SaltLength: 16, KeyLength: 32},
		OAuthPushRelay:    f.pushHook,
		OnWorkspaceChange: onWorkspaceChange,
		OnSessionRevoked: func(id string) {
			f.mu.Lock()
			f.revokedIDs = append(f.revokedIDs, id)
			f.mu.Unlock()
		},
		OnWorkspaceRevoked: func(wsID string) {
			f.mu.Lock()
			f.revokedWS = append(f.revokedWS, wsID)
			f.mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("auth.NewService: %v", err)
	}
	f.svc = svc

	setupRes, err := svc.SetupFirstAdmin(t.Context(), auth.SetupInput{
		Email:         "admin@example.test",
		Username:      "admin",
		DisplayName:   "Admin User",
		Password:      "correct horse battery staple",
		ClientIP:      "198.51.100.1",
		UserAgent:     "TestBrowser/1.0",
		CreateSession: true,
	})
	if err != nil {
		t.Fatalf("SetupFirstAdmin: %v", err)
	}
	f.admin = setupRes.User
	f.adminSess = *setupRes.Session
	now := clk.Now().UTC()
	f.adminPrincip = &authctx.Principal{
		UserID:      setupRes.User.ID,
		WorkspaceID: setupRes.User.WorkspaceID,
		IsAdmin:     true,
		AuthKind:    authctx.AuthKindSession,
		TokenID:     setupRes.Session.ID,
		StepUpAt:    &now,
	}
	return f
}

func (f *teardownFixture) takeDisconnected() ([]string, []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	ids := append([]string(nil), f.revokedIDs...)
	ws := append([]string(nil), f.revokedWS...)
	f.revokedIDs = nil
	f.revokedWS = nil
	return ids, ws
}

func (f *teardownFixture) mintOAuthFamily(p *authctx.Principal, clientID, redirectURI, scopes string, meta auth.OAuthDeviceMetadata) (auth.OAuthTokens, string) {
	f.t.Helper()
	digest := sha256.Sum256([]byte(testOAuthVerifier))
	challenge := base64.RawURLEncoding.EncodeToString(digest[:])
	approval, err := f.svc.BeginOAuthApproval(f.t.Context(), p, auth.OAuthAuthorization{
		ClientID:       clientID,
		RedirectURI:    redirectURI,
		Challenge:      challenge,
		Scopes:         scopes,
		State:          "st-1",
		Purpose:        "api",
		DeviceName:     meta.DeviceName,
		DevicePlatform: meta.DevicePlatform,
		AppVersion:     meta.AppVersion,
	})
	if err != nil {
		f.t.Fatalf("BeginOAuthApproval(%s): %v", clientID, err)
	}
	decision, err := f.svc.SubmitOAuthConsent(f.t.Context(), p, approval, auth.OAuthConsentDecisionInput{
		Decision: "allow",
	})
	if err != nil {
		f.t.Fatalf("SubmitOAuthConsent(%s): %v", clientID, err)
	}
	dest, err := url.Parse(decision.RedirectTo)
	if err != nil {
		f.t.Fatalf("parse consent redirect: %v", err)
	}
	code := dest.Query().Get("code")
	tokens, err := f.svc.ExchangeOAuthCode(f.t.Context(), clientID, redirectURI, code, testOAuthVerifier, "", meta, "198.51.100.10")
	if err != nil {
		f.t.Fatalf("ExchangeOAuthCode(%s): %v", clientID, err)
	}
	return tokens, code
}

func (f *teardownFixture) countFamilyRows(familyID string) int {
	f.t.Helper()
	var n int
	if err := f.store.Reader().QueryRowContext(f.t.Context(), `SELECT COUNT(*) FROM oauth_families WHERE id = ?`, familyID).Scan(&n); err != nil {
		f.t.Fatalf("count oauth_families(%s): %v", familyID, err)
	}
	return n
}

type auditRow struct {
	WorkspaceID string
	ActorType   string
	ActorID     string
	Action      string
	TargetType  string
	TargetID    string
	ClientIP    string
	MetadataRaw string
	Metadata    map[string]any
}

func (f *teardownFixture) auditEntriesForTarget(targetID string) []auditRow {
	f.t.Helper()
	rows, err := f.store.Reader().QueryContext(f.t.Context(), `
		SELECT COALESCE(workspace_id, ''), actor_type, actor_id, action,
		       COALESCE(target_type, ''), COALESCE(target_id, ''),
		       COALESCE(client_ip, ''), metadata_json
		FROM audit_logs
		WHERE target_id = ?
		ORDER BY created_at ASC, id ASC`, targetID)
	if err != nil {
		f.t.Fatalf("query audit_logs(%s): %v", targetID, err)
	}
	defer rows.Close()
	var out []auditRow
	for rows.Next() {
		var r auditRow
		if err := rows.Scan(&r.WorkspaceID, &r.ActorType, &r.ActorID, &r.Action, &r.TargetType, &r.TargetID, &r.ClientIP, &r.MetadataRaw); err != nil {
			f.t.Fatalf("scan audit_logs: %v", err)
		}
		if err := json.Unmarshal([]byte(r.MetadataRaw), &r.Metadata); err != nil {
			f.t.Fatalf("unmarshal audit metadata %q: %v", r.MetadataRaw, err)
		}
		out = append(out, r)
	}
	return out
}

func assertNoSecretsInAudit(t *testing.T, row auditRow, forbidden ...string) {
	t.Helper()
	for _, secret := range forbidden {
		if secret == "" {
			continue
		}
		if strings.Contains(row.MetadataRaw, secret) || strings.Contains(row.TargetID, secret) {
			t.Fatalf("audit entry %s leaked forbidden string %q in metadata=%s", row.Action, secret, row.MetadataRaw)
		}
	}
}

func TestRevokeOAuthFamilyOwnershipAuditAndPushRelayHook(t *testing.T) {
	t.Parallel()
	f := newTeardownFixture(t)

	// Create a second user to verify strict cross-User isolation.
	bob, err := f.svc.CreateUser(t.Context(), f.adminPrincip, auth.NewAccount{
		Email:    "bob@example.test",
		Username: "bob",
		Password: "another long password",
	}, "198.51.100.1")
	if err != nil {
		t.Fatalf("CreateUser(bob): %v", err)
	}

	const secretDeviceName = "Private Secret Device Label"
	mob, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read workspace:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName:     secretDeviceName,
		DevicePlatform: "ios",
		AppVersion:     "1.0.0",
	})

	// Cross-User or malformed IDs return ErrNotFound without deleting the family.
	if err := f.svc.RevokeOAuthFamily(t.Context(), bob.ID, bob.WorkspaceID, mob.FamilyID, "203.0.113.9"); !errors.Is(err, auth.ErrNotFound) {
		t.Fatalf("cross-user RevokeOAuthFamily = %v, want ErrNotFound", err)
	}
	if err := f.svc.RevokeOAuthFamily(t.Context(), f.admin.ID, f.admin.WorkspaceID, "not-a-family-id", "203.0.113.9"); !errors.Is(err, auth.ErrNotFound) {
		t.Fatalf("malformed RevokeOAuthFamily = %v, want ErrNotFound", err)
	}
	if f.countFamilyRows(mob.FamilyID) != 1 {
		t.Fatalf("family was unexpectedly deleted on rejected RevokeOAuthFamily")
	}

	// Owner revoking their own mobile family tears it down, writes non-secret audit,
	// fires OnSessionRevoked, and invokes the Wave 2 Push Relay hook (tx + post-commit).
	if err := f.svc.RevokeOAuthFamily(t.Context(), f.admin.ID, f.admin.WorkspaceID, mob.FamilyID, "203.0.113.5"); err != nil {
		t.Fatalf("RevokeOAuthFamily(owner): %v", err)
	}
	if f.countFamilyRows(mob.FamilyID) != 0 {
		t.Fatalf("family still present after RevokeOAuthFamily")
	}

	audits := f.auditEntriesForTarget(mob.FamilyID)
	if len(audits) != 1 {
		t.Fatalf("audit count = %d, want 1 (%+v)", len(audits), audits)
	}
	a := audits[0]
	if a.Action != auth.AuditActionOAuthFamilyRevoked || a.TargetType != "oauth_family" || a.ActorType != "user" || a.ActorID != f.admin.ID || a.ClientIP != "203.0.113.5" {
		t.Fatalf("unexpected audit entry: %+v", a)
	}
	if a.Metadata["family_id"] != mob.FamilyID || a.Metadata["client_id"] != auth.ClientIDMobile ||
		a.Metadata["device_platform"] != "ios" || a.Metadata["reason"] != string(auth.OAuthTeardownReasonDeviceRevoked) {
		t.Fatalf("unexpected audit metadata: %+v", a.Metadata)
	}
	assertNoSecretsInAudit(t, a, mob.AccessToken, mob.RefreshToken, secretDeviceName)

	disconn, _ := f.takeDisconnected()
	if len(disconn) != 1 || disconn[0] != mob.FamilyID {
		t.Fatalf("disconnected IDs = %v, want [%s]", disconn, mob.FamilyID)
	}
	txHooks, postHooks := f.pushHook.snapshot()
	if len(txHooks) != 1 || len(txHooks[0]) != 1 || txHooks[0][0].FamilyID != mob.FamilyID || txHooks[0][0].Reason != auth.OAuthTeardownReasonDeviceRevoked {
		t.Fatalf("tx push hook = %+v, want 1 batch for %s", txHooks, mob.FamilyID)
	}
	if len(postHooks) != 1 || postHooks[0].FamilyID != mob.FamilyID || postHooks[0].DevicePlatform != "ios" {
		t.Fatalf("post push hook = %+v, want 1 event for %s", postHooks, mob.FamilyID)
	}

	// Second revocation returns ErrNotFound and writes no duplicate audit.
	if err := f.svc.RevokeOAuthFamily(t.Context(), f.admin.ID, f.admin.WorkspaceID, mob.FamilyID, "203.0.113.5"); !errors.Is(err, auth.ErrNotFound) {
		t.Fatalf("repeat RevokeOAuthFamily = %v, want ErrNotFound", err)
	}
	if len(f.auditEntriesForTarget(mob.FamilyID)) != 1 {
		t.Fatalf("repeat RevokeOAuthFamily wrote duplicate audit entry")
	}

	// MCP families (purpose='mcp') must NOT be revocable via RevokeOAuthFamily,
	// even when carrying a valid oaf_<uuidv7> ID.
	nowStr := db.FormatTime(f.clk.Now().UTC())
	mcpUUID, err := uuid.NewV7()
	if err != nil {
		t.Fatalf("uuid.NewV7: %v", err)
	}
	mcpFamilyID := "oaf_" + mcpUUID.String()
	if err := f.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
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
		return q.InsertMCPOAuthFamily(ctx, sqlcgen.InsertMCPOAuthFamilyParams{
			ID:                mcpFamilyID,
			ClientID:          "https://claude.ai/oauth/client.json",
			UserID:            f.admin.ID,
			Resource:          "https://outpost.example.test/mcp",
			IdleExpiresAt:     sql.NullString{String: db.FormatTime(f.clk.Now().UTC().Add(30 * 24 * time.Hour)), Valid: true},
			AbsoluteExpiresAt: sql.NullString{String: db.FormatTime(f.clk.Now().UTC().Add(90 * 24 * time.Hour)), Valid: true},
			CreatedAt:         nowStr,
		})
	}); err != nil {
		t.Fatalf("seed MCP family: %v", err)
	}
	if err := f.svc.RevokeOAuthFamily(t.Context(), f.admin.ID, f.admin.WorkspaceID, mcpFamilyID, "203.0.113.5"); !errors.Is(err, auth.ErrNotFound) {
		t.Fatalf("RevokeOAuthFamily(mcp) = %v, want ErrNotFound", err)
	}
	if f.countFamilyRows(mcpFamilyID) != 1 {
		t.Fatalf("MCP family was deleted by RevokeOAuthFamily")
	}
}

func TestUnifiedTeardownRollsBackWhenPushRelayTxHookFails(t *testing.T) {
	t.Parallel()
	f := newTeardownFixture(t)

	mob, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName:     "Rollback Phone",
		DevicePlatform: "android",
	})

	sentinel := errors.New("push relay tx hook failed")
	f.pushHook.mu.Lock()
	f.pushHook.failTx = sentinel
	f.pushHook.mu.Unlock()

	err := f.svc.RevokeOAuthFamily(t.Context(), f.admin.ID, f.admin.WorkspaceID, mob.FamilyID, "203.0.113.5")
	if !errors.Is(err, sentinel) {
		t.Fatalf("RevokeOAuthFamily error = %v, want %v", err, sentinel)
	}
	// Family and audit must roll back together; post-commit disconnect & push hook must NOT fire.
	if f.countFamilyRows(mob.FamilyID) != 1 {
		t.Fatalf("family row was deleted despite rolled-back tx")
	}
	if len(f.auditEntriesForTarget(mob.FamilyID)) != 0 {
		t.Fatalf("audit row persisted despite rolled-back tx")
	}
	disconn, _ := f.takeDisconnected()
	_, postHooks := f.pushHook.snapshot()
	if len(disconn) != 0 || len(postHooks) != 0 {
		t.Fatalf("post-commit hooks fired after tx rollback: disconn=%v post=%+v", disconn, postHooks)
	}
}

func TestUnifiedTeardownAuthCodeReplayAndOfflineBreakGlass(t *testing.T) {
	t.Parallel()
	f := newTeardownFixture(t)

	// 1. Auth-code replay tears down the mobile family, writes audit once, and still returns ErrOAuthGrant on repeat replay.
	mob1, code1 := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName:     "Replay Phone",
		DevicePlatform: "android",
	})
	_, err := f.svc.ExchangeOAuthCode(t.Context(), auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", code1, testOAuthVerifier, "", auth.OAuthDeviceMetadata{}, "198.51.100.44")
	if !errors.Is(err, auth.ErrOAuthGrant) {
		t.Fatalf("first code replay = %v, want ErrOAuthGrant", err)
	}
	if f.countFamilyRows(mob1.FamilyID) != 0 {
		t.Fatalf("family survived auth-code replay")
	}
	audits := f.auditEntriesForTarget(mob1.FamilyID)
	if len(audits) != 1 || audits[0].Action != auth.AuditActionOAuthFamilyRevoked || audits[0].Metadata["reason"] != string(auth.OAuthTeardownReasonCodeReplayed) || audits[0].ClientIP != "198.51.100.44" {
		t.Fatalf("unexpected code-replay audit: %+v", audits)
	}
	assertNoSecretsInAudit(t, audits[0], mob1.AccessToken, mob1.RefreshToken, code1, "Replay Phone")

	// Second replay must STILL return ErrOAuthGrant without adding a duplicate audit entry.
	_, err = f.svc.ExchangeOAuthCode(t.Context(), auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", code1, testOAuthVerifier, "", auth.OAuthDeviceMetadata{}, "198.51.100.44")
	if !errors.Is(err, auth.ErrOAuthGrant) {
		t.Fatalf("second code replay = %v, want ErrOAuthGrant", err)
	}
	if len(f.auditEntriesForTarget(mob1.FamilyID)) != 1 {
		t.Fatalf("second code replay wrote duplicate audit entry")
	}

	// 2. Offline break-glass password reset & TOTP disable both run unified teardown with CLI actor.
	mob2, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName:     "Break-Glass Phone 1",
		DevicePlatform: "ios",
	})
	if err := auth.ResetAdminPasswordOffline(t.Context(), f.store, f.clk, "admin@example.test", "new break glass password 1"); err != nil {
		t.Fatalf("ResetAdminPasswordOffline: %v", err)
	}
	if f.countFamilyRows(mob2.FamilyID) != 0 {
		t.Fatalf("mobile family survived ResetAdminPasswordOffline")
	}
	bgAudits := f.auditEntriesForTarget(mob2.FamilyID)
	if len(bgAudits) != 1 || bgAudits[0].Action != auth.AuditActionOAuthFamilyRevoked ||
		bgAudits[0].ActorType != "cli" || bgAudits[0].ActorID != "cli" ||
		bgAudits[0].Metadata["reason"] != string(auth.OAuthTeardownReasonBreakGlassPasswordReset) ||
		bgAudits[0].Metadata["device_platform"] != "ios" {
		t.Fatalf("unexpected break-glass password-reset audit: %+v", bgAudits)
	}

	// Login again, mint another mobile family, and verify DisableAdminTOTPOffline tears it down too.
	loginRes, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin@example.test",
		Password:   "new break glass password 1",
		ClientIP:   "198.51.100.1",
		UserAgent:  "TestBrowser/2.0",
	})
	if err != nil {
		t.Fatalf("LoginPassword after break-glass: %v", err)
	}
	now := f.clk.Now().UTC()
	p2 := &authctx.Principal{
		UserID:      f.admin.ID,
		WorkspaceID: f.admin.WorkspaceID,
		IsAdmin:     true,
		AuthKind:    authctx.AuthKindSession,
		TokenID:     loginRes.Session.ID,
		StepUpAt:    &now,
	}
	mob3, _ := f.mintOAuthFamily(p2, auth.ClientIDMobile, "com.tumbleweedlabs.outpost:/oauth/callback", "workspace:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName:     "Break-Glass Phone 2",
		DevicePlatform: "android",
	})
	if err := auth.DisableAdminTOTPOffline(t.Context(), f.store, f.clk, "admin@example.test"); err != nil {
		t.Fatalf("DisableAdminTOTPOffline: %v", err)
	}
	if f.countFamilyRows(mob3.FamilyID) != 0 {
		t.Fatalf("mobile family survived DisableAdminTOTPOffline")
	}
	totpAudits := f.auditEntriesForTarget(mob3.FamilyID)
	if len(totpAudits) != 1 || totpAudits[0].Action != auth.AuditActionOAuthFamilyRevoked ||
		totpAudits[0].ActorType != "cli" || totpAudits[0].ActorID != "cli" ||
		totpAudits[0].Metadata["reason"] != string(auth.OAuthTeardownReasonBreakGlassTOTPDisable) ||
		totpAudits[0].Metadata["device_platform"] != "android" {
		t.Fatalf("unexpected break-glass totp-disable audit: %+v", totpAudits)
	}
}

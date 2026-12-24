package auth_test

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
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

type recordedDisconnect struct {
	id     string
	reason auth.OAuthTeardownReason
}

type teardownFixture struct {
	t            *testing.T
	clk          *clock.FakeClock
	store        *db.Store
	svc          *auth.Service
	pushHook     *recordedPushRelayHook
	mu           sync.Mutex
	revokedIDs   []string
	revokedEvts  []recordedDisconnect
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
		OnSessionRevoked: func(id string, reason auth.OAuthTeardownReason) {
			f.mu.Lock()
			f.revokedIDs = append(f.revokedIDs, id)
			f.revokedEvts = append(f.revokedEvts, recordedDisconnect{id: id, reason: reason})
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
	f.revokedEvts = nil
	f.revokedWS = nil
	return ids, ws
}

func (f *teardownFixture) takeDisconnectedEvents() []recordedDisconnect {
	f.mu.Lock()
	defer f.mu.Unlock()
	evts := append([]recordedDisconnect(nil), f.revokedEvts...)
	f.revokedIDs = nil
	f.revokedEvts = nil
	f.revokedWS = nil
	return evts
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

	disconnEvts := f.takeDisconnectedEvents()
	if len(disconnEvts) != 1 || disconnEvts[0].id != mob.FamilyID || disconnEvts[0].reason != auth.OAuthTeardownReasonDeviceRevoked {
		t.Fatalf("disconnected events = %+v, want [{%s %s}]", disconnEvts, mob.FamilyID, auth.OAuthTeardownReasonDeviceRevoked)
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

func TestOAuthTeardownReasonDrivePolicyExhaustive(t *testing.T) {
	t.Parallel()

	// Mechanically discover every OAuthTeardownReason constant declared in
	// internal/auth/*.go so adding a new constant without mapping it fails here.
	fset := token.NewFileSet()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	discovered := make(map[auth.OAuthTeardownReason]string)
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(fset, filepath.Join(".", name), nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		for _, decl := range file.Decls {
			gd, ok := decl.(*ast.GenDecl)
			if !ok || gd.Tok != token.CONST {
				continue
			}
			var prevType string
			for _, spec := range gd.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				curType := prevType
				if vs.Type != nil {
					if ident, ok := vs.Type.(*ast.Ident); ok {
						curType = ident.Name
					} else {
						curType = ""
					}
					prevType = curType
				}
				if curType != "OAuthTeardownReason" {
					continue
				}
				for i, ident := range vs.Names {
					if i >= len(vs.Values) {
						continue
					}
					lit, ok := vs.Values[i].(*ast.BasicLit)
					if !ok || lit.Kind != token.STRING {
						continue
					}
					val, err := strconv.Unquote(lit.Value)
					if err != nil {
						t.Fatalf("unquote %s: %v", ident.Name, err)
					}
					discovered[auth.OAuthTeardownReason(val)] = ident.Name
				}
			}
		}
	}

	if len(discovered) < 14 {
		t.Fatalf("expected at least 14 OAuthTeardownReason constants, discovered %d: %v", len(discovered), discovered)
	}

	wantPolicies := map[auth.OAuthTeardownReason]auth.DriveRevocationPolicy{
		auth.OAuthTeardownReasonDeviceRevoked:           {Action: auth.DriveRevocationActionWipe, Listed: false},
		auth.OAuthTeardownReasonUserSuspended:           {Action: auth.DriveRevocationActionWipe, Listed: false},
		auth.OAuthTeardownReasonUserDeleted:             {Action: auth.DriveRevocationActionWipe, Listed: false},
		auth.OAuthTeardownReasonPasswordChanged:         {Action: auth.DriveRevocationActionLock, Listed: true},
		auth.OAuthTeardownReasonPasswordReset:           {Action: auth.DriveRevocationActionLock, Listed: true},
		auth.OAuthTeardownReasonTOTPReset:               {Action: auth.DriveRevocationActionLock, Listed: true},
		auth.OAuthTeardownReasonBreakGlassPasswordReset: {Action: auth.DriveRevocationActionLock, Listed: true},
		auth.OAuthTeardownReasonBreakGlassTOTPDisable:   {Action: auth.DriveRevocationActionLock, Listed: true},
		auth.OAuthTeardownReasonRefreshReused:           {Action: auth.DriveRevocationActionLock, Listed: true},
		auth.OAuthTeardownReasonCodeReplayed:            {Action: auth.DriveRevocationActionLock, Listed: true},
		auth.OAuthTeardownReasonSessionRevoked:          {Action: auth.DriveRevocationActionLock, Listed: true},
		auth.OAuthTeardownReasonBulkDevicesRevoked:      {Action: auth.DriveRevocationActionLock, Listed: true},
		auth.OAuthTeardownReasonRevoke:                  {Action: auth.DriveRevocationActionLock, Listed: false},
		auth.OAuthTeardownReasonLogout:                  {Action: auth.DriveRevocationActionLock, Listed: false},
	}

	for reason, constName := range discovered {
		got, ok := auth.DriveRevocationPolicyForReason(reason)
		if !ok {
			t.Errorf("OAuthTeardownReason %s (%q) is NOT mapped in DriveRevocationPolicyForReason", constName, reason)
			continue
		}
		want, known := wantPolicies[reason]
		if !known {
			t.Errorf("OAuthTeardownReason %s (%q) missing from expected policy table in test", constName, reason)
			continue
		}
		if got != want {
			t.Errorf("DriveRevocationPolicyForReason(%s) = %+v, want %+v", constName, got, want)
		}
	}
	if _, ok := auth.DriveRevocationPolicyForReason(auth.OAuthTeardownReason("unknown_unmapped_reason")); ok {
		t.Fatal("DriveRevocationPolicyForReason(unknown) = ok, want false")
	}
}

func TestDriveRevocationsSameTxLookupDeleteAccountBreakGlassAndPrune(t *testing.T) {
	t.Parallel()

	f := newTeardownFixture(t)
	driveRedirect := "http://127.0.0.1:49152/oauth/callback"

	countRevRow := func(familyID string) int {
		t.Helper()
		var n int
		if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_drive_revocations WHERE family_id = ?`, familyID).Scan(&n); err != nil {
			t.Fatalf("count oauth_drive_revocations(%s): %v", familyID, err)
		}
		return n
	}

	assertRevocationAction := func(t *testing.T, clientID, rawRefresh string, wantAction auth.DriveRevocationAction) {
		t.Helper()
		_, err := f.svc.RefreshOAuth(t.Context(), clientID, rawRefresh, "", "", "check-att", auth.OAuthDeviceMetadata{}, "198.51.100.20")
		if !errors.Is(err, auth.ErrOAuthGrant) {
			t.Fatalf("RefreshOAuth(%s) err = %v, want ErrOAuthGrant", clientID, err)
		}
		var revErr *auth.OAuthGrantRevokedError
		hasRev := errors.As(err, &revErr)
		if wantAction == "" {
			if hasRev {
				t.Fatalf("RefreshOAuth(%s) unexpectedly returned revocation_action=%q", clientID, revErr.Action)
			}
			return
		}
		if !hasRev || revErr.Action != wantAction {
			t.Fatalf("RefreshOAuth(%s) revocation error = (%v, %+v), want action=%q", clientID, hasRev, revErr, wantAction)
		}
	}

	// 1. Rollback atomicity: failing PushRelay tx hook rolls back BOTH oauth_families deletion AND oauth_drive_revocations insert.
	drvRollback, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read drive:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Rollback Laptop", DevicePlatform: "linux", AppVersion: "0.1.0",
	})
	sentinel := errors.New("tx rollback test")
	f.pushHook.mu.Lock()
	f.pushHook.failTx = sentinel
	f.pushHook.mu.Unlock()
	if err := f.svc.RevokeDevice(t.Context(), f.adminPrincip, drvRollback.FamilyID, "203.0.113.1"); !errors.Is(err, sentinel) {
		t.Fatalf("RevokeDevice rollback err = %v, want %v", err, sentinel)
	}
	f.pushHook.mu.Lock()
	f.pushHook.failTx = nil
	f.pushHook.mu.Unlock()
	if f.countFamilyRows(drvRollback.FamilyID) != 1 || countRevRow(drvRollback.FamilyID) != 0 {
		t.Fatalf("rollback left inconsistent state: family=%d rev=%d", f.countFamilyRows(drvRollback.FamilyID), countRevRow(drvRollback.FamilyID))
	}

	// 2. Single-device RevokeDevice on Drive (after one rotation R1 -> R2) writes action=wipe, listed=0,
	// exact SHA-256("oauth.drive_revocation" || revoked_refresh_token_hash), and matches BOTH R2 and R1.
	rot, err := f.svc.RefreshOAuth(t.Context(), auth.ClientIDDrive, drvRollback.RefreshToken, "", "", "att-rot-1", auth.OAuthDeviceMetadata{}, "198.51.100.10")
	if err != nil {
		t.Fatalf("rotate Drive token: %v", err)
	}
	if err := f.svc.RevokeDevice(t.Context(), f.adminPrincip, drvRollback.FamilyID, "203.0.113.2"); err != nil {
		t.Fatalf("RevokeDevice(drive): %v", err)
	}
	var storedHash, storedAction string
	var storedListed int
	if err := f.store.Reader().QueryRowContext(t.Context(),
		`SELECT token_lookup_hash, action, listed FROM oauth_drive_revocations WHERE family_id = ?`,
		drvRollback.FamilyID,
	).Scan(&storedHash, &storedAction, &storedListed); err != nil {
		t.Fatalf("select oauth_drive_revocations: %v", err)
	}
	// Independently compute SHA-256("oauth.drive_revocation" || SHA-256("outpost:v1:oauth.refresh:" || rawR2))
	h1 := sha256.Sum256([]byte("outpost:v1:oauth.refresh:" + rot.RefreshToken))
	h2 := sha256.Sum256([]byte("oauth.drive_revocation" + hex.EncodeToString(h1[:])))
	wantLookup := hex.EncodeToString(h2[:])
	if storedHash != wantLookup || storedAction != "wipe" || storedListed != 0 {
		t.Fatalf("stored revocation = (%q, %q, %d), want (%q, wipe, 0)", storedHash, storedAction, storedListed, wantLookup)
	}
	assertRevocationAction(t, auth.ClientIDDrive, rot.RefreshToken, auth.DriveRevocationActionWipe)
	assertRevocationAction(t, auth.ClientIDDrive, drvRollback.RefreshToken, auth.DriveRevocationActionWipe)
	// Non-drive client MUST NOT receive revocation_action, and unknown token MUST NOT receive revocation_action.
	assertRevocationAction(t, auth.ClientIDMobile, rot.RefreshToken, "")
	assertRevocationAction(t, auth.ClientIDDrive, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "")

	// 3. Self-initiated oauth_revoke and logout set listed=0 (no ghost Locked row in ListDevices).
	drvSelfRevoke, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Self Revoke Laptop", DevicePlatform: "linux",
	})
	if err := f.svc.RevokeOAuthToken(t.Context(), auth.ClientIDDrive, drvSelfRevoke.RefreshToken, "198.51.100.10"); err != nil {
		t.Fatalf("RevokeOAuthToken: %v", err)
	}
	drvSelfLogout, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Self Logout Laptop", DevicePlatform: "linux",
	})
	drvSelfLogoutPrincip, err := f.svc.Authenticate(t.Context(), newBearerRequest(drvSelfLogout.AccessToken))
	if err != nil {
		t.Fatalf("Authenticate(drvSelfLogout): %v", err)
	}
	if err := f.svc.LogoutOAuth(t.Context(), drvSelfLogoutPrincip, "198.51.100.10"); err != nil {
		t.Fatalf("LogoutOAuth: %v", err)
	}
	devs, err := f.svc.ListDevices(t.Context(), f.adminPrincip, "", 50)
	if err != nil {
		t.Fatalf("ListDevices after self sign-outs: %v", err)
	}
	for _, d := range devs.Items {
		if d.ID == drvSelfRevoke.FamilyID || d.ID == drvSelfLogout.FamilyID || d.ID == drvRollback.FamilyID {
			t.Fatalf("unlisted Drive revocation %s leaked into ListDevices: %+v", d.ID, d)
		}
	}

	// 4. DeleteUser (DeleteAccount) preserves oauth_drive_revocations (zero cascading FKs) with action=wipe.
	bob, err := f.svc.CreateUser(t.Context(), f.adminPrincip, auth.NewAccount{
		Email: "bob@example.test", Username: "bob", Password: "bob password 1234",
	}, "198.51.100.1")
	if err != nil {
		t.Fatalf("CreateUser(bob): %v", err)
	}
	bobLogin, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "bob", Password: "bob password 1234", ClientIP: "198.51.100.20", UserAgent: "BobBrowser/1.0",
	})
	if err != nil || bobLogin.Session == nil {
		t.Fatalf("bob login: %v", err)
	}
	bobPrincip := &authctx.Principal{UserID: bob.ID, WorkspaceID: bob.WorkspaceID, AuthKind: authctx.AuthKindSession, TokenID: bobLogin.Session.ID}
	bobDrive, _ := f.mintOAuthFamily(bobPrincip, auth.ClientIDDrive, driveRedirect, "drive:read drive:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Bob Laptop", DevicePlatform: "linux",
	})
	if err := f.svc.DeleteUser(t.Context(), f.adminPrincip, bob.ID, "198.51.100.1"); err != nil {
		t.Fatalf("DeleteUser(bob): %v", err)
	}
	if countRevRow(bobDrive.FamilyID) != 1 {
		t.Fatalf("DeleteUser dropped oauth_drive_revocations row for %s", bobDrive.FamilyID)
	}
	assertRevocationAction(t, auth.ClientIDDrive, bobDrive.RefreshToken, auth.DriveRevocationActionWipe)

	// 5. Offline break-glass CLI records action=lock, listed=1 and survives without auth.Service.
	bgDrive, _ := f.mintOAuthFamily(f.adminPrincip, auth.ClientIDDrive, driveRedirect, "drive:read drive:write offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Admin BreakGlass Laptop", DevicePlatform: "linux", AppVersion: "0.2.0",
	})
	if err := auth.ResetAdminPasswordOffline(t.Context(), f.store, f.clk, "admin@example.test", "new break glass password 2"); err != nil {
		t.Fatalf("ResetAdminPasswordOffline: %v", err)
	}
	if countRevRow(bgDrive.FamilyID) != 1 {
		t.Fatalf("ResetAdminPasswordOffline failed to record oauth_drive_revocations row")
	}
	assertRevocationAction(t, auth.ClientIDDrive, bgDrive.RefreshToken, auth.DriveRevocationActionLock)

	// 6. After 90 days, lookup returns plain invalid_grant and PruneExpiredAuthState deletes the rows.
	f.clk.Advance(90*24*time.Hour + time.Second)
	assertRevocationAction(t, auth.ClientIDDrive, bgDrive.RefreshToken, "")
	assertRevocationAction(t, auth.ClientIDDrive, bobDrive.RefreshToken, "")
	if _, err := f.svc.PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState(90d): %v", err)
	}
	if countRevRow(bgDrive.FamilyID) != 0 || countRevRow(bobDrive.FamilyID) != 0 {
		t.Fatalf("90-day expired revocation rows were not pruned")
	}
	var tokCount int
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_drive_revocation_tokens`).Scan(&tokCount); err != nil {
		t.Fatalf("count oauth_drive_revocation_tokens: %v", err)
	}
	if tokCount != 0 {
		t.Fatalf("oauth_drive_revocation_tokens still has %d rows after 90-day prune", tokCount)
	}

	// M2 & L1: Long-lived Drive family with many rotations copies only O(1) active/in-flight
	// tokens (not unbounded history), and LookupOAuthDriveRevocationAction uses PK index SEARCH (no SCAN).
	relogin, err := f.svc.Login(t.Context(), auth.LoginInput{
		Identifier: "admin", Password: "new break glass password 2",
		ClientIP: "198.51.100.1", UserAgent: "TestBrowser/3.0",
	})
	if err != nil || relogin.Session == nil {
		t.Fatalf("relogin after 90d: %v", err)
	}
	pNow := &authctx.Principal{UserID: f.admin.ID, WorkspaceID: f.admin.WorkspaceID, IsAdmin: true, AuthKind: authctx.AuthKindSession, TokenID: relogin.Session.ID}
	drvMany, _ := f.mintOAuthFamily(pNow, auth.ClientIDDrive, driveRedirect, "drive:read offline_access", auth.OAuthDeviceMetadata{
		DeviceName: "Many Rotations PC", DevicePlatform: "linux",
	})
	curRefresh := drvMany.RefreshToken
	for i := range 5 {
		rotNext, rerr := f.svc.RefreshOAuth(t.Context(), auth.ClientIDDrive, curRefresh, "", "", "rot-"+strconv.Itoa(i), auth.OAuthDeviceMetadata{}, "198.51.100.10")
		if rerr != nil {
			t.Fatalf("rotation %d: %v", i, rerr)
		}
		// Authenticate successor access token to clear parent's retry envelope (simulating normal steady state).
		if _, aerr := f.svc.Authenticate(t.Context(), newBearerRequest(rotNext.AccessToken)); aerr != nil {
			t.Fatalf("Authenticate rotation %d: %v", i, aerr)
		}
		curRefresh = rotNext.RefreshToken
	}
	if err := f.svc.RevokeDevice(t.Context(), pNow, drvMany.FamilyID, "203.0.113.5"); err != nil {
		t.Fatalf("RevokeDevice(drvMany): %v", err)
	}
	var manyTokCount int
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_drive_revocation_tokens WHERE family_id = ?`, drvMany.FamilyID).Scan(&manyTokCount); err != nil {
		t.Fatalf("count oauth_drive_revocation_tokens(drvMany): %v", err)
	}
	if manyTokCount != 1 {
		t.Fatalf("oauth_drive_revocation_tokens rows after 5 consumed rotations = %d, want 1 (O(1) bounded)", manyTokCount)
	}
	assertRevocationAction(t, auth.ClientIDDrive, curRefresh, auth.DriveRevocationActionWipe)

	// Verify L1: lookup query uses index SEARCH with zero full-table SCANs.
	planRows, err := f.store.Reader().QueryContext(t.Context(), `
		EXPLAIN QUERY PLAN
		SELECT r.action
		FROM oauth_drive_revocation_tokens t
		JOIN oauth_drive_revocations r ON r.family_id = t.family_id
		WHERE t.token_lookup_hash = ? AND r.created_at > ?
		LIMIT 1`, "deadbeef", "2026-01-01T00:00:00.000000Z")
	if err != nil {
		t.Fatalf("EXPLAIN QUERY PLAN: %v", err)
	}
	defer planRows.Close()
	var planLines []string
	for planRows.Next() {
		var id, parent, notused int
		var detail string
		if err := planRows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatalf("scan plan: %v", err)
		}
		planLines = append(planLines, detail)
		if strings.Contains(strings.ToUpper(detail), "SCAN ") {
			t.Fatalf("LookupOAuthDriveRevocationAction performed table SCAN: %s", detail)
		}
	}
	if len(planLines) == 0 {
		t.Fatalf("expected non-empty EXPLAIN QUERY PLAN output")
	}
}

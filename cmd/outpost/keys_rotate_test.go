package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func randomTestMasterKeyB64(t *testing.T) string {
	t.Helper()
	b := make([]byte, crypto.KeySize)
	if _, err := rand.Read(b); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	return base64.StdEncoding.EncodeToString(b)
}

type seededRotateInstance struct {
	clock            *clock.FakeClock
	adminUser        *auth.User
	adminEmail       string
	adminPassword    string
	totpSecret       string
	oidcSecretPlain  string
	oidcSecretCipher string
	totpSecretCipher string
	userCipher       string
	userCipherPlain  string
}

// seedRotateInstance starts an app.Instance against env, bootstraps an Admin
// User with TOTP and a DAV App Password, stores an Instance-DEK-encrypted OIDC
// client secret and a per-User ciphertext, then cleanly closes the Instance.
func seedRotateInstance(t *testing.T, ctx context.Context, env map[string]string) seededRotateInstance {
	t.Helper()
	if dataDir := env["OUTPOST_DATA_DIR"]; dataDir != "" {
		dbtest.SeedMigratedDB(t, dataDir)
	}
	fc := clock.NewFake(time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC))
	fastArgon := app.TestArgon2Params()
	inst, err := app.New(app.Options{Env: env, Clock: fc, LogSink: io.Discard, Argon2Params: &fastArgon})
	if err != nil {
		t.Fatalf("app.New(seed): %v", err)
	}
	closed := false
	t.Cleanup(func() {
		if !closed {
			_ = inst.Close()
		}
	})
	if err := inst.Start(ctx); err != nil {
		t.Fatalf("inst.Start(seed): %v", err)
	}

	const (
		email      = "admin@example.test"
		password   = "initial rotate test password"
		oidcSecret = "synthetic-oidc-secret-value"
		userSecret = "synthetic-user-imap-secret"
	)
	user, _, err := inst.Auth().BootstrapHeadless(ctx, auth.SetupInput{Email: email, Password: password}, false)
	if err != nil {
		t.Fatalf("BootstrapHeadless: %v", err)
	}
	login, err := inst.Auth().Login(ctx, auth.LoginInput{Identifier: email, Password: password})
	if err != nil {
		t.Fatalf("Login: %v", err)
	}

	// Create an App Password so rotation can observe and report old signing key IDs.
	req := httptest.NewRequest(http.MethodPost, env["OUTPOST_PUBLIC_URL"]+"/api/v1/me/app-passwords", strings.NewReader(`{"label":"Calendar"}`))
	req.Header.Set("Origin", env["OUTPOST_PUBLIC_URL"])
	req.Header.Set("Content-Type", "application/json")
	cookieName := auth.SessionCookieNameForHTTPS(inst.Config().IsHTTPS())
	req.AddCookie(&http.Cookie{Name: cookieName, Value: login.SessionToken})
	rec := httptest.NewRecorder()
	inst.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create App Password: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Create an MCP Access Token so rotation observes/revokes it identically to App Passwords.
	mcpKeyID, mcpMAC, err := inst.Crypto().Ring().MCPTokenHMAC([]byte("synthetic-mcp-rotate-secret"))
	if err != nil {
		t.Fatalf("MCPTokenHMAC: %v", err)
	}
	nowStr := db.FormatTime(inst.Clock().Now())
	if _, err := inst.DB().WriteQueries().InsertMCPAccessToken(ctx, sqlcgen.InsertMCPAccessTokenParams{
		ID: id.MustNew(id.PrefixMCPToken), UserID: user.ID, WorkspaceID: user.WorkspaceID,
		Prefix: "abcdef0123456789abcdef01", SecretMac: mcpMAC, KeyID: mcpKeyID,
		Label: "Hermes CLI", PermissionsJson: "{}", AllowedIdentityIdsJson: "[]",
		CreatedAt: nowStr, UpdatedAt: nowStr,
	}); err != nil {
		t.Fatalf("insert MCP Access Token: %v", err)
	}

	// Encrypt an Instance-scoped secret (OIDC client secret).
	const oidcSettingKey = "auth.oidc.client_secret"
	oidcCipher, err := inst.Crypto().EncryptForInstance(ctx, "oidc_provider", oidcSettingKey, []byte(oidcSecret))
	if err != nil {
		t.Fatalf("EncryptForInstance: %v", err)
	}
	if err := inst.DB().SetOperationalSetting(ctx, oidcSettingKey, oidcCipher); err != nil {
		t.Fatalf("SetOperationalSetting: %v", err)
	}

	// Encrypt a per-User secret directly and enroll+confirm TOTP.
	userCipher, err := inst.Crypto().EncryptForUser(ctx, user.ID, "mac_1", "mail_imap_password", []byte(userSecret))
	if err != nil {
		t.Fatalf("EncryptForUser: %v", err)
	}
	enrollment, err := inst.Auth().EnrollTOTP(ctx, user.ID)
	if err != nil {
		t.Fatalf("EnrollTOTP: %v", err)
	}
	code, err := auth.ComputeTOTPCode(enrollment.Secret, inst.Clock().Now())
	if err != nil {
		t.Fatalf("ComputeTOTPCode: %v", err)
	}
	if _, err := inst.Auth().ConfirmTOTP(ctx, user.ID, user.WorkspaceID, code, ""); err != nil {
		t.Fatalf("ConfirmTOTP: %v", err)
	}

	var totpCipher string
	if err := inst.DB().Reader().QueryRowContext(ctx, `SELECT totp_secret_encrypted FROM users WHERE id = ?`, user.ID).Scan(&totpCipher); err != nil {
		t.Fatalf("read totp_secret_encrypted: %v", err)
	}

	if err := inst.Close(); err != nil {
		t.Fatalf("inst.Close(seed): %v", err)
	}
	closed = true

	return seededRotateInstance{
		clock:            fc,
		adminUser:        user,
		adminEmail:       email,
		adminPassword:    password,
		totpSecret:       enrollment.Secret,
		oidcSecretPlain:  oidcSecret,
		oidcSecretCipher: oidcCipher,
		totpSecretCipher: totpCipher,
		userCipher:       userCipher,
		userCipherPlain:  userSecret,
	}
}

func startAndVerifyInstanceSecrets(t *testing.T, ctx context.Context, env map[string]string, seeded seededRotateInstance) *app.Instance {
	t.Helper()
	// Advance past the previously consumed 30-second TOTP step so MFA login uses a fresh code.
	seeded.clock.Advance(time.Minute)
	fastArgon := app.TestArgon2Params()
	inst, err := app.New(app.Options{Env: env, Clock: seeded.clock, LogSink: io.Discard, Argon2Params: &fastArgon})
	if err != nil {
		t.Fatalf("app.New: %v", err)
	}
	t.Cleanup(func() { _ = inst.Close() })
	if err := inst.Start(ctx); err != nil {
		t.Fatalf("inst.Start: %v", err)
	}

	// Verify stored ciphertexts in SQLite were NOT re-encrypted.
	var gotOIDCCipher, gotTOTPCipher string
	if err := inst.DB().Reader().QueryRowContext(ctx, `SELECT value FROM instance_settings WHERE key = 'auth.oidc.client_secret'`).Scan(&gotOIDCCipher); err != nil {
		t.Fatalf("read stored oidc ciphertext: %v", err)
	}
	if gotOIDCCipher != seeded.oidcSecretCipher {
		t.Fatalf("OIDC ciphertext changed during rotation (data should not be re-encrypted)")
	}
	if err := inst.DB().Reader().QueryRowContext(ctx, `SELECT totp_secret_encrypted FROM users WHERE id = ?`, seeded.adminUser.ID).Scan(&gotTOTPCipher); err != nil {
		t.Fatalf("read stored totp ciphertext: %v", err)
	}
	if gotTOTPCipher != seeded.totpSecretCipher {
		t.Fatalf("TOTP ciphertext changed during rotation (data should not be re-encrypted)")
	}

	// Verify Instance and per-User decryption both work.
	plainOIDC, err := inst.Crypto().DecryptForInstance(ctx, "oidc_provider", "auth.oidc.client_secret", gotOIDCCipher)
	if err != nil || string(plainOIDC) != seeded.oidcSecretPlain {
		t.Fatalf("DecryptForInstance = (%q, %v), want %q", plainOIDC, err, seeded.oidcSecretPlain)
	}
	plainUser, err := inst.Crypto().DecryptForUser(ctx, seeded.adminUser.ID, "mac_1", "mail_imap_password", seeded.userCipher)
	if err != nil || string(plainUser) != seeded.userCipherPlain {
		t.Fatalf("DecryptForUser = (%q, %v), want %q", plainUser, err, seeded.userCipherPlain)
	}

	// Verify Admin password + TOTP login works end to end.
	login, err := inst.Auth().Login(ctx, auth.LoginInput{Identifier: seeded.adminEmail, Password: seeded.adminPassword})
	if err != nil || !login.MFARequired {
		t.Fatalf("Login after rotation: mfa=%v err=%v", login.MFARequired, err)
	}
	code, err := auth.ComputeTOTPCode(seeded.totpSecret, inst.Clock().Now())
	if err != nil {
		t.Fatalf("ComputeTOTPCode: %v", err)
	}
	mfaLogin, err := inst.Auth().CompleteMFALogin(ctx, auth.CompleteMFAInput{MFAToken: login.MFAToken, TOTPCode: code})
	if err != nil || mfaLogin.SessionToken == "" {
		t.Fatalf("CompleteMFALogin after rotation: err=%v", err)
	}
	return inst
}

func expectInstanceStartMismatch(t *testing.T, ctx context.Context, env map[string]string) {
	t.Helper()
	inst, err := app.New(app.Options{Env: env, LogSink: io.Discard})
	if err != nil {
		t.Fatalf("app.New(mismatch): %v", err)
	}
	defer inst.Close()
	if err := inst.Start(ctx); !errors.Is(err, crypto.ErrMasterKeyMismatch) {
		t.Fatalf("expected ErrMasterKeyMismatch on startup, got %v", err)
	}
}

func TestKeysRotateGeneratedFileModeEndToEnd(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	cli := newTestCLI(t)
	cli.Env["OUTPOST_PUBLIC_URL"] = "https://127.0.0.1:8080"

	seeded := seedRotateInstance(t, ctx, cli.Env)
	keyPath := filepath.Join(cli.DataDir, crypto.AutoGeneratedKeyFileName)
	oldKeyRaw, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("read original master.key: %v", err)
	}
	oldKeySpec := strings.TrimSpace(string(oldKeyRaw))

	// Refuses while the data-directory lock is held (server running).
	lock, err := db.LockDataDir(cli.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	lockedRes := cli.run("keys", "rotate")
	lock.Close()
	if lockedRes.ExitCode != 1 || !strings.Contains(lockedRes.Stderr, "data directory is in use") {
		t.Fatalf("rotate while locked: exit=%d stdout=%q stderr=%q", lockedRes.ExitCode, lockedRes.Stdout, lockedRes.Stderr)
	}

	// Rotate with no key flags: generates k2 and atomically updates master.key.
	res := cli.run("keys", "rotate")
	if res.ExitCode != 0 || res.Stderr != "" {
		t.Fatalf("rotate generated key: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}
	for _, want := range []string{
		`Re-wrapped 2 encryption keys from "k1" to Master Key "k2".`,
		`Revoked 1 DAV App Password signed under retired Master Key ID(s) "k1"`,
		`Revoked 1 MCP Access Token signed under retired Master Key ID(s) "k1"`,
		keyPath,
		`Before starting Outpost: back up ` + keyPath,
	} {
		if !strings.Contains(res.Stdout, want) {
			t.Errorf("rotate stdout missing %q:\n%s", want, res.Stdout)
		}
	}

	newKeyRaw, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("read rotated master.key: %v", err)
	}
	newKeySpec := strings.TrimSpace(string(newKeyRaw))
	if newKeySpec == oldKeySpec || !strings.HasPrefix(newKeySpec, "k2:") {
		t.Fatalf("unexpected rotated master.key content prefix")
	}
	if strings.Contains(res.Combined(), strings.TrimPrefix(newKeySpec, "k2:")) ||
		strings.Contains(res.Combined(), strings.TrimPrefix(oldKeySpec, "k1:")) {
		t.Fatalf("command output leaked raw Master Key material")
	}
	if info, err := os.Stat(keyPath); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("master.key mode = %v (err=%v), want 0600", info.Mode().Perm(), err)
	}

	// Old key stops working.
	oldEnv := maps.Clone(cli.Env)
	oldEnv["OUTPOST_MASTER_KEY"] = oldKeySpec
	expectInstanceStartMismatch(t, ctx, oldEnv)

	// New generated key works, data was not re-encrypted, and Admin backup warning resets.
	inst := startAndVerifyInstanceSecrets(t, ctx, cli.Env, seeded)
	notice, err := inst.Crypto().MasterKeyBackupNotice(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !notice.AutoGenerated || notice.Confirmed || !notice.ShowWarning {
		t.Fatalf("expected fresh backup notice after rotation, got %+v", notice)
	}
	if !inst.Crypto().Ring().GeneratedBackupAvailable() {
		t.Fatal("expected GeneratedBackupAvailable() = true after rotating generated key")
	}

	// Generated-file rotation revokes App Passwords and MCP Access Tokens signed
	// under the retired key and records User security activity entries for both.
	appPasswords, err := inst.Auth().ListAppPasswords(ctx, seeded.adminUser.ID, "", 10)
	if err != nil || len(appPasswords.Items) != 0 {
		t.Fatalf("expected retired App Passwords to be revoked, got %d (err=%v)", len(appPasswords.Items), err)
	}
	mcpTokens, err := inst.DB().Queries().ListMCPAccessTokensForUser(ctx, seeded.adminUser.ID)
	if err != nil || len(mcpTokens) != 0 {
		t.Fatalf("expected retired MCP Access Tokens to be revoked, got %d (err=%v)", len(mcpTokens), err)
	}
	activity, err := inst.Auth().ListSecurityActivity(ctx, seeded.adminUser.WorkspaceID, "", 20)
	if err != nil {
		t.Fatal(err)
	}
	cliActions := make(map[string]bool)
	for _, item := range activity.Items {
		if item.ActorType == "cli" {
			cliActions[item.Action] = true
		}
	}
	for _, want := range []string{crypto.RotateAppPasswordRevokedAction, crypto.RotateMCPTokenRevokedAction} {
		if !cliActions[want] {
			t.Fatalf("missing %s event in User security activity", want)
		}
	}

	// Audit entry recorded with cli as actor and redacted metadata.
	var actorType, actorID, targetType, metadata string
	err = inst.DB().Reader().QueryRowContext(ctx,
		`SELECT actor_type, actor_id, target_type, metadata_json FROM audit_logs WHERE action = ?`,
		crypto.RotateAuditAction,
	).Scan(&actorType, &actorID, &targetType, &metadata)
	if err != nil {
		t.Fatalf("query audit log: %v", err)
	}
	if actorType != "cli" || actorID != "cli" || targetType != "instance" {
		t.Fatalf("unexpected audit entry: actor=(%q,%q) target=%q", actorType, actorID, targetType)
	}
	var parsed crypto.RotateResult
	if err := json.Unmarshal([]byte(metadata), &parsed); err != nil {
		t.Fatalf("unmarshal audit metadata: %v", err)
	}
	if parsed.NewKeyID != "k2" || parsed.DEKsRewrapped != 2 ||
		parsed.AppPasswordsRevoked != 1 || len(parsed.AppPasswordOldKeyIDs) != 1 || parsed.AppPasswordOldKeyIDs[0] != "k1" ||
		parsed.MCPTokensRevoked != 1 || len(parsed.MCPTokenOldKeyIDs) != 1 || parsed.MCPTokenOldKeyIDs[0] != "k1" {
		t.Fatalf("unexpected audit metadata: %+v", parsed)
	}
}

func TestKeysRotatePartialFailureTriggerLeavesOldKeyValid(t *testing.T) {
	t.Parallel()

	installTrigger := func(t *testing.T, ctx context.Context, dataDir string) {
		t.Helper()
		store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
		if err != nil {
			t.Fatal(err)
		}
		defer store.Close()
		_, err = store.Writer().ExecContext(ctx, `
			CREATE TABLE test_rotate_counter (n INTEGER NOT NULL);
			INSERT INTO test_rotate_counter (n) VALUES (0);
			CREATE TRIGGER test_abort_second_dek_update
			BEFORE UPDATE ON encryption_keys
			BEGIN
				UPDATE test_rotate_counter SET n = n + 1;
				SELECT CASE
					WHEN (SELECT n FROM test_rotate_counter) >= 2
					THEN RAISE(ABORT, 'simulated failure on second key update')
				END;
			END;
		`)
		if err != nil {
			t.Fatalf("install trigger: %v", err)
		}
	}
	dropTrigger := func(t *testing.T, ctx context.Context, dataDir string) {
		t.Helper()
		store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
		if err != nil {
			t.Fatal(err)
		}
		defer store.Close()
		_, err = store.Writer().ExecContext(ctx, `
			DROP TRIGGER IF EXISTS test_abort_second_dek_update;
			DROP TABLE IF EXISTS test_rotate_counter;
		`)
		if err != nil {
			t.Fatalf("drop trigger: %v", err)
		}
	}

	t.Run("generated_file", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		cli := newTestCLI(t)
		cli.Env["OUTPOST_PUBLIC_URL"] = "https://127.0.0.1:8080"

		seeded := seedRotateInstance(t, ctx, cli.Env)
		keyPath := filepath.Join(cli.DataDir, crypto.AutoGeneratedKeyFileName)
		origKeyBytes, err := os.ReadFile(keyPath)
		if err != nil {
			t.Fatal(err)
		}

		installTrigger(t, ctx, cli.DataDir)
		res := cli.run("keys", "rotate")
		dropTrigger(t, ctx, cli.DataDir)

		if res.ExitCode != 1 || !strings.Contains(res.Stderr, "simulated failure on second key update") {
			t.Fatalf("expected trigger abort: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
		}
		afterKeyBytes, err := os.ReadFile(keyPath)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(afterKeyBytes, origKeyBytes) {
			t.Fatal("master.key was not restored after aborted rotation")
		}
		if info, err := os.Stat(keyPath); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("restored master.key permissions = %v (err=%v), want 0600", info.Mode().Perm(), err)
		}
		entries, err := os.ReadDir(cli.DataDir)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".master.key.tmp-") {
				t.Fatalf("leftover temp key file: %s", e.Name())
			}
		}

		// Old key still works, App Passwords and MCP Access Tokens were not revoked, and no audit entry was written.
		inst := startAndVerifyInstanceSecrets(t, ctx, cli.Env, seeded)
		appPasswords, err := inst.Auth().ListAppPasswords(ctx, seeded.adminUser.ID, "", 10)
		if err != nil || len(appPasswords.Items) != 1 {
			t.Fatalf("aborted rotation should preserve existing App Passwords, got %d (err=%v)", len(appPasswords.Items), err)
		}
		mcpTokens, err := inst.DB().Queries().ListMCPAccessTokensForUser(ctx, seeded.adminUser.ID)
		if err != nil || len(mcpTokens) != 1 {
			t.Fatalf("aborted rotation should preserve existing MCP Access Tokens, got %d (err=%v)", len(mcpTokens), err)
		}
		var auditCount int
		if err := inst.DB().Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM audit_logs WHERE action = ?`, crypto.RotateAuditAction).Scan(&auditCount); err != nil {
			t.Fatal(err)
		}
		if auditCount != 0 {
			t.Fatalf("expected 0 rotation audit entries after rollback, got %d", auditCount)
		}
	})
}

func TestKeysRotateEnvironmentModeMultiKeyAndFlags(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	cli := newTestCLI(t)
	k1B64 := randomTestMasterKeyB64(t)
	k2B64 := randomTestMasterKeyB64(t)
	k3B64 := randomTestMasterKeyB64(t)
	k1 := "k1:" + k1B64
	k2 := "k2:" + k2B64
	k3 := "k3:" + k3B64

	cli.Env["OUTPOST_PUBLIC_URL"] = "https://127.0.0.1:8080"
	cli.Env["OUTPOST_MASTER_KEY"] = k1

	seeded := seedRotateInstance(t, ctx, cli.Env)

	// Single-key env without flags explains how to supply the new key.
	missing := cli.run("keys", "rotate")
	if missing.ExitCode != 1 || !strings.Contains(missing.Stderr, "OUTPOST_MASTER_KEY") || !strings.Contains(missing.Stderr, "--new-key-file") {
		t.Fatalf("single-key env without new key: exit=%d stderr=%q", missing.ExitCode, missing.Stderr)
	}

	// 1. Multi-key ring in OUTPOST_MASTER_KEY rotates k1 -> k2.
	res := cli.runWith(cliRunOptions{
		Env: map[string]string{"OUTPOST_MASTER_KEY": k2 + "," + k1},
	}, "keys", "rotate")
	if res.ExitCode != 0 || res.Stderr != "" {
		t.Fatalf("multi-key env rotate: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}
	if !strings.Contains(res.Stdout, `Note: existing MCP Access Tokens signed under old Master Key ID(s) "k1" will stop working once the old key is removed; affected Users must reissue them.`) {
		t.Fatalf("multi-key env rotate missing MCP Access Token notice:\n%s", res.Stdout)
	}
	if !strings.Contains(res.Stdout, `Before starting Outpost: update OUTPOST_MASTER_KEY to contain only Master Key "k2" and remove the old key(s) ("k1").`) {
		t.Fatalf("unexpected multi-key env instructions:\n%s", res.Stdout)
	}
	if strings.Contains(res.Combined(), k1B64) || strings.Contains(res.Combined(), k2B64) {
		t.Fatal("multi-key env output leaked raw key bytes")
	}

	// Old k1 stops working; k2 works.
	expectInstanceStartMismatch(t, ctx, cli.Env)
	k2Env := maps.Clone(cli.Env)
	k2Env["OUTPOST_MASTER_KEY"] = k2
	inst2 := startAndVerifyInstanceSecrets(t, ctx, k2Env, seeded)
	if err := inst2.Close(); err != nil {
		t.Fatal(err)
	}

	// 2. Single-key env + --new-key-file rotates k2 -> k3.
	k3File := filepath.Join(t.TempDir(), "k3.key")
	if err := os.WriteFile(k3File, []byte(k3+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	res3 := cli.runWith(cliRunOptions{
		Env: map[string]string{"OUTPOST_MASTER_KEY": k2},
	}, "keys", "rotate", "--new-key-file", k3File)
	if res3.ExitCode != 0 || res3.Stderr != "" {
		t.Fatalf("env + --new-key-file rotate: exit=%d stdout=%q stderr=%q", res3.ExitCode, res3.Stdout, res3.Stderr)
	}
	if !strings.Contains(res3.Stdout, `Before starting Outpost: set OUTPOST_MASTER_KEY to Master Key "k3" from `+k3File) {
		t.Fatalf("unexpected --new-key-file env instructions:\n%s", res3.Stdout)
	}
	expectInstanceStartMismatch(t, ctx, k2Env)
	k3Env := maps.Clone(cli.Env)
	k3Env["OUTPOST_MASTER_KEY"] = k3
	inst3 := startAndVerifyInstanceSecrets(t, ctx, k3Env, seeded)
	if err := inst3.Close(); err != nil {
		t.Fatal(err)
	}

	// 3. --new-key-stdin is refused outside generated-file mode so keys are saved durably first.
	stdinRefused := cli.runWith(cliRunOptions{
		Env:   map[string]string{"OUTPOST_MASTER_KEY": k3},
		Stdin: strings.NewReader("k4:" + randomTestMasterKeyB64(t) + "\n"),
	}, "keys", "rotate", "--new-key-stdin")
	if stdinRefused.ExitCode != 1 || !strings.Contains(stdinRefused.Stderr, "generated-file mode") {
		t.Fatalf("--new-key-stdin in env mode: exit=%d stderr=%q", stdinRefused.ExitCode, stdinRefused.Stderr)
	}

	// 4. Reusing an existing key ID is refused in environment mode too.
	dupIDFile := filepath.Join(t.TempDir(), "k3-dup.key")
	if err := os.WriteFile(dupIDFile, []byte("k3:"+randomTestMasterKeyB64(t)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	dupRes := cli.runWith(cliRunOptions{
		Env: map[string]string{"OUTPOST_MASTER_KEY": k3},
	}, "keys", "rotate", "--new-key-file", dupIDFile)
	if dupRes.ExitCode != 1 || !strings.Contains(dupRes.Stderr, "fresh key ID") {
		t.Fatalf("reused key ID in env mode: exit=%d stderr=%q", dupRes.ExitCode, dupRes.Stderr)
	}

	// 5. TOML security.master_key + --new-key-file rotates k3 -> k4 and names
	//    security.master_key in the TOML file.
	k4B64 := randomTestMasterKeyB64(t)
	k4 := "k4:" + k4B64
	k4File := filepath.Join(t.TempDir(), "k4.key")
	if err := os.WriteFile(k4File, []byte(k4+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tomlPath := filepath.Join(t.TempDir(), "outpost.toml")
	tomlContent := "[data]\ndir = \"" + cli.DataDir + "\"\n\n[server]\npublic_url = \"https://127.0.0.1:8080\"\n\n[security]\nmaster_key = \"" + k3 + "\"\n"
	if err := os.WriteFile(tomlPath, []byte(tomlContent), 0o600); err != nil {
		t.Fatal(err)
	}
	tomlCLI := newTestCLIWithDir(t, cli.DataDir)
	tomlCLI.Env = map[string]string{} // force config resolution from outpost.toml
	resTOML := tomlCLI.run("keys", "rotate", "--config", tomlPath, "--new-key-file", k4File)
	if resTOML.ExitCode != 0 || resTOML.Stderr != "" {
		t.Fatalf("toml + --new-key-file rotate: exit=%d stdout=%q stderr=%q", resTOML.ExitCode, resTOML.Stdout, resTOML.Stderr)
	}
	if !strings.Contains(resTOML.Stdout, "Before starting Outpost: set security.master_key in "+tomlPath+` to Master Key "k4" from `+k4File) {
		t.Fatalf("unexpected TOML instructions:\n%s", resTOML.Stdout)
	}
	if strings.Contains(resTOML.Combined(), k4B64) {
		t.Fatal("TOML rotation output leaked raw key bytes")
	}

	expectInstanceStartMismatch(t, ctx, k3Env)
	k4Env := maps.Clone(cli.Env)
	k4Env["OUTPOST_MASTER_KEY"] = k4
	startAndVerifyInstanceSecrets(t, ctx, k4Env, seeded)
}

func TestKeysRotateExplicitKeyFileMode(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	cli := newTestCLI(t)
	keyDir := t.TempDir()
	keyFile := filepath.Join(keyDir, "external-master.key")
	k1 := "k1:" + randomTestMasterKeyB64(t)
	k2 := "k2:" + randomTestMasterKeyB64(t)
	k3 := "k3:" + randomTestMasterKeyB64(t)

	if err := os.WriteFile(keyFile, []byte(k1+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cli.Env["OUTPOST_PUBLIC_URL"] = "https://127.0.0.1:8080"
	cli.Env["OUTPOST_MASTER_KEY_FILE"] = keyFile

	seeded := seedRotateInstance(t, ctx, cli.Env)

	// Single-key explicit file without flags fails with actionable error.
	missing := cli.run("keys", "rotate")
	if missing.ExitCode != 1 || !strings.Contains(missing.Stderr, keyFile) || !strings.Contains(missing.Stderr, "--new-key-file") {
		t.Fatalf("single-key file without new key: exit=%d stderr=%q", missing.ExitCode, missing.Stderr)
	}

	// --new-key-stdin is rejected in explicit key file mode.
	stdinRefused := cli.runWith(cliRunOptions{
		Stdin: strings.NewReader(k2 + "\n"),
	}, "keys", "rotate", "--new-key-stdin")
	if stdinRefused.ExitCode != 1 || !strings.Contains(stdinRefused.Stderr, "generated-file mode") {
		t.Fatalf("--new-key-stdin in explicit key file mode: exit=%d stderr=%q", stdinRefused.ExitCode, stdinRefused.Stderr)
	}

	// 1. Multi-key explicit key file mounted read-only (0400) succeeds without modifying the file.
	multiContent := k2 + "\n" + k1 + "\n"
	if err := os.WriteFile(keyFile, []byte(multiContent), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(keyFile, 0o400); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(keyFile, 0o600) })

	res := cli.run("keys", "rotate")
	if res.ExitCode != 0 || res.Stderr != "" {
		t.Fatalf("read-only multi-key file rotate: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}
	if !strings.Contains(res.Stdout, `Before starting Outpost: update `+keyFile+` to contain only Master Key "k2" and remove the old key(s) ("k1").`) {
		t.Fatalf("unexpected explicit-file multi-key instructions:\n%s", res.Stdout)
	}
	gotContent, err := os.ReadFile(keyFile)
	if err != nil || string(gotContent) != multiContent {
		t.Fatalf("explicit key file should not be modified by rotation")
	}

	// Verify k1-only fails and k2-only works.
	k1OnlyFile := filepath.Join(keyDir, "k1.key")
	if err := os.WriteFile(k1OnlyFile, []byte(k1+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	k1Env := maps.Clone(cli.Env)
	k1Env["OUTPOST_MASTER_KEY_FILE"] = k1OnlyFile
	expectInstanceStartMismatch(t, ctx, k1Env)

	k2OnlyFile := filepath.Join(keyDir, "k2.key")
	if err := os.WriteFile(k2OnlyFile, []byte(k2+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	k2Env := maps.Clone(cli.Env)
	k2Env["OUTPOST_MASTER_KEY_FILE"] = k2OnlyFile
	inst2 := startAndVerifyInstanceSecrets(t, ctx, k2Env, seeded)
	if err := inst2.Close(); err != nil {
		t.Fatal(err)
	}

	// 2. Single-key explicit key file + --new-key-file leaves original file intact and
	//    tells the operator to replace it or update OUTPOST_MASTER_KEY_FILE.
	k3File := filepath.Join(keyDir, "k3.key")
	if err := os.WriteFile(k3File, []byte(k3+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	res3 := cli.runWith(cliRunOptions{
		Env: map[string]string{"OUTPOST_MASTER_KEY_FILE": k2OnlyFile},
	}, "keys", "rotate", "--new-key-file", k3File)
	if res3.ExitCode != 0 || res3.Stderr != "" {
		t.Fatalf("explicit key file + --new-key-file: exit=%d stdout=%q stderr=%q", res3.ExitCode, res3.Stdout, res3.Stderr)
	}
	if !strings.Contains(res3.Stdout, "Before starting Outpost: replace "+k2OnlyFile+" with "+k3File+", or set OUTPOST_MASTER_KEY_FILE="+k3File+".") {
		t.Fatalf("unexpected explicit-file --new-key-file instructions:\n%s", res3.Stdout)
	}
	expectInstanceStartMismatch(t, ctx, k2Env)
	k3Env := maps.Clone(cli.Env)
	k3Env["OUTPOST_MASTER_KEY_FILE"] = k3File
	startAndVerifyInstanceSecrets(t, ctx, k3Env, seeded)
}

func TestKeysRotateHelpAndValidation(t *testing.T) {
	t.Parallel()
	cli := newTestCLI(t)

	// Top-level help includes outpost keys rotate.
	topHelp := cli.run("--help")
	if topHelp.ExitCode != 0 || !strings.Contains(topHelp.Stdout, "outpost keys rotate") {
		t.Fatalf("top-level help missing keys rotate: exit=%d stdout=%q", topHelp.ExitCode, topHelp.Stdout)
	}

	// Subcommand --help documents all three modes.
	help := cli.run("keys", "rotate", "--help")
	if help.ExitCode != 0 {
		t.Fatalf("keys rotate --help: exit=%d stderr=%q", help.ExitCode, help.Stderr)
	}
	for _, want := range []string{"Generated file", "Explicit key file", "Environment or config value", "--new-key-file", "--new-key-stdin"} {
		if !strings.Contains(help.Stderr, want) {
			t.Errorf("keys rotate --help missing %q:\n%s", want, help.Stderr)
		}
	}

	// Positional arguments rejected.
	if res := cli.run("keys", "rotate", "extra"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "unexpected positional arguments") {
		t.Fatalf("positional args: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}

	// Both --new-key-file and --new-key-stdin rejected.
	if res := cli.run("keys", "rotate", "--new-key-file", "/tmp/a", "--new-key-stdin"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "at most one") {
		t.Fatalf("both flags: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}

	// Missing database rejected without creating a lock file.
	if res := cli.run("keys", "rotate"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "open existing Outpost database") {
		t.Fatalf("missing db: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	if _, err := os.Stat(filepath.Join(cli.DataDir, "outpost.lock")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing db should not create outpost.lock, stat err=%v", err)
	}

	// Seed a generated-file Instance to test key input validation.
	cli.Env["OUTPOST_PUBLIC_URL"] = "https://127.0.0.1:8080"
	seedRotateInstance(t, t.Context(), cli.Env)
	keyPath := filepath.Join(cli.DataDir, crypto.AutoGeneratedKeyFileName)
	origKeyBytes, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}

	// Multi-key file passed to --new-key-file is rejected.
	multiFile := filepath.Join(t.TempDir(), "multi.key")
	if err := os.WriteFile(multiFile, []byte("k2:"+randomTestMasterKeyB64(t)+"\nk3:"+randomTestMasterKeyB64(t)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if res := cli.run("keys", "rotate", "--new-key-file", multiFile); res.ExitCode != 1 || !strings.Contains(res.Stderr, "exactly one key") {
		t.Fatalf("multi-key --new-key-file: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}

	// Colliding key ID in generated-file mode is rejected without touching master.key.
	collidingFile := filepath.Join(t.TempDir(), "k1-dup.key")
	if err := os.WriteFile(collidingFile, []byte("k1:"+randomTestMasterKeyB64(t)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if res := cli.run("keys", "rotate", "--new-key-file", collidingFile); res.ExitCode != 1 || !strings.Contains(res.Stderr, "fresh key ID") {
		t.Fatalf("colliding key ID: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	afterKeyBytes, err := os.ReadFile(keyPath)
	if err != nil || !bytes.Equal(afterKeyBytes, origKeyBytes) {
		t.Fatal("failed validation should not mutate master.key")
	}

	// Valid --new-key-file with fresh ID in generated-file mode succeeds.
	customFile := filepath.Join(t.TempDir(), "custom2.key")
	if err := os.WriteFile(customFile, []byte("custom-2:"+randomTestMasterKeyB64(t)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	res := cli.run("keys", "rotate", "--new-key-file", customFile)
	if res.ExitCode != 0 || !strings.Contains(res.Stdout, `Updated `+keyPath+` to Master Key "custom-2"`) {
		t.Fatalf("generated-file + --new-key-file: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}

	// Valid --new-key-stdin with fresh ID in generated-file mode succeeds and persists to master.key.
	stdinKeyB64 := randomTestMasterKeyB64(t)
	resStdin := cli.runWith(cliRunOptions{
		Stdin: strings.NewReader("custom-3:" + stdinKeyB64 + "\n"),
	}, "keys", "rotate", "--new-key-stdin")
	if resStdin.ExitCode != 0 || !strings.Contains(resStdin.Stdout, `Updated `+keyPath+` to Master Key "custom-3"`) || strings.Contains(resStdin.Combined(), stdinKeyB64) {
		t.Fatalf("generated-file + --new-key-stdin: exit=%d stdout=%q stderr=%q", resStdin.ExitCode, resStdin.Stdout, resStdin.Stderr)
	}
}

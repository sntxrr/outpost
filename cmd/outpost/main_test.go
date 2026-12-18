package main_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

var builtOutpostBinary = sync.OnceValues(func() (string, error) {
	dir, err := os.MkdirTemp("", "outpost-test-bin-")
	if err != nil {
		return "", err
	}
	binPath := filepath.Join(dir, "outpost")
	buildCmd := exec.Command("go", "build", "-o", binPath, ".")
	buildCmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		_ = os.RemoveAll(dir)
		return "", fmt.Errorf("CGO_ENABLED=0 go build failed: %w\n%s", err, string(out))
	}
	return binPath, nil
})

func sharedOutpostBinary(t *testing.T) string {
	t.Helper()
	binPath, err := builtOutpostBinary()
	if err != nil {
		t.Fatal(err)
	}
	return binPath
}

func TestPureGoBinaryBuildOpenAPIDumpAndServeShutdown(t *testing.T) {
	t.Parallel()

	binPath := sharedOutpostBinary(t)

	// 0. Verify real-binary exit codes for help, missing command, and unknown command.
	runBin := func(args ...string) (int, string, string) {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), binPath, args...)
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		err := cmd.Run()
		if err == nil {
			return 0, stdout.String(), stderr.String()
		}
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) {
			t.Fatalf("run outpost %v: unexpected error %v", args, err)
		}
		return exitErr.ExitCode(), stdout.String(), stderr.String()
	}
	if code, stdout, stderr := runBin("--help"); code != 0 || stderr != "" || !strings.Contains(stdout, "Usage:") || !strings.Contains(stdout, "outpost serve") {
		t.Fatalf("--help: code=%d stdout=%q stderr=%q", code, stdout, stderr)
	}
	if code, stdout, stderr := runBin(); code != 1 || stdout != "" || !strings.Contains(stderr, "outpost: missing command") {
		t.Fatalf("no args: code=%d stdout=%q stderr=%q", code, stdout, stderr)
	}
	if code, stdout, stderr := runBin("no-such-command"); code != 1 || stdout != "" || !strings.Contains(stderr, `outpost: unknown command "no-such-command"`) {
		t.Fatalf("unknown command: code=%d stdout=%q stderr=%q", code, stdout, stderr)
	}

	// 1. Verify `outpost openapi dump` outputs a valid OpenAPI 3.1 document without needing a DB.
	dumpCmd := exec.Command(binPath, "openapi", "dump")
	dumpOut, err := dumpCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("outpost openapi dump failed: %v\n%s", err, string(dumpOut))
	}
	var spec map[string]any
	if err := json.Unmarshal(dumpOut, &spec); err != nil {
		t.Fatalf("outpost openapi dump produced invalid JSON: %v\n%s", err, string(dumpOut))
	}
	if spec["openapi"] != "3.1.0" {
		t.Fatalf("openapi version = %v, want 3.1.0", spec["openapi"])
	}
	paths, _ := spec["paths"].(map[string]any)
	for _, wantPath := range []string{"/api/v1/meta", "/api/v1/jobs/{id}", "/api/v1/sync/changes", "/api/v1/events"} {
		if _, ok := paths[wantPath]; !ok {
			t.Fatalf("dumped OpenAPI spec missing %s: %v", wantPath, paths)
		}
	}
	components, _ := spec["components"].(map[string]any)
	schemas, _ := components["schemas"].(map[string]any)
	for _, wantSchema := range []string{
		"SSEItemChangedEvent",
		"SSEJobUpdatedEvent",
		"SSESyncStatusEvent",
		"SSEAuthExpiredEvent",
		"SSEResyncRequiredEvent",
	} {
		if _, ok := schemas[wantSchema]; !ok {
			t.Fatalf("dumped OpenAPI spec missing SSE schema %s", wantSchema)
		}
	}

	// 2. Verify `outpost serve` boots cleanly, serves /readyz & /api/v1/meta, and shuts down gracefully on SIGTERM.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve free port: %v", err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()

	dataDir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	serveCmd := exec.CommandContext(ctx, binPath, "serve")
	serveCmd.Env = append(os.Environ(),
		"OUTPOST_LISTEN_ADDR="+addr,
		"OUTPOST_DATA_DIR="+dataDir,
		"OUTPOST_PUBLIC_URL=http://"+addr,
		"OUTPOST_INSTANCE_NAME=Subprocess Outpost",
	)
	if err := serveCmd.Start(); err != nil {
		t.Fatalf("start outpost serve: %v", err)
	}

	baseURL := fmt.Sprintf("http://%s", addr)
	client := &http.Client{Timeout: 2 * time.Second}

	deadline := time.Now().Add(10 * time.Second)
	ready := false
	for time.Now().Before(deadline) {
		resp, err := client.Get(baseURL + "/readyz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				ready = true
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !ready {
		_ = serveCmd.Process.Kill()
		t.Fatalf("outpost serve did not become ready at %s/readyz", baseURL)
	}

	metaResp, err := client.Get(baseURL + "/api/v1/meta")
	if err != nil {
		_ = serveCmd.Process.Kill()
		t.Fatalf("GET /api/v1/meta: %v", err)
	}
	defer metaResp.Body.Close()
	if value := metaResp.Header.Get("Strict-Transport-Security"); value != "" {
		t.Fatalf("plain HTTP returned HSTS %q", value)
	}
	var meta map[string]any
	if err := json.NewDecoder(metaResp.Body).Decode(&meta); err != nil {
		_ = serveCmd.Process.Kill()
		t.Fatalf("decode /api/v1/meta: %v", err)
	}
	if meta["instance_name"] != "Subprocess Outpost" {
		_ = serveCmd.Process.Kill()
		t.Fatalf("meta.instance_name = %v, want Subprocess Outpost", meta["instance_name"])
	}

	busyAdmin := exec.CommandContext(ctx, binPath, "admin", "enable-hybrid")
	busyAdmin.Env = serveCmd.Env
	if out, err := busyAdmin.CombinedOutput(); err == nil || !strings.Contains(string(out), "data directory is in use") {
		t.Fatalf("break-glass with serve running: err %v, output %s", err, out)
	}

	if err := serveCmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("send SIGTERM: %v", err)
	}
	if err := serveCmd.Wait(); err != nil {
		t.Fatalf("outpost serve did not exit cleanly on SIGTERM: %v", err)
	}

	// 3. Verify `outpost bootstrap` CLI initializes first Admin cleanly and fails if already initialized.
	bootDir := t.TempDir()
	bootCmd := exec.Command(binPath, "bootstrap",
		"--email", "cli-admin@example.com",
		"--username", "cliadmin",
		"--password", "cli-bootstrap-password",
	)
	bootCmd.Env = append(os.Environ(),
		"OUTPOST_DATA_DIR="+bootDir,
		"OUTPOST_PUBLIC_URL=https://127.0.0.1:8080",
	)
	bootOut, err := bootCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("outpost bootstrap failed: %v\n%s", err, string(bootOut))
	}
	var bootJSON map[string]any
	if err := json.Unmarshal(bootOut, &bootJSON); err != nil {
		t.Fatalf("decode outpost bootstrap output: %v\n%s", err, string(bootOut))
	}
	if bootJSON["status"] != "initialized" || bootJSON["email"] != "cli-admin@example.com" || bootJSON["is_admin"] != true {
		t.Fatalf("unexpected bootstrap output: %+v", bootJSON)
	}

	// Second bootstrap invocation on same data dir must fail cleanly.
	bootCmd2 := exec.Command(binPath, "bootstrap",
		"--email", "second@example.com",
		"--password", "second-password-123",
	)
	bootCmd2.Env = append(os.Environ(),
		"OUTPOST_DATA_DIR="+bootDir,
		"OUTPOST_PUBLIC_URL=https://127.0.0.1:8080",
	)
	if out2, err := bootCmd2.CombinedOutput(); err == nil {
		t.Fatalf("expected second outpost bootstrap to fail, succeeded with: %s", string(out2))
	}

	verifyAdminRecovery(t, binPath, bootDir)

	// 4. Verify `outpost bootstrap --config outpost.toml` works cleanly when bootstrap keys live in TOML.
	tomlBootDir := t.TempDir()
	tomlCfgPath := filepath.Join(tomlBootDir, "outpost.toml")
	tomlContent := fmt.Sprintf("[data]\ndir = %q\n\n[bootstrap]\nadmin_email = \"toml-admin@example.com\"\nadmin_password = \"toml-bootstrap-password\"\n", tomlBootDir)
	if err := os.WriteFile(tomlCfgPath, []byte(tomlContent), 0o600); err != nil {
		t.Fatalf("write bootstrap toml: %v", err)
	}
	tomlBootCmd := exec.Command(binPath, "bootstrap", "--config", tomlCfgPath)
	tomlBootOut, err := tomlBootCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("outpost bootstrap --config failed: %v\n%s", err, string(tomlBootOut))
	}
	var tomlBootJSON map[string]any
	if err := json.Unmarshal(tomlBootOut, &tomlBootJSON); err != nil {
		t.Fatalf("decode toml bootstrap output: %v\n%s", err, string(tomlBootOut))
	}
	if tomlBootJSON["status"] != "initialized" || tomlBootJSON["email"] != "toml-admin@example.com" {
		t.Fatalf("unexpected toml bootstrap output: %+v", tomlBootJSON)
	}
}

func verifyAdminRecovery(t *testing.T, binPath, dataDir string) {
	t.Helper()
	ctx := t.Context()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	if err := store.SetOperationalSetting(ctx, "auth.login_mode", "oidc_only"); err != nil {
		t.Fatal(err)
	}
	q := store.WriteQueries()
	const username = "cliadmin"
	params := sqlcgen.GetUserWithWorkspaceByIdentifierParams{Username: username, Email: username}
	admin, err := q.GetUserWithWorkspaceByIdentifier(ctx, params)
	if err != nil {
		t.Fatal(err)
	}
	now := db.FormatTime(time.Now())
	secretFixture := sql.NullString{Valid: true, String: "TOTP enrollment fixture"}
	if err := q.SetUserPendingTOTPSecret(ctx, sqlcgen.SetUserPendingTOTPSecretParams{ID: admin.ID, UpdatedAt: now, TotpPendingSecretEncrypted: secretFixture}); err != nil {
		t.Fatal(err)
	}
	if n, err := q.EnableUserTOTP(ctx, sqlcgen.EnableUserTOTPParams{
		ID: admin.ID, UpdatedAt: now, TotpSecretEncrypted: secretFixture,
	}); n != 1 || err != nil {
		t.Fatalf("seed TOTP enrollment: updated %d, err %v", n, err)
	}

	runAdmin := func(stdin string, args ...string) (string, error) {
		cmd := exec.CommandContext(ctx, binPath, append([]string{"admin"}, args...)...)
		cmd.Env = append(os.Environ(), "OUTPOST_DATA_DIR="+dataDir,
			"OUTPOST_AUTH_LOGIN_MODE=", "OUTPOST_MASTER_KEY=", "OUTPOST_MASTER_KEY_FILE=")
		cmd.Stdin = strings.NewReader(stdin)
		out, err := cmd.CombinedOutput()
		return string(out), err
	}
	const replacement = "long recovered admin password"
	for _, action := range []struct {
		args  []string
		stdin string
	}{
		{args: []string{"enable-hybrid"}},
		{args: []string{"reset-password", "--user", username}, stdin: replacement + "\n"},
		{args: []string{"disable-totp", "--user", username}},
	} {
		if out, err := runAdmin(action.stdin, action.args...); err != nil || !strings.Contains(out, "Admin recovery completed") || strings.Contains(out, replacement) {
			t.Fatalf("break-glass %s failed: %v", action.args[0], err)
		}
	}
	settings, err := store.LoadOperationalSettings(ctx)
	if err != nil || settings["auth.login_mode"] != "hybrid" {
		t.Fatalf("expected persisted hybrid mode, err %v", err)
	}
	admin, err = q.GetUserWithWorkspaceByIdentifier(ctx, params)
	if err != nil || admin.TotpEnabled != 0 || admin.TotpSecretEncrypted.Valid || admin.TotpPendingSecretEncrypted.Valid {
		t.Fatalf("CLI did not clear TOTP, err %v", err)
	}
	matches, err := auth.VerifyPassword(replacement, admin.PasswordHash.String)
	if err != nil || !matches {
		t.Fatalf("CLI did not replace the Admin password, err %v", err)
	}
	rows, err := store.Reader().QueryContext(ctx, "SELECT action, actor_type, actor_id FROM audit_logs WHERE action LIKE 'cli.break_glass_%'")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	want := map[string]bool{
		"cli.break_glass_enable_hybrid":  true,
		"cli.break_glass_reset_password": true,
		"cli.break_glass_disable_totp":   true,
	}
	for rows.Next() {
		var action, actorType, actor string
		if err := rows.Scan(&action, &actorType, &actor); err != nil {
			t.Fatal(err)
		}
		if actor != "cli" || actorType != "cli" || !want[action] {
			t.Fatalf("unexpected CLI audit event %q by %q (%s)", action, actor, actorType)
		}
		delete(want, action)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(want) != 0 {
		t.Fatalf("missing CLI audit actions %v", want)
	}
}

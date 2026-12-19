package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// testCLI runs outpost commands in-process against a temporary data directory
// so CLI tests can run in parallel without building a binary or mutating the
// process environment.
//
// Typical usage in a *_test.go file (package main):
//
//	cli := newTestCLI(t)
//	res := cli.run("keys", "reset-unreadable", "--confirm")
//	if res.ExitCode != 0 { ... }
//
// Env starts with only OUTPOST_DATA_DIR set to DataDir (nothing is inherited
// from the host process). Mutate cli.Env during sequential setup before
// launching parallel subtests; inside parallel subtests, pass per-call Env,
// Stdin, or Ctx overrides via cli.runWith.
type testCLI struct {
	t       *testing.T
	DataDir string
	Env     map[string]string
}

// cliResult holds the captured output streams and exit status of one run.
type cliResult struct {
	ExitCode int
	Stdout   string
	Stderr   string
}

// Combined returns Stdout followed by Stderr.
func (r cliResult) Combined() string {
	return r.Stdout + r.Stderr
}

// cliRunOptions overrides context, environment, or standard input for one call.
type cliRunOptions struct {
	Ctx   context.Context
	Env   map[string]string
	Stdin io.Reader
}

// newTestCLI creates an in-process CLI runner backed by a fresh t.TempDir().
func newTestCLI(t *testing.T) *testCLI {
	t.Helper()
	return newTestCLIWithDir(t, t.TempDir())
}

// newTestCLIWithDir creates an in-process CLI runner pointed at an existing
// data directory.
func newTestCLIWithDir(t *testing.T, dataDir string) *testCLI {
	t.Helper()
	return &testCLI{
		t:       t,
		DataDir: dataDir,
		Env: map[string]string{
			"OUTPOST_DATA_DIR": dataDir,
		},
	}
}

// run invokes the outpost CLI in-process with c.Env and an empty stdin.
func (c *testCLI) run(args ...string) cliResult {
	c.t.Helper()
	return c.runWith(cliRunOptions{}, args...)
}

// runWith invokes the outpost CLI in-process with per-call overrides. Keys in
// opts.Env are overlaid on a copy of c.Env.
func (c *testCLI) runWith(opts cliRunOptions, args ...string) cliResult {
	c.t.Helper()
	ctx := opts.Ctx
	if ctx == nil {
		ctx = c.t.Context()
	}
	env := make(map[string]string, len(c.Env)+len(opts.Env))
	for k, v := range c.Env {
		env[k] = v
	}
	for k, v := range opts.Env {
		env[k] = v
	}
	var stdout, stderr bytes.Buffer
	code := run(ctx, args, env, opts.Stdin, &stdout, &stderr)
	return cliResult{
		ExitCode: code,
		Stdout:   stdout.String(),
		Stderr:   stderr.String(),
	}
}

func TestCLIHelpAndDispatch(t *testing.T) {
	t.Parallel()
	cli := newTestCLI(t)

	for _, helpArg := range []string{"help", "-h", "--help"} {
		res := cli.run(helpArg)
		if res.ExitCode != 0 {
			t.Fatalf("%s: exit code = %d, want 0 (stderr=%q)", helpArg, res.ExitCode, res.Stderr)
		}
		if res.Stderr != "" {
			t.Fatalf("%s: unexpected stderr %q", helpArg, res.Stderr)
		}
		for _, want := range []string{
			"Usage:",
			"outpost serve [--config outpost.toml]",
			"outpost bootstrap [--config outpost.toml]",
			"outpost admin enable-hybrid",
			"outpost admin reset-password",
			"outpost admin disable-totp",
			"outpost keys reset-unreadable",
			"outpost openapi dump",
		} {
			if !strings.Contains(res.Stdout, want) {
				t.Errorf("%s: usage missing %q:\n%s", helpArg, want, res.Stdout)
			}
		}
	}

	missing := cli.run()
	if missing.ExitCode != 1 || missing.Stdout != "" || !strings.Contains(missing.Stderr, "Usage:") || !strings.Contains(missing.Stderr, "outpost: missing command") {
		t.Fatalf("no args: exit=%d stdout=%q stderr=%q", missing.ExitCode, missing.Stdout, missing.Stderr)
	}

	unknown := cli.run("does-not-exist")
	if unknown.ExitCode != 1 || unknown.Stdout != "" || !strings.Contains(unknown.Stderr, "Usage:") || !strings.Contains(unknown.Stderr, `outpost: unknown command "does-not-exist"`) {
		t.Fatalf("unknown command: exit=%d stdout=%q stderr=%q", unknown.ExitCode, unknown.Stdout, unknown.Stderr)
	}
}

func TestCommandRegistryDispatchesAndBuildsUsage(t *testing.T) {
	t.Parallel()

	reg := commandRegistry{}
	reg.register(command{
		name:  "zeta",
		usage: []string{"outpost zeta [--flag]"},
		run: func(cli cliContext, args []string) error {
			_, err := cli.stdout.Write([]byte("zeta:" + strings.Join(args, ",") + ":" + cli.env["FOO"]))
			return err
		},
	})
	reg.register(command{
		name:  "alpha",
		usage: []string{"outpost alpha one", "outpost alpha two"},
		run: func(cli cliContext, args []string) error {
			in, err := io.ReadAll(cli.stdin)
			if err != nil {
				return err
			}
			_, err = cli.stdout.Write(in)
			return err
		},
	})
	reg.register(command{
		name:  "silentfail",
		usage: []string{"outpost silentfail"},
		run: func(cli cliContext, args []string) error {
			return &exitCodeError{code: 2}
		},
	})
	reg.register(command{
		name:  "wrappedfail",
		usage: []string{"outpost wrappedfail"},
		run: func(cli cliContext, args []string) error {
			return fmt.Errorf("doctor: %w", &exitCodeError{code: 2, err: errors.New("checks failed")})
		},
	})
	subReg := commandRegistry{}
	subReg.register(command{
		name:  "sub",
		usage: []string{"outpost group sub"},
		run:   func(cli cliContext, args []string) error { return nil },
	})
	reg.register(command{
		name:      "group",
		usageFunc: subReg.usageLines,
		run:       func(cli cliContext, args []string) error { return subReg.dispatch(cli, args) },
	})

	// Help output is generated from the registry in deterministic sorted order.
	var helpOut, helpErr bytes.Buffer
	if code := reg.run(t.Context(), []string{"help"}, nil, nil, &helpOut, &helpErr); code != 0 {
		t.Fatalf("help exit = %d, stderr = %q", code, helpErr.String())
	}
	wantUsage := "Usage:\n  outpost alpha one\n  outpost alpha two\n  outpost group sub\n  outpost silentfail\n  outpost wrappedfail\n  outpost zeta [--flag]\n"
	if helpOut.String() != wantUsage {
		t.Fatalf("usage =\n%q\nwant:\n%q", helpOut.String(), wantUsage)
	}

	// Dispatch passes args and env map.
	var zetaOut, zetaErr bytes.Buffer
	if code := reg.run(t.Context(), []string{"zeta", "a", "b"}, map[string]string{"FOO": "bar"}, nil, &zetaOut, &zetaErr); code != 0 {
		t.Fatalf("zeta exit = %d, stderr = %q", code, zetaErr.String())
	}
	if zetaOut.String() != "zeta:a,b:bar" {
		t.Fatalf("zeta stdout = %q, want %q", zetaOut.String(), "zeta:a,b:bar")
	}

	// Dispatch passes stdin reader.
	var alphaOut, alphaErr bytes.Buffer
	if code := reg.run(t.Context(), []string{"alpha"}, nil, strings.NewReader("from-stdin"), &alphaOut, &alphaErr); code != 0 {
		t.Fatalf("alpha exit = %d, stderr = %q", code, alphaErr.String())
	}
	if alphaOut.String() != "from-stdin" {
		t.Fatalf("alpha stdout = %q, want %q", alphaOut.String(), "from-stdin")
	}

	// Silent exitCodeError returns its exit code without writing to stderr.
	var failOut, failErr bytes.Buffer
	if code := reg.run(t.Context(), []string{"silentfail"}, nil, nil, &failOut, &failErr); code != 2 || failErr.Len() != 0 {
		t.Fatalf("silentfail: code=%d stderr=%q, want code=2 empty stderr", code, failErr.String())
	}

	// Wrapped exitCodeError preserves the outer error message and exit code.
	var wrapOut, wrapErr bytes.Buffer
	if code := reg.run(t.Context(), []string{"wrappedfail"}, nil, nil, &wrapOut, &wrapErr); code != 2 || wrapErr.String() != "outpost: doctor: checks failed\n" {
		t.Fatalf("wrappedfail: code=%d stderr=%q", code, wrapErr.String())
	}

	// Registering a duplicate name panics immediately.
	func() {
		defer func() {
			if r := recover(); r == nil {
				t.Fatal("expected duplicate command registration to panic")
			}
		}()
		reg.register(command{
			name:  "alpha",
			usage: []string{"outpost alpha dup"},
			run:   func(cli cliContext, args []string) error { return nil },
		})
	}()
}

func TestCLIOpenAPIDumpInProcess(t *testing.T) {
	t.Parallel()
	cli := newTestCLI(t)

	bad := cli.run("openapi")
	if bad.ExitCode != 1 || bad.Stdout != "" || !strings.Contains(bad.Stderr, "Usage: outpost openapi dump") {
		t.Fatalf("openapi without dump: exit=%d stdout=%q stderr=%q", bad.ExitCode, bad.Stdout, bad.Stderr)
	}

	res := cli.run("openapi", "dump")
	if res.ExitCode != 0 || res.Stderr != "" {
		t.Fatalf("openapi dump: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	var spec map[string]any
	if err := json.Unmarshal([]byte(res.Stdout), &spec); err != nil {
		t.Fatalf("invalid OpenAPI JSON: %v", err)
	}
	if spec["openapi"] != "3.1.0" {
		t.Fatalf("openapi version = %v, want 3.1.0", spec["openapi"])
	}
}

func TestCLIBootstrapAndAdminRecoveryInProcess(t *testing.T) {
	t.Parallel()
	cli := newTestCLI(t)
	dbtest.SeedMigratedDB(t, cli.DataDir)
	cli.Env["OUTPOST_PUBLIC_URL"] = "https://127.0.0.1:8080"

	// Bootstrap reads credentials from the passed env map when flags are omitted.
	boot := cli.runWith(cliRunOptions{
		Env: map[string]string{
			"OUTPOST_BOOTSTRAP_ADMIN_EMAIL":    "inproc@example.test",
			"OUTPOST_BOOTSTRAP_ADMIN_USERNAME": "inprocadmin",
			"OUTPOST_BOOTSTRAP_ADMIN_PASSWORD": "initial-inproc-password",
		},
	}, "bootstrap")
	if boot.ExitCode != 0 || boot.Stderr != "" {
		t.Fatalf("bootstrap failed: exit=%d stderr=%q stdout=%q", boot.ExitCode, boot.Stderr, boot.Stdout)
	}
	var bootJSON map[string]any
	if err := json.Unmarshal([]byte(boot.Stdout), &bootJSON); err != nil {
		t.Fatalf("decode bootstrap stdout: %v\n%s", err, boot.Stdout)
	}
	if bootJSON["status"] != "initialized" || bootJSON["email"] != "inproc@example.test" || bootJSON["username"] != "inprocadmin" {
		t.Fatalf("unexpected bootstrap output: %+v", bootJSON)
	}

	// Second bootstrap fails cleanly.
	dup := cli.run("bootstrap", "--email", "other@example.test", "--password", "another-password-123")
	if dup.ExitCode != 1 || dup.Stdout != "" || !strings.Contains(dup.Stderr, "outpost:") {
		t.Fatalf("second bootstrap: exit=%d stdout=%q stderr=%q", dup.ExitCode, dup.Stdout, dup.Stderr)
	}

	// Seed oidc_only mode and verify admin reset-password reads the passed stdin.
	ctx := t.Context()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: cli.DataDir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	if err := store.SetOperationalSetting(ctx, "auth.login_mode", "oidc_only"); err != nil {
		t.Fatal(err)
	}

	enableRes := cli.run("admin", "enable-hybrid")
	if enableRes.ExitCode != 0 || !strings.Contains(enableRes.Stdout, "Admin recovery completed.") {
		t.Fatalf("admin enable-hybrid: exit=%d stdout=%q stderr=%q", enableRes.ExitCode, enableRes.Stdout, enableRes.Stderr)
	}

	const newPassword = "replaced-via-passed-stdin-password"
	emptyStdin := cli.run("admin", "reset-password", "--user", "inprocadmin")
	if emptyStdin.ExitCode != 1 || !strings.Contains(emptyStdin.Stderr, "standard input") {
		t.Fatalf("empty stdin reset-password: exit=%d stderr=%q", emptyStdin.ExitCode, emptyStdin.Stderr)
	}

	resetRes := cli.runWith(cliRunOptions{
		Stdin: strings.NewReader(newPassword + "\n"),
	}, "admin", "reset-password", "--user", "inprocadmin")
	if resetRes.ExitCode != 0 || !strings.Contains(resetRes.Stdout, "Admin recovery completed.") || strings.Contains(resetRes.Combined(), newPassword) {
		t.Fatalf("admin reset-password: exit=%d stdout=%q stderr=%q", resetRes.ExitCode, resetRes.Stdout, resetRes.Stderr)
	}

	user, err := store.WriteQueries().GetUserWithWorkspaceByIdentifier(ctx, sqlcgen.GetUserWithWorkspaceByIdentifierParams{
		Username: "inprocadmin",
		Email:    "inprocadmin",
	})
	if err != nil {
		t.Fatal(err)
	}
	matches, err := auth.VerifyPassword(newPassword, user.PasswordHash.String)
	if err != nil || !matches {
		t.Fatalf("admin password not updated from passed stdin: matches=%v err=%v", matches, err)
	}
}

// TestCLIIgnoresProcessEnvironment verifies that run() uses only the passed
// environment map and never falls back to os.Environ(). Not parallel because it
// mutates the process environment with t.Setenv.
func TestCLIIgnoresProcessEnvironment(t *testing.T) {
	poisonDir := filepath.Join(t.TempDir(), "should-never-be-created")
	t.Setenv("OUTPOST_DATA_DIR", poisonDir)
	t.Setenv("OUTPOST_BOOTSTRAP_ADMIN_EMAIL", "poison@example.test")
	t.Setenv("OUTPOST_BOOTSTRAP_ADMIN_PASSWORD", "poison-password-123")

	cli := newTestCLI(t)

	// Without --email/--password flags, bootstrap must not pick up the process
	// env vars, and must open its database in cli.DataDir rather than poisonDir.
	boot := cli.run("bootstrap")
	if boot.ExitCode != 1 || !strings.Contains(boot.Stderr, "bootstrap requires --email and --password") {
		t.Fatalf("bootstrap without passed creds: exit=%d stdout=%q stderr=%q", boot.ExitCode, boot.Stdout, boot.Stderr)
	}
	if _, err := os.Stat(poisonDir); !os.IsNotExist(err) {
		t.Fatalf("CLI read process OUTPOST_DATA_DIR: stat(%s) = %v", poisonDir, err)
	}
	if _, err := os.Stat(filepath.Join(cli.DataDir, "outpost.db")); err != nil {
		t.Fatalf("CLI did not initialize database in passed DataDir: %v", err)
	}

	// Offline admin and keys commands must also read cli.DataDir, not poisonDir,
	// and ignore process env overrides like OUTPOST_AUTH_LOGIN_MODE.
	t.Setenv("OUTPOST_AUTH_LOGIN_MODE", "oidc_only")
	if res := cli.run("admin", "enable-hybrid"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "requires OIDC-only login mode") {
		t.Fatalf("admin enable-hybrid: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	if res := cli.run("keys", "reset-unreadable", "--confirm"); res.ExitCode != 0 {
		t.Fatalf("keys reset-unreadable ignored passed DataDir: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	if _, err := os.Stat(poisonDir); !os.IsNotExist(err) {
		t.Fatalf("offline command touched process OUTPOST_DATA_DIR: stat(%s) = %v", poisonDir, err)
	}
}

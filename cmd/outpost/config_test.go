package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
)

// seedConfigDB creates a migrated database in dataDir holding the given saved
// settings and returns the open Store, so a test can keep it open as a running
// server would or close it as a stopped one would.
func seedConfigDB(t *testing.T, dataDir string, settings map[string]string) *db.Store {
	t.Helper()
	ctx := context.Background()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir})
	for key, value := range settings {
		if err := store.SetOperationalSetting(ctx, key, value); err != nil {
			t.Fatalf("save setting %s: %v", key, err)
		}
	}
	return store
}

func dirEntries(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read dir %s: %v", dir, err)
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

func decodeConfigDump(t *testing.T, res cliResult) configDumpOutput {
	t.Helper()
	if res.ExitCode != 0 {
		t.Fatalf("config dump exit = %d\nstdout:\n%s\nstderr:\n%s", res.ExitCode, res.Stdout, res.Stderr)
	}
	var out configDumpOutput
	if err := json.Unmarshal([]byte(res.Stdout), &out); err != nil {
		t.Fatalf("decode config dump JSON: %v\n%s", err, res.Stdout)
	}
	return out
}

func dumpSetting(t *testing.T, out configDumpOutput, key string) configDumpSetting {
	t.Helper()
	for _, s := range out.Settings {
		if s.Key == key {
			return s
		}
	}
	t.Fatalf("config dump has no setting %q", key)
	return configDumpSetting{}
}

func writeTOML(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "outpost.toml")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatalf("write outpost.toml: %v", err)
	}
	return path
}

func TestConfigDumpPrecedence(t *testing.T) {
	t.Parallel()
	cli := newTestCLI(t)
	store := seedConfigDB(t, cli.DataDir, map[string]string{
		"instance.name":          "From database",
		"auth.registration_mode": "open",
		"auth.session_idle_days": "7",
		"shares.enabled":         "false",
		// Infrastructure settings are never read from the database.
		"server.listen_addr": ":9999",
	})
	if err := store.Close(); err != nil {
		t.Fatalf("close database: %v", err)
	}
	tomlPath := writeTOML(t, `
[instance]
name = "From file"

[auth]
registration_mode = "invite_only"
session_idle_days = 14
`)
	cli.Env["OUTPOST_INSTANCE_NAME"] = "From environment"

	out := decodeConfigDump(t, cli.run("config", "dump", "--redacted", "--json", "--config", tomlPath))
	if out.Database != configDatabaseRead {
		t.Fatalf("database = %q, want %q", out.Database, configDatabaseRead)
	}
	for _, tc := range []struct {
		key    string
		source config.Source
		value  any
	}{
		{"instance.name", config.SourceEnv, "From environment"},
		{"auth.registration_mode", config.SourceTOML, "invite_only"},
		{"auth.session_idle_days", config.SourceTOML, float64(14)},
		{"shares.enabled", config.SourceDB, false},
		{"server.listen_addr", config.SourceDefault, ":8080"},
		{"auth.login_mode", config.SourceDefault, "built_in"},
	} {
		got := dumpSetting(t, out, tc.key)
		if got.Source != string(tc.source) || got.Value != tc.value {
			t.Errorf("%s = %v from %s, want %v from %s", tc.key, got.Value, got.Source, tc.value, tc.source)
		}
	}
	if got := dumpSetting(t, out, "instance.name"); !got.Locked || got.Scope != string(config.ScopeRuntime) || got.EnvVar != "OUTPOST_INSTANCE_NAME" || got.Type != string(config.TypeString) {
		t.Errorf("instance.name metadata = %+v, want locked runtime string from OUTPOST_INSTANCE_NAME", got)
	}
	if got := dumpSetting(t, out, "shares.enabled"); got.Locked {
		t.Errorf("shares.enabled from the database is locked, want editable")
	}

	text := cli.run("config", "dump", "--redacted", "--config", tomlPath)
	if text.ExitCode != 0 {
		t.Fatalf("text dump exit = %d: %s", text.ExitCode, text.Combined())
	}
	if !strings.HasPrefix(text.Stdout, "KEY ") {
		t.Errorf("text dump does not start with a header:\n%s", text.Stdout)
	}
	for _, want := range []string{"instance.name", "env", "From environment", "auth.registration_mode", "toml", "shares.enabled", "db"} {
		if !strings.Contains(text.Stdout, want) {
			t.Errorf("text dump missing %q:\n%s", want, text.Stdout)
		}
	}
}

func TestConfigDumpRedactsSecrets(t *testing.T) {
	t.Parallel()
	cli := newTestCLI(t)
	const (
		envSecret   = "env-master-key-secret-0001"
		fileSecret  = "toml-s3-secret-0002"
		dbSecret    = "db-smtp-password-secret-0003"
		dbAISecret  = "db-ai-embeddings-api-key-secret-0007"
		bootstrap   = "bootstrap-password-secret-0004"
	)
	store := seedConfigDB(t, cli.DataDir, map[string]string{
		config.SMTPPasswordKey:       dbSecret,
		config.AIEmbeddingsURLKey:    "https://api.openai.com/v1",
		config.AIEmbeddingsModelKey:  "text-embedding-3-small",
		config.AIEmbeddingsAPIKeyKey: dbAISecret,
	})
	if err := store.Close(); err != nil {
		t.Fatalf("close database: %v", err)
	}
	tomlPath := writeTOML(t, `
[storage.s3]
secret_access_key = "`+fileSecret+`"

[storage.workspace_s3_overrides.bob]
endpoint = "https://s3.example.com"
bucket = "bob-bucket"
access_key_id = "bob-access"
secret_access_key = "bob-secret-0005"
`)
	cli.Env["OUTPOST_MASTER_KEY"] = envSecret
	cli.Env["OUTPOST_BOOTSTRAP_ADMIN_EMAIL"] = "admin@example.com"
	cli.Env["OUTPOST_BOOTSTRAP_ADMIN_PASSWORD"] = bootstrap

	secrets := []string{envSecret, fileSecret, dbSecret, dbAISecret, bootstrap, "bob-secret-0005", "bob-bucket"}
	jsonRes := cli.run("config", "dump", "--redacted", "--json", "--config", tomlPath)
	textRes := cli.run("config", "dump", "--redacted", "--config", tomlPath)
	for _, res := range []cliResult{jsonRes, textRes} {
		for _, secret := range secrets {
			if strings.Contains(res.Combined(), secret) {
				t.Errorf("config dump output contains secret %q:\n%s", secret, res.Combined())
			}
		}
	}

	out := decodeConfigDump(t, jsonRes)
	for key, source := range map[string]config.Source{
		"security.master_key":            config.SourceEnv,
		"bootstrap.admin_password":       config.SourceEnv,
		"storage.s3.secret_access_key":   config.SourceTOML,
		"storage.workspace_s3_overrides": config.SourceTOML,
		config.SMTPPasswordKey:           config.SourceDB,
		config.AIEmbeddingsAPIKeyKey:     config.SourceDB,
	} {
		got := dumpSetting(t, out, key)
		if !got.Secret || !got.Redacted || got.Value != config.RedactedValue || got.Source != string(source) {
			t.Errorf("%s = %+v, want secret redacted to %q from %s", key, got, config.RedactedValue, source)
		}
	}
	// An unset secret stays visibly empty, so the operator can tell it is unset.
	if got := dumpSetting(t, out, "auth.oidc.client_secret"); !got.Secret || got.Redacted || got.Value != "" {
		t.Errorf("unset auth.oidc.client_secret = %+v, want secret, not redacted, empty", got)
	}
	if got := dumpSetting(t, out, "auth.oidc.client_id"); got.Secret || got.Redacted {
		t.Errorf("auth.oidc.client_id = %+v, want not secret", got)
	}
	if !strings.Contains(textRes.Stdout, config.RedactedValue) {
		t.Errorf("text dump does not show %s:\n%s", config.RedactedValue, textRes.Stdout)
	}

	refused := cli.run("config", "dump", "--json", "--config", tomlPath)
	if refused.ExitCode == 0 || !strings.Contains(refused.Stderr, "--redacted") || refused.Stdout != "" {
		t.Errorf("dump without --redacted = exit %d, stdout %q, stderr %q; want refusal naming --redacted", refused.ExitCode, refused.Stdout, refused.Stderr)
	}
}

func TestConfigDumpJSONListsEverySchemaField(t *testing.T) {
	t.Parallel()
	cli := newTestCLI(t)

	out := decodeConfigDump(t, cli.run("config", "dump", "--redacted", "--json"))
	if out.Database != configDatabaseMissing {
		t.Fatalf("database = %q, want %q", out.Database, configDatabaseMissing)
	}
	var gotKeys, wantKeys []string
	for _, s := range out.Settings {
		gotKeys = append(gotKeys, s.Key)
		if s.Source == string(config.SourceDB) {
			t.Errorf("%s comes from the database, but there is none", s.Key)
		}
	}
	for _, spec := range config.Schema() {
		wantKeys = append(wantKeys, spec.Key)
	}
	if !slices.Equal(gotKeys, wantKeys) {
		t.Fatalf("dump keys =\n%v\nwant schema order\n%v", gotKeys, wantKeys)
	}
	if got := dumpSetting(t, out, "auth.oidc.allowed_groups"); got.Type != string(config.TypeStringList) {
		t.Errorf("auth.oidc.allowed_groups type = %q, want %q", got.Type, config.TypeStringList)
	}
	if got := dumpSetting(t, out, "drive.trash_retention_days"); got.Value != float64(30) || got.Source != string(config.SourceDefault) {
		t.Errorf("drive.trash_retention_days = %+v, want default 30", got)
	}
	if entries := dirEntries(t, cli.DataDir); len(entries) != 0 {
		t.Errorf("config dump created files in the data directory: %v", entries)
	}
}

func TestConfigCheck(t *testing.T) {
	t.Parallel()

	t.Run("no database yet", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		res := cli.run("config", "check")
		if res.ExitCode != 0 || !strings.Contains(res.Stdout, "Settings are valid.") || !strings.Contains(res.Stdout, "no saved settings") {
			t.Fatalf("config check = exit %d\n%s", res.ExitCode, res.Combined())
		}
		if entries := dirEntries(t, cli.DataDir); len(entries) != 0 {
			t.Errorf("config check created files in the data directory: %v", entries)
		}
	})

	t.Run("invalid environment value", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		res := cli.runWith(cliRunOptions{Env: map[string]string{"OUTPOST_LOG_LEVEL": "loud"}}, "config", "check")
		if res.ExitCode == 0 || !strings.Contains(res.Stderr, "log.level") {
			t.Fatalf("config check with a bad log level = exit %d\n%s", res.ExitCode, res.Combined())
		}
	})

	t.Run("unknown key in outpost.toml", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		tomlPath := writeTOML(t, "[server]\nlisten_adr = \":8080\"\n")
		res := cli.run("config", "check", "--config", tomlPath)
		if res.ExitCode == 0 || !strings.Contains(res.Stderr, "server.listen_adr") {
			t.Fatalf("config check with a misspelt key = exit %d\n%s", res.ExitCode, res.Combined())
		}
	})

	t.Run("invalid saved setting in a stopped database", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		store := seedConfigDB(t, cli.DataDir, map[string]string{"auth.registration_mode": "everyone"})
		if err := store.Close(); err != nil {
			t.Fatalf("close database: %v", err)
		}
		before := dirEntries(t, cli.DataDir)
		res := cli.run("config", "check")
		if res.ExitCode == 0 || !strings.Contains(res.Stderr, "auth.registration_mode") {
			t.Fatalf("config check with a bad saved setting = exit %d\n%s", res.ExitCode, res.Combined())
		}
		// The environment overrides the bad saved value, as it does for serve.
		res = cli.runWith(cliRunOptions{Env: map[string]string{"OUTPOST_AUTH_REGISTRATION_MODE": "open"}}, "config", "check")
		if res.ExitCode != 0 || !strings.Contains(res.Stdout, filepath.Join(cli.DataDir, "outpost.db")) {
			t.Fatalf("config check with the bad value overridden = exit %d\n%s", res.ExitCode, res.Combined())
		}
		if after := dirEntries(t, cli.DataDir); !slices.Equal(before, after) {
			t.Errorf("config check changed the data directory: before %v, after %v", before, after)
		}
	})

	t.Run("broken outpost.toml never echoes its text", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		const secret = "k1unquotedmastersecret0006"
		tomlPath := writeTOML(t, "[security]\nmaster_key = "+secret+"\n")
		for _, args := range [][]string{
			{"config", "check", "--config", tomlPath},
			{"config", "dump", "--redacted", "--config", tomlPath},
		} {
			res := cli.run(args...)
			if res.ExitCode == 0 || !strings.Contains(res.Stderr, "line 2") {
				t.Fatalf("%v with broken TOML = exit %d\n%s", args, res.ExitCode, res.Combined())
			}
			if strings.Contains(res.Combined(), secret) {
				t.Errorf("%v output quotes the TOML text:\n%s", args, res.Combined())
			}
		}
	})

	t.Run("master key serve would reject", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		res := cli.runWith(cliRunOptions{Env: map[string]string{"OUTPOST_MASTER_KEY": "k1:not-base64!"}}, "config", "check")
		if res.ExitCode == 0 || !strings.Contains(res.Stderr, "master key") {
			t.Fatalf("config check with a malformed Master Key = exit %d\n%s", res.ExitCode, res.Combined())
		}

		// A database with sealed keys and no Master Key anywhere: serve
		// refuses to make a new key, so the check fails too.
		store := seedConfigDB(t, cli.DataDir, nil)
		if _, err := store.Writer().ExecContext(context.Background(),
			`INSERT INTO encryption_keys (owner_id, wrapped_dek, key_id, created_at, updated_at) VALUES ('w1', 'sealed', 'k1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`); err != nil {
			t.Fatalf("insert encryption key: %v", err)
		}
		res = cli.run("config", "check")
		if res.ExitCode == 0 || !strings.Contains(res.Stderr, "Master Key") {
			t.Fatalf("config check with sealed keys and no Master Key = exit %d\n%s", res.ExitCode, res.Combined())
		}
		if _, err := os.Stat(filepath.Join(cli.DataDir, "master.key")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("config check made a master.key file: %v", err)
		}
	})

	t.Run("wal left without shm after an unclean stop", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		// Copy a running database's main file and -wal file, but not its
		// -shm file, into the data folder: what an unclean stop leaves.
		running := t.TempDir()
		store := seedConfigDB(t, running, map[string]string{"instance.name": "Before"})
		if err := store.SetOperationalSetting(context.Background(), "instance.name", "Only in the wal"); err != nil {
			t.Fatalf("save setting: %v", err)
		}
		for _, name := range []string{"outpost.db", "outpost.db-wal"} {
			data, err := os.ReadFile(filepath.Join(running, name))
			if err != nil {
				t.Fatalf("read %s: %v", name, err)
			}
			if err := os.WriteFile(filepath.Join(cli.DataDir, name), data, 0o600); err != nil {
				t.Fatalf("write %s: %v", name, err)
			}
		}
		before := dirEntries(t, cli.DataDir)
		out := decodeConfigDump(t, cli.run("config", "dump", "--redacted", "--json"))
		if got := dumpSetting(t, out, "instance.name"); got.Value != "Only in the wal" {
			t.Fatalf("instance.name = %+v, want the value from the -wal file", got)
		}
		if res := cli.run("config", "check"); res.ExitCode != 0 {
			t.Fatalf("config check = exit %d\n%s", res.ExitCode, res.Combined())
		}
		if after := dirEntries(t, cli.DataDir); !slices.Equal(before, after) {
			t.Errorf("reading the database changed the data folder: before %v, after %v", before, after)
		}
	})

	t.Run("running database", func(t *testing.T) {
		t.Parallel()
		cli := newTestCLI(t)
		// The Store stays open, as it is while Outpost runs, so the newest
		// saved value is still in the -wal file.
		store := seedConfigDB(t, cli.DataDir, map[string]string{"instance.name": "Before"})
		if err := store.SetOperationalSetting(context.Background(), "instance.name", "Saved while running"); err != nil {
			t.Fatalf("save setting: %v", err)
		}
		out := decodeConfigDump(t, cli.run("config", "dump", "--redacted", "--json"))
		if got := dumpSetting(t, out, "instance.name"); got.Value != "Saved while running" || got.Source != string(config.SourceDB) {
			t.Fatalf("instance.name = %+v, want the value saved while running", got)
		}
		if res := cli.run("config", "check"); res.ExitCode != 0 {
			t.Fatalf("config check on a running database = exit %d\n%s", res.ExitCode, res.Combined())
		}
		// The read never writes: the setting is unchanged in the open Store.
		saved, err := store.LoadOperationalSettings(context.Background())
		if err != nil {
			t.Fatalf("load settings: %v", err)
		}
		if saved["instance.name"] != "Saved while running" {
			t.Fatalf("instance.name in the database = %q", saved["instance.name"])
		}
	})
}

func TestConfigDocsPrintsReference(t *testing.T) {
	t.Parallel()
	cli := newTestCLI(t)
	res := cli.run("config", "docs")
	if res.ExitCode != 0 || res.Stdout != config.RenderDocsMarkdown() {
		t.Fatalf("config docs = exit %d, stdout matches RenderDocsMarkdown: %v\n%s", res.ExitCode, res.Stdout == config.RenderDocsMarkdown(), res.Stderr)
	}
	if res := cli.run("config", "docs", "extra"); res.ExitCode == 0 {
		t.Fatalf("config docs with an argument succeeded")
	}
}

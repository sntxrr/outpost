package main

import (
	"bytes"
	"encoding/xml"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
)

// testCheckout makes the smallest folder loadSettings accepts as a checkout.
func testCheckout(t *testing.T) string {
	t.Helper()
	repo := t.TempDir()
	for _, dir := range []string{"cmd/outpost", "internal/db/migrations", "web"} {
		if err := os.MkdirAll(filepath.Join(repo, dir), 0o750); err != nil {
			t.Fatal(err)
		}
	}
	writeFile(t, filepath.Join(repo, "cmd", "outpost", "main.go"), "package main\n")
	return repo
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

func testSettings(t *testing.T, env map[string]string) settings {
	t.Helper()
	repo := testCheckout(t)
	if env == nil {
		env = map[string]string{}
	}
	if env[envDataDir] == "" {
		env[envDataDir] = filepath.Join(t.TempDir(), "data")
	}
	cfg, err := loadSettings(repo, func(name string) string { return env[name] }, os.UserHomeDir)
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func TestLoadSettings(t *testing.T) {
	t.Run("defaults", func(t *testing.T) {
		repo := testCheckout(t)
		cfg, err := loadSettings(repo, func(string) string { return "" }, func() (string, error) { return "/home/sam", nil })
		if err != nil {
			t.Fatal(err)
		}
		if cfg.DataDir != "/home/sam/outpost-dev-data" || cfg.Host != hostAuto || cfg.Port != 5173 || cfg.BackendPort != 18080 {
			t.Fatalf("defaults = %+v", cfg)
		}
		if got := cfg.backendURL(); got != "http://127.0.0.1:18080" {
			t.Fatalf("backendURL = %q", got)
		}
	})
	t.Run("environment", func(t *testing.T) {
		cfg := testSettings(t, map[string]string{envDataDir: "/srv/dev", envHost: " dev.example ", envPort: "6000", envBackendPort: "6001"})
		if cfg.DataDir != "/srv/dev" || cfg.Host != "dev.example" || cfg.Port != 6000 || cfg.BackendPort != 6001 {
			t.Fatalf("settings = %+v", cfg)
		}
		if got := cfg.publicURL(cfg.resolveHost()); got != "https://dev.example:6000" {
			t.Fatalf("publicURL = %q", got)
		}
	})
	t.Run("an IPv6 host", func(t *testing.T) {
		for _, host := range []string{"::1", "[::1]"} {
			cfg := testSettings(t, map[string]string{envHost: host})
			if got := cfg.publicURL(cfg.resolveHost()); cfg.Host != "::1" || got != "https://[::1]:5173" {
				t.Errorf("%s: host = %q, publicURL = %q", host, cfg.Host, got)
			}
		}
	})
	t.Run("rejects", func(t *testing.T) {
		repo := testCheckout(t)
		for name, env := range map[string]map[string]string{
			"a port that is not a number": {envPort: "web"},
			"a port out of range":         {envBackendPort: "70000"},
			"the same port twice":         {envPort: "7000", envBackendPort: "7000"},
			"a host with a port":          {envHost: "dev.example:6000"},
			"an IPv6 host with a port":    {envHost: "[::1]:6000"},
		} {
			env[envDataDir] = "/srv/dev"
			if _, err := loadSettings(repo, func(name string) string { return env[name] }, os.UserHomeDir); err == nil {
				t.Errorf("%s: no error", name)
			}
		}
		if _, err := loadSettings(t.TempDir(), func(string) string { return "" }, os.UserHomeDir); err == nil {
			t.Error("a folder that is not a checkout: no error")
		}
	})
}

func TestResolveHost(t *testing.T) {
	cfg := testSettings(t, nil)
	cfg.outboundIP = func() (string, error) { return "192.168.1.20", nil }
	if got := cfg.resolveHost(); got != "192.168.1.20" {
		t.Fatalf("auto host = %q", got)
	}
	cfg.outboundIP = func() (string, error) { return "", errors.New("offline") }
	if got := cfg.resolveHost(); got != "localhost" {
		t.Fatalf("offline host = %q", got)
	}
	cfg.Host = "localhost"
	cfg.outboundIP = func() (string, error) { t.Fatal("a fixed host must not look up the IP"); return "", nil }
	if got := cfg.resolveHost(); got != "localhost" {
		t.Fatalf("fixed host = %q", got)
	}
}

func TestBackendEnv(t *testing.T) {
	cfg := testSettings(t, map[string]string{envDataDir: "/srv/dev"})
	env := backendEnv([]string{
		"PATH=/usr/bin",
		"OUTPOST_DATA_DIR=/elsewhere",
		"OUTPOST_PUBLIC_URL=https://example.test",
		"OUTPOST_LISTEN_ADDR=:9",
		// Vite answers HTTPS; the backend behind it stays on plain HTTP.
		"OUTPOST_TLS_CERT_FILE=/keys/tls.crt",
		"OUTPOST_TLS_KEY_FILE=/keys/tls.key",
		"OUTPOST_TRUSTED_PROXIES=10.0.0.0/8",
		"OUTPOST_DEV_HOST=auto",
		"OUTPOST_LOG_LEVEL=debug",
	}, cfg, "10.0.0.5")
	want := []string{
		"PATH=/usr/bin",
		"OUTPOST_LOG_LEVEL=debug",
		"OUTPOST_DATA_DIR=/srv/dev",
		"OUTPOST_LISTEN_ADDR=127.0.0.1:18080",
		"OUTPOST_PUBLIC_URL=https://10.0.0.5:5173",
		"OUTPOST_TRUSTED_PROXIES=127.0.0.1,::1",
	}
	if !slices.Equal(env, want) {
		t.Fatalf("backendEnv =\n%s\nwant\n%s", strings.Join(env, "\n"), strings.Join(want, "\n"))
	}
}

func TestClassify(t *testing.T) {
	repo := filepath.FromSlash("/src/outpost")
	for path, want := range map[string]changeKind{
		"internal/drive/files.go":                changeBackend,
		"internal/db/migrations/00048_thing.sql": changeBackend,
		"cmd/outpost/main.go":                    changeBackend,
		"go.mod":                                 changeBackend,
		"go.sum":                                 changeBackend,
		"web/embed.go":                                      changeBackend,
		"web/package-lock.json":                             changeWebDeps,
		"packages/api-client/package.json":                  changeWebDeps,
		"packages/api-client/package-lock.json":             changeWebDeps,
		"packages/api-client/src/client.ts":                 0,
		"packages/api-client/src/client.test.ts":            0,
		"packages/api-client/node_modules/foo/package.json": 0,
		"packages/api-client/.package.json.swp":             0,
		"internal/drive/files_test.go":                      0,
		"internal/drive/testdata/sample.pdf":     0,
		"internal/drive/.files.go.swp":           0,
		"internal/drive/files.go~":               0,
		"cmd/outpost-dev/main.go":                0,
		"web/src/App.tsx":                        0,
		"web/package.json":                       0,
		"web/embed_test.go":                      0,
		"README.md":                              0,
		"docs/adr/0001.md":                       0,
	} {
		if got := classify(repo, filepath.Join(repo, filepath.FromSlash(path))); got != want {
			t.Errorf("classify(%s) = %d, want %d", path, got, want)
		}
	}
}

func TestWatcherReportsSavedBackendFiles(t *testing.T) {
	repo := testCheckout(t)
	writeFile(t, filepath.Join(repo, "internal", "drive", "files.go"), "package drive\n")
	watch, err := newWatcher(repo, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	defer watch.Close()

	writeFile(t, filepath.Join(repo, "internal", "drive", "files.go"), "package drive\n\nvar changed = true\n")
	if kinds := <-watch.Changes(); kinds != changeBackend {
		t.Fatalf("after a Go edit: %d", kinds)
	}

	// A folder made after the watcher started is watched too.
	writeFile(t, filepath.Join(repo, "internal", "notes", "notes.go"), "package notes\n")
	if kinds := <-watch.Changes(); kinds != changeBackend {
		t.Fatalf("after a new folder: %d", kinds)
	}
	writeFile(t, filepath.Join(repo, "internal", "notes", "notes.go"), "package notes\n\nvar changed = true\n")
	if kinds := <-watch.Changes(); kinds != changeBackend {
		t.Fatalf("after an edit in the new folder: %d", kinds)
	}

	// A change of attributes alone is not a save.
	if err := os.Chmod(filepath.Join(repo, "internal", "notes", "notes.go"), 0o640); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(repo, "web", "package-lock.json"), "{}\n")
	if kinds := <-watch.Changes(); kinds != changeWebDeps {
		t.Fatalf("after a lock file change: %d", kinds)
	}

	// cmd/outpost is still watched after it is removed and made again, as a
	// branch switch can do.
	if err := os.RemoveAll(filepath.Join(repo, "cmd", "outpost")); err != nil {
		t.Fatal(err)
	}
	if kinds := <-watch.Changes(); kinds != changeBackend {
		t.Fatalf("after removing cmd/outpost: %d", kinds)
	}
	if err := os.Mkdir(filepath.Join(repo, "cmd", "outpost"), 0o750); err != nil {
		t.Fatal(err)
	}
	if kinds := <-watch.Changes(); kinds != changeBackend {
		t.Fatalf("after making cmd/outpost again: %d", kinds)
	}
	writeFile(t, filepath.Join(repo, "cmd", "outpost", "main.go"), "package main\n")
	if kinds := <-watch.Changes(); kinds != changeBackend {
		t.Fatalf("after an edit in the new cmd/outpost: %d", kinds)
	}
}

func TestWatcherReportsPackageManifestChanges(t *testing.T) {
	repo := testCheckout(t)
	watch, err := newWatcher(repo, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	defer watch.Close()

	// Creating packages/api-client after startup watches it and reports web
	// dependency changes without rebuilding the Go backend.
	writeFile(t, filepath.Join(repo, "packages", "api-client", "package.json"), `{"name":"@outpost/api-client"}`+"\n")
	if kinds := <-watch.Changes(); kinds != changeWebDeps {
		t.Fatalf("after creating packages/api-client/package.json: %d", kinds)
	}

	// Deeper source edits stay ignored (Vite HMR handles them); updating the
	// manifest itself reports changeWebDeps.
	writeFile(t, filepath.Join(repo, "packages", "api-client", "src", "client.ts"), "export const v = 1;\n")
	writeFile(t, filepath.Join(repo, "packages", "api-client", "package.json"), `{"name":"@outpost/api-client","version":"0.0.1"}`+"\n")
	if kinds := <-watch.Changes(); kinds != changeWebDeps {
		t.Fatalf("after updating packages/api-client/package.json: %d", kinds)
	}
}

func TestOneRunnerPerDataFolder(t *testing.T) {
	cfg := testSettings(t, nil)
	lock, err := db.LockDataDir(cfg.stateDir())
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	err = newSupervisor(cfg, io.Discard).run(t.Context())
	if err == nil || !strings.Contains(err.Error(), "already running") {
		t.Fatalf("second runner on the same data folder: %v", err)
	}
}

func TestBackendRetryDelay(t *testing.T) {
	for _, tc := range []struct {
		name             string
		previous, uptime time.Duration
		want             time.Duration
	}{
		{"first stop", 0, time.Second, backendRetryMin},
		{"it had been running fine", 32 * time.Second, backendSettled, backendRetryMin},
		{"it failed again at once", 4 * time.Second, time.Second, 8 * time.Second},
		{"it keeps failing", backendRetryMax, 0, backendRetryMax},
	} {
		if got := nextRetryDelay(tc.previous, tc.uptime); got != tc.want {
			t.Errorf("%s: %s, want %s", tc.name, got, tc.want)
		}
	}
}

func TestRestoreLeavesTheDataAloneWhenTheSnapshotIsBroken(t *testing.T) {
	cfg := testSettings(t, nil)
	writeFile(t, filepath.Join(cfg.DataDir, dbFileName), "first")
	name, err := takeSnapshot(cfg, "manual")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(cfg.DataDir, dbFileName), "second")

	// A snapshot folder that has lost its data restores nothing.
	if err := os.RemoveAll(filepath.Join(cfg.snapshotsDir(), name, snapshotData)); err != nil {
		t.Fatal(err)
	}
	if _, err := restoreSnapshot(cfg, name); err == nil || errors.Is(err, errDataIncomplete) {
		t.Fatalf("restore of a snapshot with no data: %v", err)
	}
	if got := readFile(t, filepath.Join(cfg.DataDir, dbFileName)); got != "second" {
		t.Fatalf("database after a failed restore = %q", got)
	}
	if err := os.Mkdir(filepath.Join(cfg.snapshotsDir(), name, snapshotData), 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := restoreSnapshot(cfg, name); err == nil {
		t.Fatal("restore of an empty snapshot: no error")
	}
	if got := readFile(t, filepath.Join(cfg.DataDir, dbFileName)); got != "second" {
		t.Fatalf("database after a failed restore = %q", got)
	}
}

func TestRestoreIntoAnEmptyDataFolder(t *testing.T) {
	cfg := testSettings(t, nil)
	writeFile(t, filepath.Join(cfg.DataDir, dbFileName), "first")
	name, err := takeSnapshot(cfg, "manual")
	if err != nil {
		t.Fatal(err)
	}
	// What a restore that stopped halfway leaves behind.
	if err := os.Remove(filepath.Join(cfg.DataDir, dbFileName)); err != nil {
		t.Fatal(err)
	}
	if _, err := restoreSnapshot(cfg, name); err != nil {
		t.Fatal(err)
	}
	if got := readFile(t, filepath.Join(cfg.DataDir, dbFileName)); got != "first" {
		t.Fatalf("database after restore = %q", got)
	}
}

func TestSnapshotAndRestore(t *testing.T) {
	cfg := testSettings(t, nil)
	writeFile(t, filepath.Join(cfg.DataDir, dbFileName), "first")
	writeFile(t, filepath.Join(cfg.DataDir, "storage", "ab", "blob"), "blob one")
	writeFile(t, cfg.seenPath(), "00001_a.sql\n")
	writeFile(t, filepath.Join(cfg.binDir(), "outpost"), "binary")
	writeFile(t, cfg.authorityCertPath(), "authority")

	name, err := takeSnapshot(cfg, "manual")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(name, "-manual") {
		t.Fatalf("snapshot name = %q", name)
	}
	snapshot := filepath.Join(cfg.snapshotsDir(), name)
	if got := readFile(t, filepath.Join(snapshot, snapshotData, "storage", "ab", "blob")); got != "blob one" {
		t.Fatalf("snapshot blob = %q", got)
	}
	for _, left := range []string{".dev", lockFileName} {
		if _, err := os.Stat(filepath.Join(snapshot, snapshotData, left)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s is in the snapshot", left)
		}
	}

	// The data moves on: the database changes, a file is added, one is removed.
	writeFile(t, filepath.Join(cfg.DataDir, dbFileName), "second")
	writeFile(t, filepath.Join(cfg.DataDir, "uploads", "part"), "new")
	writeFile(t, cfg.seenPath(), "00001_a.sql\n00002_b.sql\n")
	if err := os.RemoveAll(filepath.Join(cfg.DataDir, "storage")); err != nil {
		t.Fatal(err)
	}

	restored, err := restoreSnapshot(cfg, "")
	if err != nil {
		t.Fatal(err)
	}
	if restored != name {
		t.Fatalf("restored %q, want %q", restored, name)
	}
	if got := readFile(t, filepath.Join(cfg.DataDir, dbFileName)); got != "first" {
		t.Fatalf("database after restore = %q", got)
	}
	if got := readFile(t, filepath.Join(cfg.DataDir, "storage", "ab", "blob")); got != "blob one" {
		t.Fatalf("blob after restore = %q", got)
	}
	if _, err := os.Stat(filepath.Join(cfg.DataDir, "uploads")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a file made after the snapshot survived the restore")
	}
	if got := readFile(t, cfg.seenPath()); got != "00001_a.sql\n" {
		t.Fatalf("seen migrations after restore = %q", got)
	}
	if got := readFile(t, filepath.Join(cfg.binDir(), "outpost")); got != "binary" {
		t.Fatalf("the runner's own files changed: %q", got)
	}
	if got := readFile(t, cfg.authorityCertPath()); got != "authority" {
		t.Fatalf("the certificate authority changed: %q", got)
	}

	// The restore saved what it replaced, so restoring that undoes it.
	names, err := listSnapshots(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if len(names) != 2 || !strings.HasSuffix(names[0], "-pre-restore") && !strings.HasSuffix(names[1], "-pre-restore") {
		t.Fatalf("snapshots after restore = %v", names)
	}
	undo := names[0]
	if !strings.HasSuffix(undo, "-pre-restore") {
		undo = names[1]
	}
	if _, err := restoreSnapshot(cfg, undo); err != nil {
		t.Fatal(err)
	}
	if got := readFile(t, filepath.Join(cfg.DataDir, dbFileName)); got != "second" {
		t.Fatalf("database after undo = %q", got)
	}
	if got := readFile(t, cfg.seenPath()); got != "00001_a.sql\n00002_b.sql\n" {
		t.Fatalf("seen migrations after undo = %q", got)
	}
}

func TestSnapshotNeedsTheDataToItself(t *testing.T) {
	cfg := testSettings(t, nil)
	writeFile(t, filepath.Join(cfg.DataDir, dbFileName), "data")
	lock, err := lockData(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if _, err := takeSnapshot(cfg, "manual"); err == nil {
		t.Fatal("snapshot of data that is in use: no error")
	}
	if _, err := restoreSnapshot(cfg, "missing"); err == nil {
		t.Fatal("restore of a snapshot that does not exist: no error")
	}
}

func TestSnapshotsKeepTheNewest(t *testing.T) {
	names := []string{"7", "6", "5", "4", "3", "2", "1"}
	if got := snapshotsToPrune(names, 5, ""); !slices.Equal(got, []string{"2", "1"}) {
		t.Fatalf("prune = %v", got)
	}
	if got := snapshotsToPrune(names, 5, "1"); !slices.Equal(got, []string{"2"}) {
		t.Fatalf("prune with a protected snapshot = %v", got)
	}
	if got := snapshotsToPrune(names[:3], 5, ""); got != nil {
		t.Fatalf("prune below the limit = %v", got)
	}

	cfg := testSettings(t, nil)
	writeFile(t, filepath.Join(cfg.DataDir, dbFileName), "data")
	start := time.Date(2026, 11, 29, 9, 0, 0, 0, time.UTC)
	for i := range keepSnapshots + 2 {
		if _, err := snapshotLocked(cfg, "manual", "", start.Add(time.Duration(i)*time.Minute)); err != nil {
			t.Fatal(err)
		}
	}
	// Two in the same second get different names.
	if _, err := snapshotLocked(cfg, "manual", "", start.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := snapshotLocked(cfg, "manual", "", start.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	got, err := listSnapshots(cfg)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"20261129-100000-manual-2",
		"20261129-100000-manual",
		"20261129-090600-manual",
		"20261129-090500-manual",
		"20261129-090400-manual",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("snapshots = %v, want %v", got, want)
	}
}

// Snapshots taken in the same second list by when they were written, so the
// newest comes first whatever its reason.
func TestListSnapshotsOrdersTheSameSecondByWriteTime(t *testing.T) {
	cfg := testSettings(t, nil)
	writeFile(t, filepath.Join(cfg.DataDir, dbFileName), "data")
	now := time.Date(2026, 11, 29, 9, 0, 0, 0, time.UTC)
	var made []string
	for _, reason := range []string{"pre-restore", "auto"} {
		name, err := snapshotLocked(cfg, reason, "", now)
		if err != nil {
			t.Fatal(err)
		}
		made = append(made, name)
	}
	// Pin the write times, so the order doesn't hang on the filesystem's
	// timestamp resolution.
	for i, name := range made {
		at := now.Add(time.Duration(i) * time.Millisecond)
		if err := os.Chtimes(filepath.Join(cfg.snapshotsDir(), name), at, at); err != nil {
			t.Fatal(err)
		}
	}
	got, err := listSnapshots(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{made[1], made[0]}; !slices.Equal(got, want) {
		t.Fatalf("snapshots = %v, want %v", got, want)
	}
}

func TestSnapshotBeforeNewMigrations(t *testing.T) {
	cfg := testSettings(t, nil)
	migrations := filepath.Join(cfg.Repo, "internal", "db", "migrations")
	writeFile(t, filepath.Join(migrations, "00001_a.sql"), "-- a\n")
	var logged []string
	logf := func(format string, args ...any) { logged = append(logged, format) }
	count := func() int {
		names, err := listSnapshots(cfg)
		if err != nil {
			t.Fatal(err)
		}
		return len(names)
	}

	// A fresh data folder has nothing to save.
	if err := os.MkdirAll(cfg.stateDir(), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := snapshotBeforeNewMigrations(cfg, []string{"00001_a.sql"}, logf); err != nil {
		t.Fatal(err)
	}
	if count() != 0 || readFile(t, cfg.seenPath()) != "00001_a.sql\n" {
		t.Fatalf("fresh data: %d snapshots, seen %q", count(), readFile(t, cfg.seenPath()))
	}

	// With data and nothing new, still no snapshot.
	writeFile(t, filepath.Join(cfg.DataDir, dbFileName), "data")
	if err := snapshotBeforeNewMigrations(cfg, []string{"00001_a.sql"}, logf); err != nil {
		t.Fatal(err)
	}
	if count() != 0 {
		t.Fatalf("no new migration: %d snapshots", count())
	}

	// A new migration is saved from first. What counts is the list the
	// binary was built with, not what the checkout holds by now.
	writeFile(t, filepath.Join(migrations, "00003_c.sql"), "-- not in the binary\n")
	both := []string{"00001_a.sql", "00002_b.sql"}
	if err := snapshotBeforeNewMigrations(cfg, both, logf); err != nil {
		t.Fatal(err)
	}
	names, err := listSnapshots(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if len(names) != 1 || !strings.HasSuffix(names[0], "-pre-migration") || len(logged) != 1 {
		t.Fatalf("new migration: snapshots %v, logged %v", names, logged)
	}
	if got := readFile(t, filepath.Join(cfg.snapshotsDir(), names[0], snapshotSeen)); got != "00001_a.sql\n" {
		t.Fatalf("the snapshot records seen migrations %q", got)
	}
	if got := readFile(t, cfg.seenPath()); got != "00001_a.sql\n00002_b.sql\n" {
		t.Fatalf("seen migrations = %q", got)
	}
	if err := snapshotBeforeNewMigrations(cfg, both, logf); err != nil {
		t.Fatal(err)
	}
	if count() != 1 {
		t.Fatalf("second start with the same migrations: %d snapshots", count())
	}
}

func TestServicePlist(t *testing.T) {
	cfg := testSettings(t, map[string]string{envDataDir: "/srv/dev & co", envHost: "localhost"})
	plist := renderServicePlist(cfg, "/srv/dev & co/.dev/bin/outpost-dev", []string{
		"PATH=/opt/homebrew/bin:/usr/bin",
		"HOME=/Users/someone",
		"OUTPOST_MASTER_KEY_FILE=/keys/dev.key",
		"OUTPOST_DEV_PORT=9999",
	})

	// It is well-formed XML, with the awkward path escaped.
	var values []string
	decoder := xml.NewDecoder(bytes.NewReader(plist))
	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("plist is not well-formed: %v\n%s", err, plist)
		}
		if text, ok := token.(xml.CharData); ok && strings.TrimSpace(string(text)) != "" {
			values = append(values, string(text))
		}
	}
	valueAfter := func(key string) string {
		if i := slices.Index(values, key); i >= 0 && i+1 < len(values) {
			return values[i+1]
		}
		return ""
	}
	for key, want := range map[string]string{
		"Label":            serviceLabel,
		"ProgramArguments": "/srv/dev & co/.dev/bin/outpost-dev",
		"WorkingDirectory": cfg.Repo,
		"PATH":             "/opt/homebrew/bin:/usr/bin",
		// Backend settings from the installing shell are kept.
		"OUTPOST_MASTER_KEY_FILE": "/keys/dev.key",
		envDataDir:                "/srv/dev & co",
		envHost:                   "localhost",
		envPort:                   "5173",
		envBackendPort:            "18080",
		"StandardOutPath":         "/srv/dev & co/.dev/dev.log",
	} {
		if got := valueAfter(key); got != want {
			t.Errorf("%s = %q, want %q", key, got, want)
		}
	}
	if slices.Contains(values, "HOME") || slices.Contains(values, "9999") {
		t.Errorf("the plist keeps more of the shell than it should: %v", values)
	}
}

func TestPrefixedOutputKeepsLinesWhole(t *testing.T) {
	var out bytes.Buffer
	shared := &lineWriter{w: &out}
	api, web := shared.prefixed("[api] "), shared.prefixed("[web] ")
	io.WriteString(api, "listen")
	io.WriteString(web, "ready\n")
	io.WriteString(api, "ing\nnext\n")
	if got, want := out.String(), "[web] ready\n[api] listening\n[api] next\n"; got != want {
		t.Fatalf("output = %q, want %q", got, want)
	}
}

package doctor_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io/fs"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/fstest"
	"time"

	_ "modernc.org/sqlite"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"

	"github.com/tumbleweedlabs/outpost/internal/doctor"
)

type fakeFileInfo struct {
	name string
	mode fs.FileMode
	dir  bool
}

func (f fakeFileInfo) Name() string       { return f.name }
func (f fakeFileInfo) Size() int64        { return 64 }
func (f fakeFileInfo) Mode() fs.FileMode  { return f.mode }
func (f fakeFileInfo) ModTime() time.Time { return time.Unix(0, 0) }
func (f fakeFileInfo) IsDir() bool        { return f.dir }
func (f fakeFileInfo) Sys() any           { return nil }

type healthyFixture struct {
	dataDir      string
	keyFile      string
	storageDir   string
	now          time.Time
	baseOpts     doctor.Options
	masterKeyB64 string
}

func newHealthyFixture(t *testing.T) healthyFixture {
	t.Helper()
	ctx := t.Context()
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

	dataDir := t.TempDir()
	if err := os.Chmod(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	storageDir := filepath.Join(dataDir, "storage")
	if err := os.MkdirAll(filepath.Join(storageDir, "users"), 0o750); err != nil {
		t.Fatal(err)
	}

	rawKey := make([]byte, crypto.KeySize)
	if _, err := rand.Read(rawKey); err != nil {
		t.Fatal(err)
	}
	keyB64 := base64.StdEncoding.EncodeToString(rawKey)
	keyFile := filepath.Join(t.TempDir(), "external-master.key")
	if err := os.WriteFile(keyFile, []byte("k1:"+keyB64+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	dbtest.SeedMigratedDB(t, dataDir)
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Clock: clock.NewFake(now)})
	if err != nil {
		t.Fatal(err)
	}
	ring, err := crypto.LoadKeyRingWithAutoGenerate("", keyFile, dataDir, false)
	if err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clock.NewFake(now))
	if err != nil {
		ring.Zeroize()
		_ = store.Close()
		t.Fatal(err)
	}
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		cryptoSvc.Close()
		_ = store.Close()
		t.Fatal(err)
	}
	cryptoSvc.Close()
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":        dataDir,
			"OUTPOST_MASTER_KEY_FILE": keyFile,
			"OUTPOST_PUBLIC_URL":      "https://outpost.example.test",
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	allToolsLookPath := func(name string) (string, error) {
		return "/usr/bin/" + name, nil
	}

	opts := doctor.Options{
		Config:   cfg,
		Clock:    clock.NewFake(now),
		GOOS:     "linux",
		LookPath: allToolsLookPath,
		LatestBackup: func(string) (backup.Entry, bool, error) {
			return backup.Entry{
				Kind:      backup.KindScheduled,
				Name:      "outpost-backup-20261201T060000Z.tar.gz",
				Path:      filepath.Join(dataDir, "backups", "scheduled", "outpost-backup-20261201T060000Z.tar.gz"),
				CreatedAt: now.Add(-6 * time.Hour),
			}, true, nil
		},
	}

	return healthyFixture{
		dataDir:      dataDir,
		keyFile:      keyFile,
		storageDir:   storageDir,
		now:          now,
		baseOpts:     opts,
		masterKeyB64: keyB64,
	}
}

func findCheck(t *testing.T, report doctor.Report, id string) doctor.Check {
	t.Helper()
	for _, c := range report.Checks {
		if c.ID == id {
			return c
		}
	}
	t.Fatalf("check %q not found in report: %+v", id, report.Checks)
	return doctor.Check{}
}

func TestHealthyInstallPassesAllChecks(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)

	report := doctor.Run(t.Context(), fix.baseOpts)
	if !report.OK || report.HasFailures() || report.Status != doctor.StatusPass {
		t.Fatalf("expected healthy pass report, got ok=%v status=%s counts=%+v checks=%+v",
			report.OK, report.Status, report.Counts, report.Checks)
	}
	if report.Counts.Fail != 0 || report.Counts.Warning != 0 {
		t.Fatalf("unexpected counts: %+v", report.Counts)
	}

	for _, id := range []string{
		"data_dir_permissions",
		"key_file_permissions",
		"database_integrity",
		"migrations",
		"tasks_fts_index",
		"master_key",
		"master_key_location",
		"storage_backend:default",
		"media_tools",
		"embeddings",
		"public_url_proxy",
		"backups",
	} {
		c := findCheck(t, report, id)
		if c.Status != doctor.StatusPass {
			t.Errorf("check %s = %s (%s), want pass", id, c.Status, c.Message)
		}
	}

	// Text output prints strictly one line per check.
	var textBuf bytes.Buffer
	if err := report.WriteText(&textBuf); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(textBuf.String(), "\n"), "\n")
	if len(lines) != len(report.Checks) {
		t.Fatalf("text lines = %d, want %d:\n%s", len(lines), len(report.Checks), textBuf.String())
	}
	for _, line := range lines {
		if !strings.HasPrefix(line, "[pass] ") {
			t.Errorf("unexpected text line: %q", line)
		}
	}

	// JSON output round-trips cleanly.
	var jsonBuf bytes.Buffer
	if err := report.WriteJSON(&jsonBuf); err != nil {
		t.Fatal(err)
	}
	var decoded doctor.Report
	if err := json.Unmarshal(jsonBuf.Bytes(), &decoded); err != nil {
		t.Fatalf("invalid JSON: %v\n%s", err, jsonBuf.String())
	}
	if !decoded.OK || len(decoded.Checks) != len(report.Checks) {
		t.Fatalf("decoded JSON mismatch: %+v", decoded)
	}
}

func TestDataDirPermissionsCheck(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)

	cases := []struct {
		name       string
		stat       func(string) (fs.FileInfo, error)
		access     func(string, doctor.AccessMode) error
		wantStatus doctor.Status
		wantOK     bool
	}{
		{
			name: "missing data dir fails",
			stat: func(path string) (fs.FileInfo, error) {
				if path == fix.dataDir {
					return nil, os.ErrNotExist
				}
				return os.Stat(path)
			},
			wantStatus: doctor.StatusFail,
			wantOK:     false,
		},
		{
			name: "not a directory fails",
			stat: func(path string) (fs.FileInfo, error) {
				if path == fix.dataDir {
					return fakeFileInfo{name: "data", mode: 0o600, dir: false}, nil
				}
				return os.Stat(path)
			},
			wantStatus: doctor.StatusFail,
			wantOK:     false,
		},
		{
			name: "unwritable data dir fails",
			access: func(path string, mode doctor.AccessMode) error {
				if path == fix.dataDir {
					return os.ErrPermission
				}
				return nil
			},
			wantStatus: doctor.StatusFail,
			wantOK:     false,
		},
		{
			name: "world-writable data dir fails",
			stat: func(path string) (fs.FileInfo, error) {
				if path == fix.dataDir {
					return fakeFileInfo{name: "data", mode: fs.ModeDir | 0o777, dir: true}, nil
				}
				return os.Stat(path)
			},
			wantStatus: doctor.StatusFail,
			wantOK:     false,
		},
		{
			name: "world-readable data dir warns",
			stat: func(path string) (fs.FileInfo, error) {
				if path == fix.dataDir {
					return fakeFileInfo{name: "data", mode: fs.ModeDir | 0o755, dir: true}, nil
				}
				return os.Stat(path)
			},
			wantStatus: doctor.StatusWarning,
			wantOK:     true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			opts := fix.baseOpts
			opts.Stat = tc.stat
			opts.Access = tc.access
			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "data_dir_permissions")
			if c.Status != tc.wantStatus {
				t.Fatalf("status = %s, want %s (msg=%q)", c.Status, tc.wantStatus, c.Message)
			}
			if c.Fix == "" {
				t.Errorf("expected actionable fix for %s", tc.name)
			}
			if report.OK != tc.wantOK {
				t.Fatalf("report.OK = %v, want %v", report.OK, tc.wantOK)
			}
		})
	}
}

func TestKeyFilePermissionsCheck(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)

	cases := []struct {
		name       string
		tlsKey     string
		stat       func(string) (fs.FileInfo, error)
		access     func(string, doctor.AccessMode) error
		wantStatus doctor.Status
	}{
		{
			name: "world-readable master key file fails",
			stat: func(path string) (fs.FileInfo, error) {
				if path == fix.keyFile {
					return fakeFileInfo{name: "master.key", mode: 0o644}, nil
				}
				return os.Stat(path)
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name: "group-readable master key file fails",
			stat: func(path string) (fs.FileInfo, error) {
				if path == fix.keyFile {
					return fakeFileInfo{name: "master.key", mode: 0o640}, nil
				}
				return os.Stat(path)
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name: "unreadable master key file fails",
			access: func(path string, mode doctor.AccessMode) error {
				if path == fix.keyFile {
					return os.ErrPermission
				}
				return nil
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name:   "world-readable tls key file fails",
			tlsKey: "/etc/outpost/tls.key",
			stat: func(path string) (fs.FileInfo, error) {
				if path == "/etc/outpost/tls.key" {
					return fakeFileInfo{name: "tls.key", mode: 0o644}, nil
				}
				return os.Stat(path)
			},
			access:     func(string, doctor.AccessMode) error { return nil },
			wantStatus: doctor.StatusFail,
		},
		{
			name:   "group-readable tls key file warns",
			tlsKey: "/etc/outpost/tls.key",
			stat: func(path string) (fs.FileInfo, error) {
				if path == "/etc/outpost/tls.key" {
					return fakeFileInfo{name: "tls.key", mode: 0o640}, nil
				}
				return os.Stat(path)
			},
			access:     func(string, doctor.AccessMode) error { return nil },
			wantStatus: doctor.StatusWarning,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			opts := fix.baseOpts
			opts.Stat = tc.stat
			opts.Access = tc.access
			if tc.tlsKey != "" {
				cfgCopy := *fix.baseOpts.Config
				cfgCopy.TLSCertFile = "/etc/outpost/tls.crt"
				cfgCopy.TLSKeyFile = tc.tlsKey
				opts.Config = &cfgCopy
				opts.LoadX509KeyPair = func(string, string) (tls.Certificate, error) { return tls.Certificate{}, nil }
			}
			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "key_file_permissions")
			if c.Status != tc.wantStatus {
				t.Fatalf("status = %s, want %s (msg=%q)", c.Status, tc.wantStatus, c.Message)
			}
			if c.Fix == "" {
				t.Errorf("expected actionable fix for %s", tc.name)
			}
		})
	}
}

func TestDatabaseIntegrityAndJournalModeFailures(t *testing.T) {
	t.Parallel()

	t.Run("missing database fails without creating file", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		dbPath := filepath.Join(fix.dataDir, "outpost.db")
		if err := os.Remove(dbPath); err != nil {
			t.Fatal(err)
		}
		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "database_integrity")
		if c.Status != doctor.StatusFail || c.Fix == "" {
			t.Fatalf("database_integrity = %+v, want fail with fix", c)
		}
		if _, err := os.Stat(dbPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("doctor created missing outpost.db: stat err = %v", err)
		}
		// Checks that need no database still ran.
		for _, id := range []string{"data_dir_permissions", "key_file_permissions", "master_key_location", "media_tools", "embeddings", "public_url_proxy"} {
			if c := findCheck(t, report, id); c.Status != doctor.StatusPass {
				t.Errorf("%s = %+v, want pass without a database", id, c)
			}
		}
	})

	t.Run("interrupted restore fails with how to finish or undo it", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		dbPath := filepath.Join(fix.dataDir, "outpost.db")
		safety := filepath.Join(fix.dataDir, "outpost-pre-restore-20261203T090000Z.db")
		if err := os.Rename(dbPath, safety); err != nil {
			t.Fatal(err)
		}
		archive := filepath.Join(fix.dataDir, "backups", "manual", "outpost-backup-20261202T030000Z.tar.gz")
		intent, err := json.Marshal(backup.RestoreIntent{ArchivePath: archive, SafetyCopyPath: safety})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(backup.RestoreIntentPath(fix.dataDir), intent, 0o600); err != nil {
			t.Fatal(err)
		}
		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "database_integrity")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "interrupted") {
			t.Fatalf("database_integrity = %+v, want fail naming the interrupted restore", c)
		}
		for _, want := range []string{safety, "outpost restore " + archive, "outpost restore --undo"} {
			if !strings.Contains(c.Fix, want) {
				t.Errorf("fix %q does not name %q", c.Fix, want)
			}
		}
		if strings.Contains(c.Fix, "Start Outpost") {
			t.Errorf("fix %q tells the operator to start Outpost, which would create an empty database", c.Fix)
		}
	})

	t.Run("corrupt database fails integrity check", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		dbPath := filepath.Join(fix.dataDir, "outpost.db")
		if err := os.WriteFile(dbPath, []byte("this is not a valid sqlite database file"), 0o600); err != nil {
			t.Fatal(err)
		}
		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "database_integrity")
		if c.Status != doctor.StatusFail || c.Fix == "" {
			t.Fatalf("database_integrity = %+v, want fail with fix", c)
		}
		if !report.HasFailures() {
			t.Fatal("expected report to have failures")
		}
	})

	t.Run("non-WAL journal mode fails without mutating journal mode", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		dbPath := filepath.Join(fix.dataDir, "outpost.db")
		conn, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath))
		if err != nil {
			t.Fatal(err)
		}
		var mode string
		if err := conn.QueryRowContext(t.Context(), "PRAGMA journal_mode=DELETE;").Scan(&mode); err != nil {
			_ = conn.Close()
			t.Fatal(err)
		}
		if err := conn.Close(); err != nil {
			t.Fatal(err)
		}
		if !strings.EqualFold(mode, "delete") {
			t.Fatalf("failed to set delete mode, got %q", mode)
		}

		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "database_integrity")
		if c.Status != doctor.StatusFail || !strings.Contains(strings.ToLower(c.Message), "delete") || c.Fix == "" {
			t.Fatalf("database_integrity = %+v, want fail reporting delete journal mode", c)
		}

		// Confirm doctor did NOT silently switch journal_mode back to WAL.
		verifyConn, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath)+"?_pragma=query_only(ON)")
		if err != nil {
			t.Fatal(err)
		}
		defer verifyConn.Close()
		var afterMode string
		if err := verifyConn.QueryRowContext(t.Context(), "PRAGMA journal_mode;").Scan(&afterMode); err != nil {
			t.Fatal(err)
		}
		if !strings.EqualFold(afterMode, "delete") {
			t.Fatalf("doctor mutated journal_mode from delete to %q", afterMode)
		}
	})

	t.Run("succeeds while live db.Store holds WAL database open", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		store, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir})
		if err != nil {
			t.Fatal(err)
		}
		defer store.Close()

		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "database_integrity")
		if c.Status != doctor.StatusPass {
			t.Fatalf("database_integrity while live store open = %+v, want pass", c)
		}
	})
}

func TestPendingMigrationsFailure(t *testing.T) {
	t.Parallel()

	t.Run("pending migration fails", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		// Build a synthetic MigrationsFS containing all real migrations plus one unapplied future migration.
		memFS := fstest.MapFS{}
		realEntries, err := fs.ReadDir(db.MigrationsFS(), ".")
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range realEntries {
			if e.IsDir() {
				continue
			}
			memFS[e.Name()] = &fstest.MapFile{Data: []byte("-- +goose Up\nSELECT 1;\n")}
		}
		memFS["99999_future_migration.sql"] = &fstest.MapFile{Data: []byte("-- +goose Up\nSELECT 1;\n")}

		opts := fix.baseOpts
		opts.MigrationsFS = memFS
		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "migrations")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "1 pending") || c.Fix == "" {
			t.Fatalf("migrations = %+v, want fail with 1 pending", c)
		}
	})

	t.Run("database newer than binary fails", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		// A binary that knows only the first migration.
		entries, err := fs.ReadDir(db.MigrationsFS(), ".")
		if err != nil || len(entries) == 0 {
			t.Fatalf("read migrations: %v", err)
		}
		opts := fix.baseOpts
		opts.MigrationsFS = fstest.MapFS{
			entries[0].Name(): &fstest.MapFile{Data: []byte("-- +goose Up\nSELECT 1;\n")},
		}
		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "migrations")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "newer than this Outpost binary") || c.Fix == "" {
			t.Fatalf("migrations = %+v, want fail reporting newer schema", c)
		}
	})
}

func TestMasterKeyModeAndUnwrap(t *testing.T) {
	t.Parallel()

	t.Run("key path that is a named pipe fails without blocking", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		fifo := filepath.Join(t.TempDir(), "master.key")
		if err := syscall.Mkfifo(fifo, 0o600); err != nil {
			t.Skipf("mkfifo: %v", err)
		}
		report := doctor.Run(t.Context(), fix.withEnv(t, map[string]string{"OUTPOST_MASTER_KEY_FILE": fifo}))
		for _, id := range []string{"key_file_permissions", "master_key"} {
			if c := findCheck(t, report, id); c.Status != doctor.StatusFail || c.Fix == "" {
				t.Errorf("%s = %+v, want fail with a fix", id, c)
			}
		}
	})

	t.Run("wrong master key fails to unwrap stored DEK without leaking secret", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		wrongKey := make([]byte, crypto.KeySize)
		if _, err := rand.Read(wrongKey); err != nil {
			t.Fatal(err)
		}
		wrongB64 := base64.StdEncoding.EncodeToString(wrongKey)
		wrongFile := filepath.Join(t.TempDir(), "wrong.key")
		if err := os.WriteFile(wrongFile, []byte("k1:"+wrongB64+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		cfgCopy := *fix.baseOpts.Config
		cfgCopy.MasterKeyFile = wrongFile
		opts := fix.baseOpts
		opts.Config = &cfgCopy

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "master_key")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, `failed to unwrap DEK for "instance"`) || c.Fix == "" {
			t.Fatalf("master_key = %+v, want fail with unwrap message and fix", c)
		}
		if strings.Contains(c.Message, wrongB64) || strings.Contains(c.Fix, wrongB64) {
			t.Fatalf("master_key leaked raw key material in output: %+v", c)
		}
	})

	t.Run("missing auto-generated master.key fails without creating file", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		cfgCopy := *fix.baseOpts.Config
		cfgCopy.MasterKey = ""
		cfgCopy.MasterKeyFile = ""
		opts := fix.baseOpts
		opts.Config = &cfgCopy

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "master_key")
		if c.Status != doctor.StatusFail || c.Fix == "" {
			t.Fatalf("master_key = %+v, want fail with fix", c)
		}
		autoPath := filepath.Join(fix.dataDir, crypto.AutoGeneratedKeyFileName)
		if _, err := os.Stat(autoPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("doctor auto-generated master.key: stat err = %v", err)
		}
	})

	t.Run("auto-generated master.key unconfirmed warns and confirmed passes", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		autoPath := filepath.Join(fix.dataDir, crypto.AutoGeneratedKeyFileName)
		if err := os.WriteFile(autoPath, []byte("k1:"+fix.masterKeyB64+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		cfgCopy := *fix.baseOpts.Config
		cfgCopy.MasterKey = ""
		cfgCopy.MasterKeyFile = ""
		opts := fix.baseOpts
		opts.Config = &cfgCopy

		// Unconfirmed -> warning, overall report still OK.
		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "master_key")
		if c.Status != doctor.StatusWarning || c.Fix == "" {
			t.Fatalf("unconfirmed auto master_key = %+v, want warning with fix", c)
		}
		if !report.OK {
			t.Fatalf("expected report.OK=true for auto-generated warning, got %+v", report)
		}

		// Confirm backup in SQLite -> pass.
		store, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir, Clock: clock.NewFake(fix.now)})
		if err != nil {
			t.Fatal(err)
		}
		ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", fix.dataDir, false)
		if err != nil {
			_ = store.Close()
			t.Fatal(err)
		}
		svc, err := crypto.NewService(store, ring, clock.NewFake(fix.now))
		if err != nil {
			ring.Zeroize()
			_ = store.Close()
			t.Fatal(err)
		}
		if _, err := svc.ConfirmMasterKeyBackup(t.Context()); err != nil {
			svc.Close()
			_ = store.Close()
			t.Fatal(err)
		}
		svc.Close()
		_ = store.Close()

		confirmedReport := doctor.Run(t.Context(), opts)
		cc := findCheck(t, confirmedReport, "master_key")
		if cc.Status != doctor.StatusPass {
			t.Fatalf("confirmed auto master_key = %+v, want pass", cc)
		}
	})
}

func TestMasterKeyLocationCheck(t *testing.T) {
	t.Parallel()

	t.Run("auto-generated master.key warns without moving file or masking master_key diagnostics", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		autoPath := filepath.Join(fix.dataDir, crypto.AutoGeneratedKeyFileName)
		wantBody := "k1:" + fix.masterKeyB64 + "\n"
		if err := os.WriteFile(autoPath, []byte(wantBody), 0o600); err != nil {
			t.Fatal(err)
		}

		opts := fix.withEnv(t, map[string]string{
			"OUTPOST_MASTER_KEY":      "",
			"OUTPOST_MASTER_KEY_FILE": "",
		})

		report := doctor.Run(t.Context(), opts)
		loc := findCheck(t, report, "master_key_location")
		if loc.Status != doctor.StatusWarning || !strings.Contains(loc.Fix, "OUTPOST_MASTER_KEY_FILE") {
			t.Fatalf("master_key_location = %+v, want warning recommending OUTPOST_MASTER_KEY_FILE", loc)
		}
		mk := findCheck(t, report, "master_key")
		if mk.Status != doctor.StatusWarning {
			t.Fatalf("master_key = %+v, want unconfirmed-backup warning unmasked", mk)
		}
		if !report.OK || report.HasFailures() || report.Status != doctor.StatusWarning {
			t.Fatalf("expected non-failing warning report, got ok=%v status=%s counts=%+v", report.OK, report.Status, report.Counts)
		}

		// Confirm backup in SQLite: master_key passes, master_key_location still warns.
		store, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir, Clock: clock.NewFake(fix.now)})
		if err != nil {
			t.Fatal(err)
		}
		ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", fix.dataDir, false)
		if err != nil {
			_ = store.Close()
			t.Fatal(err)
		}
		svc, err := crypto.NewService(store, ring, clock.NewFake(fix.now))
		if err != nil {
			ring.Zeroize()
			_ = store.Close()
			t.Fatal(err)
		}
		if _, err := svc.ConfirmMasterKeyBackup(t.Context()); err != nil {
			svc.Close()
			_ = store.Close()
			t.Fatal(err)
		}
		svc.Close()
		if err := store.Close(); err != nil {
			t.Fatal(err)
		}

		after := doctor.Run(t.Context(), opts)
		if mk := findCheck(t, after, "master_key"); mk.Status != doctor.StatusPass {
			t.Fatalf("confirmed master_key = %+v, want pass", mk)
		}
		if loc := findCheck(t, after, "master_key_location"); loc.Status != doctor.StatusWarning {
			t.Fatalf("master_key_location after backup confirmation = %+v, want warning", loc)
		}
		if !after.OK || after.HasFailures() {
			t.Fatalf("expected non-failing report, got ok=%v counts=%+v", after.OK, after.Counts)
		}

		gotBody, err := os.ReadFile(autoPath)
		if err != nil {
			t.Fatalf("master.key should remain untouched at %s: %v", autoPath, err)
		}
		if string(gotBody) != wantBody {
			t.Fatalf("master.key contents changed unexpectedly")
		}
	})

	t.Run("explicit OUTPOST_MASTER_KEY_FILE directly inside data dir warns", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		inDataPath := filepath.Join(fix.dataDir, "explicit-master.key")
		wantBody := "k1:" + fix.masterKeyB64 + "\n"
		if err := os.WriteFile(inDataPath, []byte(wantBody), 0o600); err != nil {
			t.Fatal(err)
		}

		report := doctor.Run(t.Context(), fix.withEnv(t, map[string]string{
			"OUTPOST_MASTER_KEY_FILE": inDataPath,
		}))
		loc := findCheck(t, report, "master_key_location")
		if loc.Status != doctor.StatusWarning || !strings.Contains(loc.Fix, "OUTPOST_MASTER_KEY_FILE") {
			t.Fatalf("master_key_location = %+v, want warning recommending OUTPOST_MASTER_KEY_FILE", loc)
		}
		if mk := findCheck(t, report, "master_key"); mk.Status != doctor.StatusPass {
			t.Fatalf("master_key = %+v, want pass", mk)
		}
		if !report.OK || report.HasFailures() || report.Status != doctor.StatusWarning {
			t.Fatalf("expected non-failing warning report, got ok=%v status=%s counts=%+v", report.OK, report.Status, report.Counts)
		}
		gotBody, err := os.ReadFile(inDataPath)
		if err != nil || string(gotBody) != wantBody {
			t.Fatalf("explicit key file was modified or removed: err=%v", err)
		}
	})

	t.Run("explicit OUTPOST_MASTER_KEY_FILE in data dir subdirectory warns", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		subDir := filepath.Join(fix.dataDir, "keys", "nested")
		if err := os.MkdirAll(subDir, 0o700); err != nil {
			t.Fatal(err)
		}
		subPath := filepath.Join(subDir, "master.key")
		wantBody := "k1:" + fix.masterKeyB64 + "\n"
		if err := os.WriteFile(subPath, []byte(wantBody), 0o600); err != nil {
			t.Fatal(err)
		}

		report := doctor.Run(t.Context(), fix.withEnv(t, map[string]string{
			"OUTPOST_MASTER_KEY_FILE": subPath,
		}))
		loc := findCheck(t, report, "master_key_location")
		if loc.Status != doctor.StatusWarning || !strings.Contains(loc.Fix, "OUTPOST_MASTER_KEY_FILE") {
			t.Fatalf("master_key_location = %+v, want warning recommending OUTPOST_MASTER_KEY_FILE", loc)
		}
		if !report.OK || report.HasFailures() {
			t.Fatalf("expected non-failing report, got ok=%v counts=%+v", report.OK, report.Counts)
		}
		gotBody, err := os.ReadFile(subPath)
		if err != nil || string(gotBody) != wantBody {
			t.Fatalf("subdirectory key file was modified or removed: err=%v", err)
		}
	})

	t.Run("external symlink pointing inside data dir warns", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		realDir := filepath.Join(fix.dataDir, "keys")
		if err := os.MkdirAll(realDir, 0o700); err != nil {
			t.Fatal(err)
		}
		realPath := filepath.Join(realDir, "real-master.key")
		wantBody := "k1:" + fix.masterKeyB64 + "\n"
		if err := os.WriteFile(realPath, []byte(wantBody), 0o600); err != nil {
			t.Fatal(err)
		}
		linkPath := filepath.Join(t.TempDir(), "linked-master.key")
		if err := os.Symlink(realPath, linkPath); err != nil {
			t.Fatal(err)
		}

		report := doctor.Run(t.Context(), fix.withEnv(t, map[string]string{
			"OUTPOST_MASTER_KEY_FILE": linkPath,
		}))
		loc := findCheck(t, report, "master_key_location")
		if loc.Status != doctor.StatusWarning || !strings.Contains(loc.Fix, "OUTPOST_MASTER_KEY_FILE") {
			t.Fatalf("master_key_location = %+v, want warning for symlink into data dir", loc)
		}
		if !report.OK || report.HasFailures() {
			t.Fatalf("expected non-failing report, got ok=%v counts=%+v", report.OK, report.Counts)
		}
		if target, err := os.Readlink(linkPath); err != nil || target != realPath {
			t.Fatalf("symlink changed: target=%q err=%v", target, err)
		}
	})

	t.Run("symlinked data dir still detects key inside canonical data dir", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		dataLink := filepath.Join(t.TempDir(), "data-link")
		if err := os.Symlink(fix.dataDir, dataLink); err != nil {
			t.Fatal(err)
		}
		keyInRealData := filepath.Join(fix.dataDir, "inside.key")
		if err := os.WriteFile(keyInRealData, []byte("k1:"+fix.masterKeyB64+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		report := doctor.Run(t.Context(), fix.withEnv(t, map[string]string{
			"OUTPOST_DATA_DIR":        dataLink,
			"OUTPOST_MASTER_KEY_FILE": keyInRealData,
		}))
		loc := findCheck(t, report, "master_key_location")
		if loc.Status != doctor.StatusWarning {
			t.Fatalf("master_key_location = %+v, want warning when data dir is a symlink to key's parent", loc)
		}
		if !report.OK || report.HasFailures() {
			t.Fatalf("expected non-failing report, got ok=%v counts=%+v", report.OK, report.Counts)
		}
	})

	t.Run("missing auto-generated master.key warns without creating file or masking master_key failure", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		report := doctor.Run(t.Context(), fix.withEnv(t, map[string]string{
			"OUTPOST_MASTER_KEY":      "",
			"OUTPOST_MASTER_KEY_FILE": "",
		}))
		if loc := findCheck(t, report, "master_key_location"); loc.Status != doctor.StatusWarning {
			t.Fatalf("master_key_location = %+v, want warning for missing auto-generated path inside data dir", loc)
		}
		if mk := findCheck(t, report, "master_key"); mk.Status != doctor.StatusFail {
			t.Fatalf("master_key = %+v, want fail for missing key", mk)
		}
		autoPath := filepath.Join(fix.dataDir, crypto.AutoGeneratedKeyFileName)
		if _, err := os.Stat(autoPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("doctor created missing master.key: err=%v", err)
		}
	})

	t.Run("wrong key inside data dir does not mask DEK unwrap failure", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		wrongKey := make([]byte, crypto.KeySize)
		if _, err := rand.Read(wrongKey); err != nil {
			t.Fatal(err)
		}
		wrongPath := filepath.Join(fix.dataDir, "wrong.key")
		if err := os.WriteFile(wrongPath, []byte("k1:"+base64.StdEncoding.EncodeToString(wrongKey)+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		report := doctor.Run(t.Context(), fix.withEnv(t, map[string]string{
			"OUTPOST_MASTER_KEY_FILE": wrongPath,
		}))
		if mk := findCheck(t, report, "master_key"); mk.Status != doctor.StatusFail || !strings.Contains(mk.Message, `failed to unwrap DEK for "instance"`) {
			t.Fatalf("master_key = %+v, want DEK unwrap failure", mk)
		}
		if loc := findCheck(t, report, "master_key_location"); loc.Status != doctor.StatusWarning {
			t.Fatalf("master_key_location = %+v, want warning", loc)
		}
	})

	t.Run("external OUTPOST_MASTER_KEY_FILE outside data dir passes including sibling prefix", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		// Put a sibling directory whose path shares fix.dataDir as a string prefix
		// (e.g. <dataDir>-keys) to prove containment uses path boundaries, not prefix matching.
		siblingDir := fix.dataDir + "-keys"
		if err := os.MkdirAll(siblingDir, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(siblingDir) })
		siblingKey := filepath.Join(siblingDir, "master.key")
		if err := os.WriteFile(siblingKey, []byte("k1:"+fix.masterKeyB64+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		for _, keyPath := range []string{fix.keyFile, siblingKey} {
			report := doctor.Run(t.Context(), fix.withEnv(t, map[string]string{
				"OUTPOST_MASTER_KEY_FILE": keyPath,
			}))
			loc := findCheck(t, report, "master_key_location")
			if loc.Status != doctor.StatusPass || loc.Fix != "" {
				t.Fatalf("master_key_location for %s = %+v, want pass with no fix", keyPath, loc)
			}
			if !report.OK || report.Status != doctor.StatusPass {
				t.Fatalf("expected full pass for %s, got ok=%v status=%s counts=%+v", keyPath, report.OK, report.Status, report.Counts)
			}
		}
	})

	t.Run("symlink inside data dir pointing outside data dir passes", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		linkInData := filepath.Join(fix.dataDir, "master.key")
		if err := os.Symlink(fix.keyFile, linkInData); err != nil {
			t.Fatal(err)
		}

		report := doctor.Run(t.Context(), fix.withEnv(t, map[string]string{
			"OUTPOST_MASTER_KEY_FILE": linkInData,
		}))
		loc := findCheck(t, report, "master_key_location")
		if loc.Status != doctor.StatusPass || loc.Fix != "" {
			t.Fatalf("master_key_location = %+v, want pass when canonical target is outside data dir", loc)
		}
		if !report.OK || report.Status != doctor.StatusPass {
			t.Fatalf("expected full pass, got ok=%v status=%s counts=%+v", report.OK, report.Status, report.Counts)
		}
	})

	t.Run("dangling external symlink into missing subdir of data dir warns", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		missingTarget := filepath.Join(fix.dataDir, "missing-subdir", "master.key")
		danglingLink := filepath.Join(t.TempDir(), "dangling.key")
		if err := os.Symlink(missingTarget, danglingLink); err != nil {
			t.Fatal(err)
		}

		report := doctor.Run(t.Context(), fix.withEnv(t, map[string]string{
			"OUTPOST_MASTER_KEY_FILE": danglingLink,
		}))
		if loc := findCheck(t, report, "master_key_location"); loc.Status != doctor.StatusWarning {
			t.Fatalf("master_key_location = %+v, want warning for dangling symlink into data dir", loc)
		}
	})

	t.Run("parent traversal after symlink resolves against symlink target", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		// Put a symlink inside dataDir pointing to a subdirectory of the external
		// key's parent directory, then traverse ".." out of that subdirectory to
		// reach the external key. OS resolution opens the external key, so
		// master_key_location must pass rather than collapsing link/.. lexically.
		extSub := filepath.Join(filepath.Dir(fix.keyFile), "sub")
		if err := os.MkdirAll(extSub, 0o700); err != nil {
			t.Fatal(err)
		}
		linkInData := filepath.Join(fix.dataDir, "ext-link")
		if err := os.Symlink(extSub, linkInData); err != nil {
			t.Fatal(err)
		}
		// Build the path without filepath.Join so ".." is preserved verbatim.
		traversedPath := linkInData + string(filepath.Separator) + ".." + string(filepath.Separator) + filepath.Base(fix.keyFile)

		report := doctor.Run(t.Context(), fix.withEnv(t, map[string]string{
			"OUTPOST_MASTER_KEY_FILE": traversedPath,
		}))
		if loc := findCheck(t, report, "master_key_location"); loc.Status != doctor.StatusPass {
			t.Fatalf("master_key_location for %s = %+v, want pass", traversedPath, loc)
		}
	})

	t.Run("OUTPOST_MASTER_KEY env var passes", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		report := doctor.Run(t.Context(), fix.withEnv(t, map[string]string{
			"OUTPOST_MASTER_KEY":      "k1:" + fix.masterKeyB64,
			"OUTPOST_MASTER_KEY_FILE": "",
		}))
		loc := findCheck(t, report, "master_key_location")
		if loc.Status != doctor.StatusPass || loc.Fix != "" {
			t.Fatalf("master_key_location = %+v, want pass with no fix", loc)
		}
		if mk := findCheck(t, report, "master_key"); mk.Status != doctor.StatusPass {
			t.Fatalf("master_key = %+v, want pass", mk)
		}
		if !report.OK || report.Status != doctor.StatusPass {
			t.Fatalf("expected full pass, got ok=%v status=%s counts=%+v", report.OK, report.Status, report.Counts)
		}
	})
}

// withEnv resolves a config from the fixture's env plus extra and returns
// options that use it.
func (f healthyFixture) withEnv(t *testing.T, extra map[string]string) doctor.Options {
	t.Helper()
	env := map[string]string{
		"OUTPOST_DATA_DIR":        f.dataDir,
		"OUTPOST_MASTER_KEY_FILE": f.keyFile,
		"OUTPOST_PUBLIC_URL":      "https://outpost.example.test",
		"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
	}
	for k, v := range extra {
		env[k] = v
	}
	cfg, err := config.Resolve(config.Input{Env: env})
	if err != nil {
		t.Fatal(err)
	}
	opts := f.baseOpts
	opts.Config = cfg
	return opts
}

func TestStorageBackendChecks(t *testing.T) {
	t.Parallel()

	t.Run("missing local root fails and is not created", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		missing := filepath.Join(t.TempDir(), "gone")
		opts := fix.withEnv(t, map[string]string{"OUTPOST_STORAGE_LOCAL_ROOT": missing})

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "storage_backend:default")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "does not exist") || c.Fix == "" {
			t.Fatalf("storage_backend:default = %+v, want fail with a fix", c)
		}
		if report.OK {
			t.Fatal("report.OK = true with an unreachable backend")
		}
		if _, err := os.Stat(missing); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("doctor created the missing root: stat err = %v", err)
		}
	})

	t.Run("read-only local root fails", func(t *testing.T) {
		t.Parallel()
		if os.Geteuid() == 0 {
			t.Skip("root ignores directory permissions")
		}
		fix := newHealthyFixture(t)
		users := filepath.Join(fix.storageDir, "users")
		if err := os.Chmod(users, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(users, 0o750) })

		c := findCheck(t, doctor.Run(t.Context(), fix.baseOpts), "storage_backend:default")
		if c.Status != doctor.StatusFail || c.Fix == "" {
			t.Fatalf("storage_backend:default = %+v, want fail with a fix", c)
		}
	})

	t.Run("bound local root must still carry its identity and users directory", func(t *testing.T) {
		t.Parallel()
		const rootID = "6f1c2a7e-8a52-4c1e-9d4b-0a1b2c3d4e5f"
		for _, tc := range []struct {
			name      string
			marker    string
			dropUsers bool
			want      doctor.Status
			wantText  string
		}{
			{name: "marker matches", marker: rootID, want: doctor.StatusPass},
			{name: "marker missing, as on an unmounted volume", want: doctor.StatusFail, wantText: "identity is missing"},
			{name: "marker from another Instance", marker: "0e5b4a3c-2d1f-4e6a-8b7c-9d0e1f2a3b4c", want: doctor.StatusFail, wantText: "another Instance"},
			{name: "users directory missing", marker: rootID, dropUsers: true, want: doctor.StatusFail, wantText: "users"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				fix := newHealthyFixture(t)
				store, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir})
				if err != nil {
					t.Fatal(err)
				}
				err = store.SetOperationalSetting(t.Context(), "drive.local_root_id", rootID)
				_ = store.Close()
				if err != nil {
					t.Fatal(err)
				}
				if tc.marker != "" {
					if err := os.WriteFile(filepath.Join(fix.storageDir, ".outpost-storage-id"), []byte(tc.marker), 0o600); err != nil {
						t.Fatal(err)
					}
				}
				if tc.dropUsers {
					if err := os.Remove(filepath.Join(fix.storageDir, "users")); err != nil {
						t.Fatal(err)
					}
				}

				c := findCheck(t, doctor.Run(t.Context(), fix.baseOpts), "storage_backend:default")
				if c.Status != tc.want || !strings.Contains(c.Message, tc.wantText) {
					t.Fatalf("storage_backend:default = %+v, want %s mentioning %q", c, tc.want, tc.wantText)
				}
				if tc.want == doctor.StatusFail && c.Fix == "" {
					t.Fatalf("storage_backend:default has no fix: %+v", c)
				}
			})
		}
	})

	t.Run("each Workspace local root gets its own line", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		roots, err := json.Marshal(map[string]string{
			"alice": t.TempDir(),
			"bob":   filepath.Join(t.TempDir(), "missing"),
		})
		if err != nil {
			t.Fatal(err)
		}
		opts := fix.withEnv(t, map[string]string{"OUTPOST_WORKSPACE_LOCAL_ROOTS": string(roots)})

		report := doctor.Run(t.Context(), opts)
		var alice, bob *doctor.Check
		for i := range report.Checks {
			c := &report.Checks[i]
			if !strings.HasPrefix(c.ID, "storage_backend:") || c.ID == "storage_backend:default" {
				continue
			}
			switch {
			case strings.Contains(c.Message, "alice"):
				alice = c
			case strings.Contains(c.Message, "bob"):
				bob = c
			}
		}
		if alice == nil || bob == nil {
			t.Fatalf("missing Workspace lines in %+v", report.Checks)
		}
		if c := findCheck(t, report, "storage_backend:default"); c.Status != doctor.StatusPass {
			t.Errorf("default = %+v, want pass", c)
		}
		if alice.Status != doctor.StatusPass {
			t.Errorf("alice = %+v, want pass", *alice)
		}
		if bob.Status != doctor.StatusFail {
			t.Errorf("bob = %+v, want fail", *bob)
		}
	})

	t.Run("S3 default is probed with one read request", func(t *testing.T) {
		t.Parallel()
		const secret = "doctor-test-secret-key-0123456789"
		var status atomic.Int32
		var badMethod atomic.Value
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet {
				badMethod.Store(r.Method)
			}
			code := int(status.Load())
			w.WriteHeader(code)
			if code == http.StatusOK {
				_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>bucket</Name><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>`))
			} else {
				_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>denied</Message></Error>`))
			}
		}))
		t.Cleanup(srv.Close)

		fix := newHealthyFixture(t)
		opts := fix.withEnv(t, map[string]string{
			"OUTPOST_STORAGE_BACKEND":              "s3",
			"OUTPOST_STORAGE_S3_ENDPOINT":          srv.URL,
			"OUTPOST_STORAGE_S3_BUCKET":            "bucket",
			"OUTPOST_STORAGE_S3_PATH_STYLE":        "true",
			"OUTPOST_STORAGE_S3_ACCESS_KEY_ID":     "doctor-test-access",
			"OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY": secret,
		})
		opts.S3HTTPClient = srv.Client()

		for _, tc := range []struct {
			code int
			want doctor.Status
		}{
			{http.StatusOK, doctor.StatusPass},
			{http.StatusForbidden, doctor.StatusFail},
		} {
			status.Store(int32(tc.code))
			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "storage_backend:default")
			if c.Status != tc.want {
				t.Errorf("S3 answering %d: default = %+v, want %s", tc.code, c, tc.want)
			}
			if tc.want == doctor.StatusPass && !strings.Contains(c.Message, "does not test writes") {
				t.Errorf("S3 pass must say writes are untested: %q", c.Message)
			}
			var out bytes.Buffer
			if err := report.WriteJSON(&out); err != nil {
				t.Fatal(err)
			}
			if strings.Contains(out.String(), secret) {
				t.Errorf("S3 answering %d: report leaks the secret key", tc.code)
			}
		}
		if m := badMethod.Load(); m != nil {
			t.Fatalf("doctor sent a %v request to S3, want only GET", m)
		}
	})
}

func TestMediaToolsWarningNeverFails(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)

	cases := []struct {
		name       string
		goos       string
		lookPath   func(string) (string, error)
		wantStatus doctor.Status
	}{
		{
			name:       "macOS with no tools warns and passes overall",
			goos:       "darwin",
			lookPath:   func(string) (string, error) { return "", errors.New("not found") },
			wantStatus: doctor.StatusWarning,
		},
		{
			name:       "macOS with ffmpeg still warns because isolated previews require Linux prlimit",
			goos:       "darwin",
			lookPath:   func(name string) (string, error) { return "/opt/homebrew/bin/" + name, nil },
			wantStatus: doctor.StatusWarning,
		},
		{
			name:       "Linux with missing tools warns and never fails",
			goos:       "linux",
			lookPath:   func(string) (string, error) { return "", errors.New("not found") },
			wantStatus: doctor.StatusWarning,
		},
		{
			name:       "Linux with all tools and prlimit passes",
			goos:       "linux",
			lookPath:   func(name string) (string, error) { return "/usr/bin/" + name, nil },
			wantStatus: doctor.StatusPass,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			opts := fix.baseOpts
			opts.GOOS = tc.goos
			opts.LookPath = tc.lookPath

			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "media_tools")
			if c.Status != tc.wantStatus {
				t.Fatalf("media_tools = %+v, want %s", c, tc.wantStatus)
			}
			if !report.OK {
				t.Fatalf("media_tools must never fail the overall report: %+v", report)
			}
		})
	}
}

func hasCheck(report doctor.Report, id string) bool {
	for _, c := range report.Checks {
		if c.ID == id {
			return true
		}
	}
	return false
}

func TestPublicURLAndProxyConsistency(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)
	goodCert := selfSignedCert(t, "cloud.example.test", fix.now.Add(90*24*time.Hour))
	otherHostCert := selfSignedCert(t, "other.example.test", fix.now.Add(90*24*time.Hour))
	expiredCert := selfSignedCert(t, "cloud.example.test", fix.now.Add(-time.Hour))
	loadCert := func(c tls.Certificate) func(string, string) (tls.Certificate, error) {
		return func(string, string) (tls.Certificate, error) { return c, nil }
	}

	cases := []struct {
		name           string
		env            map[string]string
		loadTLS        func(string, string) (tls.Certificate, error)
		wantStatus     doctor.Status
		wantMsgSubstr  []string
		wantFixSubstr  []string
		wantMCPStatus  doctor.Status // empty means mcp_transport must be omitted
		wantReportOK   bool
	}{
		{
			name: "https without direct TLS or trusted_proxies warns in warn mode (MCP disabled)",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "https://cloud.example.test",
				"OUTPOST_HTTPS_ENFORCEMENT": "warn",
			},
			wantStatus:    doctor.StatusWarning,
			wantMsgSubstr: []string{"OUTPOST_TRUSTED_PROXIES", "https_enforcement=warn", "next release will refuse"},
			wantFixSubstr: []string{"OUTPOST_TRUSTED_PROXIES", "X-Forwarded-Proto: https"},
			wantReportOK:  true,
		},
		{
			name: "https without direct TLS or trusted_proxies fails in enforce mode (MCP disabled)",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "https://cloud.example.test",
				"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			},
			wantStatus:    doctor.StatusFail,
			wantMsgSubstr: []string{"OUTPOST_TRUSTED_PROXIES", "https_enforcement=enforce", "untrusted plain HTTP", "refuse sign-in"},
			wantFixSubstr: []string{"OUTPOST_TRUSTED_PROXIES", "X-Forwarded-Proto: https"},
			wantReportOK:  false,
		},
		{
			name: "http with direct TLS configured fails",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":    "http://localhost:8080",
				"OUTPOST_TLS_CERT_FILE": "/etc/outpost/cert.pem",
				"OUTPOST_TLS_KEY_FILE":  "/etc/outpost/key.pem",
			},
			loadTLS:      loadCert(goodCert),
			wantStatus:   doctor.StatusFail,
			wantReportOK: false,
		},
		{
			name: "https with direct TLS whose cert fails to load fails",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":    "https://cloud.example.test",
				"OUTPOST_TLS_CERT_FILE": "/etc/outpost/cert.pem",
				"OUTPOST_TLS_KEY_FILE":  "/etc/outpost/key.pem",
			},
			loadTLS:      func(string, string) (tls.Certificate, error) { return tls.Certificate{}, errors.New("bad pem") },
			wantStatus:   doctor.StatusFail,
			wantReportOK: false,
		},
		{
			name: "wildcard IPv4 trusted_proxies fails",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":      "https://cloud.example.test",
				"OUTPOST_TRUSTED_PROXIES": "0.0.0.0/0",
			},
			wantStatus:    doctor.StatusFail,
			wantMsgSubstr: []string{"wildcard CIDR"},
			wantReportOK:  false,
		},
		{
			name: "wildcard IPv6 trusted_proxies fails",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":      "https://cloud.example.test",
				"OUTPOST_TRUSTED_PROXIES": "::/0",
			},
			wantStatus:    doctor.StatusFail,
			wantMsgSubstr: []string{"wildcard CIDR"},
			wantReportOK:  false,
		},
		{
			name: "non-loopback http warns in warn mode (MCP disabled)",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "http://192.168.1.50:8080",
				"OUTPOST_HTTPS_ENFORCEMENT": "warn",
			},
			wantStatus:    doctor.StatusWarning,
			wantMsgSubstr: []string{"https_enforcement=warn", "next release will refuse plain-HTTP sign-in"},
			wantFixSubstr: []string{"OUTPOST_PUBLIC_URL", "OUTPOST_TRUSTED_PROXIES", "https://"},
			wantReportOK:  true,
		},
		{
			name: "non-loopback http fails in enforce mode limited start state (MCP disabled)",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "http://192.168.1.50:8080",
				"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			},
			wantStatus:    doctor.StatusFail,
			wantMsgSubstr: []string{"limited start state", "refusing sign-in, authenticated requests, and Share Links", "https://"},
			wantFixSubstr: []string{"OUTPOST_PUBLIC_URL", "OUTPOST_TRUSTED_PROXIES"},
			wantReportOK:  false,
		},
		{
			name: "loopback http localhost passes in enforce mode",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "http://localhost:8080",
				"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			},
			wantStatus:    doctor.StatusPass,
			wantMsgSubstr: []string{"same-machine loopback exception", "https_enforcement=enforce"},
			wantReportOK:  true,
		},
		{
			name: "loopback http subdomain.localhost passes in enforce mode",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "http://app.localhost:8080",
				"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			},
			wantStatus:    doctor.StatusPass,
			wantMsgSubstr: []string{"same-machine loopback exception"},
			wantReportOK:  true,
		},
		{
			name: "loopback http 127.0.0.1 passes in enforce mode",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "http://127.0.0.1:8080",
				"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			},
			wantStatus:    doctor.StatusPass,
			wantMsgSubstr: []string{"same-machine loopback exception"},
			wantReportOK:  true,
		},
		{
			name: "loopback http [::1] passes in enforce mode",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "http://[::1]:8080",
				"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			},
			wantStatus:    doctor.StatusPass,
			wantMsgSubstr: []string{"same-machine loopback exception"},
			wantReportOK:  true,
		},
		{
			name: "https with trusted_proxies passes in enforce mode (MCP disabled)",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "https://cloud.example.test",
				"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1",
				"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			},
			wantStatus:    doctor.StatusPass,
			wantMsgSubstr: []string{"valid HTTPS", "reverse-proxy", "https_enforcement=enforce"},
			wantReportOK:  true,
		},
		{
			name: "https with valid direct TLS passes in enforce mode",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "https://cloud.example.test",
				"OUTPOST_TLS_CERT_FILE":     "/etc/outpost/cert.pem",
				"OUTPOST_TLS_KEY_FILE":      "/etc/outpost/key.pem",
				"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
			},
			loadTLS:       loadCert(goodCert),
			wantStatus:    doctor.StatusPass,
			wantMsgSubstr: []string{"valid HTTPS", "direct TLS", "https_enforcement=enforce"},
			wantReportOK:  true,
		},
		{
			name: "direct TLS certificate for another hostname fails",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":    "https://cloud.example.test",
				"OUTPOST_TLS_CERT_FILE": "/etc/outpost/cert.pem",
				"OUTPOST_TLS_KEY_FILE":  "/etc/outpost/key.pem",
			},
			loadTLS:      loadCert(otherHostCert),
			wantStatus:   doctor.StatusFail,
			wantReportOK: false,
		},
		{
			name: "expired direct TLS certificate fails",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":    "https://cloud.example.test",
				"OUTPOST_TLS_CERT_FILE": "/etc/outpost/cert.pem",
				"OUTPOST_TLS_KEY_FILE":  "/etc/outpost/key.pem",
			},
			loadTLS:      loadCert(expiredCert),
			wantStatus:   doctor.StatusFail,
			wantReportOK: false,
		},
		{
			name: "https without direct TLS or trusted_proxies warns on public_url_proxy and fails mcp_transport in warn mode when MCP is enabled",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "https://cloud.example.test",
				"OUTPOST_HTTPS_ENFORCEMENT": "warn",
				"OUTPOST_MCP_ENABLED":       "true",
			},
			wantStatus:    doctor.StatusWarning,
			wantMCPStatus: doctor.StatusFail,
			wantReportOK:  false,
		},
		{
			name: "https without direct TLS or trusted_proxies fails both checks in enforce mode when MCP is enabled",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "https://cloud.example.test",
				"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
				"OUTPOST_MCP_ENABLED":       "true",
			},
			wantStatus:    doctor.StatusFail,
			wantMCPStatus: doctor.StatusFail,
			wantReportOK:  false,
		},
		{
			name: "non-loopback http warns on public_url_proxy and fails mcp_transport in warn mode when MCP is enabled",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "http://192.168.1.50:8080",
				"OUTPOST_HTTPS_ENFORCEMENT": "warn",
				"OUTPOST_MCP_ENABLED":       "true",
			},
			wantStatus:    doctor.StatusWarning,
			wantMCPStatus: doctor.StatusFail,
			wantReportOK:  false,
		},
		{
			name: "non-loopback http fails both checks in enforce mode when MCP is enabled",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":        "http://192.168.1.50:8080",
				"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
				"OUTPOST_MCP_ENABLED":       "true",
			},
			wantStatus:    doctor.StatusFail,
			wantMCPStatus: doctor.StatusFail,
			wantReportOK:  false,
		},
		{
			name: "https with trusted_proxies passes when MCP is enabled",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":      "https://cloud.example.test",
				"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
				"OUTPOST_MCP_ENABLED":     "true",
			},
			wantStatus:    doctor.StatusPass,
			wantMCPStatus: doctor.StatusPass,
			wantReportOK:  true,
		},
		{
			name: "https with valid direct TLS passes when MCP is enabled",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":    "https://cloud.example.test",
				"OUTPOST_TLS_CERT_FILE": "/etc/outpost/cert.pem",
				"OUTPOST_TLS_KEY_FILE":  "/etc/outpost/key.pem",
				"OUTPOST_MCP_ENABLED":   "true",
			},
			loadTLS:       loadCert(goodCert),
			wantStatus:    doctor.StatusPass,
			wantMCPStatus: doctor.StatusPass,
			wantReportOK:  true,
		},
		{
			name: "loopback http passes when MCP is enabled",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":  "http://localhost:8080",
				"OUTPOST_MCP_ENABLED": "true",
			},
			wantStatus:    doctor.StatusPass,
			wantMCPStatus: doctor.StatusPass,
			wantReportOK:  true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := map[string]string{
				"OUTPOST_DATA_DIR":        fix.dataDir,
				"OUTPOST_MASTER_KEY_FILE": fix.keyFile,
			}
			for k, v := range tc.env {
				env[k] = v
			}
			cfg, err := config.Resolve(config.Input{Env: env})
			if err != nil {
				t.Fatal(err)
			}
			opts := fix.baseOpts
			opts.Config = cfg
			opts.LoadX509KeyPair = tc.loadTLS
			opts.Stat = func(path string) (fs.FileInfo, error) {
				if path == "/etc/outpost/key.pem" {
					return fakeFileInfo{name: "key.pem", mode: 0o600}, nil
				}
				return os.Stat(path)
			}
			opts.Access = func(string, doctor.AccessMode) error { return nil }

			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "public_url_proxy")
			if c.Status != tc.wantStatus {
				t.Fatalf("public_url_proxy = %+v, want %s", c, tc.wantStatus)
			}
			if tc.wantStatus != doctor.StatusPass && c.Fix == "" {
				t.Errorf("expected actionable fix for %s", tc.name)
			}
			for _, sub := range tc.wantMsgSubstr {
				if !strings.Contains(c.Message, sub) {
					t.Errorf("public_url_proxy.Message = %q, want substring %q", c.Message, sub)
				}
			}
			for _, sub := range tc.wantFixSubstr {
				if !strings.Contains(c.Fix, sub) {
					t.Errorf("public_url_proxy.Fix = %q, want substring %q", c.Fix, sub)
				}
			}
			if tc.wantMCPStatus == "" {
				if hasCheck(report, "mcp_transport") {
					t.Errorf("unexpected mcp_transport check when MCP is disabled: %+v", findCheck(t, report, "mcp_transport"))
				}
			} else {
				mc := findCheck(t, report, "mcp_transport")
				if mc.Status != tc.wantMCPStatus {
					t.Fatalf("mcp_transport = %+v, want %s", mc, tc.wantMCPStatus)
				}
				if tc.wantMCPStatus != doctor.StatusPass && mc.Fix == "" {
					t.Errorf("expected actionable fix on mcp_transport for %s", tc.name)
				}
			}
			if hasCheck(report, "https_reachability") {
				t.Errorf("unexpected live https_reachability check during offline run")
			}
			if report.OK != tc.wantReportOK {
				t.Errorf("report.OK = %v, want %v (checks=%+v)", report.OK, tc.wantReportOK, report.Checks)
			}
		})
	}
}

func TestPublicURLAndProxyInvalidTrustedProxies(t *testing.T) {
	t.Parallel()

	t.Run("invalid CIDR via ConfigInput fails config check", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		opts := fix.baseOpts
		opts.Config = nil
		opts.ConfigInput = config.Input{
			Env: map[string]string{
				"OUTPOST_DATA_DIR":        fix.dataDir,
				"OUTPOST_MASTER_KEY_FILE": fix.keyFile,
				"OUTPOST_PUBLIC_URL":      "https://cloud.example.test",
				"OUTPOST_TRUSTED_PROXIES": "not-a-cidr",
			},
		}
		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "config")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "trusted_proxies") {
			t.Fatalf("config check = %+v, want fail naming trusted_proxies", c)
		}
		if report.OK {
			t.Fatalf("expected report.OK=false for invalid trusted_proxies")
		}
	})

	t.Run("invalid CIDR on pre-resolved Config fails public_url_proxy", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		cfgCopy := *fix.baseOpts.Config
		cfgCopy.TrustedProxies = []string{"not-an-ip"}
		opts := fix.baseOpts
		opts.Config = &cfgCopy
		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "public_url_proxy")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "OUTPOST_TRUSTED_PROXIES") || c.Fix == "" {
			t.Fatalf("public_url_proxy = %+v, want fail naming OUTPOST_TRUSTED_PROXIES", c)
		}
	})
}

func TestPublicURLAndProxyMCPFromSQLite(t *testing.T) {
	t.Parallel()
	fix := newHealthyFixture(t)
	ctx := t.Context()

	store, err := db.Open(ctx, db.OpenOptions{DataDir: fix.dataDir})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	if err := store.SetOperationalSetting(ctx, config.MCPEnabledKey, "true"); err != nil {
		_ = store.Close()
		t.Fatalf("SetOperationalSetting: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("store.Close: %v", err)
	}

	opts := fix.baseOpts
	opts.Config = nil
	opts.ConfigInput = config.Input{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":        fix.dataDir,
			"OUTPOST_MASTER_KEY_FILE": fix.keyFile,
			"OUTPOST_PUBLIC_URL":      "https://cloud.example.test",
		},
	}

	report := doctor.Run(ctx, opts)
	// General public_url_proxy diagnostic runs independently of MCP (warns in warn mode).
	pub := findCheck(t, report, "public_url_proxy")
	if pub.Status != doctor.StatusWarning {
		t.Fatalf("public_url_proxy = %+v, want warning in warn mode", pub)
	}
	// MCP-specific check still fails when DB mcp.enabled=true and proxy trust is missing.
	mc := findCheck(t, report, "mcp_transport")
	if mc.Status != doctor.StatusFail {
		t.Fatalf("mcp_transport with DB mcp.enabled=true = %+v, want fail", mc)
	}
	if !strings.Contains(mc.Message, "/mcp") {
		t.Errorf("expected /mcp diagnostic in mcp_transport message, got %q", mc.Message)
	}
	if report.OK {
		t.Fatalf("expected overall report.OK=false when mcp_transport fails")
	}
}

func TestLiveHTTPSReachability(t *testing.T) {
	t.Parallel()

	// newDomainTLSServer starts a local httptest TLS server presenting a cert
	// valid for host and returns an http.Client that dials host to the local
	// listener and trusts that cert — never touching external networks.
	newDomainTLSServer := func(t *testing.T, host string, h http.Handler) (*httptest.Server, *http.Client) {
		t.Helper()
		cert := selfSignedCert(t, host, time.Now().Add(24*time.Hour))
		srv := httptest.NewUnstartedServer(h)
		srv.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
		srv.StartTLS()
		t.Cleanup(srv.Close)

		pool := x509.NewCertPool()
		pool.AddCert(cert.Leaf)
		dialer := &net.Dialer{}
		addr := srv.Listener.Addr().String()
		client := &http.Client{
			Transport: &http.Transport{
				TLSClientConfig: &tls.Config{RootCAs: pool},
				DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
					return dialer.DialContext(ctx, network, addr)
				},
			},
		}
		return srv, client
	}

	// newDomainHTTPServer starts a local plain-HTTP server and returns a client
	// routing any dialed host to the local listener without external traffic.
	newDomainHTTPServer := func(t *testing.T, h http.Handler) (*httptest.Server, *http.Client) {
		t.Helper()
		srv := httptest.NewServer(h)
		t.Cleanup(srv.Close)
		dialer := &net.Dialer{}
		addr := srv.Listener.Addr().String()
		client := &http.Client{
			Transport: &http.Transport{
				DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
					return dialer.DialContext(ctx, network, addr)
				},
			},
		}
		return srv, client
	}

	t.Run("valid loopback HTTPS server passes", func(t *testing.T) {
		t.Parallel()
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/v1/meta" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"server_version":"1.2.3","api_version":"1"}`))
		}))
		t.Cleanup(srv.Close)

		fix := newHealthyFixture(t)
		opts := fix.withEnv(t, map[string]string{
			"OUTPOST_PUBLIC_URL":      srv.URL,
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
		})
		opts.LiveCheck = true
		opts.PublicURLHTTPClient = srv.Client()

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "https_reachability")
		if c.Status != doctor.StatusPass || !strings.Contains(c.Message, "TLS verified") {
			t.Fatalf("https_reachability = %+v, want pass with TLS verified", c)
		}
		if !report.OK {
			t.Fatalf("expected healthy report.OK=true, got %+v", report)
		}
	})

	t.Run("non-loopback HTTPS behind trusted proxy with HSTS passes", func(t *testing.T) {
		t.Parallel()
		_, client := newDomainTLSServer(t, "cloud.example.test", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Strict-Transport-Security", "max-age=31536000")
			_, _ = w.Write([]byte(`{"server_version":"1.2.3","api_version":"1"}`))
		}))

		fix := newHealthyFixture(t)
		opts := fix.withEnv(t, map[string]string{
			"OUTPOST_PUBLIC_URL":        "https://cloud.example.test",
			"OUTPOST_TRUSTED_PROXIES":   "127.0.0.1",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		})
		opts.LiveCheck = true
		opts.PublicURLHTTPClient = client

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "https_reachability")
		if c.Status != doctor.StatusPass {
			t.Fatalf("https_reachability = %+v, want pass", c)
		}
		if !report.OK {
			t.Fatalf("expected healthy report.OK=true, got %+v", report)
		}
	})

	t.Run("wrong OUTPOST_TRUSTED_PROXIES omits HSTS and warns in warn mode", func(t *testing.T) {
		t.Parallel()
		// Simulates a reverse proxy whose IP is not matched by OUTPOST_TRUSTED_PROXIES:
		// TLS succeeds at the proxy, but Outpost omits Strict-Transport-Security.
		_, client := newDomainTLSServer(t, "cloud.example.test", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"server_version":"1.2.3","api_version":"1"}`))
		}))

		fix := newHealthyFixture(t)
		opts := fix.withEnv(t, map[string]string{
			"OUTPOST_PUBLIC_URL":        "https://cloud.example.test",
			"OUTPOST_TRUSTED_PROXIES":   "10.99.99.99",
			"OUTPOST_HTTPS_ENFORCEMENT": "warn",
		})
		opts.LiveCheck = true
		opts.PublicURLHTTPClient = client

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "https_reachability")
		if c.Status != doctor.StatusWarning || !strings.Contains(c.Message, "Strict-Transport-Security") || !strings.Contains(c.Fix, "OUTPOST_TRUSTED_PROXIES") {
			t.Fatalf("https_reachability = %+v, want warning naming HSTS and OUTPOST_TRUSTED_PROXIES", c)
		}
	})

	t.Run("untrusted proxy sign_in_refused_reason fails in enforce mode", func(t *testing.T) {
		t.Parallel()
		_, client := newDomainTLSServer(t, "cloud.example.test", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"server_version":"1.2.3","api_version":"1","sign_in_refused_reason":"untrusted_proxy"}`))
		}))

		fix := newHealthyFixture(t)
		opts := fix.withEnv(t, map[string]string{
			"OUTPOST_PUBLIC_URL":        "https://cloud.example.test",
			"OUTPOST_TRUSTED_PROXIES":   "10.99.99.99",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		})
		opts.LiveCheck = true
		opts.PublicURLHTTPClient = client

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "https_reachability")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "untrusted_proxy") || !strings.Contains(c.Fix, "OUTPOST_TRUSTED_PROXIES") {
			t.Fatalf("https_reachability = %+v, want fail naming untrusted_proxy and OUTPOST_TRUSTED_PROXIES", c)
		}
		if report.OK {
			t.Fatalf("expected report.OK=false on untrusted_proxy refusal")
		}
	})

	t.Run("missing HSTS in enforce mode fails even without sign_in_refused_reason", func(t *testing.T) {
		t.Parallel()
		_, client := newDomainTLSServer(t, "cloud.example.test", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"server_version":"1.2.3","api_version":"1"}`))
		}))

		fix := newHealthyFixture(t)
		opts := fix.withEnv(t, map[string]string{
			"OUTPOST_PUBLIC_URL":        "https://cloud.example.test",
			"OUTPOST_TRUSTED_PROXIES":   "10.99.99.99",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		})
		opts.LiveCheck = true
		opts.PublicURLHTTPClient = client

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "https_reachability")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "Strict-Transport-Security") {
			t.Fatalf("https_reachability = %+v, want fail naming Strict-Transport-Security", c)
		}
	})

	t.Run("untrusted TLS certificate fails with TLS verification message", func(t *testing.T) {
		t.Parallel()
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"server_version":"1.2.3","api_version":"1"}`))
		}))
		t.Cleanup(srv.Close)

		fix := newHealthyFixture(t)
		opts := fix.withEnv(t, map[string]string{
			"OUTPOST_PUBLIC_URL":      srv.URL,
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
		})
		opts.LiveCheck = true
		// Empty RootCAs guarantees TLS verification fails against the self-signed test cert.
		opts.PublicURLHTTPClient = &http.Client{
			Transport: &http.Transport{
				TLSClientConfig: &tls.Config{RootCAs: x509.NewCertPool()},
			},
		}

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "https_reachability")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "TLS verification") {
			t.Fatalf("https_reachability = %+v, want fail reporting TLS verification error", c)
		}
	})

	t.Run("unexpected redirect fails", func(t *testing.T) {
		t.Parallel()
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "https://other.example.test/login", http.StatusFound)
		}))
		t.Cleanup(srv.Close)

		fix := newHealthyFixture(t)
		opts := fix.withEnv(t, map[string]string{
			"OUTPOST_PUBLIC_URL":      srv.URL,
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
		})
		opts.LiveCheck = true
		opts.PublicURLHTTPClient = srv.Client()

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "https_reachability")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Message, "redirect") {
			t.Fatalf("https_reachability = %+v, want fail reporting unexpected redirect", c)
		}
	})

	t.Run("loopback plain HTTP live server passes", func(t *testing.T) {
		t.Parallel()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"server_version":"1.2.3","api_version":"1"}`))
		}))
		t.Cleanup(srv.Close)

		fix := newHealthyFixture(t)
		opts := fix.withEnv(t, map[string]string{
			"OUTPOST_PUBLIC_URL":      srv.URL,
			"OUTPOST_TRUSTED_PROXIES": "",
		})
		opts.LiveCheck = true
		opts.PublicURLHTTPClient = srv.Client()

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "https_reachability")
		if c.Status != doctor.StatusPass || !strings.Contains(c.Message, "loopback HTTP") {
			t.Fatalf("https_reachability = %+v, want pass for loopback HTTP", c)
		}
	})

	t.Run("non-loopback plain HTTP live server warns in warn mode and fails in enforce mode", func(t *testing.T) {
		t.Parallel()
		var refused atomic.Bool
		_, client := newDomainHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if refused.Load() {
				_, _ = w.Write([]byte(`{"server_version":"1.2.3","api_version":"1","sign_in_refused_reason":"public_url_not_https"}`))
				return
			}
			_, _ = w.Write([]byte(`{"server_version":"1.2.3","api_version":"1","insecure_http_warning":true}`))
		}))

		fix := newHealthyFixture(t)
		warnOpts := fix.withEnv(t, map[string]string{
			"OUTPOST_PUBLIC_URL":        "http://192.0.2.10:8080",
			"OUTPOST_TRUSTED_PROXIES":   "",
			"OUTPOST_HTTPS_ENFORCEMENT": "warn",
		})
		warnOpts.LiveCheck = true
		warnOpts.PublicURLHTTPClient = client

		warnReport := doctor.Run(t.Context(), warnOpts)
		wc := findCheck(t, warnReport, "https_reachability")
		if wc.Status != doctor.StatusWarning || !strings.Contains(wc.Message, "next release will refuse") {
			t.Fatalf("warn https_reachability = %+v, want warning mentioning next release refusal", wc)
		}

		refused.Store(true)
		enforceOpts := fix.withEnv(t, map[string]string{
			"OUTPOST_PUBLIC_URL":        "http://192.0.2.10:8080",
			"OUTPOST_TRUSTED_PROXIES":   "",
			"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
		})
		enforceOpts.LiveCheck = true
		enforceOpts.PublicURLHTTPClient = client

		enforceReport := doctor.Run(t.Context(), enforceOpts)
		ec := findCheck(t, enforceReport, "https_reachability")
		if ec.Status != doctor.StatusFail || !strings.Contains(ec.Message, "public_url_not_https") || !strings.Contains(ec.Message, "limited start state") {
			t.Fatalf("enforce https_reachability = %+v, want fail reporting public_url_not_https limited start state", ec)
		}
	})

	t.Run("unreachable server fails with actionable fix", func(t *testing.T) {
		t.Parallel()
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		closedAddr := ln.Addr().String()
		_ = ln.Close()

		fix := newHealthyFixture(t)
		opts := fix.withEnv(t, map[string]string{
			"OUTPOST_PUBLIC_URL":      "https://" + closedAddr,
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
		})
		opts.LiveCheck = true

		report := doctor.Run(t.Context(), opts)
		c := findCheck(t, report, "https_reachability")
		if c.Status != doctor.StatusFail || !strings.Contains(c.Fix, "--live") {
			t.Fatalf("https_reachability = %+v, want fail with fix mentioning --live", c)
		}
	})
}

func TestBackupFreshnessCheck(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

	cases := []struct {
		name       string
		enabled    string
		interval   string
		latest     func(string) (backup.Entry, bool, error)
		lastRun    *backup.RunRecord
		wantStatus doctor.Status
	}{
		{
			name:     "fresh backup within 24h schedule passes",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindScheduled, Name: "a.tar.gz", CreatedAt: now.Add(-12 * time.Hour)}, true, nil
			},
			wantStatus: doctor.StatusPass,
		},
		{
			name:     "slightly overdue backup warns",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindScheduled, Name: "a.tar.gz", CreatedAt: now.Add(-30 * time.Hour)}, true, nil
			},
			wantStatus: doctor.StatusWarning,
		},
		{
			name:     "stale backup exceeding 2x interval fails",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindScheduled, Name: "a.tar.gz", CreatedAt: now.Add(-50 * time.Hour)}, true, nil
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name:     "failed last scheduled run fails",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindScheduled, Name: "a.tar.gz", CreatedAt: now.Add(-20 * time.Hour)}, true, nil
			},
			lastRun: &backup.RunRecord{
				Status:     backup.RunStatusFailed,
				Error:      "no space left on device",
				FinishedAt: now.Add(-1 * time.Hour),
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name:     "newer backup after failed scheduled run passes",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindManual, Name: "manual.tar.gz", CreatedAt: now.Add(-10 * time.Minute)}, true, nil
			},
			lastRun: &backup.RunRecord{
				Status:     backup.RunStatusFailed,
				Error:      "transient error",
				FinishedAt: now.Add(-2 * time.Hour),
			},
			wantStatus: doctor.StatusPass,
		},
		{
			name:     "no backups yet warns so fresh install passes",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{}, false, nil
			},
			wantStatus: doctor.StatusWarning,
		},
		{
			name:     "corrupt manifest fails",
			enabled:  "true",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindScheduled, Name: "bad.tar.gz", Path: "/tmp/bad.tar.gz", ManifestError: "corrupt gzip"}, true, nil
			},
			wantStatus: doctor.StatusFail,
		},
		{
			name:     "schedule disabled with no backups warns",
			enabled:  "false",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{}, false, nil
			},
			wantStatus: doctor.StatusWarning,
		},
		{
			name:     "schedule disabled with existing backup passes",
			enabled:  "false",
			interval: "24",
			latest: func(string) (backup.Entry, bool, error) {
				return backup.Entry{Kind: backup.KindManual, Name: "manual.tar.gz", CreatedAt: now.Add(-72 * time.Hour)}, true, nil
			},
			wantStatus: doctor.StatusPass,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fix := newHealthyFixture(t)
			if tc.lastRun != nil {
				recordScheduledRun(t, fix.dataDir, *tc.lastRun)
			}
			cfg, err := config.Resolve(config.Input{
				Env: map[string]string{
					"OUTPOST_DATA_DIR":                       fix.dataDir,
					"OUTPOST_MASTER_KEY_FILE":                fix.keyFile,
					"OUTPOST_PUBLIC_URL":                     "https://outpost.example.test",
					"OUTPOST_TRUSTED_PROXIES":                "127.0.0.1",
					"OUTPOST_BACKUP_SCHEDULE_ENABLED":        tc.enabled,
					"OUTPOST_BACKUP_SCHEDULE_INTERVAL_HOURS": tc.interval,
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			opts := fix.baseOpts
			opts.Config = cfg
			opts.Clock = clock.NewFake(fix.now)
			opts.LatestBackup = tc.latest

			report := doctor.Run(t.Context(), opts)
			c := findCheck(t, report, "backups")
			if c.Status != tc.wantStatus {
				t.Fatalf("backups = %+v, want %s", c, tc.wantStatus)
			}
			if tc.wantStatus != doctor.StatusPass && c.Fix == "" {
				t.Errorf("expected actionable fix for %s", tc.name)
			}
		})
	}
}

// recordScheduledRun stores run as the newest scheduled backup run, the way
// the backup job records one.
func recordScheduledRun(t *testing.T, dataDir string, run backup.RunRecord) {
	t.Helper()
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	errMsg := sql.NullString{String: run.Error, Valid: run.Error != ""}
	if err := store.WriteQueries().InsertBackupRun(t.Context(), sqlcgen.InsertBackupRunParams{
		ID:           "bak_doctortest",
		Kind:         string(backup.KindScheduled),
		Status:       string(run.Status),
		ErrorMessage: errMsg,
		StartedAt:    run.FinishedAt.Add(-time.Minute).UTC().Format(time.RFC3339Nano),
		FinishedAt:   run.FinishedAt.UTC().Format(time.RFC3339Nano),
	}); err != nil {
		t.Fatal(err)
	}
}

// selfSignedCert returns a certificate for host that expires at notAfter.
func selfSignedCert(t *testing.T, host string, notAfter time.Time) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: host},
		DNSNames:     []string{host},
		NotBefore:    notAfter.Add(-365 * 24 * time.Hour),
		NotAfter:     notAfter,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}
}

func seedDoctorTasks(t *testing.T, dataDir string) {
	t.Helper()
	ctx := t.Context()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	now := "2026-12-01T12:00:00.000000Z"
	userID := "usr_01965f00-0000-7000-8000-000000000101"
	wsID := "ws_01965f00-0000-7000-8000-000000000101"
	colID := "col_01965f00-0000-7000-8000-000000000101"
	task1ID := "tsk_01965f00-0000-7000-8000-000000000101"
	task2ID := "tsk_01965f00-0000-7000-8000-000000000102"

	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := store.Writer().ExecContext(ctx, query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	}
	exec(`INSERT INTO users (id, email, username, display_name, password_hash, is_admin, status, storage_slug, created_at, updated_at)
		VALUES (?, 'doc-tasks@example.test', 'doctasks', 'Doctor Tasks', 'hash', 0, 'active', 'doctasks', ?, ?)`, userID, now, now)
	exec(`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, wsID, userID, now)
	exec(`INSERT INTO task_columns (id, workspace_id, name, role, position, version, created_at, updated_at)
		VALUES (?, ?, 'Inbox', 'inbox', 'C', 1, ?, ?)`, colID, wsID, now, now)
	exec(`INSERT INTO tasks (id, workspace_id, task_number, column_id, position, title, description, created_at, updated_at)
		VALUES (?, ?, 1, ?, 'C', 'Doctor task one', 'First body', ?, ?),
		       (?, ?, 2, ?, 'P', 'Doctor task two', 'Second body', ?, ?)`,
		task1ID, wsID, colID, now, now,
		task2ID, wsID, colID, now, now,
	)
	if _, err := db.ReindexTasksSearch(ctx, store, nil); err != nil {
		t.Fatalf("ReindexTasksSearch: %v", err)
	}
}

func TestTasksFTSIndexCheck(t *testing.T) {
	t.Parallel()
	const wantFix = "Run 'outpost search reindex --pillar tasks' to rebuild the Tasks search index."

	t.Run("healthy indexed tasks pass", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		seedDoctorTasks(t, fix.dataDir)

		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "tasks_fts_index")
		if c.Status != doctor.StatusPass || c.Fix != "" {
			t.Fatalf("tasks_fts_index = %+v, want pass with no fix", c)
		}
		if !report.OK {
			t.Fatalf("expected healthy report OK=true, got %+v", report)
		}
	})

	t.Run("drifted tasks_fts row count warns with reindex fix", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		seedDoctorTasks(t, fix.dataDir)

		store, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := store.Writer().ExecContext(t.Context(), `DELETE FROM tasks_fts WHERE task_id = 'tsk_01965f00-0000-7000-8000-000000000101'`); err != nil {
			_ = store.Close()
			t.Fatal(err)
		}
		_ = store.Close()

		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "tasks_fts_index")
		if c.Status != doctor.StatusWarning || c.Fix != wantFix {
			t.Fatalf("tasks_fts_index = %+v, want warning with fix %q", c, wantFix)
		}
		if !report.OK || report.Status != doctor.StatusWarning {
			t.Fatalf("expected warning-only report (OK=true), got ok=%v status=%s", report.OK, report.Status)
		}
	})

	t.Run("drifted tasks_fts_entries row count warns with reindex fix", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		seedDoctorTasks(t, fix.dataDir)

		store, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir})
		if err != nil {
			t.Fatal(err)
		}
		// Delete one entry row while re-inserting its tasks_fts row so tasks_fts count matches tasks
		// but tasks_fts_entries count has drifted.
		if _, err := store.Writer().ExecContext(t.Context(), `DELETE FROM tasks_fts_entries WHERE task_id = 'tsk_01965f00-0000-7000-8000-000000000101'`); err != nil {
			_ = store.Close()
			t.Fatal(err)
		}
		if _, err := store.Writer().ExecContext(t.Context(), `
			INSERT INTO tasks_fts (rowid, ws_token, task_id, task_ref, title, tags, description, waiting_on)
			VALUES (999, 'ws00', 'tsk_01965f00-0000-7000-8000-000000000101', 'T-01', 'Doctor task one', '', '', '')`); err != nil {
			_ = store.Close()
			t.Fatal(err)
		}
		_ = store.Close()

		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "tasks_fts_index")
		if c.Status != doctor.StatusWarning || c.Fix != wantFix {
			t.Fatalf("tasks_fts_index = %+v, want warning with fix %q", c, wantFix)
		}
	})

	t.Run("missing tasks_fts table fails with reindex fix", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		seedDoctorTasks(t, fix.dataDir)

		store, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := store.Writer().ExecContext(t.Context(), `DROP TABLE tasks_fts`); err != nil {
			_ = store.Close()
			t.Fatal(err)
		}
		_ = store.Close()

		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "tasks_fts_index")
		if c.Status != doctor.StatusFail || c.Fix != wantFix {
			t.Fatalf("tasks_fts_index = %+v, want fail with fix %q", c, wantFix)
		}
		if report.OK || !report.HasFailures() {
			t.Fatalf("expected failed report, got ok=%v counts=%+v", report.OK, report.Counts)
		}
	})

	t.Run("corrupted tasks_fts shadow data fails with reindex fix", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		seedDoctorTasks(t, fix.dataDir)

		store, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir})
		if err != nil {
			t.Fatal(err)
		}
		// Corrupt the FTS5 inverted index payload bytes inside tasks_fts_data while
		// keeping the SQLite B-tree structurally valid.
		if _, err := store.Writer().ExecContext(t.Context(), `UPDATE tasks_fts_data SET block = X'FFFFFFFFFFFFFFFF' WHERE id > 10`); err != nil {
			_ = store.Close()
			t.Fatal(err)
		}
		_ = store.Close()

		report := doctor.Run(t.Context(), fix.baseOpts)
		c := findCheck(t, report, "tasks_fts_index")
		if c.Status != doctor.StatusFail || c.Fix != wantFix {
			t.Fatalf("tasks_fts_index = %+v, want fail with fix %q", c, wantFix)
		}
		if report.OK || !report.HasFailures() {
			t.Fatalf("expected failed report, got ok=%v counts=%+v", report.OK, report.Counts)
		}

		// Following doctor's fix (rebuilding the Tasks search index) actually repairs
		// the corrupted FTS5 shadow data so doctor passes again.
		repairStore, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.ReindexTasksSearch(t.Context(), repairStore, nil); err != nil {
			_ = repairStore.Close()
			t.Fatalf("ReindexTasksSearch repair: %v", err)
		}
		_ = repairStore.Close()

		after := doctor.Run(t.Context(), fix.baseOpts)
		if !after.OK || after.HasFailures() {
			t.Fatalf("expected healthy report after ReindexTasksSearch repair, got ok=%v status=%s checks=%+v",
				after.OK, after.Status, after.Checks)
		}
		if got := findCheck(t, after, "tasks_fts_index"); got.Status != doctor.StatusPass {
			t.Fatalf("tasks_fts_index after repair = %+v, want pass", got)
		}
		if got := findCheck(t, after, "database_integrity"); got.Status != doctor.StatusPass {
			t.Fatalf("database_integrity after repair = %+v, want pass", got)
		}
	})

	t.Run("omitted when migrations are pending and tasks_fts does not exist yet", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)
		seedDoctorTasks(t, fix.dataDir)

		store, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir})
		if err != nil {
			t.Fatal(err)
		}
		for _, stmt := range []string{
			`DROP TRIGGER IF EXISTS delete_tasks_fts_entry`,
			`DROP TABLE IF EXISTS tasks_fts_entries`,
			`DROP TABLE IF EXISTS tasks_fts`,
		} {
			if _, err := store.Writer().ExecContext(t.Context(), stmt); err != nil {
				_ = store.Close()
				t.Fatalf("exec %q: %v", stmt, err)
			}
		}
		_ = store.Close()

		// Simulate pending migration so schemaCurrent is false while tasks exists
		// and tasks_fts / tasks_fts_entries do not.
		memFS := fstest.MapFS{}
		realEntries, err := fs.ReadDir(db.MigrationsFS(), ".")
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range realEntries {
			if e.IsDir() {
				continue
			}
			memFS[e.Name()] = &fstest.MapFile{Data: []byte("-- +goose Up\nSELECT 1;\n")}
		}
		memFS["99999_future_migration.sql"] = &fstest.MapFile{Data: []byte("-- +goose Up\nSELECT 1;\n")}

		opts := fix.baseOpts
		opts.MigrationsFS = memFS
		report := doctor.Run(t.Context(), opts)
		if c := findCheck(t, report, "migrations"); c.Status != doctor.StatusFail {
			t.Fatalf("migrations = %+v, want fail", c)
		}
		for _, c := range report.Checks {
			if c.ID == "tasks_fts_index" {
				t.Fatalf("expected tasks_fts_index omitted when migrations pending and tasks_fts missing, got %+v", c)
			}
		}
	})

	t.Run("omitted when tasks table does not exist", func(t *testing.T) {
		t.Parallel()
		fix := newHealthyFixture(t)

		store, err := db.Open(t.Context(), db.OpenOptions{DataDir: fix.dataDir})
		if err != nil {
			t.Fatal(err)
		}
		for _, stmt := range []string{
			`DROP TRIGGER IF EXISTS delete_tasks_fts_entry`,
			`DROP TABLE IF EXISTS tasks_fts_entries`,
			`DROP TABLE IF EXISTS tasks_fts`,
			`DROP TABLE IF EXISTS task_waiting_on`,
			`DROP TABLE IF EXISTS task_tag_paths`,
			`DROP TABLE IF EXISTS task_completion_history`,
			`DROP TABLE IF EXISTS task_links`,
			`DROP TABLE IF EXISTS task_reminder_pushes`,
			`DROP TABLE IF EXISTS tasks`,
		} {
			if _, err := store.Writer().ExecContext(t.Context(), stmt); err != nil {
				_ = store.Close()
				t.Fatalf("exec %q: %v", stmt, err)
			}
		}
		_ = store.Close()

		report := doctor.Run(t.Context(), fix.baseOpts)
		for _, c := range report.Checks {
			if c.ID == "tasks_fts_index" {
				t.Fatalf("expected tasks_fts_index to be omitted when tasks table is absent, got %+v", c)
			}
		}
	})
}

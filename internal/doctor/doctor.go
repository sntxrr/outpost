package doctor

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	// Register SQLite FTS scalar functions required by Calendar, Contacts, and
	// Tasks when doctor opens or inspects Outpost databases.
	_ "github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	_ "github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/system"
	_ "github.com/tumbleweedlabs/outpost/internal/tasks"
)

// Status is the outcome of a single doctor check or the overall report.
type Status string

const (
	StatusPass    Status = "pass"
	StatusWarning Status = "warning"
	StatusFail    Status = "fail"
)

// AccessMode is a bitmask of filesystem permissions tested by Options.Access.
type AccessMode uint32

const (
	AccessRead AccessMode = 1 << iota
	AccessWrite
	AccessExec
)

// Check describes the result of one independent install health check.
type Check struct {
	ID      string `json:"id"`
	Status  Status `json:"status"`
	Message string `json:"message"`
	Fix     string `json:"fix,omitempty"`
}

// Counts tallies checks by status.
type Counts struct {
	Pass    int `json:"pass"`
	Warning int `json:"warning"`
	Fail    int `json:"fail"`
}

// Report is the complete result of an outpost doctor run.
type Report struct {
	OK     bool    `json:"ok"`
	Status Status  `json:"status"`
	Counts Counts  `json:"counts"`
	Checks []Check `json:"checks"`
}

// HasFailures reports whether at least one check failed.
func (r Report) HasFailures() bool {
	return r.Counts.Fail > 0
}

// WriteText writes one human-readable line per check with status, message, and
// actionable fix (when present).
func (r Report) WriteText(w io.Writer) error {
	for _, c := range r.Checks {
		msg := oneLine(c.Message)
		fix := oneLine(c.Fix)
		var err error
		if fix != "" {
			_, err = fmt.Fprintf(w, "[%s] %s: %s — Fix: %s\n", c.Status, c.ID, msg, fix)
		} else {
			_, err = fmt.Fprintf(w, "[%s] %s: %s\n", c.Status, c.ID, msg)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// WriteJSON encodes the report as formatted JSON.
func (r Report) WriteJSON(w io.Writer) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(r)
}

// Options configures Run and allows injecting host-dependent readers for tests.
type Options struct {
	// ConfigInput supplies Env and TOMLPath/TOMLBytes used to resolve Config
	// (and to merge SQLite operational settings when the database is readable).
	ConfigInput config.Input

	// Config optionally supplies a pre-resolved configuration directly (used in
	// unit tests; when non-nil, ConfigInput is not resolved).
	Config *config.Config

	// Clock supplies the current time for backup freshness checks.
	Clock clock.Clock

	// MigrationsFS overrides the embedded SQL migrations inspected for pending
	// migrations. Defaults to db.MigrationsFS().
	MigrationsFS fs.FS

	// Stat inspects filesystem metadata. Defaults to os.Stat.
	Stat func(path string) (fs.FileInfo, error)

	// Access verifies effective permissions on path. Defaults to unix.Faccessat(..., AT_EACCESS).
	Access func(path string, mode AccessMode) error

	// LookPath resolves optional media CLI executables and built-in AI helper
	// binaries on PATH. Defaults to exec.LookPath.
	LookPath system.LookPathFunc

	// GOOS overrides runtime.GOOS for media tool and built-in AI helper
	// capability detection.
	GOOS string

	// LoadX509KeyPair validates direct TLS cert/key pairs when configured.
	// Defaults to tls.LoadX509KeyPair.
	LoadX509KeyPair func(certFile, keyFile string) (tls.Certificate, error)

	// S3HTTPClient optionally overrides the HTTP client used by default S3 backend probes.
	S3HTTPClient *http.Client

	// LiveCheck enables the live network reachability probe against
	// OUTPOST_PUBLIC_URL (/api/v1/meta). Off by default so offline and
	// containerized doctor runs make no unexpected network calls.
	LiveCheck bool

	// PublicURLHTTPClient optionally overrides the HTTP client used by the
	// live OUTPOST_PUBLIC_URL reachability probe (used in tests with local
	// httptest servers). Supplying a non-nil client also enables the probe.
	PublicURLHTTPClient *http.Client

	// EmbeddingsNetwork supplies optional test DNS, dial, and root-CA hooks for
	// external embeddings probes and remote-host detection while preserving
	// Option B outbound destination enforcement.
	EmbeddingsNetwork outbound.Network

	// LatestBackup reads the newest backup archive from dataDir. Defaults to
	// backup.Latest(dataDir, backup.KindScheduled, backup.KindManual).
	LatestBackup func(dataDir string) (backup.Entry, bool, error)
}

// Run executes all independent install health checks against the configured
// Outpost Instance without modifying files, keys, or database state.
func Run(ctx context.Context, opts Options) Report {
	if ctx == nil {
		ctx = context.Background()
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	migrationsFS := opts.MigrationsFS
	if migrationsFS == nil {
		migrationsFS = db.MigrationsFS()
	}
	statFn := opts.Stat
	if statFn == nil {
		statFn = os.Stat
	}
	accessFn := opts.Access
	if accessFn == nil {
		accessFn = defaultAccess
	}
	lookPathFn := opts.LookPath
	if lookPathFn == nil {
		lookPathFn = exec.LookPath
	}
	goos := opts.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	loadKeyPairFn := opts.LoadX509KeyPair
	if loadKeyPairFn == nil {
		loadKeyPairFn = tls.LoadX509KeyPair
	}
	latestBackupFn := opts.LatestBackup
	if latestBackupFn == nil {
		latestBackupFn = func(dataDir string) (backup.Entry, bool, error) {
			return backup.Latest(dataDir, backup.KindScheduled, backup.KindManual)
		}
	}

	var checks []Check

	cfg := opts.Config
	if cfg == nil {
		var err error
		cfg, err = config.Resolve(opts.ConfigInput)
		if err != nil {
			checks = append(checks, Check{
				ID:      "config",
				Status:  StatusFail,
				Message: fmt.Sprintf("Configuration is invalid: %v", err),
				Fix:     "Fix the invalid environment variable or outpost.toml setting and re-run 'outpost doctor'.",
			})
			return buildReport(checks)
		}
	}

	// Open SQLite query-only. This leaves the journal mode alone, never
	// creates a missing database, and takes no lock, so doctor can run next
	// to a serving Instance.
	dbPath := filepath.Join(cfg.DataDir, "outpost.db")
	store, dbOpenErr := db.OpenReadOnly(ctx, dbPath)
	if store != nil {
		defer func() { _ = store.Close() }()

		// Merge the operational settings stored in SQLite, as serve does, so
		// storage and proxy settings saved in Admin are checked too.
		if opts.Config == nil {
			if dbSettings, err := store.LoadOperationalSettings(ctx); err == nil && len(dbSettings) > 0 {
				mergedInput := opts.ConfigInput
				mergedInput.DBSettings = dbSettings
				if mergedCfg, merr := config.Resolve(mergedInput); merr != nil {
					checks = append(checks, Check{
						ID:      "config",
						Status:  StatusFail,
						Message: fmt.Sprintf("Operational settings stored in SQLite are invalid: %v", merr),
						Fix:     "Override the invalid setting via environment or outpost.toml, or correct it in Admin settings.",
					})
				} else {
					cfg = mergedCfg
				}
			}
		}
	}

	// Load the Master Key ring once without auto-generating a missing file so
	// both the master_key check and read-only S3 backend probes can use it.
	var ring *crypto.KeyRing
	var ringErr error
	if keyPath := masterKeyPath(cfg); keyPath != "" {
		// Reading a FIFO or device would block every check after this one;
		// the key_file_permissions check reports the path itself.
		if info, err := os.Stat(keyPath); err == nil && !info.Mode().IsRegular() {
			ringErr = fmt.Errorf("Master Key file %s is not a regular file", keyPath)
		}
	}
	if ringErr == nil {
		ring, ringErr = crypto.LoadKeyRingWithAutoGenerate(cfg.MasterKey, cfg.MasterKeyFile, cfg.DataDir, false)
	}
	if ring != nil {
		defer ring.Zeroize()
	}

	// 1. Data directory permissions.
	checks = append(checks, checkDataDirPermissions(cfg.DataDir, statFn, accessFn))

	// 2. Key file permissions.
	checks = append(checks, checkKeyFilePermissions(cfg, statFn, accessFn))

	// 3. Database integrity and journal mode.
	checks = append(checks, checkDatabaseIntegrity(ctx, cfg.DataDir, dbPath, store, dbOpenErr))

	// 4. Pending migrations. The checks below read tables a pending
	// migration may add, so their fixes point at the migrations first.
	migrationsCheck := checkMigrations(ctx, store, dbOpenErr, migrationsFS)
	checks = append(checks, migrationsCheck)
	schemaCurrent := migrationsCheck.Status == StatusPass

	// 5. Tasks search index health (when outpost.db is open and Tasks tables exist).
	if tasksFTSCheck, ok := checkTasksFTSIndex(ctx, store, dbOpenErr, schemaCurrent); ok {
		checks = append(checks, tasksFTSCheck)
	}

	// 6. Master Key mode and unwrapping stored DEKs.
	cryptoSvc, masterKeyCheck := checkMasterKey(ctx, cfg, store, ring, ringErr, clk, schemaCurrent)
	checks = append(checks, masterKeyCheck)

	// 7. Master Key file location (warning only, never failure).
	checks = append(checks, checkMasterKeyLocation(cfg))

	// 8. Storage Backends reachable and writable (one check per backend).
	checks = append(checks, checkStorageBackends(ctx, cfg, store, cryptoSvc, clk, opts.S3HTTPClient, schemaCurrent)...)

	// 9. Optional media tools (warning only, never failure).
	checks = append(checks, checkMediaTools(goos, lookPathFn))

	// 10. Semantic search embeddings readiness (disabled, built-in static checks,
	// or external Option B outbound policy + remote privacy warning + live probe).
	checks = append(checks, checkEmbeddings(ctx, cfg, store, cryptoSvc, schemaCurrent, goos, lookPathFn, statFn, accessFn, opts.EmbeddingsNetwork))

	// 11. Public URL, HTTPS enforcement, and reverse-proxy/TLS consistency
	// (always runs regardless of whether MCP is enabled).
	publicURLCheck, publicURLState := checkPublicURLAndProxy(cfg, loadKeyPairFn, clk.Now())
	checks = append(checks, publicURLCheck)

	// 11b. MCP transport HTTPS check (only when MCP is enabled).
	if mcpCheck, ok := checkMCPTransport(cfg, publicURLState); ok {
		checks = append(checks, mcpCheck)
	}

	// 11c. Optional live HTTPS reachability and proxy-trust probe.
	if opts.LiveCheck || opts.PublicURLHTTPClient != nil {
		checks = append(checks, checkLiveHTTPSReachability(ctx, cfg, opts.PublicURLHTTPClient))
	}

	// 12. Age of newest backup against the schedule.
	checks = append(checks, checkBackupFreshness(ctx, cfg, store, schemaCurrent, clk, latestBackupFn))

	return buildReport(checks)
}

func buildReport(checks []Check) Report {
	if checks == nil {
		checks = []Check{}
	}
	var counts Counts
	worst := StatusPass
	for _, c := range checks {
		switch c.Status {
		case StatusFail:
			counts.Fail++
			worst = StatusFail
		case StatusWarning:
			counts.Warning++
			if worst == StatusPass {
				worst = StatusWarning
			}
		default:
			counts.Pass++
		}
	}
	return Report{
		OK:     counts.Fail == 0,
		Status: worst,
		Counts: counts,
		Checks: checks,
	}
}

func defaultAccess(path string, mode AccessMode) error {
	var mask uint32
	if mode&AccessRead != 0 {
		mask |= unix.R_OK
	}
	if mode&AccessWrite != 0 {
		mask |= unix.W_OK
	}
	if mode&AccessExec != 0 {
		mask |= unix.X_OK
	}
	return unix.Faccessat(unix.AT_FDCWD, path, mask, unix.AT_EACCESS)
}

// masterKeyPath is the file the key ring is read from, or "" when the Master
// Key comes from OUTPOST_MASTER_KEY.
func masterKeyPath(cfg *config.Config) string {
	switch {
	case strings.TrimSpace(cfg.MasterKey) != "":
		return ""
	case strings.TrimSpace(cfg.MasterKeyFile) != "":
		return cfg.MasterKeyFile
	default:
		return filepath.Join(cfg.DataDir, crypto.AutoGeneratedKeyFileName)
	}
}

// dbFix is the fix for a check that could not read what it needs from
// SQLite: pending migrations come first, a damaged database second.
func dbFix(schemaCurrent bool) string {
	if !schemaCurrent {
		return "Resolve the database_integrity and migrations results first (start Outpost to apply pending migrations), then re-run 'outpost doctor'."
	}
	return "Check database integrity and re-run 'outpost doctor'."
}

func checkDataDirPermissions(dataDir string, statFn func(string) (fs.FileInfo, error), accessFn func(string, AccessMode) error) Check {
	const id = "data_dir_permissions"
	info, err := statFn(dataDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Data directory %s does not exist", dataDir),
				Fix:     fmt.Sprintf("Create the directory (mkdir -p %s && chmod 0700 %s) or check OUTPOST_DATA_DIR.", dataDir, dataDir),
			}
		}
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Cannot inspect data directory %s: %v", dataDir, err),
			Fix:     fmt.Sprintf("Check mount status and permissions on %s and its parent directories.", dataDir),
		}
	}
	if !info.IsDir() {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Data directory path %s is not a directory", dataDir),
			Fix:     "Point OUTPOST_DATA_DIR to a directory, not a file.",
		}
	}
	if err := accessFn(dataDir, AccessRead|AccessWrite|AccessExec); err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Data directory %s is not readable and writable by the current user", dataDir),
			Fix:     fmt.Sprintf("Grant ownership and read/write/execute permissions to the Outpost user (for example: chmod 0700 %s).", dataDir),
		}
	}

	perm := info.Mode().Perm()
	if perm&0o002 != 0 {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Data directory %s is world-writable (%04o)", dataDir, perm),
			Fix:     fmt.Sprintf("Remove world permissions on the data directory: chmod 0700 %s.", dataDir),
		}
	}
	if perm&0o005 != 0 {
		return Check{
			ID:      id,
			Status:  StatusWarning,
			Message: fmt.Sprintf("Data directory %s is world-accessible (%04o)", dataDir, perm),
			Fix:     fmt.Sprintf("Tighten permissions so other local users cannot inspect data files: chmod 0700 %s.", dataDir),
		}
	}

	return Check{
		ID:      id,
		Status:  StatusPass,
		Message: fmt.Sprintf("Data directory %s is writable with safe permissions (%04o)", dataDir, perm),
	}
}

func checkKeyFilePermissions(cfg *config.Config, statFn func(string) (fs.FileInfo, error), accessFn func(string, AccessMode) error) Check {
	const id = "key_file_permissions"

	type fileTarget struct {
		label          string
		path           string
		required       bool
		allowGroupRead bool
		missingWarnMsg string
		missingWarnFix string
		missingFailFix string
	}

	var targets []fileTarget
	switch {
	case strings.TrimSpace(cfg.MasterKey) != "":
		// Supplied via env/config; no Master Key file on disk required.
	case strings.TrimSpace(cfg.MasterKeyFile) != "":
		targets = append(targets, fileTarget{
			label:          "Master Key file",
			path:           cfg.MasterKeyFile,
			required:       true,
			allowGroupRead: false,
			missingFailFix: fmt.Sprintf("Create or restore %s with mode 0600, or update OUTPOST_MASTER_KEY_FILE.", cfg.MasterKeyFile),
		})
	default:
		autoPath := filepath.Join(cfg.DataDir, crypto.AutoGeneratedKeyFileName)
		targets = append(targets, fileTarget{
			label:          "Master Key file",
			path:           autoPath,
			required:       false,
			allowGroupRead: false,
			missingWarnMsg: fmt.Sprintf("Auto-generated Master Key file %s does not exist yet", autoPath),
			missingWarnFix: fmt.Sprintf("Start Outpost once to generate %s, restore it from backup, or set OUTPOST_MASTER_KEY / OUTPOST_MASTER_KEY_FILE.", autoPath),
		})
	}

	if strings.TrimSpace(cfg.TLSKeyFile) != "" {
		targets = append(targets, fileTarget{
			label:          "TLS key file",
			path:           cfg.TLSKeyFile,
			required:       true,
			allowGroupRead: true,
			missingFailFix: fmt.Sprintf("Ensure %s exists and is readable by the Outpost user (mode 0600).", cfg.TLSKeyFile),
		})
	}

	if len(targets) == 0 {
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: "No key files on disk require permission checks (Master Key supplied via environment/config)",
		}
	}

	worst := StatusPass
	var messages []string
	var fixes []string
	var passed []string

	record := func(st Status, msg, fix string) {
		if st == StatusFail || (st == StatusWarning && worst == StatusPass) {
			worst = st
		}
		messages = append(messages, msg)
		if fix != "" {
			fixes = append(fixes, fix)
		}
	}

	for _, t := range targets {
		info, err := statFn(t.path)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				if !t.required {
					record(StatusWarning, t.missingWarnMsg, t.missingWarnFix)
					continue
				}
				record(StatusFail, fmt.Sprintf("%s %s does not exist", t.label, t.path), t.missingFailFix)
				continue
			}
			record(StatusFail, fmt.Sprintf("Cannot inspect %s %s: %v", t.label, t.path, err), fmt.Sprintf("Check permissions and path for %s.", t.path))
			continue
		}
		if !info.Mode().IsRegular() {
			record(StatusFail, fmt.Sprintf("%s %s is not a regular file", t.label, t.path), fmt.Sprintf("Point configuration to a regular key file at %s.", t.path))
			continue
		}
		if err := accessFn(t.path, AccessRead); err != nil {
			record(StatusFail, fmt.Sprintf("%s %s is not readable by the current user", t.label, t.path), fmt.Sprintf("Grant read permission to the Outpost user (chmod 0600 %s).", t.path))
			continue
		}

		perm := info.Mode().Perm()
		if t.allowGroupRead {
			if perm&0o027 != 0 {
				record(StatusFail,
					fmt.Sprintf("%s %s has overly broad permissions (%04o)", t.label, t.path, perm),
					fmt.Sprintf("Restrict permissions on %s: chmod 0600 %s.", t.path, t.path),
				)
				continue
			}
			if perm&0o040 != 0 {
				record(StatusWarning,
					fmt.Sprintf("%s %s is group-readable (%04o)", t.label, t.path, perm),
					fmt.Sprintf("Restrict %s to owner-only if not shared with a certificate group: chmod 0600 %s.", t.path, t.path),
				)
				continue
			}
		} else if perm&0o077 != 0 {
			record(StatusFail,
				fmt.Sprintf("%s %s has overly broad permissions (%04o; expected 0600 or 0400)", t.label, t.path, perm),
				fmt.Sprintf("Restrict permissions to owner-only: chmod 0600 %s.", t.path),
			)
			continue
		}

		passed = append(passed, fmt.Sprintf("%s (%04o)", t.path, perm))
	}

	if worst == StatusPass {
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: fmt.Sprintf("Key file permissions are restrictive: %s", strings.Join(passed, ", ")),
		}
	}
	return Check{
		ID:      id,
		Status:  worst,
		Message: strings.Join(messages, "; "),
		Fix:     strings.Join(fixes, " "),
	}
}

func checkDatabaseIntegrity(ctx context.Context, dataDir, dbPath string, store *db.Store, openErr error) Check {
	const id = "database_integrity"
	// Whatever is at outpost.db during an unfinished restore is not the
	// Instance's database, and starting Outpost would not help.
	var interrupted *backup.InterruptedRestoreError
	if err := backup.CheckNoInterruptedRestore(dataDir); errors.As(err, &interrupted) {
		return Check{ID: id, Status: StatusFail, Message: interrupted.Summary(), Fix: interrupted.Fix()}
	} else if err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Cannot read the restore record: %s", oneLine(err.Error())),
			Fix:     fmt.Sprintf("Check that %s is readable by the Outpost user.", backup.RestoreIntentPath(dataDir)),
		}
	}
	if openErr != nil {
		if errors.Is(openErr, os.ErrNotExist) {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Database file %s does not exist", dbPath),
				Fix:     "Start Outpost once to initialize the database, restore a backup with 'outpost restore <archive>', or check OUTPOST_DATA_DIR.",
			}
		}
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Cannot open database %s: %s", dbPath, oneLine(openErr.Error())),
			Fix:     "Check that the file is a readable SQLite database; if it is damaged, stop Outpost and restore a verified backup with 'outpost restore <archive>'.",
		}
	}
	conn := store.Reader()

	// integrity_check also cross-checks every index against its table, which
	// quick_check skips. It reads the whole file, and doctor is run by hand.
	rows, err := conn.QueryContext(ctx, "PRAGMA integrity_check;")
	if err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("SQLite integrity check failed: %v", err),
			Fix:     "Stop Outpost and restore from a verified backup with 'outpost restore <archive>'.",
		}
	}
	defer rows.Close()

	var problems []string
	var rowCount int
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Failed to read SQLite integrity check result: %v", err),
				Fix:     "Stop Outpost and restore from a verified backup with 'outpost restore <archive>'.",
			}
		}
		rowCount++
		if line != "ok" {
			problems = append(problems, line)
		}
	}
	if err := rows.Err(); err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("SQLite integrity check failed: %v", err),
			Fix:     "Stop Outpost and restore from a verified backup with 'outpost restore <archive>'.",
		}
	}
	if rowCount == 0 || len(problems) > 0 {
		detail := "integrity_check returned no rows"
		if len(problems) > 0 {
			if len(problems) > 3 {
				problems = append(problems[:3], fmt.Sprintf("... (%d total issues)", len(problems)))
			}
			detail = strings.Join(problems, "; ")
		}
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("SQLite integrity check failed: %s", detail),
			Fix:     "Stop Outpost and restore from a verified backup with 'outpost restore <archive>'.",
		}
	}

	var journalMode string
	if err := conn.QueryRowContext(ctx, "PRAGMA journal_mode;").Scan(&journalMode); err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Failed to read SQLite journal_mode: %v", err),
			Fix:     "Verify the database is readable and restart Outpost.",
		}
	}
	if !strings.EqualFold(strings.TrimSpace(journalMode), "wal") {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Database passed integrity check, but journal_mode is %q instead of \"wal\"", journalMode),
			Fix:     fmt.Sprintf("Switch the database to WAL mode (sqlite3 %s \"PRAGMA journal_mode=WAL;\") or restart Outpost on a filesystem that supports SQLite WAL locking.", dbPath),
		}
	}

	return Check{
		ID:      id,
		Status:  StatusPass,
		Message: "SQLite integrity check passed (journal_mode=wal)",
	}
}

func checkMigrations(ctx context.Context, store *db.Store, openErr error, migrationsFS fs.FS) Check {
	const id = "migrations"
	if openErr != nil || store == nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: "Cannot check migrations because the database could not be opened",
			Fix:     "Resolve the database_integrity failure first and re-run 'outpost doctor'.",
		}
	}
	conn := store.Reader()

	known, err := listKnownMigrations(migrationsFS)
	if err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Failed to inspect embedded migrations: %v", err),
			Fix:     "Reinstall or rebuild the Outpost binary.",
		}
	}
	var maxKnown int64
	if len(known) > 0 {
		maxKnown = known[len(known)-1]
	}

	var tableExists int
	err = conn.QueryRowContext(ctx,
		"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'",
	).Scan(&tableExists)
	if errors.Is(err, sql.ErrNoRows) {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("%d pending database migration(s) (database has not been migrated yet; latest version %d)", len(known), maxKnown),
			Fix:     "Start Outpost ('outpost serve') to initialize the schema and apply pending migrations.",
		}
	}
	if err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Failed to query migration table: %v", err),
			Fix:     "Check database integrity and re-run 'outpost doctor'.",
		}
	}

	rows, err := conn.QueryContext(ctx, "SELECT version_id FROM goose_db_version WHERE is_applied != 0")
	if err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Failed to read applied migrations: %v", err),
			Fix:     "Check database integrity and re-run 'outpost doctor'.",
		}
	}
	defer rows.Close()

	applied := make(map[int64]bool, len(known))
	var maxApplied int64
	for rows.Next() {
		var ver int64
		if err := rows.Scan(&ver); err != nil {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Failed to scan applied migration version: %v", err),
				Fix:     "Check database integrity and re-run 'outpost doctor'.",
			}
		}
		if ver <= 0 {
			continue
		}
		applied[ver] = true
		if ver > maxApplied {
			maxApplied = ver
		}
	}
	if err := rows.Err(); err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Failed to read applied migrations: %v", err),
			Fix:     "Check database integrity and re-run 'outpost doctor'.",
		}
	}

	if maxApplied > maxKnown {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Database schema version %d is newer than this Outpost binary supports (%d)", maxApplied, maxKnown),
			Fix:     fmt.Sprintf("Upgrade Outpost to a release that supports schema version %d.", maxApplied),
		}
	}

	pending := 0
	for _, v := range known {
		if !applied[v] {
			pending++
		}
	}
	if pending > 0 {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("%d pending database migration(s) (current version %d, latest %d)", pending, maxApplied, maxKnown),
			Fix:     "Start or restart Outpost ('outpost serve') to back up the database and apply pending migrations.",
		}
	}

	return Check{
		ID:      id,
		Status:  StatusPass,
		Message: fmt.Sprintf("Database schema is up to date (version %d)", maxApplied),
	}
}

const tasksFTSReindexFix = "Run 'outpost search reindex --pillar tasks' to rebuild the Tasks search index."

func checkTasksFTSIndex(ctx context.Context, store *db.Store, openErr error, schemaCurrent bool) (Check, bool) {
	const id = "tasks_fts_index"
	if openErr != nil || store == nil {
		return Check{}, false
	}

	var tasksTable int
	err := store.Reader().QueryRowContext(ctx,
		"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'",
	).Scan(&tasksTable)
	if err != nil {
		// Either the tasks table has not been created yet (ErrNoRows) or the
		// database itself cannot be queried (already reported by database_integrity).
		return Check{}, false
	}
	if !schemaCurrent {
		var ftsTables int
		if err := store.Reader().QueryRowContext(ctx,
			"SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('tasks_fts', 'tasks_fts_entries')",
		).Scan(&ftsTables); err != nil || ftsTables < 2 {
			// Pending migrations have not yet created tasks_fts / tasks_fts_entries;
			// the migrations check already tells the operator to apply them first.
			return Check{}, false
		}
	}

	var taskCount, ftsCount, entryCount int64
	err = store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM tasks`).Scan(&taskCount); err != nil {
			return fmt.Errorf("count tasks: %w", err)
		}
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM tasks_fts`).Scan(&ftsCount); err != nil {
			return fmt.Errorf("count tasks_fts: %w", err)
		}
		// Exercise the FTS5 inverted index read-only so corrupted shadow
		// segments fail even when row counts appear intact.
		var probe int64
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM tasks_fts WHERE tasks_fts MATCH 'ws*'`).Scan(&probe); err != nil {
			return fmt.Errorf("query tasks_fts: %w", err)
		}
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM tasks_fts_entries`).Scan(&entryCount); err != nil {
			return fmt.Errorf("count tasks_fts_entries: %w", err)
		}
		return nil
	})
	if err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Tasks search index is unreadable: %s", oneLine(err.Error())),
			Fix:     tasksFTSReindexFix,
		}, true
	}

	if ftsCount != taskCount || entryCount != taskCount {
		return Check{
			ID:      id,
			Status:  StatusWarning,
			Message: fmt.Sprintf("Tasks search index row counts drifted (%d tasks, %d indexed in tasks_fts, %d mapping entries)", taskCount, ftsCount, entryCount),
			Fix:     tasksFTSReindexFix,
		}, true
	}

	unit := "tasks"
	if ftsCount == 1 {
		unit = "task"
	}
	return Check{
		ID:      id,
		Status:  StatusPass,
		Message: fmt.Sprintf("Tasks search index is healthy (%d indexed %s)", ftsCount, unit),
	}, true
}

func listKnownMigrations(migrationsFS fs.FS) ([]int64, error) {
	entries, err := fs.ReadDir(migrationsFS, ".")
	if err != nil {
		return nil, err
	}
	versions := make([]int64, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sql") {
			continue
		}
		prefix, _, ok := strings.Cut(strings.TrimSuffix(entry.Name(), ".sql"), "_")
		if !ok || prefix == "" {
			continue
		}
		v, err := strconv.ParseInt(prefix, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("parse migration version from %q: %w", entry.Name(), err)
		}
		versions = append(versions, v)
	}
	slices.Sort(versions)
	return slices.Compact(versions), nil
}

// checkMasterKey loads nothing itself: ring is the Master Key ring Run loaded
// without auto-generating a missing file. It unwraps every stored DEK and
// returns the crypto service so the storage check can decrypt S3 credentials.
func checkMasterKey(ctx context.Context, cfg *config.Config, store *db.Store, ring *crypto.KeyRing, ringErr error, clk clock.Clock, schemaCurrent bool) (*crypto.Service, Check) {
	const id = "master_key"

	modeDesc := masterKeyModeDescription(cfg)
	if ringErr != nil {
		fix := fmt.Sprintf("Restore %s or configure OUTPOST_MASTER_KEY / OUTPOST_MASTER_KEY_FILE (if it is permanently lost, run 'outpost keys reset-unreadable --confirm').", filepath.Join(cfg.DataDir, crypto.AutoGeneratedKeyFileName))
		if errors.Is(ringErr, crypto.ErrInvalidMasterKey) {
			fix = "Fix the Master Key format (base64 32-byte key, 64-char hex, or '<key_id>:<base64>')."
		} else if strings.TrimSpace(cfg.MasterKeyFile) != "" {
			fix = fmt.Sprintf("Create or restore OUTPOST_MASTER_KEY_FILE (%s) with valid key material, or update the setting.", cfg.MasterKeyFile)
		}
		return nil, Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Master Key (%s) could not be loaded: %s", modeDesc, sanitizeMasterKeyError(ringErr)),
			Fix:     fix,
		}
	}

	if store == nil {
		return nil, Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Master Key loaded (%s, primary %s), but stored encryption keys could not be verified because the database could not be opened", modeDesc, ring.PrimaryKeyID()),
			Fix:     "Resolve the database_integrity failure first and re-run 'outpost doctor'.",
		}
	}

	svc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		return nil, Check{ID: id, Status: StatusFail, Message: fmt.Sprintf("Master Key could not be used: %v", err), Fix: dbFix(schemaCurrent)}
	}

	if err := svc.VerifyStoredDEKs(ctx); err != nil {
		if !errors.Is(err, crypto.ErrMasterKeyMismatch) {
			return svc, Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Master Key loaded (%s, primary %s), but stored encryption keys could not be read: %s", modeDesc, ring.PrimaryKeyID(), oneLine(err.Error())),
				Fix:     dbFix(schemaCurrent),
			}
		}
		// The mismatch error names the owner and key_id it could not unwrap;
		// no key material appears in it.
		return svc, Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Master Key (%s, primary %s) does not unwrap the stored encryption keys: %s", modeDesc, ring.PrimaryKeyID(), mismatchDetail(err)),
			Fix:     fmt.Sprintf("Configure the original Master Key in OUTPOST_MASTER_KEY, OUTPOST_MASTER_KEY_FILE or %s; if it is permanently lost, stop Outpost and run 'outpost keys reset-unreadable --confirm'.", filepath.Join(cfg.DataDir, crypto.AutoGeneratedKeyFileName)),
		}
	}

	if ring.AutoGenerated() {
		notice, err := svc.MasterKeyBackupNotice(ctx)
		if err != nil {
			return svc, Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Could not read whether the Master Key backup was confirmed: %s", oneLine(err.Error())),
				Fix:     dbFix(schemaCurrent),
			}
		}
		if !notice.Confirmed {
			return svc, Check{
				ID:      id,
				Status:  StatusWarning,
				Message: fmt.Sprintf("Using auto-generated Master Key file %s (primary %s); it unwraps every stored key, but its backup has not been confirmed", ring.FilePath(), ring.PrimaryKeyID()),
				Fix:     fmt.Sprintf("Copy %s somewhere safe, apart from database backups, and confirm it in Admin -> System, or set OUTPOST_MASTER_KEY / OUTPOST_MASTER_KEY_FILE.", ring.FilePath()),
			}
		}
		return svc, Check{
			ID:      id,
			Status:  StatusPass,
			Message: fmt.Sprintf("Using auto-generated Master Key file %s (primary %s, backup confirmed); it unwraps every stored key", ring.FilePath(), ring.PrimaryKeyID()),
		}
	}

	return svc, Check{
		ID:      id,
		Status:  StatusPass,
		Message: fmt.Sprintf("Master Key loaded from %s (primary %s); it unwraps every stored key", modeDesc, ring.PrimaryKeyID()),
	}
}

const maxSymlinkHops = 40

// checkMasterKeyLocation warns when an on-disk Master Key file resolves inside
// OUTPOST_DATA_DIR (comparing symlink-resolved canonical paths; hard links and
// bind mounts are not inspected), without moving or modifying any file and
// without failing the overall doctor run.
func checkMasterKeyLocation(cfg *config.Config) Check {
	const id = "master_key_location"

	if strings.TrimSpace(cfg.MasterKey) != "" {
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: "Master Key is supplied via environment/config (not stored inside the data directory)",
		}
	}

	keyPath := masterKeyPath(cfg)
	canonDataDir, err := canonicalizePath(cfg.DataDir)
	if err != nil {
		return Check{
			ID:      id,
			Status:  StatusWarning,
			Message: fmt.Sprintf("Could not resolve data directory %s to verify Master Key location: %s", cfg.DataDir, oneLine(err.Error())),
			Fix:     fmt.Sprintf("Check permissions and symlinks on %s so Outpost can resolve it, and ensure the Master Key file sits outside OUTPOST_DATA_DIR.", cfg.DataDir),
		}
	}
	canonKeyPath, err := canonicalizePath(keyPath)
	if err != nil {
		return Check{
			ID:      id,
			Status:  StatusWarning,
			Message: fmt.Sprintf("Could not resolve Master Key file %s to verify its location: %s", keyPath, oneLine(err.Error())),
			Fix:     fmt.Sprintf("Check permissions and symlinks on %s so Outpost can resolve it, and ensure the key file sits outside %s.", keyPath, cfg.DataDir),
		}
	}

	if pathWithinDir(canonDataDir, canonKeyPath) {
		detail := fmt.Sprintf("Master Key file %s is stored inside OUTPOST_DATA_DIR (%s)", keyPath, cfg.DataDir)
		if filepath.Clean(keyPath) != canonKeyPath {
			detail = fmt.Sprintf("Master Key file %s (resolves to %s) is stored inside OUTPOST_DATA_DIR (%s)", keyPath, canonKeyPath, cfg.DataDir)
		}
		return Check{
			ID:      id,
			Status:  StatusWarning,
			Message: detail + "; backing up the data directory could bundle the key with encrypted database secrets",
			Fix:     fmt.Sprintf("Move the Master Key file outside %s (for example /etc/outpost/master.key with mode 0600, or /run/secrets/outpost_master_key in Docker), set OUTPOST_MASTER_KEY_FILE to the new path, and restart Outpost.", cfg.DataDir),
		}
	}

	return Check{
		ID:      id,
		Status:  StatusPass,
		Message: fmt.Sprintf("Master Key file %s is stored outside OUTPOST_DATA_DIR (%s)", keyPath, cfg.DataDir),
	}
}

// canonicalizePath returns an absolute, cleaned path with symlinks resolved
// through the deepest existing ancestor (and through dangling symlinks) so
// paths under symlinked parents (such as /var -> /private/var on macOS) or
// not-yet-created key files still compare canonically.
func canonicalizePath(path string) (string, error) {
	if strings.TrimSpace(path) == "" {
		return "", errors.New("path is empty")
	}

	// Prepend cwd without cleaning ".." first so EvalSymlinks resolves symlinks
	// before applying "..", matching OS path resolution.
	raw := path
	if !filepath.IsAbs(raw) {
		wd, err := os.Getwd()
		if err != nil {
			return "", err
		}
		raw = wd + string(filepath.Separator) + raw
	}
	if resolved, err := filepath.EvalSymlinks(raw); err == nil {
		return filepath.Clean(resolved), nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}

	abs := filepath.Clean(raw)
	for hops := 0; hops <= maxSymlinkHops; hops++ {
		if resolved, err := filepath.EvalSymlinks(abs); err == nil {
			return filepath.Clean(resolved), nil
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}

		cur := abs
		var missing []string
		for {
			if target, rerr := os.Readlink(cur); rerr == nil {
				if hops == maxSymlinkHops {
					return "", fmt.Errorf("too many levels of symbolic links resolving %s", path)
				}
				if !filepath.IsAbs(target) {
					dir := filepath.Dir(cur)
					if resolvedDir, derr := filepath.EvalSymlinks(dir); derr == nil {
						dir = resolvedDir
					}
					target = filepath.Join(dir, target)
				}
				slices.Reverse(missing)
				parts := append([]string{target}, missing...)
				abs = filepath.Clean(filepath.Join(parts...))
				break
			}

			parent := filepath.Dir(cur)
			if parent == cur {
				return filepath.Clean(abs), nil
			}
			missing = append(missing, filepath.Base(cur))
			cur = parent

			if resolved, err := filepath.EvalSymlinks(cur); err == nil {
				slices.Reverse(missing)
				parts := append([]string{resolved}, missing...)
				return filepath.Clean(filepath.Join(parts...)), nil
			} else if !errors.Is(err, os.ErrNotExist) {
				return "", err
			}
		}
	}
	return "", fmt.Errorf("too many levels of symbolic links resolving %s", path)
}

// pathWithinDir reports whether target is equal to dir or located inside dir.
// Both paths must be cleaned and canonicalized.
func pathWithinDir(dir, target string) bool {
	rel, err := filepath.Rel(dir, target)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// mismatchDetail keeps the part of VerifyStoredDEKs' error that names the
// owner and key_id, and drops its long recovery text, which the fix covers.
func mismatchDetail(err error) string {
	msg := oneLine(err.Error())
	if i := strings.Index(msg, ": failed to unwrap DEK for "); i >= 0 {
		msg = msg[i+2:]
	}
	if i := strings.Index(msg, "; ensure "); i >= 0 {
		msg = msg[:i]
	}
	return msg
}

func masterKeyModeDescription(cfg *config.Config) string {
	switch {
	case strings.TrimSpace(cfg.MasterKey) != "":
		return "environment/config"
	case strings.TrimSpace(cfg.MasterKeyFile) != "":
		return fmt.Sprintf("key file %s", cfg.MasterKeyFile)
	default:
		return fmt.Sprintf("auto-generated file %s", filepath.Join(cfg.DataDir, crypto.AutoGeneratedKeyFileName))
	}
}

func sanitizeMasterKeyError(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, crypto.ErrMissingMasterKey) {
		return "Master Key file is missing"
	}
	if errors.Is(err, crypto.ErrInvalidMasterKey) {
		return "invalid Master Key material"
	}
	if errors.Is(err, os.ErrNotExist) {
		return "key file does not exist"
	}
	if errors.Is(err, os.ErrPermission) {
		return "permission denied reading key file"
	}
	return oneLine(err.Error())
}

func checkStorageBackends(
	ctx context.Context,
	cfg *config.Config,
	store *db.Store,
	cryptoSvc *crypto.Service,
	clk clock.Clock,
	s3HTTPClient *http.Client,
	schemaCurrent bool,
) []Check {
	if store == nil {
		return []Check{{
			ID:      "storage_backends",
			Status:  StatusFail,
			Message: "Cannot list Storage Backends because the database could not be opened",
			Fix:     "Resolve the database_integrity failure first and re-run 'outpost doctor'.",
		}}
	}
	probes, err := drive.ProbeStorageBackends(ctx, drive.Options{
		Config:       cfg,
		Store:        store,
		Crypto:       cryptoSvc,
		Clock:        clk,
		S3HTTPClient: s3HTTPClient,
	})
	if err != nil {
		fix := "Check the storage settings (storage.backend, storage.local_root, Workspace storage overrides and S3 settings) and re-run 'outpost doctor'."
		if !schemaCurrent {
			fix = dbFix(false)
		}
		return []Check{{
			ID:      "storage_backends",
			Status:  StatusFail,
			Message: fmt.Sprintf("Failed to read the Storage Backend settings: %s", oneLine(err.Error())),
			Fix:     fix,
		}}
	}
	if len(probes) == 0 {
		return []Check{{
			ID:      "storage_backends",
			Status:  StatusFail,
			Message: "No Storage Backends found to check",
			Fix:     "Configure a local or S3 Storage Backend and re-run 'outpost doctor'.",
		}}
	}

	out := make([]Check, 0, len(probes))
	for _, p := range probes {
		checkID := "storage_backend:" + p.ID
		label := p.Name
		if p.Target != "" {
			label = fmt.Sprintf("%s (%s)", p.Name, p.Target)
		}
		switch {
		case !p.Reachable:
			detail := p.Detail
			if detail == "" {
				detail = "unreachable"
			}
			fix := fmt.Sprintf("Ensure %s exists, is mounted, and is readable and writable by the Outpost user.", p.Target)
			if p.Kind == drive.StorageBackendS3 {
				fix = fmt.Sprintf("Check S3 endpoint, bucket, credentials, and network access for %s.", p.Target)
			}
			out = append(out, Check{
				ID:      checkID,
				Status:  StatusFail,
				Message: fmt.Sprintf("%s is unreachable: %s", label, detail),
				Fix:     fix,
			})
		case !p.Writable:
			detail := p.Detail
			if detail == "" {
				detail = "read-only"
			}
			if p.Kind == drive.StorageBackendS3 && p.Scope == "workspace" {
				out = append(out, Check{
					ID:      checkID,
					Status:  StatusWarning,
					Message: fmt.Sprintf("%s is reachable but read-only (%s)", label, detail),
					Fix:     "Grant write permissions on this Workspace's S3 override in Admin -> Users if writes should be allowed.",
				})
				continue
			}
			fix := fmt.Sprintf("Grant write permission on %s to the Outpost user or remount read-write.", p.Target)
			if p.Kind == drive.StorageBackendS3 {
				fix = fmt.Sprintf("Grant PutObject and DeleteObject permissions on %s for the configured S3 credentials.", p.Target)
			}
			out = append(out, Check{
				ID:      checkID,
				Status:  StatusFail,
				Message: fmt.Sprintf("%s is reachable but not writable (%s)", label, detail),
				Fix:     fix,
			})
		case p.Kind == drive.StorageBackendS3:
			// The probe lists the bucket and writes nothing, so doctor
			// never adds objects to a bucket a running Instance uses.
			out = append(out, Check{
				ID:      checkID,
				Status:  StatusPass,
				Message: fmt.Sprintf("%s is reachable and its bucket can be listed; doctor does not test writes", label),
			})
		default:
			out = append(out, Check{
				ID:      checkID,
				Status:  StatusPass,
				Message: fmt.Sprintf("%s is reachable and writable", label),
			})
		}
	}
	return out
}

func checkMediaTools(goos string, lookPath system.LookPathFunc) Check {
	const id = "media_tools"
	tools := system.DetectMediaTools(goos, lookPath)

	var active, unavailable []string
	for _, t := range tools {
		if t.Found && t.Active {
			active = append(active, t.Name)
			continue
		}
		if !t.Found {
			unavailable = append(unavailable, fmt.Sprintf("%s (not found)", t.Name))
		} else {
			unavailable = append(unavailable, fmt.Sprintf("%s (inactive)", t.Name))
		}
	}

	if len(unavailable) == 0 {
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: fmt.Sprintf("All optional media tools active: %s", strings.Join(active, ", ")),
		}
	}

	var msg string
	if len(active) > 0 {
		msg = fmt.Sprintf("Optional media tools active: %s; unavailable: %s", strings.Join(active, ", "), strings.Join(unavailable, ", "))
	} else {
		msg = fmt.Sprintf("Optional media tools unavailable: %s", strings.Join(unavailable, ", "))
	}

	fix := "Install missing optional packages (ffmpeg, libvips-tools, poppler-utils) or use the official Outpost Docker image for full media previews and PDF text search."
	if goos != "linux" {
		fix = fmt.Sprintf("Isolated media previews require Linux with prlimit (running on %s); core Outpost features work without them, or run the official Docker image on Linux.", goos)
	} else if _, err := lookPath("prlimit"); err != nil {
		fix = "Install util-linux (prlimit) along with ffmpeg, libvips-tools, and poppler-utils, or use the official Outpost Docker image."
	}

	// Missing optional media tools are always a warning, never a failure.
	return Check{
		ID:      id,
		Status:  StatusWarning,
		Message: msg,
		Fix:     fix,
	}
}

type publicURLCheckState struct {
	hasDirectTLS      bool
	hasTrustedProxies bool
	transportInvalid  bool
}

func effectiveHTTPSEnforcement(cfg *config.Config) string {
	if cfg != nil && strings.TrimSpace(cfg.HTTPSEnforcement) != "" {
		return cfg.HTTPSEnforcement
	}
	return config.HTTPSEnforcementWarn
}

func resolveTrustedProxyPrefixes(cfg *config.Config) ([]netip.Prefix, error) {
	if cfg == nil || len(cfg.TrustedProxies) == 0 {
		return nil, nil
	}
	parsed := make([]netip.Prefix, 0, len(cfg.TrustedProxies))
	for _, raw := range cfg.TrustedProxies {
		entry := strings.TrimSpace(raw)
		if entry == "" {
			return nil, errors.New("empty entry in OUTPOST_TRUSTED_PROXIES")
		}
		if strings.Contains(entry, "/") {
			pfx, err := netip.ParsePrefix(entry)
			if err != nil {
				return nil, fmt.Errorf("invalid CIDR %q: %w", entry, err)
			}
			parsed = append(parsed, pfx.Masked())
		} else {
			addr, err := netip.ParseAddr(entry)
			if err != nil {
				return nil, fmt.Errorf("invalid IP %q: %w", entry, err)
			}
			addr = addr.Unmap()
			parsed = append(parsed, netip.PrefixFrom(addr, addr.BitLen()))
		}
	}
	return parsed, nil
}

func checkPublicURLAndProxy(cfg *config.Config, loadKeyPairFn func(certFile, keyFile string) (tls.Certificate, error), now time.Time) (Check, publicURLCheckState) {
	const id = "public_url_proxy"

	hasDirectTLS := strings.TrimSpace(cfg.TLSCertFile) != "" || strings.TrimSpace(cfg.TLSKeyFile) != ""
	policy := effectiveHTTPSEnforcement(cfg)

	u := cfg.ParsedPublicURL()
	if u == nil || (!strings.EqualFold(u.Scheme, "http") && !strings.EqualFold(u.Scheme, "https")) || u.Hostname() == "" {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("OUTPOST_PUBLIC_URL (%q) is not a valid http:// or https:// URL with a host", cfg.PublicURL),
			Fix:     "Set OUTPOST_PUBLIC_URL to a valid https:// URL (or a loopback http:// URL such as http://localhost:8080 for same-machine use).",
		}, publicURLCheckState{hasDirectTLS: hasDirectTLS, transportInvalid: true}
	}

	trustedPrefixes, proxyErr := resolveTrustedProxyPrefixes(cfg)
	if proxyErr != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("OUTPOST_TRUSTED_PROXIES is misconfigured: %s", oneLine(proxyErr.Error())),
			Fix:     "Set OUTPOST_TRUSTED_PROXIES to a comma-separated list of valid reverse proxy IPs or CIDRs (for example 127.0.0.1 or 172.16.0.0/12).",
		}, publicURLCheckState{hasDirectTLS: hasDirectTLS, transportInvalid: true}
	}
	hasTrustedProxies := len(trustedPrefixes) > 0
	state := publicURLCheckState{
		hasDirectTLS:      hasDirectTLS,
		hasTrustedProxies: hasTrustedProxies,
	}

	// Reject wildcard trusted_proxies (0.0.0.0/0 or ::/0), which defeat fail-closed proxy trust.
	for _, pfx := range trustedPrefixes {
		if pfx.Bits() == 0 {
			state.transportInvalid = true
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("OUTPOST_TRUSTED_PROXIES includes wildcard CIDR %s, which trusts forwarded headers from any client", pfx.String()),
				Fix:     "Narrow OUTPOST_TRUSTED_PROXIES to your reverse proxy's specific IP(s) or private subnet CIDR(s).",
			}, state
		}
	}

	if hasDirectTLS {
		if !cfg.IsHTTPS() {
			state.transportInvalid = true
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("OUTPOST_PUBLIC_URL (%s) uses http:// while direct TLS (tls.cert_file/tls.key_file) is configured", cfg.PublicURL),
				Fix:     "Change OUTPOST_PUBLIC_URL to https:// to match direct TLS, or clear tls.cert_file and tls.key_file.",
			}, state
		}
		if strings.TrimSpace(cfg.TLSCertFile) == "" || strings.TrimSpace(cfg.TLSKeyFile) == "" {
			state.transportInvalid = true
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: "Direct TLS is only partially configured (both tls.cert_file and tls.key_file must be set together)",
				Fix:     "Set both OUTPOST_TLS_CERT_FILE and OUTPOST_TLS_KEY_FILE, or clear both when terminating TLS at a reverse proxy.",
			}, state
		}
		pair, err := loadKeyPairFn(cfg.TLSCertFile, cfg.TLSKeyFile)
		if err != nil {
			state.transportInvalid = true
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Direct TLS certificate/key pair failed to load: %v", err),
				Fix:     fmt.Sprintf("Verify tls.cert_file (%s) and tls.key_file (%s) exist, are readable, and contain a matching PEM certificate and private key.", cfg.TLSCertFile, cfg.TLSKeyFile),
			}, state
		}
		if problem := certificateProblem(pair, cfg.PublicURL, now); problem != "" {
			state.transportInvalid = true
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Direct TLS certificate %s %s", cfg.TLSCertFile, problem),
				Fix:     fmt.Sprintf("Install a current certificate whose names include the OUTPOST_PUBLIC_URL host at tls.cert_file (%s), or change OUTPOST_PUBLIC_URL to match it.", cfg.TLSCertFile),
			}, state
		}
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: fmt.Sprintf("Public URL %s is valid HTTPS with direct TLS serving (https_enforcement=%s)", cfg.PublicURL, policy),
		}, state
	}

	if cfg.IsHTTPS() && !hasTrustedProxies {
		if cfg.HTTPSEnforced() {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("OUTPOST_PUBLIC_URL (%s) uses https:// without direct TLS or OUTPOST_TRUSTED_PROXIES (https_enforcement=%s); requests from a reverse proxy appear as untrusted plain HTTP and Outpost will refuse sign-in, authenticated requests, and Share Links", cfg.PublicURL, policy),
				Fix:     "Set OUTPOST_TRUSTED_PROXIES to your reverse proxy's IP or CIDR (for example 127.0.0.1 or the Docker bridge subnet) and forward X-Forwarded-Proto: https, or configure tls.cert_file and tls.key_file for direct HTTPS.",
			}, state
		}
		return Check{
			ID:      id,
			Status:  StatusWarning,
			Message: fmt.Sprintf("OUTPOST_PUBLIC_URL (%s) uses https:// without direct TLS or OUTPOST_TRUSTED_PROXIES (https_enforcement=%s); Outpost ignores X-Forwarded-Proto from untrusted proxies so client addresses appear as the proxy's, HSTS is skipped, reverse-proxy HTTPS is not verified, and the next release will refuse sign-in", cfg.PublicURL, policy),
			Fix:     "Set OUTPOST_TRUSTED_PROXIES to your reverse proxy's IP or CIDR (for example 127.0.0.1 or the Docker bridge subnet) and forward X-Forwarded-Proto: https, or configure tls.cert_file and tls.key_file for direct HTTPS.",
		}, state
	}

	if cfg.IsNonLoopbackHTTP() {
		if cfg.InLimitedHTTPState() {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("OUTPOST_PUBLIC_URL (%s) uses plain http:// on a non-loopback host with OUTPOST_HTTPS_ENFORCEMENT=enforce; Outpost is in a limited start state refusing sign-in, authenticated requests, and Share Links until OUTPOST_PUBLIC_URL is changed to https://", cfg.PublicURL),
				Fix:     "Change OUTPOST_PUBLIC_URL to https:// behind a TLS reverse proxy with OUTPOST_TRUSTED_PROXIES (or configure direct TLS with tls.cert_file and tls.key_file), and restart Outpost.",
			}, state
		}
		return Check{
			ID:      id,
			Status:  StatusWarning,
			Message: fmt.Sprintf("OUTPOST_PUBLIC_URL (%s) uses plain http:// on a non-loopback host (https_enforcement=%s); session cookies omit Secure, HSTS is disabled, and the next release will refuse plain-HTTP sign-in", cfg.PublicURL, policy),
			Fix:     "Change OUTPOST_PUBLIC_URL to https:// behind a TLS reverse proxy with OUTPOST_TRUSTED_PROXIES (or configure direct TLS with tls.cert_file and tls.key_file), or opt in early with OUTPOST_HTTPS_ENFORCEMENT=enforce.",
		}, state
	}

	if cfg.IsHTTPS() {
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: fmt.Sprintf("Public URL %s is valid HTTPS for reverse-proxy serving (%d trusted proxy rule(s); https_enforcement=%s)", cfg.PublicURL, len(trustedPrefixes), policy),
		}, state
	}

	if cfg.IsLoopbackHTTP() {
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: fmt.Sprintf("Public URL %s uses http:// on a loopback host (permanent same-machine loopback exception; https_enforcement=%s)", cfg.PublicURL, policy),
		}, state
	}

	state.transportInvalid = true
	return Check{
		ID:      id,
		Status:  StatusFail,
		Message: fmt.Sprintf("OUTPOST_PUBLIC_URL (%s) could not be classified as HTTPS or loopback HTTP", cfg.PublicURL),
		Fix:     "Set OUTPOST_PUBLIC_URL to https:// (or a loopback http:// URL such as http://localhost:8080 for same-machine use).",
	}, state
}

// checkMCPTransport verifies MCP's mandatory off-loopback verified HTTPS
// requirement when MCP is enabled. MCP rejects untrusted-proxy and
// non-loopback plain-HTTP traffic even while OUTPOST_HTTPS_ENFORCEMENT=warn.
func checkMCPTransport(cfg *config.Config, state publicURLCheckState) (Check, bool) {
	const id = "mcp_transport"
	if cfg == nil || !cfg.MCP.Enabled {
		return Check{}, false
	}

	if state.transportInvalid {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: "MCP is enabled, but HTTPS/proxy transport configuration failed validation (see public_url_proxy); /mcp and MCP OAuth token requests may be rejected",
			Fix:     "Resolve the public_url_proxy failure first and re-run 'outpost doctor'.",
		}, true
	}

	if cfg.IsHTTPS() && !state.hasDirectTLS && !state.hasTrustedProxies {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("MCP is enabled with https:// OUTPOST_PUBLIC_URL (%s), but neither direct TLS nor OUTPOST_TRUSTED_PROXIES is configured, so /mcp and MCP OAuth token requests will be rejected", cfg.PublicURL),
			Fix:     "Set OUTPOST_TRUSTED_PROXIES to your reverse proxy's IP or CIDR (for example 127.0.0.1 or the Docker bridge subnet) and forward X-Forwarded-Proto: https, or configure tls.cert_file and tls.key_file for direct HTTPS.",
		}, true
	}

	if cfg.IsNonLoopbackHTTP() {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("MCP is enabled while OUTPOST_PUBLIC_URL (%s) uses plain http:// on a non-loopback host; /mcp and MCP OAuth token exchanges require verified HTTPS off-loopback", cfg.PublicURL),
			Fix:     "Serve Outpost over HTTPS behind a TLS reverse proxy (with OUTPOST_TRUSTED_PROXIES) or direct TLS, and set OUTPOST_PUBLIC_URL to https://.",
		}, true
	}

	if cfg.IsLoopbackHTTP() {
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: fmt.Sprintf("MCP transport is ready for same-machine loopback HTTP at %s", cfg.PublicURL),
		}, true
	}

	return Check{
		ID:      id,
		Status:  StatusPass,
		Message: fmt.Sprintf("MCP transport HTTPS requirements are satisfied for %s", cfg.PublicURL),
	}, true
}

const (
	liveReachabilityTimeout  = 5 * time.Second
	liveMetaMaxResponseBytes = 64 << 10
)

type liveMetaPayload struct {
	ServerVersion       string `json:"server_version"`
	APIVersion          string `json:"api_version"`
	InsecureHTTPWarning bool   `json:"insecure_http_warning"`
	SignInRefusedReason string `json:"sign_in_refused_reason"`
	HTTPSURL            string `json:"https_url"`
}

func buildLiveHTTPClient(base *http.Client) *http.Client {
	var client http.Client
	if base != nil {
		client = *base
	}
	if client.Timeout == 0 {
		client.Timeout = liveReachabilityTimeout
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &client
}

func isTLSError(err error) bool {
	if err == nil {
		return false
	}
	var unknownAuth x509.UnknownAuthorityError
	var hostnameErr x509.HostnameError
	var certInvalid x509.CertificateInvalidError
	var certVerifyErr *tls.CertificateVerificationError
	var recordHeaderErr tls.RecordHeaderError
	var alertErr tls.AlertError
	return errors.As(err, &unknownAuth) ||
		errors.As(err, &hostnameErr) ||
		errors.As(err, &certInvalid) ||
		errors.As(err, &certVerifyErr) ||
		errors.As(err, &recordHeaderErr) ||
		errors.As(err, &alertErr)
}

func formatLiveOutpostVersion(meta liveMetaPayload) string {
	if v := oneLine(meta.ServerVersion); v != "" {
		return "Outpost " + v
	}
	if v := oneLine(meta.APIVersion); v != "" {
		return "Outpost API " + v
	}
	return "Outpost"
}

// checkLiveHTTPSReachability probes OUTPOST_PUBLIC_URL/api/v1/meta over the
// network to verify live HTTPS reachability, TLS certificate trust, refusal
// status, and reverse-proxy trust (via sign_in_refused_reason and HSTS).
func checkLiveHTTPSReachability(ctx context.Context, cfg *config.Config, baseClient *http.Client) Check {
	const id = "https_reachability"

	u := cfg.ParsedPublicURL()
	if u == nil || (!strings.EqualFold(u.Scheme, "http") && !strings.EqualFold(u.Scheme, "https")) || u.Hostname() == "" {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Cannot run live reachability probe because OUTPOST_PUBLIC_URL (%q) is invalid", cfg.PublicURL),
			Fix:     "Set OUTPOST_PUBLIC_URL to a valid https:// URL and re-run 'outpost doctor --live'.",
		}
	}

	probeURL := strings.TrimRight(strings.TrimSpace(cfg.PublicURL), "/") + "/api/v1/meta"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, probeURL, nil)
	if err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Cannot construct live reachability probe for %s: %s", probeURL, oneLine(err.Error())),
			Fix:     "Check OUTPOST_PUBLIC_URL and re-run 'outpost doctor --live'.",
		}
	}
	req.Header.Set("Accept", "application/json")

	client := buildLiveHTTPClient(baseClient)
	resp, err := client.Do(req)
	if err != nil {
		if isTLSError(err) {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Live HTTPS probe to %s failed TLS verification: %s", probeURL, oneLine(err.Error())),
				Fix:     fmt.Sprintf("Verify the TLS certificate served at %s is valid, unexpired, matches the host, and is trusted by clients (check your reverse proxy or tls.cert_file/tls.key_file).", cfg.PublicURL),
			}
		}
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Live probe to %s could not reach Outpost: %s", probeURL, oneLine(err.Error())),
			Fix:     fmt.Sprintf("Verify Outpost (and any reverse proxy) is running and reachable at %s from this host, or omit --live for offline checks.", cfg.PublicURL),
		}
	}
	defer func() { _ = resp.Body.Close() }()

	body, readErr := io.ReadAll(io.LimitReader(resp.Body, liveMetaMaxResponseBytes))
	if readErr != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Live probe to %s failed while reading response: %s", probeURL, oneLine(readErr.Error())),
			Fix:     fmt.Sprintf("Verify Outpost and any reverse proxy in front of %s are healthy and re-run 'outpost doctor --live'.", cfg.PublicURL),
		}
	}

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		loc := oneLine(resp.Header.Get("Location"))
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Live probe to %s received unexpected redirect (HTTP %d to %q)", probeURL, resp.StatusCode, loc),
			Fix:     "Verify your reverse proxy forwards /api/v1/meta directly to Outpost without redirecting and that OUTPOST_PUBLIC_URL matches the canonical public URL.",
		}
	}
	if resp.StatusCode != http.StatusOK {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Live probe to %s returned HTTP %d instead of 200 OK", probeURL, resp.StatusCode),
			Fix:     "Verify OUTPOST_PUBLIC_URL points to the running Outpost Instance and that any reverse proxy routes /api/v1/meta to Outpost.",
		}
	}

	if cfg.IsHTTPS() && resp.TLS == nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Live HTTPS probe to %s completed without TLS", probeURL),
			Fix:     "Ensure OUTPOST_PUBLIC_URL is served over real TLS via direct TLS or a TLS-terminating reverse proxy.",
		}
	}

	var meta liveMetaPayload
	if err := json.Unmarshal(body, &meta); err != nil || (strings.TrimSpace(meta.ServerVersion) == "" && strings.TrimSpace(meta.APIVersion) == "") {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Live probe to %s did not return valid Outpost /api/v1/meta JSON", probeURL),
			Fix:     "Verify OUTPOST_PUBLIC_URL points to Outpost rather than another web service.",
		}
	}

	if reason := oneLine(meta.SignInRefusedReason); reason != "" {
		switch reason {
		case "untrusted_proxy":
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Live probe to %s reports sign-in refused (untrusted_proxy): Outpost is behind a reverse proxy whose IP is not matched by OUTPOST_TRUSTED_PROXIES", probeURL),
				Fix:     "Add your reverse proxy's actual IP or subnet CIDR to OUTPOST_TRUSTED_PROXIES, ensure it forwards X-Forwarded-Proto: https, and restart Outpost.",
			}
		case "public_url_not_https":
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Live probe to %s reports sign-in refused (public_url_not_https): Outpost is in a limited start state until OUTPOST_PUBLIC_URL uses https://", probeURL),
				Fix:     "Serve Outpost over HTTPS behind a TLS reverse proxy (with OUTPOST_TRUSTED_PROXIES) or direct TLS, change OUTPOST_PUBLIC_URL to https://, and restart Outpost.",
			}
		case "https_required":
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Live probe to %s reports sign-in refused (https_required): request did not reach Outpost over verified HTTPS", probeURL),
				Fix:     "Connect over https:// (and if behind a reverse proxy, add its IP or CIDR to OUTPOST_TRUSTED_PROXIES and forward X-Forwarded-Proto: https).",
			}
		default:
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Live probe to %s reports sign-in refused (%s)", probeURL, reason),
				Fix:     "Check OUTPOST_PUBLIC_URL, OUTPOST_TRUSTED_PROXIES, and TLS configuration, then re-run 'outpost doctor --live'.",
			}
		}
	}

	ver := formatLiveOutpostVersion(meta)
	hasDirectTLS := strings.TrimSpace(cfg.TLSCertFile) != "" || strings.TrimSpace(cfg.TLSKeyFile) != ""

	if cfg.IsHTTPS() {
		// On non-loopback https:// behind a reverse proxy (no direct TLS),
		// Outpost's HSTSMiddleware emits Strict-Transport-Security only when
		// httpx.IsSecureRequest is true (trusted proxy + X-Forwarded-Proto: https).
		// Missing HSTS therefore flags a wrong/untrusted OUTPOST_TRUSTED_PROXIES
		// allowlist or missing X-Forwarded-Proto even in warn mode.
		if !hasDirectTLS && !httpx.IsLoopbackHost(u.Hostname()) && strings.TrimSpace(resp.Header.Get("Strict-Transport-Security")) == "" {
			if cfg.HTTPSEnforced() {
				return Check{
					ID:      id,
					Status:  StatusFail,
					Message: fmt.Sprintf("Live HTTPS probe to %s reached %s, but Strict-Transport-Security is missing; Outpost does not see this reverse-proxy request as verified HTTPS", probeURL, ver),
					Fix:     "Verify OUTPOST_TRUSTED_PROXIES includes your reverse proxy's actual IP or subnet CIDR and that the proxy forwards X-Forwarded-Proto: https.",
				}
			}
			return Check{
				ID:      id,
				Status:  StatusWarning,
				Message: fmt.Sprintf("Live HTTPS probe to %s reached %s, but Strict-Transport-Security is missing; Outpost may not trust the reverse proxy or may not be receiving X-Forwarded-Proto: https", probeURL, ver),
				Fix:     "Verify OUTPOST_TRUSTED_PROXIES includes your reverse proxy's actual IP or subnet CIDR and that the proxy forwards X-Forwarded-Proto: https (otherwise the next release or OUTPOST_HTTPS_ENFORCEMENT=enforce will refuse sign-in as untrusted_proxy).",
			}
		}
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: fmt.Sprintf("Live HTTPS probe to %s succeeded (%s, TLS verified)", probeURL, ver),
		}
	}

	if cfg.IsLoopbackHTTP() {
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: fmt.Sprintf("Live probe to %s succeeded over same-machine loopback HTTP (%s)", probeURL, ver),
		}
	}

	if cfg.InLimitedHTTPState() {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Live probe to %s reached %s over plain HTTP on a non-loopback host with OUTPOST_HTTPS_ENFORCEMENT=enforce; Instance is in a limited start state refusing sign-in, authenticated requests, and Share Links", probeURL, ver),
			Fix:     "Serve Outpost over HTTPS behind a TLS reverse proxy (with OUTPOST_TRUSTED_PROXIES) or direct TLS, change OUTPOST_PUBLIC_URL to https://, and restart Outpost.",
		}
	}
	return Check{
		ID:      id,
		Status:  StatusWarning,
		Message: fmt.Sprintf("Live probe to %s reached %s over plain HTTP on a non-loopback host (https_enforcement=%s); the next release will refuse plain-HTTP sign-in", probeURL, ver, effectiveHTTPSEnforcement(cfg)),
		Fix:     "Change OUTPOST_PUBLIC_URL to https:// behind a TLS reverse proxy with OUTPOST_TRUSTED_PROXIES (or direct TLS), or opt in early with OUTPOST_HTTPS_ENFORCEMENT=enforce.",
	}
}

// certificateProblem says why browsers would reject pair for publicURL at now,
// or returns "" when its leaf certificate names the host and is in date.
func certificateProblem(pair tls.Certificate, publicURL string, now time.Time) string {
	leaf := pair.Leaf
	if leaf == nil {
		if len(pair.Certificate) == 0 {
			return "contains no certificate"
		}
		var err error
		if leaf, err = x509.ParseCertificate(pair.Certificate[0]); err != nil {
			return fmt.Sprintf("cannot be parsed: %v", err)
		}
	}
	u, err := url.Parse(publicURL)
	if err != nil || u.Hostname() == "" {
		return fmt.Sprintf("cannot be matched against public URL %q", publicURL)
	}
	if err := leaf.VerifyHostname(u.Hostname()); err != nil {
		return fmt.Sprintf("is not valid for %s: %v", u.Hostname(), err)
	}
	if now.Before(leaf.NotBefore) {
		return fmt.Sprintf("is not valid until %s", leaf.NotBefore.UTC().Format(time.RFC3339))
	}
	if now.After(leaf.NotAfter) {
		return fmt.Sprintf("expired at %s", leaf.NotAfter.UTC().Format(time.RFC3339))
	}
	return ""
}

func checkBackupFreshness(
	ctx context.Context,
	cfg *config.Config,
	store *db.Store,
	schemaCurrent bool,
	clk clock.Clock,
	latestBackupFn func(dataDir string) (backup.Entry, bool, error),
) Check {
	const id = "backups"

	latest, hasLatest, err := latestBackupFn(cfg.DataDir)
	if err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Failed to inspect backups directory: %v", err),
			Fix:     fmt.Sprintf("Check permissions on %s and re-run 'outpost doctor'.", filepath.Join(cfg.DataDir, "backups")),
		}
	}

	now := clk.Now().UTC()

	if hasLatest && latest.ManifestError != "" {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Newest backup %s has an unreadable manifest: %s", latest.Name, latest.ManifestError),
			Fix:     fmt.Sprintf("Inspect %s with 'outpost backup verify' and create a fresh backup with 'outpost backup'.", latest.Path),
		}
	}

	if !cfg.Backup.ScheduleEnabled {
		if hasLatest {
			age := max(time.Duration(0), now.Sub(latest.CreatedAt.UTC()))
			return Check{
				ID:      id,
				Status:  StatusPass,
				Message: fmt.Sprintf("Scheduled backups are disabled; newest backup %s (%s) is %s old", latest.Name, latest.Kind, formatAge(age)),
			}
		}
		return Check{
			ID:      id,
			Status:  StatusWarning,
			Message: "Scheduled backups are disabled and no local backup archive was found",
			Fix:     "Ensure an external backup covers outpost.db and the Master Key, or enable OUTPOST_BACKUP_SCHEDULE_ENABLED=true / run 'outpost backup'.",
		}
	}

	interval := cfg.Backup.ScheduleInterval()

	// Check whether the most recent recorded scheduled backup job failed (and no
	// newer archive has been created since that failure).
	// An older schema may not have the run history yet; the migrations
	// check already reports that.
	if store != nil && schemaCurrent {
		lastRun, ok, rerr := backup.LastScheduledRun(ctx, store)
		if rerr != nil {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Failed to read scheduled backup history: %v", rerr),
				Fix:     dbFix(true),
			}
		}
		if ok && lastRun.Status == backup.RunStatusFailed {
			if !hasLatest || !latest.CreatedAt.UTC().After(lastRun.FinishedAt.UTC()) {
				detail := lastRun.Error
				if detail == "" {
					detail = "unknown error"
				}
				return Check{
					ID:      id,
					Status:  StatusFail,
					Message: fmt.Sprintf("Last scheduled backup failed at %s: %s", lastRun.FinishedAt.UTC().Format(time.RFC3339), detail),
					Fix:     fmt.Sprintf("Check disk space and permissions in %s, inspect Admin -> Backups, and run 'outpost backup' now.", filepath.Join(cfg.DataDir, "backups")),
				}
			}
		}
	}

	if !hasLatest {
		return Check{
			ID:      id,
			Status:  StatusWarning,
			Message: fmt.Sprintf("No backup archives found yet (scheduled backups run every %s)", formatAge(interval)),
			Fix:     "Run 'outpost backup' to create an initial backup now, or wait for the first scheduled run.",
		}
	}

	age := max(time.Duration(0), now.Sub(latest.CreatedAt.UTC()))
	if age > 2*interval {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Newest backup %s (%s) is %s old, exceeding the %s schedule", latest.Name, latest.Kind, formatAge(age), formatAge(interval)),
			Fix:     "Verify Outpost is running, inspect Admin -> Jobs and Backups for failures, and run 'outpost backup' now.",
		}
	}
	if age > interval {
		return Check{
			ID:      id,
			Status:  StatusWarning,
			Message: fmt.Sprintf("Newest backup %s (%s) is %s old, slightly past the %s schedule", latest.Name, latest.Kind, formatAge(age), formatAge(interval)),
			Fix:     "Check Admin -> Backups or run 'outpost backup' if scheduled backups are delayed.",
		}
	}

	return Check{
		ID:      id,
		Status:  StatusPass,
		Message: fmt.Sprintf("Newest backup %s (%s) is %s old (schedule: every %s)", latest.Name, latest.Kind, formatAge(age), formatAge(interval)),
	}
}

func formatAge(d time.Duration) string {
	if d < 0 {
		d = 0
	}
	if d < time.Minute {
		return fmt.Sprintf("%ds", int(d/time.Second))
	}
	if d < time.Hour {
		return fmt.Sprintf("%dm", int(d/time.Minute))
	}
	if d < 24*time.Hour {
		h := int(d / time.Hour)
		m := int((d % time.Hour) / time.Minute)
		if m == 0 {
			return fmt.Sprintf("%dh", h)
		}
		return fmt.Sprintf("%dh%dm", h, m)
	}
	days := int(d / (24 * time.Hour))
	h := int((d % (24 * time.Hour)) / time.Hour)
	if h == 0 {
		return fmt.Sprintf("%dd", days)
	}
	return fmt.Sprintf("%dd%dh", days, h)
}

func oneLine(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	fields := strings.Fields(s)
	return strings.Join(fields, " ")
}

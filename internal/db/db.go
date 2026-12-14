// Package db owns the SQLite database Store, schema migrations, and search
// index helpers.
//
// Binaries and tests that write Calendar or Contacts rows must link
// internal/calendar and internal/contacts (directly or via blank imports) so
// their init hooks register the outpost_calendar_search_documents and
// outpost_contact_search_fields SQLite FTS scalar functions.
package db

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/pressly/goose/v3"
	// Register sqlite-vec globally via sqlite3_auto_extension so every Outpost
	// connection (serve, backup, restore, doctor, search reindex, and tests)
	// can read and maintain vec0 virtual tables without CGo.
	_ "modernc.org/sqlite/vec"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	defaultBusyTimeoutMS = 5000
	dbFileName           = "outpost.db"

	// TimestampFormat is the canonical fixed-width UTC RFC 3339 microsecond
	// layout stored in SQLite TEXT timestamp columns so lexicographical string
	// comparisons match chronological order exactly.
	TimestampFormat = "2006-01-02T15:04:05.000000Z"
)

// FormatTime formats t in UTC using the canonical SQLite TimestampFormat.
func FormatTime(t time.Time) string {
	return t.UTC().Format(TimestampFormat)
}

// OpenOptions configures opening the Instance SQLite Store.
type OpenOptions struct {
	DataDir      string
	DBPath       string // optional override; defaults to <DataDir>/outpost.db
	MigrationsFS fs.FS  // optional override; defaults to embedded MigrationsFS()
	Logger       *slog.Logger
	Clock        clock.Clock
}

// Store owns the separated single-writer and concurrent-reader SQLite pools
// for outpost.db and orchestrates automatic pre-migration backups + migrations.
type Store struct {
	writer       *sql.DB
	reader       *sql.DB
	dbPath       string
	backupDir    string
	migrationsFS fs.FS
	logger       *slog.Logger
	clock        clock.Clock
}

// Open initializes outpost.db with WAL mode, busy_timeout, foreign_keys=ON,
// a single-connection writer pool, and a concurrent query-only reader pool.
func Open(ctx context.Context, opts OpenOptions) (*Store, error) {
	if strings.TrimSpace(opts.DataDir) == "" && strings.TrimSpace(opts.DBPath) == "" {
		return nil, errors.New("db: DataDir or DBPath is required")
	}
	dataDir := opts.DataDir
	dbPath := opts.DBPath
	if dbPath == "" {
		dbPath = filepath.Join(dataDir, dbFileName)
	}
	if dataDir == "" {
		dataDir = filepath.Dir(dbPath)
	}
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o750); err != nil {
		return nil, fmt.Errorf("db: create data dir: %w", err)
	}

	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	migFS := opts.MigrationsFS
	if migFS == nil {
		migFS = MigrationsFS()
	}

	writerDSN := buildDSN(dbPath, false)
	writer, err := sql.Open("sqlite", writerDSN)
	if err != nil {
		return nil, fmt.Errorf("db: open writer pool: %w", err)
	}
	// Strictly single-connection writer pool eliminates in-process write contention.
	writer.SetMaxOpenConns(1)
	writer.SetMaxIdleConns(1)
	writer.SetConnMaxLifetime(0)

	if err := verifyPragmas(ctx, writer); err != nil {
		_ = writer.Close()
		return nil, fmt.Errorf("db: verify writer pragmas: %w", err)
	}

	readerDSN := buildDSN(dbPath, true)
	reader, err := sql.Open("sqlite", readerDSN)
	if err != nil {
		_ = writer.Close()
		return nil, fmt.Errorf("db: open reader pool: %w", err)
	}
	readerConns := runtime.NumCPU()
	if readerConns < 4 {
		readerConns = 4
	}
	const maxIdleReaderConns = 2
	reader.SetMaxOpenConns(readerConns)
	reader.SetMaxIdleConns(maxIdleReaderConns)
	reader.SetConnMaxLifetime(0)

	if err := reader.PingContext(ctx); err != nil {
		_ = reader.Close()
		_ = writer.Close()
		return nil, fmt.Errorf("db: ping reader pool: %w", err)
	}

	return &Store{
		writer:       writer,
		reader:       reader,
		dbPath:       dbPath,
		backupDir:    filepath.Join(dataDir, "backups", "pre-migration"),
		migrationsFS: migFS,
		logger:       logger,
		clock:        clk,
	}, nil
}

func buildDSN(dbPath string, readOnly bool) string {
	q := url.Values{}
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", fmt.Sprintf("busy_timeout(%d)", defaultBusyTimeoutMS))
	q.Add("_pragma", "foreign_keys(ON)")
	q.Add("_pragma", "synchronous(NORMAL)")
	if readOnly {
		q.Add("_pragma", "query_only(ON)")
	}
	u := url.URL{
		Scheme:   "file",
		Path:     filepath.ToSlash(dbPath),
		RawQuery: q.Encode(),
	}
	return u.String()
}

func verifyPragmas(ctx context.Context, db *sql.DB) error {
	var journalMode string
	if err := db.QueryRowContext(ctx, "PRAGMA journal_mode;").Scan(&journalMode); err != nil {
		return fmt.Errorf("query journal_mode: %w", err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		return fmt.Errorf("expected journal_mode=wal, got %q", journalMode)
	}

	var foreignKeys int
	if err := db.QueryRowContext(ctx, "PRAGMA foreign_keys;").Scan(&foreignKeys); err != nil {
		return fmt.Errorf("query foreign_keys: %w", err)
	}
	if foreignKeys != 1 {
		return fmt.Errorf("expected foreign_keys=1, got %d", foreignKeys)
	}

	var busyTimeout int
	if err := db.QueryRowContext(ctx, "PRAGMA busy_timeout;").Scan(&busyTimeout); err != nil {
		return fmt.Errorf("query busy_timeout: %w", err)
	}
	if busyTimeout < defaultBusyTimeoutMS {
		return fmt.Errorf("expected busy_timeout>=%d, got %d", defaultBusyTimeoutMS, busyTimeout)
	}
	return nil
}

// Migrate checks for pending goose migrations, creates an atomic VACUUM INTO
// pre-migration backup whenever pending migrations exist, and applies them.
func (s *Store) Migrate(ctx context.Context) error {
	provider, err := goose.NewProvider(goose.DialectSQLite3, s.writer, s.migrationsFS)
	if err != nil {
		return fmt.Errorf("db: init goose provider: %w", err)
	}

	pending, err := provider.HasPending(ctx)
	if err != nil {
		return fmt.Errorf("db: check pending migrations: %w", err)
	}
	if !pending {
		return nil
	}

	currentVersion, err := provider.GetDBVersion(ctx)
	if err != nil {
		return fmt.Errorf("db: get current migration version: %w", err)
	}

	backupPath, err := s.createPreMigrationBackup(ctx, currentVersion)
	if err != nil {
		return fmt.Errorf("db: pre-migration backup failed: %w", err)
	}
	s.logger.InfoContext(ctx, "created pre-migration database backup",
		"backup_path", backupPath,
		"from_version", currentVersion,
	)

	results, err := provider.Up(ctx)
	if err != nil {
		return fmt.Errorf("db: apply migrations (pre-migration backup saved at %s): %w", backupPath, err)
	}

	s.logger.InfoContext(ctx, "applied database migrations",
		"count", len(results),
		"from_version", currentVersion,
	)
	return nil
}

func (s *Store) createPreMigrationBackup(ctx context.Context, fromVersion int64) (string, error) {
	if err := os.MkdirAll(s.backupDir, 0o750); err != nil {
		return "", fmt.Errorf("create backup directory: %w", err)
	}
	stamp := s.clock.Now().UTC().Format("20060102T150405.000000000Z")
	base := fmt.Sprintf("outpost-pre-migration-v%d-%s.db", fromVersion, stamp)
	target := filepath.Join(s.backupDir, base)
	for i := 1; ; i++ {
		if _, err := os.Stat(target); errors.Is(err, os.ErrNotExist) {
			break
		}
		target = filepath.Join(s.backupDir, fmt.Sprintf("outpost-pre-migration-v%d-%s-%d.db", fromVersion, stamp, i))
	}

	if _, err := s.writer.ExecContext(ctx, "VACUUM INTO ?", target); err != nil {
		return "", fmt.Errorf("vacuum into %q: %w", target, err)
	}
	return target, nil
}

// Writer returns the dedicated single-connection writer pool.
func (s *Store) Writer() *sql.DB { return s.writer }

// Reader returns the concurrent query-only reader pool.
func (s *Store) Reader() *sql.DB { return s.reader }

// DBPath returns the filesystem path of outpost.db.
func (s *Store) DBPath() string { return s.dbPath }

// PreMigrationBackupDir returns the directory storing automatic pre-migration snapshots.
func (s *Store) PreMigrationBackupDir() string { return s.backupDir }

// Queries returns sqlc queries backed by the concurrent reader pool.
func (s *Store) Queries() *sqlcgen.Queries { return sqlcgen.New(s.reader) }

// WriteQueries returns sqlc queries backed by the single-connection writer pool.
func (s *Store) WriteQueries() *sqlcgen.Queries { return sqlcgen.New(s.writer) }

type (
	afterCommitKey struct{}
	writeTxKey     struct{}
)

// ErrSavepointFailed reports that creating, releasing, or rolling back a
// SQLite SAVEPOINT inside Store.WriteTx failed, leaving the outer transaction
// unusable so the caller must abort and return the error.
var ErrSavepointFailed = errors.New("db: savepoint failed")

// AfterCommit registers a callback on the current WriteTx. Callbacks run
// after the writer connection has been released and only on successful commit.
// When called inside Savepoint, callbacks are promoted to the outer WriteTx
// only if the savepoint releases cleanly, and discarded if it rolls back.
func AfterCommit(ctx context.Context, fn func()) {
	callbacks := ctx.Value(afterCommitKey{}).(*[]func())
	*callbacks = append(*callbacks, fn)
}

func isValidSavepointName(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || (i > 0 && c >= '0' && c <= '9') {
			continue
		}
		return false
	}
	return true
}

// Savepoint executes fn inside a named SQLite SAVEPOINT on the active WriteTx.
//
// On success, the savepoint is released and any AfterCommit callbacks
// registered inside fn are promoted to the outer WriteTx.
//
// If fn returns an error, the savepoint is rolled back and released, any
// AfterCommit callbacks registered inside fn are discarded, and fn's error is
// returned so the caller can isolate optional work without aborting the outer
// WriteTx. If managing the savepoint itself fails (for example because the
// transaction context was cancelled), the returned error wraps
// ErrSavepointFailed and the caller must abort the outer WriteTx.
func Savepoint(ctx context.Context, name string, fn func(ctx context.Context, q *sqlcgen.Queries) error) error {
	if !isValidSavepointName(name) {
		return fmt.Errorf("%w: invalid savepoint name %q", ErrSavepointFailed, name)
	}
	tx, ok := ctx.Value(writeTxKey{}).(*sql.Tx)
	if !ok || tx == nil {
		return fmt.Errorf("%w: no active WriteTx in context", ErrSavepointFailed)
	}
	outerCallbacks, ok := ctx.Value(afterCommitKey{}).(*[]func())
	if !ok || outerCallbacks == nil {
		return fmt.Errorf("%w: no after-commit state in context", ErrSavepointFailed)
	}
	if _, err := tx.ExecContext(ctx, "SAVEPOINT "+name); err != nil {
		return fmt.Errorf("%w: create %s: %w", ErrSavepointFailed, name, err)
	}
	var spCallbacks []func()
	spCtx := context.WithValue(ctx, afterCommitKey{}, &spCallbacks)
	if err := fn(spCtx, sqlcgen.New(tx)); err != nil {
		if _, rbErr := tx.ExecContext(ctx, "ROLLBACK TO SAVEPOINT "+name); rbErr != nil {
			return fmt.Errorf("%w: rollback %s after (%v): %w", ErrSavepointFailed, name, err, rbErr)
		}
		if _, relErr := tx.ExecContext(ctx, "RELEASE SAVEPOINT "+name); relErr != nil {
			return fmt.Errorf("%w: release %s after rollback (%v): %w", ErrSavepointFailed, name, err, relErr)
		}
		return err
	}
	if _, err := tx.ExecContext(ctx, "RELEASE SAVEPOINT "+name); err != nil {
		return fmt.Errorf("%w: release %s: %w", ErrSavepointFailed, name, err)
	}
	*outerCallbacks = append(*outerCallbacks, spCallbacks...)
	return nil
}

// WriteTx executes fn inside a SQLite transaction on the dedicated writer pool.
func (s *Store) WriteTx(ctx context.Context, fn func(ctx context.Context, q *sqlcgen.Queries) error) error {
	return s.WriteTxSQL(ctx, func(ctx context.Context, _ *sql.Tx, q *sqlcgen.Queries) error {
		return fn(ctx, q)
	})
}

// WriteTxSQL executes fn inside a SQLite transaction on the dedicated writer
// pool, exposing both the raw *sql.Tx and a transaction-bound *sqlcgen.Queries.
func (s *Store) WriteTxSQL(ctx context.Context, fn func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error) error {
	tx, err := s.writer.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("db: begin tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	var callbacks []func()
	ctx = context.WithValue(ctx, writeTxKey{}, tx)
	ctx = context.WithValue(ctx, afterCommitKey{}, &callbacks)
	if err := fn(ctx, tx, sqlcgen.New(tx)); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("db: commit tx: %w", err)
	}
	for _, callback := range callbacks {
		callback()
	}
	return nil
}

// ReadTx executes fn inside a read-only SQLite transaction on the concurrent
// reader pool, pinning a consistent WAL snapshot across multiple SELECT queries.
func (s *Store) ReadTx(ctx context.Context, fn func(ctx context.Context, q *sqlcgen.Queries) error) error {
	return s.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		return fn(ctx, sqlcgen.New(tx))
	})
}

// ReadTxSQL executes fn inside a read-only SQLite transaction on the concurrent
// reader pool, exposing the underlying *sql.Tx for dynamic queries (such as FTS5)
// that need a single consistent WAL snapshot.
func (s *Store) ReadTxSQL(ctx context.Context, fn func(ctx context.Context, tx *sql.Tx) error) error {
	tx, err := s.reader.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return fmt.Errorf("db: begin read tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if err := fn(ctx, tx); err != nil {
		return err
	}
	return nil
}

// LoadOperationalSettings returns all key/value pairs from instance_settings.
func (s *Store) LoadOperationalSettings(ctx context.Context) (map[string]string, error) {
	rows, err := s.Queries().ListSettings(ctx)
	if err != nil {
		return nil, fmt.Errorf("db: list settings: %w", err)
	}
	out := make(map[string]string, len(rows))
	for _, r := range rows {
		out[r.Key] = r.Value
	}
	return out, nil
}

// SetOperationalSetting upserts a single operational setting in SQLite.
func (s *Store) SetOperationalSetting(ctx context.Context, key, value string) error {
	return s.WriteQueries().UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
		Key:       key,
		Value:     value,
		UpdatedAt: FormatTime(s.clock.Now()),
	})
}

// Ping verifies both reader and writer pools are reachable.
func (s *Store) Ping(ctx context.Context) error {
	if err := s.writer.PingContext(ctx); err != nil {
		return err
	}
	return s.reader.PingContext(ctx)
}

// ShrinkMemory asks SQLite to release cached page memory on the writer
// connection and every currently idle reader connection.
func (s *Store) ShrinkMemory(ctx context.Context) {
	if s.writer != nil {
		_, _ = s.writer.ExecContext(ctx, "PRAGMA shrink_memory")
	}
	if s.reader != nil {
		idle := s.reader.Stats().Idle
		if idle < 1 {
			idle = 1
		}
		conns := make([]*sql.Conn, 0, idle)
		for range idle {
			conn, err := s.reader.Conn(ctx)
			if err != nil {
				break
			}
			_, _ = conn.ExecContext(ctx, "PRAGMA shrink_memory")
			conns = append(conns, conn)
		}
		for _, conn := range conns {
			_ = conn.Close()
		}
	}
}

// Close closes both reader and writer pools.
func (s *Store) Close() error {
	return errors.Join(s.reader.Close(), s.writer.Close())
}

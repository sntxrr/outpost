// Package seed builds a realistic, populated Reference Workspace matching
// ADR-0017 (10,000 emails, 5,000 Drive files, 1,000 Notes, and 2,000 Calendar
// events and Contacts) using Outpost's own storage, indexing, and mail sync
// services.
package seed

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	// Default ADR-0017 Reference Workspace counts.
	DefaultEmails   = 10000
	DefaultFiles    = 5000
	DefaultNotes    = 1000
	DefaultEvents   = 1000
	DefaultContacts = 1000

	DefaultUserEmail    = "seed@example.test"
	DefaultUsername     = "seed"
	DefaultDisplayName  = "Reference User"
	DefaultPassword     = "outpost-seed-password-123"
	DefaultInstanceName = "Outpost Reference"
	DefaultMailPassword = "test-app-password"
)

// Options configures one Reference Workspace seeding run.
type Options struct {
	// Env holds explicit environment overrides (never reads os.Environ directly).
	Env      map[string]string
	TOMLPath string
	// DataDir overrides OUTPOST_DATA_DIR when non-empty.
	DataDir string

	// Target User credentials (bootstrapped if the Instance is uninitialized).
	Email        string
	Username     string
	DisplayName  string
	Password     string
	InstanceName string

	// Per-pillar item counts. Zero skips a pillar; negative values are rejected.
	Emails   int
	Files    int
	Notes    int
	Events   int
	Contacts int

	// Deterministic generation parameters.
	Seed                int64
	Now                 time.Time
	MailSpanDays        int
	MailLocalCopyWindow string

	// Optional external fake mail server (cmd/outpost-fakemail). When IMAPAddr
	// is empty and Emails > 0, Run starts an ephemeral in-process fake mail
	// server, bulk-seeds it, syncs the account, and shuts it down cleanly.
	IMAPAddr       string
	SMTPAddr       string
	MailUser       string
	MailPassword   string
	MailControlURL string

	// Optional test/diagnostic hooks.
	Argon2Params *app.Argon2Params
	Progress     io.Writer
	LogSink      io.Writer
}

// DefaultOptions returns Options populated with the ADR-0017 Reference Workspace
// counts and default credentials.
func DefaultOptions() Options {
	return Options{
		Email:               DefaultUserEmail,
		Username:            DefaultUsername,
		DisplayName:         DefaultDisplayName,
		Password:            DefaultPassword,
		InstanceName:        DefaultInstanceName,
		Emails:              DefaultEmails,
		Files:               DefaultFiles,
		Notes:               DefaultNotes,
		Events:              DefaultEvents,
		Contacts:            DefaultContacts,
		Seed:                1,
		MailSpanDays:        365,
		MailLocalCopyWindow: "90d",
		MailPassword:        DefaultMailPassword,
	}
}

// PillarCounts records verified SQLite row counts after seeding completes.
type PillarCounts struct {
	DriveFiles     int64 `json:"drive_files"`
	DriveFolders   int64 `json:"drive_folders"`
	DriveFTSRows   int64 `json:"drive_fts_rows"`
	Notes          int64 `json:"notes"`
	NotesFTSRows   int64 `json:"notes_fts_rows"`
	Calendars      int64 `json:"calendars"`
	CalendarEvents int64 `json:"calendar_events"`
	CalendarFTS    int64 `json:"calendar_fts_rows"`
	AddressBooks   int64 `json:"address_books"`
	ContactGroups  int64 `json:"contact_groups"`
	Contacts       int64 `json:"contacts"`
	ContactsFTS    int64 `json:"contacts_fts_rows"`
	MailAccounts   int64 `json:"mail_accounts"`
	MailFolders    int64 `json:"mail_folders"`
	MailMessages   int64 `json:"mail_messages"`
	MailThreads    int64 `json:"mail_threads"`
	MailFTSRows    int64 `json:"mail_fts_rows"`
	MailBlobs      int64 `json:"mail_blobs"`
	Tasks          int64 `json:"tasks,omitempty"`
	TasksFTSRows   int64 `json:"tasks_fts_rows,omitempty"`
	ShareLinks     int64 `json:"share_links,omitempty"`
}

// Result summarizes a completed seed run.
type Result struct {
	Mode              string       `json:"mode,omitempty"`
	DataDir           string       `json:"data_dir"`
	UserID            string       `json:"user_id"`
	WorkspaceID       string       `json:"workspace_id"`
	Email             string       `json:"email"`
	Username          string       `json:"username"`
	Password          string       `json:"password,omitempty"`
	ShareLinkPassword string       `json:"share_link_password,omitempty"`
	Anchor            string       `json:"anchor,omitempty"`
	MailAccountID     string       `json:"mail_account_id,omitempty"`
	Counts            PillarCounts `json:"counts"`
	SQLiteBusyLogs    int64        `json:"sqlite_busy_logs"`
	// PeakHeapBytes and PeakSysBytes are the highest Go runtime MemStats values
	// sampled at stage boundaries (a lower bound; measure OS RSS externally for
	// true peak resident memory).
	PeakHeapBytes uint64           `json:"peak_heap_bytes"`
	PeakSysBytes  uint64           `json:"peak_sys_bytes"`
	DurationsMS   map[string]int64 `json:"durations_ms"`
}

// Run populates a Workspace in opts.DataDir (or OUTPOST_DATA_DIR from opts.Env)
// across Drive, Notes, Calendar, Contacts, and Email, waits for all background
// indexing and mail sync jobs to finish, and returns verified counts.
func Run(ctx context.Context, opts Options) (Result, error) {
	if err := validateOptions(&opts); err != nil {
		return Result{}, err
	}

	var busyCount atomic.Int64
	started := time.Now()
	durations := make(map[string]int64, 8)
	var peakHeap, peakSys uint64
	sampleMem := func() {
		sampleRuntimeMem(&peakHeap, &peakSys)
	}
	sampleMem()

	inst, lock, err := openSeedInstance("seed", opts.Env, opts.DataDir, opts.TOMLPath, opts.LogSink, opts.Argon2Params, &busyCount)
	if err != nil {
		return Result{}, err
	}
	dataDir := inst.Config().DataDir
	defer lock.Close()
	// Close any ephemeral fake mail server AFTER inst.Close() stops IDLE connections.
	var mailCleanup func()
	defer func() {
		if mailCleanup != nil {
			mailCleanup()
		}
	}()
	defer inst.Close()

	if err := inst.Start(ctx); err != nil {
		return Result{}, fmt.Errorf("seed: start instance: %w", err)
	}
	sampleMem()

	user, _, err := ensureSeedUser(ctx, inst, opts)
	if err != nil {
		return Result{}, err
	}
	if err := ensureWorkspaceEmpty(ctx, inst.DB(), user.WorkspaceID); err != nil {
		return Result{}, err
	}
	storageSlug, err := inst.DB().Queries().GetDriveStorageSlug(ctx, user.WorkspaceID)
	if err != nil {
		return Result{}, fmt.Errorf("seed: lookup workspace storage slug: %w", err)
	}
	workspaceRoot := filepath.Join(inst.Config().LocalStorageRoot(), "users", storageSlug)

	progressf(opts.Progress, "seeding workspace %s (%s) in %s\n", user.WorkspaceID, user.Email, dataDir)

	// 1. Drive files & Notes on disk, indexed through Outpost's own Drive scanner.
	if opts.Files > 0 || opts.Notes > 0 {
		t0 := time.Now()
		if opts.Files > 0 {
			if err := seedDriveFiles(ctx, workspaceRoot, opts.Files, opts.Seed, opts.Now); err != nil {
				return Result{}, fmt.Errorf("seed: drive files: %w", err)
			}
		}
		if opts.Notes > 0 {
			if err := seedNotes(ctx, workspaceRoot, opts.Notes, opts.Seed, opts.Now); err != nil {
				return Result{}, fmt.Errorf("seed: notes: %w", err)
			}
		}
		durations["drive_notes_write"] = time.Since(t0).Milliseconds()
		sampleMem()

		tScan := time.Now()
		if err := inst.Drive().ScanExisting(ctx); err != nil {
			return Result{}, fmt.Errorf("seed: scan drive and notes: %w", err)
		}
		durations["drive_notes_scan"] = time.Since(tScan).Milliseconds()
		progressf(opts.Progress, "indexed %d files and %d notes (%dms)\n", opts.Files, opts.Notes, durations["drive_notes_scan"])
		if opts.Notes > 0 {
			if err := seedNotePins(ctx, inst.Drive(), user.WorkspaceID, opts.Notes); err != nil {
				return Result{}, fmt.Errorf("seed: pin notes: %w", err)
			}
		}
		sampleMem()
	}

	// 2. Calendar events (SQLite triggers populate calendar_fts atomically).
	if opts.Events > 0 {
		t0 := time.Now()
		if err := seedCalendar(ctx, inst.DB(), user.WorkspaceID, opts.Events, opts.Seed, opts.Now); err != nil {
			return Result{}, fmt.Errorf("seed: calendar: %w", err)
		}
		durations["calendar"] = time.Since(t0).Milliseconds()
		progressf(opts.Progress, "seeded %d calendar events (%dms)\n", opts.Events, durations["calendar"])
		sampleMem()
	}

	// 3. Contacts & Contact Groups (db.IndexContacts populates contacts_fts).
	if opts.Contacts > 0 {
		t0 := time.Now()
		if err := seedContacts(ctx, inst.DB(), user.WorkspaceID, opts.Contacts, opts.Seed, opts.Now); err != nil {
			return Result{}, fmt.Errorf("seed: contacts: %w", err)
		}
		durations["contacts"] = time.Since(t0).Milliseconds()
		progressf(opts.Progress, "seeded %d contacts (%dms)\n", opts.Contacts, durations["contacts"])
		sampleMem()
	}

	// 4. Email: connect Mail Account to fakemail (external or ephemeral) and sync.
	var mailAccountID string
	if opts.Emails > 0 {
		t0 := time.Now()
		acctID, cleanup, err := startMailSeed(ctx, inst, user.WorkspaceID, user.ID, opts)
		if err != nil {
			return Result{}, fmt.Errorf("seed: mail: %w", err)
		}
		mailAccountID = acctID
		mailCleanup = cleanup
		durations["mail_setup"] = time.Since(t0).Milliseconds()
		sampleMem()
	}

	// 5. Wait event-driven for all workspace background jobs (mail sync, drive
	// search extraction, thread backfill) to finish.
	tWait := time.Now()
	if err := waitForWorkspaceJobsIdle(ctx, inst, user.WorkspaceID, db.FormatTime(started.UTC())); err != nil {
		return Result{}, fmt.Errorf("seed: wait for background jobs: %w", err)
	}
	durations["jobs_drain"] = time.Since(tWait).Milliseconds()
	progressf(opts.Progress, "all background jobs idle (%dms)\n", durations["jobs_drain"])
	sampleMem()

	// Checkpoint WAL so the data directory is compact and ready for immediate
	// cold-start measurement.
	if _, err := inst.DB().Writer().ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE);"); err != nil {
		return Result{}, fmt.Errorf("seed: wal checkpoint: %w", err)
	}

	counts, err := collectCounts(ctx, inst.DB(), user.WorkspaceID)
	if err != nil {
		return Result{}, fmt.Errorf("seed: collect counts: %w", err)
	}
	durations["total"] = time.Since(started).Milliseconds()
	sampleMem()

	return Result{
		Mode:           "reference",
		DataDir:        dataDir,
		UserID:         user.ID,
		WorkspaceID:    user.WorkspaceID,
		Email:          user.Email,
		Username:       user.Username,
		MailAccountID:  mailAccountID,
		Counts:         counts,
		SQLiteBusyLogs: busyCount.Load(),
		PeakHeapBytes:  peakHeap,
		PeakSysBytes:   peakSys,
		DurationsMS:    durations,
	}, nil
}

func validateOptions(opts *Options) error {
	if opts.Emails < 0 || opts.Files < 0 || opts.Notes < 0 || opts.Events < 0 || opts.Contacts < 0 {
		return errors.New("seed: item counts must be non-negative")
	}
	if strings.TrimSpace(opts.Email) == "" {
		opts.Email = DefaultUserEmail
	}
	if strings.TrimSpace(opts.Username) == "" {
		opts.Username = DefaultUsername
	}
	if strings.TrimSpace(opts.DisplayName) == "" {
		opts.DisplayName = DefaultDisplayName
	}
	if opts.Password == "" {
		opts.Password = DefaultPassword
	}
	if strings.TrimSpace(opts.InstanceName) == "" {
		opts.InstanceName = DefaultInstanceName
	}
	if opts.Seed == 0 {
		opts.Seed = 1
	}
	if opts.Now.IsZero() {
		opts.Now = time.Now().UTC()
	} else {
		opts.Now = opts.Now.UTC()
	}
	if opts.MailSpanDays <= 0 {
		opts.MailSpanDays = 365
	}
	if opts.MailLocalCopyWindow == "" {
		opts.MailLocalCopyWindow = "90d"
	}
	switch opts.MailLocalCopyWindow {
	case "30d", "90d", "1y", "all":
	default:
		return fmt.Errorf("seed: invalid mail local copy window %q (want 30d, 90d, 1y, or all)", opts.MailLocalCopyWindow)
	}
	if strings.TrimSpace(opts.MailUser) == "" {
		opts.MailUser = strings.TrimSpace(opts.Email)
	}
	if opts.MailPassword == "" {
		opts.MailPassword = DefaultMailPassword
	}
	return nil
}

type seedUser struct {
	ID          string
	WorkspaceID string
	Email       string
	Username    string
}

func sampleRuntimeMem(peakHeap, peakSys *uint64) {
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	if ms.HeapAlloc > *peakHeap {
		*peakHeap = ms.HeapAlloc
	}
	if ms.Sys > *peakSys {
		*peakSys = ms.Sys
	}
}

func openSeedInstance(
	prefix string,
	baseEnv map[string]string,
	dataDir, tomlPath string,
	logDst io.Writer,
	argon2 *app.Argon2Params,
	busyCount *atomic.Int64,
) (*app.Instance, io.Closer, error) {
	env := make(map[string]string, len(baseEnv)+2)
	for k, v := range baseEnv {
		env[k] = v
	}
	if dataDir != "" {
		env["OUTPOST_DATA_DIR"] = dataDir
	}
	if _, ok := env["OUTPOST_PUBLIC_URL"]; !ok {
		env["OUTPOST_PUBLIC_URL"] = "http://127.0.0.1:8080"
	}

	logSink := &busyWatchingWriter{
		dst:       logDst,
		busyCount: busyCount,
	}

	inst, err := app.New(app.Options{
		Env:              env,
		TOMLPath:         tomlPath,
		LogSink:          logSink,
		SkipEnvBootstrap: true,
		Argon2Params:     argon2,
		// Authenticator seam lets the in-process SSE waiters subscribe to
		// operational events without mutating sessions or audit logs.
		Authenticator: authctx.DenyAllAuthenticator{},
		SSEBufferSize: 1024,
	})
	if err != nil {
		return nil, nil, fmt.Errorf("%s: init instance: %w", prefix, err)
	}

	lock, err := db.LockDataDir(inst.Config().DataDir)
	if err != nil {
		_ = inst.Close()
		return nil, nil, fmt.Errorf("%s: lock data dir: %w", prefix, err)
	}
	return inst, lock, nil
}

func ensureSeedUser(ctx context.Context, inst *app.Instance, opts Options) (user seedUser, bootstrapped bool, err error) {
	if !inst.IsInitialized(ctx) {
		user, _, err := inst.Auth().BootstrapHeadless(ctx, auth.SetupInput{
			Email:        opts.Email,
			Username:     opts.Username,
			DisplayName:  opts.DisplayName,
			Password:     opts.Password,
			InstanceName: opts.InstanceName,
			Source:       "cli",
		}, false)
		if err != nil {
			return seedUser{}, false, fmt.Errorf("seed: bootstrap admin user: %w", err)
		}
		return seedUser{
			ID:          user.ID,
			WorkspaceID: user.WorkspaceID,
			Email:       user.Email,
			Username:    user.Username,
		}, true, nil
	}

	row, err := inst.DB().Queries().GetUserWithWorkspaceByIdentifier(ctx, sqlcgen.GetUserWithWorkspaceByIdentifierParams{
		Username: opts.Username,
		Email:    opts.Email,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return seedUser{}, false, fmt.Errorf("seed: instance already initialized, but user %q / %q was not found", opts.Email, opts.Username)
	}
	if err != nil {
		return seedUser{}, false, fmt.Errorf("seed: lookup user: %w", err)
	}
	return seedUser{
		ID:          row.ID,
		WorkspaceID: row.WorkspaceID,
		Email:       row.Email,
		Username:    row.Username,
	}, false, nil
}

// ensureWorkspaceEmpty refuses to seed into a Workspace that already holds
// user data, preventing duplicate events, colliding contact UIDs, or duplicate
// Mail Accounts on a second run. The Calendar and Address Book every new
// Workspace starts with do not count, and the seed adds its own beside them.
// Any other one does: the seed reuses a collection whose slug matches its own,
// so it would put demo data into a Calendar or Address Book the User made.
func ensureWorkspaceEmpty(ctx context.Context, store *db.Store, workspaceID string) error {
	r := store.Reader()
	checks := []struct {
		label string
		query string
	}{
		{"drive files", `SELECT COUNT(*) FROM drive_items WHERE workspace_id = ? AND kind = 'file'`},
		{"calendars", `SELECT COUNT(*) FROM calendars WHERE workspace_id = ? AND slug <> 'calendar'`},
		{"calendar events", `SELECT COUNT(*) FROM calendar_events WHERE workspace_id = ?`},
		{"address books", `SELECT COUNT(*) FROM address_books WHERE workspace_id = ? AND slug <> 'contacts'`},
		{"contacts", `SELECT COUNT(*) FROM contacts WHERE workspace_id = ?`},
		{"tasks", `SELECT COUNT(*) FROM tasks WHERE workspace_id = ?`},
		{"mail accounts", `SELECT COUNT(*) FROM mail_accounts WHERE workspace_id = ?`},
	}
	for _, chk := range checks {
		var n int64
		if err := r.QueryRowContext(ctx, chk.query, workspaceID).Scan(&n); err != nil {
			return fmt.Errorf("seed: check existing %s: %w", chk.label, err)
		}
		if n > 0 {
			return fmt.Errorf("seed: workspace %s already contains %d %s; seed requires an empty Workspace (use a fresh --data-dir)", workspaceID, n, chk.label)
		}
	}
	return nil
}

func collectCounts(ctx context.Context, store *db.Store, workspaceID string) (PillarCounts, error) {
	var c PillarCounts
	r := store.Reader()
	queries := []struct {
		dest  *int64
		query string
	}{
		{&c.DriveFiles, `SELECT COUNT(*) FROM drive_items WHERE workspace_id = ? AND kind = 'file' AND rel_path NOT LIKE 'Notes/%' AND rel_path NOT LIKE '.trash/%'`},
		{&c.DriveFolders, `SELECT COUNT(*) FROM drive_items WHERE workspace_id = ? AND kind = 'folder' AND rel_path <> '.trash' AND rel_path NOT LIKE '.trash/%'`},
		{&c.DriveFTSRows, `SELECT COUNT(*) FROM drive_fts_entries WHERE workspace_id = ?`},
		{&c.Notes, `SELECT COUNT(*) FROM indexed_note_metadata WHERE workspace_id = ?`},
		{&c.NotesFTSRows, `SELECT COUNT(*) FROM notes_fts_entries WHERE workspace_id = ?`},
		{&c.Calendars, `SELECT COUNT(*) FROM calendars WHERE workspace_id = ?`},
		{&c.CalendarEvents, `SELECT COUNT(*) FROM calendar_events WHERE workspace_id = ?`},
		{&c.AddressBooks, `SELECT COUNT(*) FROM address_books WHERE workspace_id = ?`},
		{&c.ContactGroups, `SELECT COUNT(*) FROM contact_groups WHERE workspace_id = ?`},
		{&c.Contacts, `SELECT COUNT(*) FROM contacts WHERE workspace_id = ?`},
		{&c.MailAccounts, `SELECT COUNT(*) FROM mail_accounts WHERE workspace_id = ?`},
		{&c.MailFolders, `SELECT COUNT(*) FROM mail_folders WHERE workspace_id = ?`},
		{&c.MailMessages, `SELECT COUNT(*) FROM mail_messages WHERE workspace_id = ?`},
		{&c.MailThreads, `SELECT COUNT(DISTINCT thread_id) FROM mail_messages WHERE workspace_id = ? AND thread_id <> ''`},
		{&c.MailBlobs, `SELECT COUNT(*) FROM mail_blobs WHERE workspace_id = ?`},
		{&c.Tasks, `SELECT COUNT(*) FROM tasks WHERE workspace_id = ? AND deleted_at IS NULL`},
		{&c.ShareLinks, `SELECT COUNT(*) FROM share_links WHERE workspace_id = ? AND revoked_at IS NULL`},
	}
	for _, q := range queries {
		if err := r.QueryRowContext(ctx, q.query, workspaceID).Scan(q.dest); err != nil {
			return PillarCounts{}, fmt.Errorf("count query %q: %w", q.query, err)
		}
	}

	// FTS tables keyed by entity IDs joined to workspace_id.
	if err := r.QueryRowContext(ctx, `SELECT COUNT(*) FROM calendar_fts WHERE ws_token = 'ws' || lower(hex(?))`, workspaceID).Scan(&c.CalendarFTS); err != nil {
		return PillarCounts{}, fmt.Errorf("count calendar_fts: %w", err)
	}
	if err := r.QueryRowContext(ctx, `SELECT COUNT(*) FROM contacts_fts_entries e JOIN contacts ct ON ct.id = e.contact_id WHERE ct.workspace_id = ?`, workspaceID).Scan(&c.ContactsFTS); err != nil {
		return PillarCounts{}, fmt.Errorf("count contacts_fts_entries: %w", err)
	}
	if err := r.QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_fts_entries e JOIN mail_messages m ON m.id = e.message_id WHERE m.workspace_id = ?`, workspaceID).Scan(&c.MailFTSRows); err != nil {
		return PillarCounts{}, fmt.Errorf("count mail_fts_entries: %w", err)
	}
	if err := r.QueryRowContext(ctx, `SELECT COUNT(*) FROM tasks_fts_entries e JOIN tasks t ON t.id = e.task_id WHERE t.workspace_id = ?`, workspaceID).Scan(&c.TasksFTSRows); err != nil {
		return PillarCounts{}, fmt.Errorf("count tasks_fts_entries: %w", err)
	}
	return c, nil
}

func progressf(w io.Writer, format string, args ...any) {
	if w != nil {
		_, _ = fmt.Fprintf(w, format, args...)
	}
}

type busyWatchingWriter struct {
	mu        sync.Mutex
	dst       io.Writer
	busyCount *atomic.Int64
}

func (w *busyWatchingWriter) Write(p []byte) (int, error) {
	lower := bytes.ToLower(p)
	if bytes.Contains(lower, []byte("sqlite_busy")) || bytes.Contains(lower, []byte("database is locked")) {
		w.busyCount.Add(1)
	}
	if w.dst == nil {
		return len(p), nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.dst.Write(p)
}

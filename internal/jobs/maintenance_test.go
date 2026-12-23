package jobs_test

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type seedJobRow struct {
	ID             string
	WorkspaceID    string
	Pool           jobs.Pool
	Kind           string
	Status         jobs.Status
	RunAt          time.Time
	LeaseOwner     string
	LeaseExpiresAt *time.Time
	CreatedAt      time.Time
	UpdatedAt      time.Time
	ClearedAt      *time.Time
}

func insertSeedJob(t *testing.T, store *db.Store, row seedJobRow) string {
	t.Helper()
	if row.ID == "" {
		row.ID = id.MustNew(id.PrefixJob)
	}
	if row.Pool == "" {
		row.Pool = jobs.PoolIO
	}
	if row.Kind == "" {
		row.Kind = "test.prune_fixture"
	}
	if row.RunAt.IsZero() {
		row.RunAt = row.CreatedAt
	}
	var wsID sql.NullString
	if row.WorkspaceID != "" {
		wsID = sql.NullString{String: row.WorkspaceID, Valid: true}
	}
	var leaseOwner sql.NullString
	if row.LeaseOwner != "" {
		leaseOwner = sql.NullString{String: row.LeaseOwner, Valid: true}
	}
	var leaseExp sql.NullString
	if row.LeaseExpiresAt != nil {
		leaseExp = sql.NullString{String: row.LeaseExpiresAt.UTC().Format(jobs.TimestampFormat), Valid: true}
	}
	var clearedAt sql.NullString
	if row.ClearedAt != nil {
		clearedAt = sql.NullString{String: row.ClearedAt.UTC().Format(jobs.TimestampFormat), Valid: true}
	}
	_, err := store.Writer().ExecContext(t.Context(), `
		INSERT INTO jobs (
			id, workspace_id, pool, kind, dedupe_key, payload_json,
			status, attempts, max_attempts, run_at,
			lease_owner, lease_expires_at, progress_json, last_error,
			created_at, updated_at, cleared_at
		) VALUES (
			?, ?, ?, ?, NULL, '{}',
			?, 1, 3, ?,
			?, ?, NULL, NULL,
			?, ?, ?
		)`,
		row.ID, wsID, string(row.Pool), row.Kind,
		string(row.Status), row.RunAt.UTC().Format(jobs.TimestampFormat),
		leaseOwner, leaseExp,
		row.CreatedAt.UTC().Format(jobs.TimestampFormat),
		row.UpdatedAt.UTC().Format(jobs.TimestampFormat),
		clearedAt,
	)
	if err != nil {
		t.Fatalf("insertSeedJob(%s): %v", row.ID, err)
	}
	return row.ID
}

func waitPruneJobsSucceeded(t *testing.T, updates <-chan jobs.Job) jobs.Job {
	t.Helper()
	for {
		select {
		case j := <-updates:
			if j.Kind == jobs.KindPruneJobs && j.Status == jobs.StatusSucceeded {
				return j
			}
		case <-t.Context().Done():
			t.Fatalf("context cancelled waiting for %s to succeed: %v", jobs.KindPruneJobs, t.Context().Err())
		}
	}
}

func assertJobExists(t *testing.T, mgr *jobs.Manager, jobID, label string) {
	t.Helper()
	if _, err := mgr.GetJob(t.Context(), jobID); err != nil {
		t.Fatalf("expected job %s (%s) to remain, got err: %v", label, jobID, err)
	}
}

func assertJobPruned(t *testing.T, mgr *jobs.Manager, jobID, label string) {
	t.Helper()
	j, err := mgr.GetJob(t.Context(), jobID)
	if !errors.Is(err, jobs.ErrJobNotFound) {
		t.Fatalf("expected job %s (%s) to be pruned (ErrJobNotFound), got job=%+v err=%v", label, jobID, j, err)
	}
}

func listFilesRecursive(t *testing.T, root string) []string {
	t.Helper()
	var files []string
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		files = append(files, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		t.Fatalf("WalkDir(%s): %v", root, err)
	}
	slices.Sort(files)
	return files
}

func TestDailyJobPruningRetentionAndStatusRules(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	t0 := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(t0)
	dataDir := filepath.Join(t.TempDir(), "data")
	store := openJobsStore(t, dataDir, fc)
	t.Cleanup(func() { _ = store.Close() })

	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	syncSvc := wsync.NewService(store, fc)

	mgr, err := jobs.NewManager(jobs.Options{
		Store: store,
		Clock: fc,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	updates := make(chan jobs.Job, 256)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		updates <- j
	})

	if err := jobs.RegisterMaintenanceJobs(mgr, store, syncSvc, fc, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	// First daily run fires at run1 = t0 + 24h.
	run1 := t0.Add(jobs.DailyPruningInterval)
	justUnder30d := run1.Add(-(29*24*time.Hour + 23*time.Hour + 59*time.Minute))
	exact30d := run1.Add(-30 * 24 * time.Hour)
	over30d := run1.Add(-(30*24*time.Hour + time.Second))
	veryOld := run1.Add(-90 * 24 * time.Hour)
	farFuture := run1.Add(72 * time.Hour)

	succeededOld := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusSucceeded,
		CreatedAt: veryOld,
		UpdatedAt: over30d,
	})
	succeededExact30d := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusSucceeded,
		CreatedAt: veryOld,
		UpdatedAt: exact30d,
	})
	succeededJustUnder := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusSucceeded,
		CreatedAt: veryOld,
		UpdatedAt: justUnder30d,
	})

	clearedOld := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusFailed,
		CreatedAt: veryOld,
		UpdatedAt: veryOld,
		ClearedAt: &over30d,
	})
	// Originally created and failed 90 days ago, but cleared only 29d23h59m before run1.
	clearedRecentOfOldFailure := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusFailed,
		CreatedAt: veryOld,
		UpdatedAt: veryOld,
		ClearedAt: &justUnder30d,
	})

	failedUnclearedOld := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusFailed,
		CreatedAt: veryOld,
		UpdatedAt: veryOld,
	})
	cancelledOld := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusCancelled,
		CreatedAt: veryOld,
		UpdatedAt: veryOld,
	})
	queuedOld := insertSeedJob(t, store, seedJobRow{
		Status:    jobs.StatusQueued,
		RunAt:     farFuture,
		CreatedAt: veryOld,
		UpdatedAt: veryOld,
	})
	runningOld := insertSeedJob(t, store, seedJobRow{
		Status:         jobs.StatusRunning,
		RunAt:          veryOld,
		LeaseOwner:     "worker-test",
		LeaseExpiresAt: &farFuture,
		CreatedAt:      veryOld,
		UpdatedAt:      veryOld,
	})

	filesBefore := listFilesRecursive(t, dataDir)

	// Advance clock 24h so the first daily prune runs.
	fc.Advance(jobs.DailyPruningInterval)
	waitPruneJobsSucceeded(t, updates)

	// Run 1 expectations:
	assertJobPruned(t, mgr, succeededOld, "succeeded >30d")
	assertJobExists(t, mgr, succeededExact30d, "succeeded at exactly 30d")
	assertJobExists(t, mgr, succeededJustUnder, "succeeded at 29d23h59m")

	assertJobPruned(t, mgr, clearedOld, "cleared >30d after cleared_at")
	assertJobExists(t, mgr, clearedRecentOfOldFailure, "cleared at 29d23h59m after cleared_at despite old failure")

	assertJobExists(t, mgr, failedUnclearedOld, "uncleared failed >30d")
	assertJobExists(t, mgr, cancelledOld, "cancelled >30d")
	assertJobExists(t, mgr, queuedOld, "queued >30d")
	assertJobExists(t, mgr, runningOld, "running >30d")

	// Pruning must write no backup file anywhere under dataDir.
	if filesAfterRun1 := listFilesRecursive(t, dataDir); !slices.Equal(filesBefore, filesAfterRun1) {
		t.Fatalf("dataDir files changed after run 1: before=%v after=%v", filesBefore, filesAfterRun1)
	}

	// Advance another 24h so jobs that were <=30d at run1 are now >30d old.
	fc.Advance(jobs.DailyPruningInterval)
	waitPruneJobsSucceeded(t, updates)

	assertJobPruned(t, mgr, succeededExact30d, "succeeded now 31d old")
	assertJobPruned(t, mgr, succeededJustUnder, "succeeded now 30d23h59m old")
	assertJobPruned(t, mgr, clearedRecentOfOldFailure, "cleared now 30d23h59m after cleared_at")

	// Uncleared failed, cancelled, queued, and running jobs are still never pruned.
	assertJobExists(t, mgr, failedUnclearedOld, "uncleared failed still kept after run 2")
	assertJobExists(t, mgr, cancelledOld, "cancelled still kept after run 2")
	assertJobExists(t, mgr, queuedOld, "queued still kept after run 2")
	assertJobExists(t, mgr, runningOld, "running still kept after run 2")

	if filesAfterRun2 := listFilesRecursive(t, dataDir); !slices.Equal(filesBefore, filesAfterRun2) {
		t.Fatalf("dataDir files changed after run 2: before=%v after=%v", filesBefore, filesAfterRun2)
	}
}

func TestDailyJobPruningSkipsReferencedJobs(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	t0 := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(t0)
	store := openJobsStore(t, filepath.Join(t.TempDir(), "data"), fc)
	t.Cleanup(func() { _ = store.Close() })

	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	syncSvc := wsync.NewService(store, fc)

	mgr, err := jobs.NewManager(jobs.Options{
		Store: store,
		Clock: fc,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	updates := make(chan jobs.Job, 256)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		updates <- j
	})

	if err := jobs.RegisterMaintenanceJobs(mgr, store, syncSvc, fc, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	nowStr := t0.Format(jobs.TimestampFormat)
	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_prune_refs"
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO users (id, email, username, display_name, is_admin, status, storage_slug, created_at, updated_at)
		VALUES (?, 'admin@example.test', 'admin', 'Admin', 1, 'active', 'admin', ?, ?)`,
		userID, nowStr, nowStr,
	); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`,
		wsID, userID, nowStr,
	); err != nil {
		t.Fatalf("insert workspace: %v", err)
	}

	oldTime := t0.Add(-45 * 24 * time.Hour)
	seedOldSucceeded := func() string {
		return insertSeedJob(t, store, seedJobRow{
			WorkspaceID: wsID,
			Status:      jobs.StatusSucceeded,
			CreatedAt:   oldTime,
			UpdatedAt:   oldTime,
		})
	}
	seedOldCleared := func() string {
		return insertSeedJob(t, store, seedJobRow{
			WorkspaceID: wsID,
			Status:      jobs.StatusFailed,
			CreatedAt:   oldTime,
			UpdatedAt:   oldTime,
			ClearedAt:   &oldTime,
		})
	}

	// 1. Sync connections (CalDAV/CardDAV/Google) — FK REFERENCES jobs(id) ON DELETE SET NULL.
	syncConnSuccJob := seedOldSucceeded()
	syncConnClearedJob := seedOldCleared()
	for _, tc := range []struct {
		id    string
		jobID sql.NullString
	}{
		{"scon_dav_succ", sql.NullString{String: syncConnSuccJob, Valid: true}},
		{"scon_dav_cleared", sql.NullString{String: syncConnClearedJob, Valid: true}},
		// NULL job_id row ensures NULLs never block pruning unreferenced jobs.
		{"scon_dav_null", sql.NullString{}},
	} {
		if _, err := store.Writer().ExecContext(ctx, `
			INSERT INTO sync_connections (id, workspace_id, kind, state, job_id)
			VALUES (?, ?, 'caldav', 'ready', ?)`,
			tc.id, wsID, tc.jobID,
		); err != nil {
			t.Fatalf("insert sync_connection %s: %v", tc.id, err)
		}
	}

	// 2. Calendar subscriptions (backed by sync_connections.job_id).
	calSubSuccJob := seedOldSucceeded()
	calSubClearedJob := seedOldCleared()
	for _, tc := range []struct {
		id    string
		jobID string
	}{
		{"scon_ics_succ", calSubSuccJob},
		{"scon_ics_cleared", calSubClearedJob},
	} {
		if _, err := store.Writer().ExecContext(ctx, `
			INSERT INTO sync_connections (id, workspace_id, kind, state, job_id)
			VALUES (?, ?, 'ics_feed', 'ready', ?)`,
			tc.id, wsID, tc.jobID,
		); err != nil {
			t.Fatalf("insert calendar subscription sync_connection %s: %v", tc.id, err)
		}
		if _, err := store.Writer().ExecContext(ctx, `
			INSERT INTO calendar_subscriptions (connection_id, origin, source_cipher)
			VALUES (?, 'https://calendar.example.test', 'cipher')`,
			tc.id,
		); err != nil {
			t.Fatalf("insert calendar_subscription %s: %v", tc.id, err)
		}
	}

	// 3. Mail account sync state (stored job_id without FK).
	mailSyncSuccJob := seedOldSucceeded()
	mailSyncClearedJob := seedOldCleared()
	for _, tc := range []struct {
		acctID string
		jobID  sql.NullString
	}{
		{"macct_succ", sql.NullString{String: mailSyncSuccJob, Valid: true}},
		{"macct_cleared", sql.NullString{String: mailSyncClearedJob, Valid: true}},
		{"macct_null", sql.NullString{}},
	} {
		if _, err := store.Writer().ExecContext(ctx, `
			INSERT INTO mail_accounts (
				id, workspace_id, name, email, imap_host, imap_port, imap_security, imap_username,
				created_at, updated_at
			) VALUES (?, ?, 'Mail', ? || '@example.test', 'imap.example.test', 993, 'tls', 'user', ?, ?)`,
			tc.acctID, wsID, tc.acctID, nowStr, nowStr,
		); err != nil {
			t.Fatalf("insert mail_account %s: %v", tc.acctID, err)
		}
		if _, err := store.Writer().ExecContext(ctx, `
			INSERT INTO mail_account_sync_state (mail_account_id, workspace_id, job_id, updated_at)
			VALUES (?, ?, ?, ?)`,
			tc.acctID, wsID, tc.jobID, nowStr,
		); err != nil {
			t.Fatalf("insert mail_account_sync_state %s: %v", tc.acctID, err)
		}
	}

	// 4. Backup runs (stored job_id without FK).
	backupSuccJob := insertSeedJob(t, store, seedJobRow{
		Pool:      jobs.PoolMaintenance,
		Status:    jobs.StatusSucceeded,
		CreatedAt: oldTime,
		UpdatedAt: oldTime,
	})
	backupClearedJob := insertSeedJob(t, store, seedJobRow{
		Pool:      jobs.PoolMaintenance,
		Status:    jobs.StatusFailed,
		CreatedAt: oldTime,
		UpdatedAt: oldTime,
		ClearedAt: &oldTime,
	})
	for _, tc := range []struct {
		runID  string
		status string
		jobID  sql.NullString
	}{
		{"brun_succ", "succeeded", sql.NullString{String: backupSuccJob, Valid: true}},
		{"brun_cleared", "failed", sql.NullString{String: backupClearedJob, Valid: true}},
		{"brun_null", "succeeded", sql.NullString{}},
	} {
		if err := store.WriteQueries().InsertBackupRun(ctx, sqlcgen.InsertBackupRunParams{
			ID:         tc.runID,
			Kind:       "scheduled",
			Status:     tc.status,
			JobID:      tc.jobID,
			StartedAt:  oldTime.Format(jobs.TimestampFormat),
			FinishedAt: oldTime.Format(jobs.TimestampFormat),
		}); err != nil {
			t.Fatalf("InsertBackupRun %s: %v", tc.runID, err)
		}
	}

	// 5. Unreferenced old jobs in the same run must be pruned cleanly.
	unreferencedSucc := seedOldSucceeded()
	unreferencedCleared := seedOldCleared()

	// Run 1: advance 24h so maintenance.prune_jobs executes.
	fc.Advance(jobs.DailyPruningInterval)
	waitPruneJobsSucceeded(t, updates)

	// Unreferenced old jobs were pruned.
	assertJobPruned(t, mgr, unreferencedSucc, "unreferenced old succeeded")
	assertJobPruned(t, mgr, unreferencedCleared, "unreferenced old cleared")

	// All referenced old jobs remain intact.
	referenced := []struct {
		id    string
		label string
	}{
		{syncConnSuccJob, "sync_connections succeeded"},
		{syncConnClearedJob, "sync_connections cleared"},
		{calSubSuccJob, "calendar_subscriptions succeeded"},
		{calSubClearedJob, "calendar_subscriptions cleared"},
		{mailSyncSuccJob, "mail_account_sync_state succeeded"},
		{mailSyncClearedJob, "mail_account_sync_state cleared"},
		{backupSuccJob, "backup_runs succeeded"},
		{backupClearedJob, "backup_runs cleared"},
	}
	for _, ref := range referenced {
		assertJobExists(t, mgr, ref.id, ref.label)
	}

	// Verify sync_connections.job_id pointers were not nulled out by FK ON DELETE SET NULL.
	for _, tc := range []struct {
		connID string
		want   string
	}{
		{"scon_dav_succ", syncConnSuccJob},
		{"scon_dav_cleared", syncConnClearedJob},
		{"scon_ics_succ", calSubSuccJob},
		{"scon_ics_cleared", calSubClearedJob},
	} {
		var got sql.NullString
		if err := store.Reader().QueryRowContext(ctx, `SELECT job_id FROM sync_connections WHERE id = ?`, tc.connID).Scan(&got); err != nil {
			t.Fatalf("select sync_connections(%s): %v", tc.connID, err)
		}
		if !got.Valid || got.String != tc.want {
			t.Fatalf("sync_connections(%s).job_id = %+v, want %q", tc.connID, got, tc.want)
		}
	}

	// Clear all pointers and verify the next daily prune removes every formerly-referenced old job.
	for _, stmt := range []string{
		`UPDATE sync_connections SET job_id = NULL`,
		`UPDATE mail_account_sync_state SET job_id = NULL`,
		`UPDATE backup_runs SET job_id = NULL`,
	} {
		if _, err := store.Writer().ExecContext(ctx, stmt); err != nil {
			t.Fatalf("exec %q: %v", stmt, err)
		}
	}

	fc.Advance(jobs.DailyPruningInterval)
	waitPruneJobsSucceeded(t, updates)

	for _, ref := range referenced {
		assertJobPruned(t, mgr, ref.id, ref.label+" after reference removed")
	}
}

func seedTasksWorkspace(t *testing.T, store *db.Store, now time.Time, slug, prefJSON string) (wsID, inboxID, doneID string) {
	t.Helper()
	ctx := t.Context()
	nowStr := now.UTC().Format(jobs.TimestampFormat)
	userID := id.MustNew(id.PrefixUser)
	wsID = "ws_" + slug
	inboxID = id.MustNew(id.PrefixTaskColumn)
	doneID = id.MustNew(id.PrefixTaskColumn)

	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO users (id, email, username, display_name, is_admin, status, storage_slug, created_at, updated_at)
		VALUES (?, ? || '@example.test', ?, ?, 0, 'active', ?, ?, ?)`,
		userID, slug, slug, slug, slug, nowStr, nowStr,
	); err != nil {
		t.Fatalf("insert user %s: %v", slug, err)
	}
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`,
		wsID, userID, nowStr,
	); err != nil {
		t.Fatalf("insert workspace %s: %v", slug, err)
	}
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO task_counters (workspace_id, next_number) VALUES (?, 1)`, wsID); err != nil {
		t.Fatalf("insert task_counters %s: %v", slug, err)
	}
	for _, c := range []struct {
		id, name, role, pos string
	}{
		{inboxID, "Inbox", "inbox", "C"},
		{doneID, "Done", "done", "o"},
	} {
		if _, err := store.Writer().ExecContext(ctx, `
			INSERT INTO task_columns (id, workspace_id, name, role, position, version, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
			c.id, wsID, c.name, c.role, c.pos, nowStr, nowStr,
		); err != nil {
			t.Fatalf("insert column %s: %v", c.name, err)
		}
	}
	if prefJSON != "" {
		if _, err := store.Writer().ExecContext(ctx, `
			INSERT INTO user_preferences (workspace_id, document, revision, updated_at)
			VALUES (?, ?, 1, ?)`, wsID, prefJSON, nowStr,
		); err != nil {
			t.Fatalf("insert preferences %s: %v", slug, err)
		}
	}
	return wsID, inboxID, doneID
}

type seedMaintTask struct {
	WorkspaceID    string
	TaskNumber     int64
	ParentID       string
	ColumnID       string
	Title          string
	RecurrenceFreq string
	ReturnDate     string
	CompletedAt    *time.Time
	DeletedAt      *time.Time
	Now            time.Time
}

func insertMaintTask(t *testing.T, store *db.Store, row seedMaintTask) string {
	t.Helper()
	ctx := t.Context()
	taskID := id.MustNew(id.PrefixTask)
	nowStr := row.Now.UTC().Format(jobs.TimestampFormat)
	var parentID, recFreq, retDate, completedAt, deletedAt sql.NullString
	if row.ParentID != "" {
		parentID = sql.NullString{String: row.ParentID, Valid: true}
	}
	if row.RecurrenceFreq != "" {
		recFreq = sql.NullString{String: row.RecurrenceFreq, Valid: true}
	}
	if row.ReturnDate != "" {
		retDate = sql.NullString{String: row.ReturnDate, Valid: true}
	}
	if row.CompletedAt != nil {
		completedAt = sql.NullString{String: row.CompletedAt.UTC().Format(jobs.TimestampFormat), Valid: true}
	}
	if row.DeletedAt != nil {
		deletedAt = sql.NullString{String: row.DeletedAt.UTC().Format(jobs.TimestampFormat), Valid: true}
	}
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO tasks (
			id, workspace_id, task_number, parent_id, column_id, position,
			title, description, priority, recurrence_freq, return_date,
			completed_at, deleted_at, version, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, 'M', ?, '', 'none', ?, ?, ?, ?, 1, ?, ?)`,
		taskID, row.WorkspaceID, row.TaskNumber, parentID, row.ColumnID,
		row.Title, recFreq, retDate, completedAt, deletedAt, nowStr, nowStr,
	); err != nil {
		t.Fatalf("insert task %s: %v", row.Title, err)
	}
	res, err := store.Writer().ExecContext(ctx, `INSERT INTO tasks_fts_entries (task_id) VALUES (?)`, taskID)
	if err != nil {
		t.Fatalf("insert tasks_fts_entries %s: %v", taskID, err)
	}
	rowID, err := res.LastInsertId()
	if err != nil {
		t.Fatalf("LastInsertId: %v", err)
	}
	if _, err := store.Writer().ExecContext(ctx, `
		INSERT INTO tasks_fts (rowid, ws_token, task_id, task_ref, title, tags, description, waiting_on)
		VALUES (?, 'ws', ?, 'T-01', ?, '', '', '')`,
		rowID, taskID, row.Title,
	); err != nil {
		t.Fatalf("insert tasks_fts %s: %v", taskID, err)
	}
	return taskID
}

func TestDailyTasksAutoArchiveAndTrashPurgeJobs(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	t0 := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(t0)
	store := openJobsStore(t, filepath.Join(t.TempDir(), "data"), fc)
	t.Cleanup(func() { _ = store.Close() })

	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	syncSvc := wsync.NewService(store, fc)

	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: fc})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	updates := make(chan jobs.Job, 256)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		updates <- j
	})

	if err := jobs.RegisterMaintenanceJobs(mgr, store, syncSvc, fc, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	run1 := t0.Add(jobs.DailyPruningInterval)

	// Four workspaces covering 1w, default 2w (no prefs row), 1m, and never.
	ws1w, _, done1w := seedTasksWorkspace(t, store, t0, "user1w", `{"tasks_auto_archive":"1w"}`)
	ws2w, inbox2w, done2w := seedTasksWorkspace(t, store, t0, "user2w", "")
	ws1m, _, done1m := seedTasksWorkspace(t, store, t0, "user1m", `{"tasks_auto_archive":"1m"}`)
	wsNever, _, doneNever := seedTasksWorkspace(t, store, t0, "usernever", `{"tasks_auto_archive":"never"}`)

	over1w := run1.Add(-(7*24*time.Hour + time.Second))
	exact1w := run1.Add(-7 * 24 * time.Hour)
	over2w := run1.Add(-(14*24*time.Hour + time.Second))
	under2w := run1.Add(-13 * 24 * time.Hour)
	over1m := run1.Add(-(30*24*time.Hour + time.Second))
	under1m := run1.Add(-29 * 24 * time.Hour)
	veryOld := run1.Add(-60 * 24 * time.Hour)

	// 1w workspace: >7d archived (+ subtask), exact 7d kept, recurring >7d kept.
	t1wOld := insertMaintTask(t, store, seedMaintTask{WorkspaceID: ws1w, TaskNumber: 1, ColumnID: done1w, Title: "1w old", CompletedAt: &over1w, Now: t0})
	t1wOldSub := insertMaintTask(t, store, seedMaintTask{WorkspaceID: ws1w, TaskNumber: 2, ParentID: t1wOld, ColumnID: done1w, Title: "1w old sub", CompletedAt: &over1w, Now: t0})
	t1wExact := insertMaintTask(t, store, seedMaintTask{WorkspaceID: ws1w, TaskNumber: 3, ColumnID: done1w, Title: "1w exact", CompletedAt: &exact1w, Now: t0})
	t1wRec := insertMaintTask(t, store, seedMaintTask{WorkspaceID: ws1w, TaskNumber: 4, ColumnID: done1w, Title: "1w recurring", RecurrenceFreq: "weekly", ReturnDate: "2026-12-10", CompletedAt: &veryOld, Now: t0})

	// Default 2w workspace: >14d archived, <14d kept, plus Trash purge cases (>=30d purged under <= cutoff, <30d kept).
	t2wOld := insertMaintTask(t, store, seedMaintTask{WorkspaceID: ws2w, TaskNumber: 1, ColumnID: done2w, Title: "2w old", CompletedAt: &over2w, Now: t0})
	t2wFresh := insertMaintTask(t, store, seedMaintTask{WorkspaceID: ws2w, TaskNumber: 2, ColumnID: done2w, Title: "2w fresh", CompletedAt: &under2w, Now: t0})
	exact30d := run1.Add(-30 * 24 * time.Hour)
	justUnder30d := run1.Add(-(30*24*time.Hour - time.Second))
	tTrashOld := insertMaintTask(t, store, seedMaintTask{WorkspaceID: ws2w, TaskNumber: 3, ColumnID: inbox2w, Title: "Trash old", DeletedAt: &over1m, Now: t0})
	tTrashOldSub := insertMaintTask(t, store, seedMaintTask{WorkspaceID: ws2w, TaskNumber: 4, ParentID: tTrashOld, ColumnID: inbox2w, Title: "Trash old sub", DeletedAt: &over1m, Now: t0})
	tTrashExact := insertMaintTask(t, store, seedMaintTask{WorkspaceID: ws2w, TaskNumber: 5, ColumnID: inbox2w, Title: "Trash exact 30d", DeletedAt: &exact30d, Now: t0})
	tTrashJustUnder := insertMaintTask(t, store, seedMaintTask{WorkspaceID: ws2w, TaskNumber: 6, ColumnID: inbox2w, Title: "Trash just under 30d", DeletedAt: &justUnder30d, Now: t0})

	// 1m workspace: >30d archived, <30d kept.
	t1mOld := insertMaintTask(t, store, seedMaintTask{WorkspaceID: ws1m, TaskNumber: 1, ColumnID: done1m, Title: "1m old", CompletedAt: &over1m, Now: t0})
	t1mFresh := insertMaintTask(t, store, seedMaintTask{WorkspaceID: ws1m, TaskNumber: 2, ColumnID: done1m, Title: "1m fresh", CompletedAt: &under1m, Now: t0})

	// Never workspace: 60d old task in Done stays unarchived.
	tNeverOld := insertMaintTask(t, store, seedMaintTask{WorkspaceID: wsNever, TaskNumber: 1, ColumnID: doneNever, Title: "Never old", CompletedAt: &veryOld, Now: t0})

	// Advance 24h so both daily task maintenance jobs fire.
	fc.Advance(jobs.DailyPruningInterval)
	gotAutoArch, gotPurge := false, false
	for !gotAutoArch || !gotPurge {
		select {
		case j := <-updates:
			if j.Status != jobs.StatusSucceeded {
				continue
			}
			if j.Kind == jobs.KindAutoArchiveTasks {
				gotAutoArch = true
			}
			if j.Kind == jobs.KindPurgeTrashedTasks {
				gotPurge = true
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for daily task jobs: autoArchive=%v purge=%v", gotAutoArch, gotPurge)
		}
	}

	assertArchived := func(taskID, label string, wantArchived bool) {
		t.Helper()
		var archivedAt sql.NullString
		if err := store.Reader().QueryRowContext(ctx, `SELECT archived_at FROM tasks WHERE id = ?`, taskID).Scan(&archivedAt); err != nil {
			t.Fatalf("query archived_at %s: %v", label, err)
		}
		if archivedAt.Valid != wantArchived {
			t.Fatalf("%s archived_at.Valid = %v, want %v", label, archivedAt.Valid, wantArchived)
		}
	}
	assertTaskExists := func(taskID, label string, wantExists bool) {
		t.Helper()
		var cnt int
		if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM tasks WHERE id = ?`, taskID).Scan(&cnt); err != nil {
			t.Fatalf("count tasks %s: %v", label, err)
		}
		if (cnt == 1) != wantExists {
			t.Fatalf("%s exists = %v, want %v", label, cnt == 1, wantExists)
		}
		var ftsCnt int
		if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM tasks_fts WHERE task_id = ?`, taskID).Scan(&ftsCnt); err != nil {
			t.Fatalf("count tasks_fts %s: %v", label, err)
		}
		if (ftsCnt == 1) != wantExists {
			t.Fatalf("%s tasks_fts exists = %v, want %v", label, ftsCnt == 1, wantExists)
		}
	}

	assertArchived(t1wOld, "1w old", true)
	assertArchived(t1wOldSub, "1w old subtask", true)
	assertArchived(t1wExact, "1w exact", false)
	assertArchived(t1wRec, "1w recurring", false)

	assertArchived(t2wOld, "2w old", true)
	assertArchived(t2wFresh, "2w fresh", false)
	assertArchived(t1mOld, "1m old", true)
	assertArchived(t1mFresh, "1m fresh", false)
	assertArchived(tNeverOld, "never old", false)

	assertTaskExists(tTrashOld, "trash >30d", false)
	assertTaskExists(tTrashOldSub, "trash >30d sub", false)
	assertTaskExists(tTrashExact, "trash exact 30d (<= cutoff)", false)
	assertTaskExists(tTrashJustUnder, "trash just under 30d (> cutoff)", true)

	// Verify workspace_changes recorded task upserts (auto-archive) and deletes (purge).
	changes1w, err := syncSvc.ListChanges(ctx, wsync.ListParams{WorkspaceID: ws1w, Pillars: []string{"tasks"}, Limit: 20})
	if err != nil {
		t.Fatalf("ListChanges(ws1w): %v", err)
	}
	if len(changes1w.Items) != 2 {
		t.Fatalf("ws1w task changes = %+v, want 2 (parent + subtask)", changes1w.Items)
	}
	changes2w, err := syncSvc.ListChanges(ctx, wsync.ListParams{WorkspaceID: ws2w, Pillars: []string{"tasks"}, Limit: 20})
	if err != nil {
		t.Fatalf("ListChanges(ws2w): %v", err)
	}
	// Expect 1 upsert (t2wOld) + 3 deletes (tTrashOld + tTrashOldSub + tTrashExact).
	if len(changes2w.Items) != 4 {
		t.Fatalf("ws2w task changes = %+v, want 4 (1 auto-archive + 3 purge)", changes2w.Items)
	}
}

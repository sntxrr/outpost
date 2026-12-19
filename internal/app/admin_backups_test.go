package app_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const adminBackupsPath = "/api/v1/admin/backups"

func init() {
	registerAdminContentCheck("admin_backups", func(t *testing.T, f adminContentFixture) []byte {
		if _, err := backup.Create(t.Context(), backup.CreateOptions{
			DataDir: f.ti.DataDir,
			DBPath:  f.ti.DB.DBPath(),
			Kind:    backup.KindManual,
			Clock:   f.ti.Clock,
		}); err != nil {
			t.Fatalf("seed backup for content privacy check: %v", err)
		}
		listBody := f.getAdmin(t, adminBackupsPath)
		parsed := decodeIsolation[httpapi.AdminBackupsListResponseBody](t, listBody)
		if len(parsed.Items) == 0 {
			t.Fatalf("expected non-empty backups list in content privacy check: %s", listBody)
		}
		itemBody := f.getAdmin(t, adminBackupsPath+"/"+parsed.Items[0].ID)

		out := make([]byte, 0, len(listBody)+1+len(itemBody))
		out = append(out, listBody...)
		out = append(out, '\n')
		out = append(out, itemBody...)
		return out
	})
}

func waitBackupUpdatedEvent(t *testing.T, reader *bufio.Reader) backup.ChangeEvent {
	t.Helper()
	for {
		ev, err := readAdminSSEEvent(reader)
		if err != nil {
			t.Fatalf("read admin event stream: %v", err)
		}
		if ev.Event != backup.AdminStreamEventBackupUpdated {
			continue
		}
		var payload backup.ChangeEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			t.Fatalf("decode backup.updated payload %q: %v", ev.Data, err)
		}
		return payload
	}
}

func TestAdminBackupsManualTriggerIdempotencyAuditAndInspect(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	headers := sameOriginHeaders(ti)

	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
		"email":        "backup-admin@example.test",
		"username":     "backupadmin",
		"display_name": "Backup Admin",
		"password":     isolationPassword,
	}, nil, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	adminCookie := requireAuditSessionCookie(t, ti, resp)

	// Open Admin SSE stream before triggering so we observe completion directly.
	sseCtx, sseCancel := context.WithCancel(t.Context())
	defer sseCancel()
	sseResp, sseReader := openSSEWithCookie(t, ti, sseCtx, adminEventsPath, adminCookie)
	defer sseResp.Body.Close()

	// Invalid Idempotency-Key is rejected with 422.
	badHeaders := sameOriginHeaders(ti)
	badHeaders["Idempotency-Key"] = "not-a-uuid"
	resp, body = doJSONReq(t, ti, http.MethodPost, adminBackupsPath, nil, adminCookie, badHeaders)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_idempotency_key")

	// Valid Idempotency-Key enqueues a manual backup job (202 Accepted).
	idemKey := uuid.NewString()
	triggerHeaders := sameOriginHeaders(ti)
	triggerHeaders["Idempotency-Key"] = idemKey
	resp, body = doJSONReq(t, ti, http.MethodPost, adminBackupsPath, nil, adminCookie, triggerHeaders)
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	first := decodeIsolation[httpapi.AdminBackupTriggerResponse](t, body)
	if !id.IsValid(id.PrefixJob, first.JobID) || first.Kind != string(backup.KindManual) {
		t.Fatalf("unexpected trigger response: %+v", first)
	}

	// Replaying the same Idempotency-Key returns the exact same job without duplicating.
	resp, body = doJSONReq(t, ti, http.MethodPost, adminBackupsPath, nil, adminCookie, triggerHeaders)
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	replay := decodeIsolation[httpapi.AdminBackupTriggerResponse](t, body)
	if replay.JobID != first.JobID {
		t.Fatalf("idempotent replay returned job %q, want %q", replay.JobID, first.JobID)
	}

	// Reusing the same Idempotency-Key with a different body fails with 422.
	resp, body = doJSONReq(t, ti, http.MethodPost, adminBackupsPath, map[string]any{"extra": true}, adminCookie, triggerHeaders)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "idempotency_key_reused")

	// Wait for the manual backup job to finish.
	ev := waitBackupUpdatedEvent(t, sseReader)
	if ev.JobID != first.JobID || ev.Kind != backup.KindManual || ev.Status != backup.RunStatusSucceeded || ev.ArchiveName == "" {
		t.Fatalf("unexpected backup.updated event: %+v", ev)
	}

	// List backups and confirm the manual archive exists, verifies on disk, and matches GET /{id}.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminBackupsPath, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	list := decodeIsolation[httpapi.AdminBackupsListResponseBody](t, body)
	if !list.Schedule.Enabled || list.Schedule.IntervalHours != 24 || list.Schedule.KeepScheduled != 7 || list.Schedule.KeepPreMigration != 5 {
		t.Fatalf("unexpected default backup schedule: %+v", list.Schedule)
	}
	if len(list.Items) != 1 {
		t.Fatalf("expected 1 manual backup item (no duplicate from retry), got %d: %+v", len(list.Items), list.Items)
	}
	item := list.Items[0]
	if item.Archive != ev.ArchiveName || item.Kind != "manual" || item.Status != "succeeded" || !item.OnDisk || item.SizeBytes <= 0 {
		t.Fatalf("unexpected listed backup item: %+v", item)
	}
	if !id.IsValid(id.PrefixBackup, item.ID) {
		t.Fatalf("item ID %q is not a valid bak_ UUIDv7", item.ID)
	}

	// Verify the written archive on server disk is intact.
	archivePath := filepath.Join(ti.DataDir, "backups", "manual", item.Archive)
	if _, err := backup.Verify(t.Context(), archivePath); err != nil {
		t.Fatalf("backup.Verify(%s): %v", archivePath, err)
	}

	// Inspect single backup metadata by ID (JSON only, never database bytes).
	resp, body = doJSONReq(t, ti, http.MethodGet, adminBackupsPath+"/"+item.ID, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("GET backup /{id} Content-Type = %q, want JSON metadata only", ct)
	}
	gotItem := decodeIsolation[httpapi.AdminBackupItem](t, body)
	if gotItem.ID != item.ID || gotItem.Archive != item.Archive || gotItem.DatabaseSHA256 == "" {
		t.Fatalf("GET backup /{id} = %+v, want %+v", gotItem, item)
	}

	// Unknown or malformed ID returns 404.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminBackupsPath+"/not-a-valid-id", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	resp, body = doJSONReq(t, ti, http.MethodGet, adminBackupsPath+"/"+id.MustNew(id.PrefixBackup), nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Confirm the manual backup wrote a backup.created audit entry with the Admin User as actor.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminAuditLogPath+"?action="+backup.AuditActionBackupCreated, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	auditPage := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if len(auditPage.Items) != 1 {
		t.Fatalf("expected 1 backup.created audit entry, got %d: %s", len(auditPage.Items), body)
	}
	auditEntry := auditPage.Items[0]
	if auditEntry.ActorType != "user" || auditEntry.TargetType == nil || *auditEntry.TargetType != "backup" || auditEntry.TargetID == nil || *auditEntry.TargetID != item.Archive {
		t.Fatalf("unexpected backup audit entry: %+v", auditEntry)
	}
}

func TestAdminBackupsScheduledJobClockPruningAndFailure(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_BACKUP_SCHEDULE_INTERVAL_HOURS": "12",
		"OUTPOST_BACKUP_KEEP_SCHEDULED":          "3",
		"OUTPOST_BACKUP_KEEP_PRE_MIGRATION":      "2",
	}))
	headers := sameOriginHeaders(ti)

	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
		"email":        "sched-admin@example.test",
		"username":     "schedadmin",
		"display_name": "Sched Admin",
		"password":     isolationPassword,
	}, nil, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	adminCookie := requireAuditSessionCookie(t, ti, resp)

	// Seed 4 pre-migration snapshots to prove scheduled pruning trims them to 2.
	preDir, err := backup.KindDir(ti.DataDir, backup.KindPreMigration)
	if err != nil {
		t.Fatalf("KindDir: %v", err)
	}
	if err := os.MkdirAll(preDir, 0o750); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	for i := 1; i <= 4; i++ {
		name := fmt.Sprintf("outpost-pre-migration-v%d-2026112%dT010000Z.db", 60+i, i)
		if err := os.WriteFile(filepath.Join(preDir, name), []byte("pre-mig"), 0o600); err != nil {
			t.Fatalf("seed pre-migration %d: %v", i, err)
		}
	}

	// Verify read-only infrastructure settings show env sources and next_run_at.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminBackupsPath, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	initial := decodeIsolation[httpapi.AdminBackupsListResponseBody](t, body)
	if !initial.Schedule.Enabled || initial.Schedule.IntervalHours != 12 || initial.Schedule.KeepScheduled != 3 || initial.Schedule.KeepPreMigration != 2 {
		t.Fatalf("unexpected custom schedule: %+v", initial.Schedule)
	}
	if initial.Schedule.IntervalHoursSource != "env" || initial.Schedule.KeepScheduledSource != "env" || initial.Schedule.KeepPreMigrationSource != "env" {
		t.Fatalf("expected env sources, got %+v", initial.Schedule)
	}
	if initial.Schedule.NextRunAt == nil || initial.Schedule.LastScheduledRun != nil {
		t.Fatalf("expected next_run_at set and last_scheduled_run nil initially, got %+v", initial.Schedule)
	}

	sseCtx, sseCancel := context.WithCancel(t.Context())
	defer sseCancel()
	sseResp, sseReader := openSSEWithCookie(t, ti, sseCtx, adminEventsPath, adminCookie)
	defer sseResp.Body.Close()

	// Run 5 scheduled backups on the test clock (12h each); retention must keep 3 scheduled + 2 pre-migration.
	for run := 1; run <= 5; run++ {
		ti.Clock.Advance(12 * time.Hour)
		ev := waitBackupUpdatedEvent(t, sseReader)
		if ev.Kind != backup.KindScheduled || ev.Status != backup.RunStatusSucceeded {
			t.Fatalf("run %d event = %+v, want succeeded scheduled backup", run, ev)
		}
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, adminBackupsPath+"?kind=scheduled", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	schedList := decodeIsolation[httpapi.AdminBackupsListResponseBody](t, body)
	if len(schedList.Items) != 3 {
		t.Fatalf("scheduled items count = %d, want 3 (pruned to retention)", len(schedList.Items))
	}
	if schedList.Schedule.LastScheduledRun == nil || schedList.Schedule.LastScheduledRun.Status != "succeeded" {
		t.Fatalf("expected succeeded last_scheduled_run, got %+v", schedList.Schedule.LastScheduledRun)
	}
	for _, item := range schedList.Items {
		archivePath := filepath.Join(ti.DataDir, "backups", "scheduled", item.Archive)
		if _, err := backup.Verify(t.Context(), archivePath); err != nil {
			t.Fatalf("Verify(%s): %v", archivePath, err)
		}
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, adminBackupsPath+"?kind=pre-migration", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	preList := decodeIsolation[httpapi.AdminBackupsListResponseBody](t, body)
	if len(preList.Items) != 2 {
		t.Fatalf("pre-migration items count = %d, want 2 (pruned to retention)", len(preList.Items))
	}

	// Replace the scheduled backup directory with a regular file so the next
	// scheduled run fails naturally with ENOTDIR (works even when running as root).
	schedDir, err := backup.KindDir(ti.DataDir, backup.KindScheduled)
	if err != nil {
		t.Fatalf("KindDir(scheduled): %v", err)
	}
	savedSchedDir := schedDir + ".saved"
	if err := os.Rename(schedDir, savedSchedDir); err != nil {
		t.Fatalf("move scheduled dir aside: %v", err)
	}
	if err := os.WriteFile(schedDir, []byte("not-a-directory"), 0o600); err != nil {
		_ = os.Rename(savedSchedDir, schedDir)
		t.Fatalf("write blocking file at scheduled dir: %v", err)
	}
	restoreSchedDir := func() {
		if _, statErr := os.Stat(savedSchedDir); statErr == nil {
			_ = os.Remove(schedDir)
			_ = os.Rename(savedSchedDir, schedDir)
		}
	}
	t.Cleanup(restoreSchedDir)

	ti.Clock.Advance(12 * time.Hour)
	failEv := waitBackupUpdatedEvent(t, sseReader)
	if failEv.Kind != backup.KindScheduled || failEv.Status != backup.RunStatusFailed || failEv.Error == "" {
		t.Fatalf("expected failed scheduled backup event, got %+v", failEv)
	}

	// Restore the scheduled directory so listing and further checks see existing archives.
	restoreSchedDir()

	// The Backups API, backup.LastScheduledRun, and the Admin log tail must all reflect the failure.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminBackupsPath, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterFail := decodeIsolation[httpapi.AdminBackupsListResponseBody](t, body)
	if afterFail.Schedule.LastScheduledRun == nil || afterFail.Schedule.LastScheduledRun.Status != "failed" || afterFail.Schedule.LastScheduledRun.Error == "" {
		t.Fatalf("expected failed last_scheduled_run in Backups API, got %+v", afterFail.Schedule.LastScheduledRun)
	}
	if len(afterFail.Items) == 0 || afterFail.Items[0].Status != "failed" || afterFail.Items[0].Detail == "" {
		t.Fatalf("expected newest item to be the failed scheduled run, got %+v", afterFail.Items)
	}

	lastRec, ok, err := backup.LastScheduledRun(t.Context(), ti.DB)
	if err != nil || !ok || lastRec.Status != backup.RunStatusFailed {
		t.Fatalf("backup.LastScheduledRun = (%+v, %v, %v), want failed", lastRec, ok, err)
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, adminSystemLogsPath+"?subsystem=backup&level=error", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	logs := decodeIsolation[httpapi.AdminSystemLogsResponseBody](t, body)
	if len(logs.Entries) == 0 {
		t.Fatalf("expected backup error log entry in Admin log tail, got none (raw logs: %s)", ti.Logs.String())
	}
}

func TestAdminBackupsDisabledScheduleAndPagination(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_BACKUP_SCHEDULE_ENABLED": "false",
	}))
	headers := sameOriginHeaders(ti)

	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
		"email":        "disabled-admin@example.test",
		"username":     "disabledadmin",
		"display_name": "Disabled Admin",
		"password":     isolationPassword,
	}, nil, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	adminCookie := requireAuditSessionCookie(t, ti, resp)

	resp, body = doJSONReq(t, ti, http.MethodGet, adminBackupsPath, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	got := decodeIsolation[httpapi.AdminBackupsListResponseBody](t, body)
	if got.Schedule.Enabled || got.Schedule.EnabledSource != "env" || got.Schedule.NextRunAt != nil {
		t.Fatalf("expected disabled schedule with nil next_run_at, got %+v", got.Schedule)
	}

	// Create 3 manual archives 1 minute apart and walk them with limit=2 keyset pagination.
	for i := 0; i < 3; i++ {
		ti.Clock.Advance(time.Minute)
		if _, err := backup.Create(t.Context(), backup.CreateOptions{
			DataDir: ti.DataDir,
			DBPath:  ti.DB.DBPath(),
			Kind:    backup.KindManual,
			Clock:   ti.Clock,
		}); err != nil {
			t.Fatalf("backup.Create %d: %v", i, err)
		}
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, adminBackupsPath+"?limit=2", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	page1 := decodeIsolation[httpapi.AdminBackupsListResponseBody](t, body)
	if len(page1.Items) != 2 || !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("page1 = %+v, want 2 items with has_more=true", page1)
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, adminBackupsPath+"?limit=2&cursor="+*page1.NextCursor, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	page2 := decodeIsolation[httpapi.AdminBackupsListResponseBody](t, body)
	if len(page2.Items) != 1 || page2.HasMore || page2.NextCursor != nil {
		t.Fatalf("page2 = %+v, want 1 item with has_more=false", page2)
	}
	if page2.Items[0].ID == page1.Items[0].ID || page2.Items[0].ID == page1.Items[1].ID {
		t.Fatalf("pagination returned duplicate item %q", page2.Items[0].ID)
	}

	// Invalid cursor returns 422.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminBackupsPath+"?cursor=not-valid", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_cursor")
}

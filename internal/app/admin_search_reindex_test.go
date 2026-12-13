package app_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/search"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const adminSearchReindexAPIPath = "/api/v1/admin/jobs/search-reindex"

func runAdminSearchReindexContentCheck(t *testing.T, f adminContentFixture, pillar string) []byte {
	t.Helper()
	streamCtx, cancelStream := context.WithCancel(t.Context())
	defer cancelStream()
	streamResp, reader := openSSEWithCookie(t, f.ti, streamCtx, adminEventsPath, f.adminCookie)
	defer streamResp.Body.Close()

	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = uuid.NewString()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, adminSearchReindexAPIPath, map[string]any{
		"pillar": pillar,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	queued := decodeIsolation[httpapi.AdminJob](t, body)

	var out bytes.Buffer
	out.Write(body)
	out.WriteByte('\n')
	for {
		ev, err := readAdminSSEEvent(reader)
		if err != nil {
			t.Fatalf("read admin stream for search reindex (%s) privacy check: %v", pillar, err)
		}
		out.WriteString(ev.Raw)
		if ev.Event != adminstream.EventJobUpdated {
			continue
		}
		var payload httpapi.AdminJobUpdatedEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			t.Fatalf("decode job.updated for search reindex (%s): %v", pillar, err)
		}
		if payload.Job.ID == queued.ID && payload.Job.Status == "succeeded" {
			break
		}
	}
	out.Write(f.getAdmin(t, adminJobsAPIPath+"?status=succeeded"))
	out.WriteByte('\n')
	out.Write(f.getAdmin(t, adminAuditLogAPIPath+"?action=admin.search_reindex_queued"))
	out.WriteByte('\n')
	return out.Bytes()
}

func init() {
	registerAdminContentCheck("admin_search_reindex", func(t *testing.T, f adminContentFixture) []byte {
		return runAdminSearchReindexContentCheck(t, f, "all")
	})
	registerAdminContentCheck("admin_search_reindex_tasks", func(t *testing.T, f adminContentFixture) []byte {
		return runAdminSearchReindexContentCheck(t, f, "tasks")
	})
}

func TestAdminSearchReindexJobRebuildsAllPillarsIdempotencyAndAudit(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newIsolationFixture(t)

	// 1. Seed all six searchable pillars in Alice's Workspace.
	driveFile := successfulUpload(t, f, "", "online-reindex-report.txt", []byte("OnlineDriveBodyToken6101 quarterly review"), nil)
	waitForDriveBodyHit(t, f, "OnlineDriveBodyToken6101", driveFile.ID)

	note := createNoteHTTP(t, f, map[string]any{
		"name":    "OnlineReindexNote.md",
		"content": "---\ncategory: OnlineNotePropToken6202\ntags:\n  - ops-reindex\n---\n# Runbook\n\nOnlineNoteBodyToken6202 details.",
	}, nil)

	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"start":       "2027-05-12",
		"summary":     "OnlineCalSummaryToken6303",
	}, "")

	book := groupBook(t, f, "Online Reindex Contacts")
	contactID, _ := groupContact(t, f, book, "OnlineContactToken6404")

	seedAdminReindexMail(t, f, f.alice.WorkspaceID, "OnlineMailSubjectToken6505", "OnlineMailBodyToken6505", "OnlineMailDraftToken6606", "onlinecorr6707@example.test")

	resp, taskBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/tasks", map[string]any{
		"title":       "OnlineTaskTitleToken6808",
		"description": "Review **OnlineTaskDescToken6808** with [[HiddenTarget|OnlineTaskWikiLabel6808]]",
		"tags":        []string{"ops/onlinereindex"},
		"waiting_on": []map[string]string{
			{"kind": "text", "label": "OnlineTaskWaitingText6808"},
			{"kind": "contact", "target_id": contactID},
		},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, taskBody, http.StatusCreated, "")
	var createdTask struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(taskBody, &createdTask); err != nil || createdTask.ID == "" {
		t.Fatalf("decode created task: err=%v body=%s", err, taskBody)
	}

	// Open Admin SSE stream so we observe live job.updated progress.
	adminCtx, adminCancel := context.WithCancel(ctx)
	defer adminCancel()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	// 2. Validation and authorization edge cases.
	badKeyHeaders := sameOriginHeaders(f.ti)
	badKeyHeaders["Idempotency-Key"] = "not-a-uuid"
	resp, body := doJSONReq(t, f.ti, http.MethodPost, adminSearchReindexAPIPath, map[string]any{"pillar": "all"}, f.adminCookie, badKeyHeaders)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_idempotency_key")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminSearchReindexAPIPath, map[string]any{"pillar": "bogus"}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	// 3. Delete all search index rows directly while the Instance is running.
	// Keeping *_fts_entries intact ensures the live Drive watcher's unindexed-note
	// backfill cannot race to repopulate notes_fts before the reindex job runs,
	// and proves search.reindex repairs orphaned mapping rows too.
	wipeAll := func() {
		t.Helper()
		stmts := []string{
			`DELETE FROM drive_fts`,
			`DELETE FROM notes_fts`,
			`DELETE FROM calendar_fts`,
			`DELETE FROM contacts_fts`,
			`DELETE FROM mail_fts`,
			`DELETE FROM mail_correspondents_fts`,
			`DELETE FROM tasks_fts`,
		}
		for _, stmt := range stmts {
			if _, err := f.ti.DB.Writer().ExecContext(ctx, stmt); err != nil {
				t.Fatalf("wipe %q: %v", stmt, err)
			}
		}
	}
	searchMail := func(q string) []mail.MailSearchHit {
		t.Helper()
		r, b := doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?"+url.Values{"q": {"mail:" + q}}.Encode(), nil, f.aliceCookie, nil)
		assertAccountStatus(t, r, b, http.StatusOK, "")
		var parsed struct {
			Mail []mail.MailSearchHit `json:"mail"`
		}
		if err := json.Unmarshal(b, &parsed); err != nil {
			t.Fatalf("decode mail search: %v", err)
		}
		return parsed.Mail
	}
	searchTasks := func(q string) []struct {
		ID string `json:"id"`
	} {
		t.Helper()
		r, b := doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?"+url.Values{"q": {q}}.Encode(), nil, f.aliceCookie, nil)
		assertAccountStatus(t, r, b, http.StatusOK, "")
		var parsed struct {
			Tasks []struct {
				ID string `json:"id"`
			} `json:"tasks"`
		}
		if err := json.Unmarshal(b, &parsed); err != nil {
			t.Fatalf("decode tasks search: %v", err)
		}
		return parsed.Tasks
	}

	wipeAll()

	// Confirm search returns zero hits across all six pillars after deletion.
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"OnlineDriveBodyToken6101"}}); len(got.Drive) != 0 {
		t.Fatalf("expected 0 drive hits after wipe, got %+v", got.Drive)
	}
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"OnlineNoteBodyToken6202"}}); len(got.Notes) != 0 {
		t.Fatalf("expected 0 notes hits after wipe, got %+v", got.Notes)
	}
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"OnlineCalSummaryToken6303"}}); len(got.Calendar) != 0 {
		t.Fatalf("expected 0 calendar hits after wipe, got %+v", got.Calendar)
	}
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"OnlineContactToken6404"}}); len(got.Contacts) != 0 {
		t.Fatalf("expected 0 contacts hits after wipe, got %+v", got.Contacts)
	}
	if got := searchMail("OnlineMailBodyToken6505"); len(got) != 0 {
		t.Fatalf("expected 0 mail hits after wipe, got %+v", got)
	}
	if got := searchTasks("OnlineTaskTitleToken6808"); len(got) != 0 {
		t.Fatalf("expected 0 task hits after wipe, got %+v", got)
	}

	// 4. Rebuild a single pillar (calendar) with Idempotency-Key and verify idempotent replay.
	calKey := uuid.NewString()
	calHeaders := sameOriginHeaders(f.ti)
	calHeaders["Idempotency-Key"] = calKey
	resp, calJobBody := doJSONReq(t, f.ti, http.MethodPost, adminSearchReindexAPIPath, map[string]any{"pillar": "calendar"}, f.adminCookie, calHeaders)
	assertAccountStatus(t, resp, calJobBody, http.StatusAccepted, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	calJob := decodeIsolation[httpapi.AdminJob](t, calJobBody)
	if calJob.Kind != search.ReindexJobKind || calJob.Queue != string(jobs.PoolMaintenance) {
		t.Fatalf("unexpected reindex job: %+v", calJob)
	}

	waitForAdminJobEvent(t, adminReader, calJob.ID, "succeeded")

	// Calendar is found again, while other pillars (including tasks) remain empty.
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"OnlineCalSummaryToken6303"}}); len(got.Calendar) != 1 || got.Calendar[0].ID != event.ID {
		t.Fatalf("expected calendar hit %s after calendar reindex, got %+v", event.ID, got.Calendar)
	}
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"OnlineDriveBodyToken6101"}}); len(got.Drive) != 0 {
		t.Fatalf("expected drive to remain empty after calendar-only reindex, got %+v", got.Drive)
	}
	if got := searchTasks("OnlineTaskTitleToken6808"); len(got) != 0 {
		t.Fatalf("expected tasks to remain empty after calendar-only reindex, got %+v", got)
	}

	// Replaying the same Idempotency-Key + body returns the exact cached 202 response without queuing a new job or audit entry.
	resp, replayBody := doJSONReq(t, f.ti, http.MethodPost, adminSearchReindexAPIPath, map[string]any{"pillar": "calendar"}, f.adminCookie, calHeaders)
	assertAccountStatus(t, resp, replayBody, http.StatusAccepted, "")
	if string(replayBody) != string(calJobBody) {
		t.Fatalf("idempotent replay body = %s, want %s", replayBody, calJobBody)
	}

	// Reusing the same Idempotency-Key with a different pillar returns 422 idempotency_key_reused.
	resp, errBody := doJSONReq(t, f.ti, http.MethodPost, adminSearchReindexAPIPath, map[string]any{"pillar": "drive"}, f.adminCookie, calHeaders)
	assertAccountStatus(t, resp, errBody, http.StatusUnprocessableEntity, "idempotency_key_reused")

	// 4b. Rebuild only the tasks pillar and verify drifted tasks_fts (title, plain-text desc, tags, waiting_on) is restored.
	tasksHeaders := sameOriginHeaders(f.ti)
	tasksHeaders["Idempotency-Key"] = uuid.NewString()
	resp, tasksJobBody := doJSONReq(t, f.ti, http.MethodPost, adminSearchReindexAPIPath, map[string]any{"pillar": "tasks"}, f.adminCookie, tasksHeaders)
	assertAccountStatus(t, resp, tasksJobBody, http.StatusAccepted, "")
	tasksJob := decodeIsolation[httpapi.AdminJob](t, tasksJobBody)
	waitForAdminJobEvent(t, adminReader, tasksJob.ID, "succeeded")

	for _, q := range []string{
		"OnlineTaskTitleToken6808",
		"OnlineTaskDescToken6808",
		"OnlineTaskWikiLabel6808",
		"OnlineTaskWaitingText6808",
		"tasks:OnlineContactToken6404",
		"tasks:tag:ops/onlinereindex",
	} {
		if got := searchTasks(q); len(got) != 1 || got[0].ID != createdTask.ID {
			t.Fatalf("tasks search %q after tasks-only reindex = %+v, want %s", q, got, createdTask.ID)
		}
	}
	if got := searchTasks("HiddenTarget"); len(got) != 0 {
		t.Fatalf("expected hidden wiki-link target not to be indexed in tasks_fts, got %+v", got)
	}
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"OnlineDriveBodyToken6101"}}); len(got.Drive) != 0 {
		t.Fatalf("expected drive to remain empty after tasks-only reindex, got %+v", got.Drive)
	}

	// 5. Wipe again and rebuild all six pillars via the Admin endpoint and wait for succeeded on the Admin stream.
	wipeAll()
	allHeaders := sameOriginHeaders(f.ti)
	allHeaders["Idempotency-Key"] = uuid.NewString()
	resp, allJobBody := doJSONReq(t, f.ti, http.MethodPost, adminSearchReindexAPIPath, map[string]any{"pillar": "all"}, f.adminCookie, allHeaders)
	assertAccountStatus(t, resp, allJobBody, http.StatusAccepted, "")
	allJob := decodeIsolation[httpapi.AdminJob](t, allJobBody)

	waitForAdminJobEvent(t, adminReader, allJob.ID, "succeeded")

	// Verify all six pillars are searchable again through the HTTP API.
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"OnlineDriveBodyToken6101"}}); len(got.Drive) != 1 || got.Drive[0].ID != driveFile.ID {
		t.Fatalf("drive search after full reindex = %+v, want %s", got.Drive, driveFile.ID)
	}
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"OnlineNoteBodyToken6202"}}); len(got.Notes) != 1 || got.Notes[0].ID != note.ID {
		t.Fatalf("notes search after full reindex = %+v, want %s", got.Notes, note.ID)
	}
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"notes:category = OnlineNotePropToken6202"}}); len(got.Notes) != 1 || got.Notes[0].ID != note.ID {
		t.Fatalf("notes property search after full reindex = %+v, want %s", got.Notes, note.ID)
	}
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"OnlineCalSummaryToken6303"}}); len(got.Calendar) != 1 || got.Calendar[0].ID != event.ID {
		t.Fatalf("calendar search after full reindex = %+v, want %s", got.Calendar, event.ID)
	}
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"OnlineContactToken6404"}}); len(got.Contacts) != 1 || got.Contacts[0].ID != contactID {
		t.Fatalf("contacts search after full reindex = %+v, want %s", got.Contacts, contactID)
	}
	if got := searchMail("OnlineMailBodyToken6505"); len(got) == 0 {
		t.Fatal("expected mail message search hit after full reindex")
	}
	if got := searchMail("OnlineMailDraftToken6606"); len(got) == 0 {
		t.Fatal("expected mail draft search hit after full reindex")
	}
	if got := searchTasks("OnlineTaskTitleToken6808"); len(got) != 1 || got[0].ID != createdTask.ID {
		t.Fatalf("tasks search after full reindex = %+v, want %s", got, createdTask.ID)
	}
	suggResp, suggBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/recipient-suggestions?q=onlinecorr6707", nil, f.aliceCookie, nil)
	assertAccountStatus(t, suggResp, suggBody, http.StatusOK, "")
	if !strings.Contains(string(suggBody), "onlinecorr6707@example.test") {
		t.Fatalf("expected correspondent suggestion after reindex, got %s", suggBody)
	}

	// 6. Verify audit log entries (exactly 3 despite idempotent replay: calendar + tasks + all).
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminAuditLogAPIPath+"?action=admin.search_reindex_queued", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	auditPage := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if len(auditPage.Items) != 3 {
		t.Fatalf("admin.search_reindex_queued count = %d, want 3 (%+v)", len(auditPage.Items), auditPage.Items)
	}
	seenTargets := map[string]string{}
	for _, entry := range auditPage.Items {
		if entry.TargetType == nil || *entry.TargetType != "job" || entry.TargetID == nil {
			t.Fatalf("unexpected audit target: %+v", entry)
		}
		var meta map[string]string
		if err := json.Unmarshal(entry.Metadata, &meta); err != nil {
			t.Fatalf("decode audit metadata: %v", err)
		}
		seenTargets[*entry.TargetID] = meta["pillar"]
	}
	if seenTargets[calJob.ID] != "calendar" || seenTargets[tasksJob.ID] != "tasks" || seenTargets[allJob.ID] != "all" {
		t.Fatalf("audit targets/pillars = %+v, want %s=calendar, %s=tasks, and %s=all", seenTargets, calJob.ID, tasksJob.ID, allJob.ID)
	}
}

func TestSearchReindexHonorsCooperativeCancellationAndConcurrency(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newIsolationFixture(t)

	// 1. Mid-run cooperative cancellation stops between pillars (after drive,
	// before notes/calendar/contacts/mail).
	driveFile := successfulUpload(t, f, "", "cancel-midrun.txt", []byte("CancelMidRunDrive7101"), nil)
	waitForDriveBodyHit(t, f, "CancelMidRunDrive7101", driveFile.ID)
	cal := createCalendarHTTP(t, f)
	createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"start":       "2027-08-01",
		"summary":     "CancelMidRunCal7101",
	}, "")
	if _, err := f.ti.DB.Writer().ExecContext(ctx, `DELETE FROM calendar_fts`); err != nil {
		t.Fatalf("wipe calendar_fts: %v", err)
	}

	stopAfterFirst := false
	res, err := search.Reindex(ctx, search.ReindexOptions{
		Store:  f.ti.DB,
		Drive:  f.ti.Instance.Drive(),
		Pillar: search.PillarAll,
		ShouldStop: func() bool {
			return stopAfterFirst
		},
		OnProgress: func(_ context.Context, progress search.ReindexProgress) error {
			if len(progress.CompletedPillars) == 1 {
				stopAfterFirst = true
			}
			return nil
		},
	})
	if !errors.Is(err, jobs.ErrJobCancelled) {
		t.Fatalf("mid-run Reindex err = %v, want jobs.ErrJobCancelled", err)
	}
	if len(res.Pillars) != 1 || res.Pillars[0].Pillar != search.PillarDrive {
		t.Fatalf("expected only drive pillar completed before mid-run cancel, got %+v", res.Pillars)
	}
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"CancelMidRunCal7101"}}); len(got.Calendar) != 0 {
		t.Fatalf("expected calendar_fts to remain un-rebuilt after mid-run cancel, got %+v", got.Calendar)
	}

	// 2. Corrupted Drive body_text is repaired on reindex without wiping on read failure.
	if _, err := f.ti.DB.Writer().ExecContext(ctx, `UPDATE drive_fts SET body_text = 'corrupted-stale-token' WHERE item_id = ?`, driveFile.ID); err != nil {
		t.Fatalf("corrupt drive_fts body: %v", err)
	}
	if _, err := search.Reindex(ctx, search.ReindexOptions{
		Store:  f.ti.DB,
		Drive:  f.ti.Instance.Drive(),
		Pillar: search.PillarDrive,
	}); err != nil {
		t.Fatalf("drive reindex repair: %v", err)
	}
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"CancelMidRunDrive7101"}}); len(got.Drive) != 1 || got.Drive[0].ID != driveFile.ID {
		t.Fatalf("expected repaired drive body hit, got %+v", got.Drive)
	}

	// 3. Only one search.reindex job can be active at a time across the Instance;
	// a second request returns 409 job_already_active without writing an audit entry,
	// and cancelling the active job via the Admin API allows a fresh rebuild to queue.
	adminCtx, adminCancel := context.WithCancel(ctx)
	defer adminCancel()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	activeJob, err := f.ti.Jobs.Enqueue(ctx, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        search.ReindexJobKind,
		DedupeKey:   search.ReindexJobKind,
		Payload:     json.RawMessage(`{"pillar":"all"}`),
		RunAt:       f.ti.Clock.Now().Add(time.Hour),
		MaxAttempts: 3,
	})
	if err != nil {
		t.Fatalf("enqueue active search.reindex job: %v", err)
	}

	busyHeaders := sameOriginHeaders(f.ti)
	busyHeaders["Idempotency-Key"] = uuid.NewString()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, adminSearchReindexAPIPath, map[string]any{"pillar": "drive"}, f.adminCookie, busyHeaders)
	assertAccountStatus(t, resp, body, http.StatusConflict, "job_already_active")

	// No audit entry was written for the rejected 409 request.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminAuditLogAPIPath+"?action=admin.search_reindex_queued", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if auditPage := decodeIsolation[httpapi.AdminAuditLogPage](t, body); len(auditPage.Items) != 0 {
		t.Fatalf("expected 0 audit entries after 409 busy rejection, got %+v", auditPage.Items)
	}

	// Cancel the queued search.reindex job through the Admin cancel API.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+activeJob.ID+"/cancel", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitForAdminJobEvent(t, adminReader, activeJob.ID, "cancelled")

	// Now a new rebuild can be queued and completes cleanly.
	freshHeaders := sameOriginHeaders(f.ti)
	freshHeaders["Idempotency-Key"] = uuid.NewString()
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminSearchReindexAPIPath, map[string]any{"pillar": "calendar"}, f.adminCookie, freshHeaders)
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	rebuiltJob := decodeIsolation[httpapi.AdminJob](t, body)
	waitForAdminJobEvent(t, adminReader, rebuiltJob.ID, "succeeded")
	if got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"CancelMidRunCal7101"}}); len(got.Calendar) != 1 {
		t.Fatalf("expected calendar hit after queued rebuild succeeded, got %+v", got.Calendar)
	}
}

func seedAdminReindexMail(t *testing.T, f isolationFixture, workspaceID, subject, textBody, draftToken, correspondentAddr string) {
	t.Helper()
	now := f.ti.Clock.Now().UTC()
	nowStr := db.FormatTime(now)
	acctID := id.MustNew(id.PrefixMailAccount)
	folderID := id.MustNew(id.PrefixMailFolder)
	msgID := id.MustNew(id.PrefixMessage)
	draftID := id.MustNew(id.PrefixMailDraft)

	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
INSERT INTO mail_accounts (
    id, workspace_id, name, email, color, provider, protocol, auth_kind,
    imap_host, imap_port, imap_security, imap_username,
    smtp_host, smtp_port, smtp_security, smtp_username,
    state, created_at, updated_at
) VALUES (?, ?, 'Online Mail', 'alice@example.test', '#2563eb', 'generic', 'imap', 'password',
          'imap.example.test', 993, 'tls', 'alice@example.test',
          'smtp.example.test', 465, 'tls', 'alice@example.test',
          'ready', ?, ?)`,
			acctID, workspaceID, nowStr, nowStr,
		); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID:            folderID,
			WorkspaceID:   workspaceID,
			MailAccountID: acctID,
			ImapName:      "INBOX",
			DisplayName:   "Inbox",
			Delimiter:     "/",
			Role:          "inbox",
			Uidvalidity:   1,
			LastSyncedUid: 1,
			UnreadCount:   1,
			TotalCount:    1,
			LastSyncedAt:  nowStr,
			CreatedAt:     nowStr,
			UpdatedAt:     nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID:                msgID,
			WorkspaceID:       workspaceID,
			MailAccountID:     acctID,
			FolderID:          folderID,
			Uidvalidity:       1,
			Uid:               1,
			MessageIDHeader:   "online-reindex-msg@example.test",
			ReferencesJson:    "[]",
			Subject:           subject,
			FromName:          "Correspondent",
			FromAddress:       correspondentAddr,
			FromJson:          `[{"name":"Correspondent","address":"` + correspondentAddr + `"}]`,
			ToJson:            `[{"address":"alice@example.test"}]`,
			CcJson:            "[]",
			BccJson:           "[]",
			ReplyToJson:       "[]",
			SentAt:            now.Format(time.RFC3339),
			ReceivedAt:        nowStr,
			SizeBytes:         int64(len(textBody)),
			FlagsJson:         "[]",
			IsRead:            0,
			BodyStructureJson: "{}",
			AttachmentsJson:   "[]",
			Snippet:           textBody,
			TextBody:          textBody,
			RawBlobSha256:     "",
			BodyFetched:       1,
			CreatedAt:         nowStr,
			UpdatedAt:         nowStr,
		}); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `
INSERT INTO mail_drafts (
    id, workspace_id, mail_account_id, to_json, cc_json, bcc_json,
    subject, body_html, body_text, snippet, version, created_at, updated_at
) VALUES (?, ?, ?, '[{"address":"bob@example.test"}]', '[]', '[]',
          ?, '<p>draft</p>', ?, ?, 1, ?, ?)`,
			draftID, workspaceID, acctID, draftToken, draftToken, draftToken, nowStr, nowStr,
		)
		return err
	}); err != nil {
		t.Fatalf("seed admin reindex mail: %v", err)
	}
}

func TestAdminSearchReindexResetsAndReembedsSemanticPillars(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	const (
		noteSecret  = "PRIVACY-NOTE-CANARY-8210"
		driveSecret = "PRIVACY-DRIVE-CANARY-8211"
		mailSecret  = "PRIVACY-MAIL-CANARY-8212"
	)

	embedHandler := newMailHybridEmbedHandler(
		conceptVectorRule{contains: "semantic reindex target", vector: []float32{1, 0, 0, 0}},
		conceptVectorRule{contains: "ripgrep", vector: []float32{1, 0, 0, 0}},
	)
	embedSrv := httptest.NewServer(embedHandler)
	t.Cleanup(embedSrv.Close)

	f := newIsolationFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL": "admin-reindex-semantic-model",
		}),
	)
	active := waitAppNoteActiveIndex(t, f.ti)

	// Seed Note, Drive file, and Mail message that only match "semantic reindex target" semantically.
	note := createNoteHTTP(t, f, map[string]any{
		"name":    "SemanticReindexNote.md",
		"content": "Ripgrep note body " + noteSecret + "\n",
	}, nil)
	driveFile := successfulUpload(t, f, "", "semantic-reindex-file.txt",
		[]byte("Ripgrep drive file body "+driveSecret), nil)
	mailIDs := seedUnifiedSearchMailAccountAndMessages(t, f.ti, f.alice.WorkspaceID, "alice@example.test", []struct {
		subject string
		body    string
	}{
		{subject: "Fast search tool", body: "Ripgrep mail body " + mailSecret},
	})
	mailID := mailIDs[0]

	waitAppItemEmbedded(t, f.ti, active.ID, f.alice.WorkspaceID, embeddings.ItemKindNote, note.ID)
	waitAppItemEmbedded(t, f.ti, active.ID, f.alice.WorkspaceID, embeddings.ItemKindDrive, driveFile.ID)
	waitAppItemEmbedded(t, f.ti, active.ID, f.alice.WorkspaceID, embeddings.ItemKindMail, mailID)

	adminCtx, adminCancel := context.WithCancel(ctx)
	defer adminCancel()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	runReindexAndWait := func(pillar string, expectBackfill bool) (httpapi.AdminJob, string) {
		t.Helper()
		headers := sameOriginHeaders(f.ti)
		headers["Idempotency-Key"] = uuid.NewString()
		resp, body := doJSONReq(t, f.ti, http.MethodPost, adminSearchReindexAPIPath, map[string]any{
			"pillar": pillar,
		}, f.adminCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusAccepted, "")
		queued := decodeIsolation[httpapi.AdminJob](t, body)

		var rawEvents bytes.Buffer
		var finalReindex httpapi.AdminJob
		reindexDone := false
		backfillDone := !expectBackfill
		for !reindexDone || !backfillDone {
			ev, err := readAdminSSEEvent(adminReader)
			if err != nil {
				t.Fatalf("read admin SSE during %s reindex: %v", pillar, err)
			}
			rawEvents.WriteString(ev.Raw)
			if ev.Event != adminstream.EventJobUpdated {
				continue
			}
			var payload httpapi.AdminJobUpdatedEvent
			if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
				t.Fatalf("decode job.updated during %s reindex: %v", pillar, err)
			}
			if payload.Job.ID == queued.ID && payload.Job.Status == "succeeded" {
				finalReindex = payload.Job
				reindexDone = true
			}
			if expectBackfill && payload.Job.Kind == embeddings.JobKindBackfill && payload.Job.Status == "succeeded" {
				backfillDone = true
			}
		}
		return finalReindex, rawEvents.String()
	}

	readReindexProgress := func(jobID string) (search.ReindexProgress, string) {
		t.Helper()
		var raw string
		if err := f.ti.DB.Reader().QueryRowContext(ctx, `SELECT COALESCE(progress_json, '') FROM jobs WHERE id = ?`, jobID).Scan(&raw); err != nil {
			t.Fatalf("read progress_json for %s: %v", jobID, err)
		}
		var prog search.ReindexProgress
		if err := json.Unmarshal([]byte(raw), &prog); err != nil {
			t.Fatalf("decode progress_json for %s (%q): %v", jobID, raw, err)
		}
		return prog, raw
	}

	// 1. Reindex notes: clears Note vectors, re-enqueues embeddings.backfill, re-embeds Note,
	// and never leaks Workspace content markers in SSE events, jobs API, progress_json, or audit logs.
	beforeNoteCalls := embedHandler.callCount()
	noteJob, noteSSE := runReindexAndWait("notes", true)
	if embedHandler.callCount() <= beforeNoteCalls {
		t.Fatalf("expected notes reindex backfill to call /v1/embeddings for reset Note")
	}
	noteProg, noteProgRaw := readReindexProgress(noteJob.ID)
	if !noteProg.SemanticBackfillEnqueued || len(noteProg.CompletedPillars) != 1 || noteProg.CompletedPillars[0].SemanticVectorsCleared != 1 {
		t.Fatalf("notes reindex progress = %+v, want semantic_vectors_cleared=1 and semantic_backfill_enqueued=true", noteProg)
	}

	// 2. Reindex drive and mail individually.
	beforeDriveCalls := embedHandler.callCount()
	driveJob, driveSSE := runReindexAndWait("drive", true)
	if embedHandler.callCount() <= beforeDriveCalls {
		t.Fatalf("expected drive reindex backfill to call /v1/embeddings for reset Drive file")
	}
	driveProg, driveProgRaw := readReindexProgress(driveJob.ID)
	if !driveProg.SemanticBackfillEnqueued || len(driveProg.CompletedPillars) != 1 || driveProg.CompletedPillars[0].SemanticVectorsCleared != 1 {
		t.Fatalf("drive reindex progress = %+v, want semantic_vectors_cleared=1 and semantic_backfill_enqueued=true", driveProg)
	}

	beforeMailCalls := embedHandler.callCount()
	mailJob, mailSSE := runReindexAndWait("mail", true)
	if embedHandler.callCount() <= beforeMailCalls {
		t.Fatalf("expected mail reindex backfill to call /v1/embeddings for reset Mail message")
	}
	mailProg, mailProgRaw := readReindexProgress(mailJob.ID)
	if !mailProg.SemanticBackfillEnqueued || len(mailProg.CompletedPillars) != 1 || mailProg.CompletedPillars[0].SemanticVectorsCleared != 1 {
		t.Fatalf("mail reindex progress = %+v, want semantic_vectors_cleared=1 and semantic_backfill_enqueued=true", mailProg)
	}

	// 3. Reindex non-semantic pillar (calendar): must NOT clear vectors or enqueue backfill.
	beforeCalCalls := embedHandler.callCount()
	calJob, calSSE := runReindexAndWait("calendar", false)
	if embedHandler.callCount() != beforeCalCalls {
		t.Fatalf("calendar reindex unexpectedly triggered %d embed calls", embedHandler.callCount()-beforeCalCalls)
	}
	calProg, calProgRaw := readReindexProgress(calJob.ID)
	if calProg.SemanticBackfillEnqueued {
		t.Fatalf("calendar reindex unexpectedly set semantic_backfill_enqueued=true: %+v", calProg)
	}

	// 4. Reindex all: clears all three semantic pillars and re-embeds them so unified search hits all 3.
	beforeAllCalls := embedHandler.callCount()
	allJob, allSSE := runReindexAndWait("all", true)
	if embedHandler.callCount() <= beforeAllCalls {
		t.Fatalf("expected all reindex backfill to re-embed all three semantic pillars")
	}
	allProg, allProgRaw := readReindexProgress(allJob.ID)
	if !allProg.SemanticBackfillEnqueued {
		t.Fatalf("all reindex progress = %+v, want semantic_backfill_enqueued=true", allProg)
	}

	got := searchWorkspace(t, f, f.aliceCookie, nil, url.Values{"q": {"semantic reindex target"}})
	if len(got.Notes) != 1 || got.Notes[0].ID != note.ID ||
		len(got.Drive) != 1 || got.Drive[0].ID != driveFile.ID ||
		len(got.Mail) != 1 || got.Mail[0].ID != mailID {
		t.Fatalf("unified semantic search after all reindex = (notes=%+v, drive=%+v, mail=%+v), want all 3 hits", got.Notes, got.Drive, got.Mail)
	}

	// 5. Privacy check: none of Alice's private content markers ever appear in Admin SSE,
	// Admin jobs responses, persisted progress_json, or Admin audit logs.
	_, jobsRaw := doJSONReq(t, f.ti, http.MethodGet, adminJobsAPIPath+"?status=succeeded", nil, f.adminCookie, nil)
	_, auditRaw := doJSONReq(t, f.ti, http.MethodGet, adminAuditLogAPIPath+"?action=admin.search_reindex_queued", nil, f.adminCookie, nil)
	combinedAdminSurface := noteSSE + driveSSE + mailSSE + calSSE + allSSE +
		noteProgRaw + driveProgRaw + mailProgRaw + calProgRaw + allProgRaw +
		string(jobsRaw) + string(auditRaw)
	for _, secret := range []string{noteSecret, driveSecret, mailSecret} {
		if strings.Contains(combinedAdminSurface, secret) {
			t.Fatalf("Admin search reindex surface leaked Workspace content marker %q", secret)
		}
	}

	// 6. Cooperative cancellation mid-run during search.Reindex(PillarAll):
	// stopping right after drive preserves notes and mail vectors untouched while
	// clearing drive vectors and queueing backfill for the cleared scope.
	stopAfterDrive := false
	cancelRes, cancelErr := search.Reindex(ctx, search.ReindexOptions{
		Store:      f.ti.DB,
		Drive:      f.ti.Instance.Drive(),
		Embeddings: f.ti.Embeddings,
		Pillar:     search.PillarAll,
		ShouldStop: func() bool { return stopAfterDrive },
		OnProgress: func(_ context.Context, p search.ReindexProgress) error {
			if len(p.CompletedPillars) == 1 && p.CompletedPillars[0].Pillar == search.PillarDrive {
				stopAfterDrive = true
			}
			return nil
		},
	})
	if !errors.Is(cancelErr, jobs.ErrJobCancelled) {
		t.Fatalf("cancelled Reindex(all) err = %v, want jobs.ErrJobCancelled", cancelErr)
	}
	if !cancelRes.SemanticBackfillEnqueued {
		t.Fatalf("cancelled Reindex(all) after clearing drive did not enqueue backfill: %+v", cancelRes)
	}
	if _, ok, err := f.ti.Embeddings.Store().GetItemRef(ctx, active.ID, f.alice.WorkspaceID, embeddings.ItemKindNote, note.ID); err != nil || !ok {
		t.Fatalf("note vector ref should remain intact when cancelled after drive: ok=%v err=%v", ok, err)
	}
	if _, ok, err := f.ti.Embeddings.Store().GetItemRef(ctx, active.ID, f.alice.WorkspaceID, embeddings.ItemKindMail, mailID); err != nil || !ok {
		t.Fatalf("mail vector ref should remain intact when cancelled after drive: ok=%v err=%v", ok, err)
	}
	// Wait for the enqueued backfill to restore drive's vector ref cleanly.
	waitAppItemEmbedded(t, f.ti, active.ID, f.alice.WorkspaceID, embeddings.ItemKindDrive, driveFile.ID)
}

func TestAdminDriveSearchReindexRebuildsTagsAndStandaloneMarkdown(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newIsolationFixture(t)

	files := driveCreateFolder(t, f, "", "Files", nil)
	taggedFile := successfulUpload(t, f, files.ID, "manual-ops.txt", []byte("Drive manual body token"), nil).Item
	setDriveItemTagsHTTP(t, f, f.aliceCookie, taggedFile.ID, []string{"ops/manual"}, false)
	standaloneMD := successfulUpload(t, f, files.ID, "runbook.md", []byte("---\ntags:\n  - ops/yaml\n---\n# Runbook\n\nBody with #ops/markdown.\n"), nil).Item
	setDriveItemTagsHTTP(t, f, f.aliceCookie, standaloneMD.ID, []string{"ops/explicit"}, false)

	// Corrupt drive_fts.tags and wipe content-sourced Markdown tags while keeping explicit tags intact.
	if _, err := f.ti.DB.Writer().ExecContext(ctx, `UPDATE drive_fts SET tags = 'corrupted-stale-tag' WHERE item_id IN (?, ?)`, taggedFile.ID, standaloneMD.ID); err != nil {
		t.Fatalf("corrupt drive_fts.tags: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(ctx, `DELETE FROM drive_item_tags WHERE workspace_id = ? AND item_id = ? AND source = 'content'`, f.alice.WorkspaceID, standaloneMD.ID); err != nil {
		t.Fatalf("wipe content drive_item_tags: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(ctx, `DELETE FROM drive_item_tag_paths WHERE workspace_id = ? AND item_id = ? AND path IN ('ops/yaml', 'ops/markdown')`, f.alice.WorkspaceID, standaloneMD.ID); err != nil {
		t.Fatalf("wipe content drive_item_tag_paths: %v", err)
	}

	if got := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"#ops/markdown"}}); got.TotalCount != 0 {
		t.Fatalf("expected 0 hits for wiped content tag before reindex, got %+v", got)
	}

	adminCtx, adminCancel := context.WithCancel(ctx)
	defer adminCancel()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = uuid.NewString()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, adminSearchReindexAPIPath, map[string]any{"pillar": "drive"}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	job := decodeIsolation[httpapi.AdminJob](t, body)
	waitForAdminJobEvent(t, adminReader, job.ID, "succeeded")

	// Both explicit tags and standalone Markdown content tags are restored in drive_fts.tags and drive_item_tag_paths.
	if got := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"#ops/manual"}}); got.TotalCount != 1 || got.Items[0].ID != taggedFile.ID {
		t.Fatalf("expected taggedFile via #ops/manual after drive reindex, got %+v", got)
	}
	if got := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"#ops/markdown #ops/yaml #ops/explicit"}}); got.TotalCount != 1 || got.Items[0].ID != standaloneMD.ID {
		t.Fatalf("expected standaloneMD with restored content + explicit tags after drive reindex, got %+v", got)
	}
	// Plain-text search against drive_fts.tags also finds the repaired tag tokens (and not the corrupted token).
	if got := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"corrupted-stale-tag"}}); got.TotalCount != 0 {
		t.Fatalf("corrupted drive_fts.tags token survived reindex: %+v", got)
	}
	if got := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {"ops/yaml"}}); got.TotalCount != 1 || got.Items[0].ID != standaloneMD.ID {
		t.Fatalf("expected plain-text ops/yaml match in drive_fts.tags after reindex, got %+v", got)
	}
}

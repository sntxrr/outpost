package app_test

import (
	"bufio"
	"context"
	"crypto/ecdh"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

func setTaskReminderPrefsHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, desktop bool, timezone, defaultTimed, defaultDate, dateTime string) {
	t.Helper()
	resp, raw := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/preferences", nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	prefs := decodeIsolation[struct {
		ETag string `json:"etag"`
	}](t, raw)
	h := sameOriginHeaders(ti)
	h["If-Match"] = prefs.ETag
	patch := map[string]any{
		"tasks_desktop_notifications": desktop,
	}
	if timezone != "" {
		patch["calendar_timezone"] = timezone
	}
	if defaultTimed != "" {
		patch["tasks_default_timed_reminder"] = defaultTimed
	}
	if defaultDate != "" {
		patch["tasks_default_date_reminder"] = defaultDate
	}
	if dateTime != "" {
		patch["tasks_date_reminder_time"] = dateTime
	}
	resp, raw = doJSONReq(t, ti, http.MethodPatch, "/api/v1/me/preferences", patch, cookie, h)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
}

func decodeTaskPushPayload(t *testing.T, priv *ecdh.PrivateKey, auth []byte, req capturedPushRequest, forbiddenContent ...string) webpush.Payload {
	t.Helper()
	if req.Urgency != "high" || req.TTL != "3600" || req.ContentEncoding != "aes128gcm" {
		t.Fatalf("unexpected task push headers: urgency=%q ttl=%q enc=%q", req.Urgency, req.TTL, req.ContentEncoding)
	}
	plain := decryptPushCiphertext(t, priv, auth, req.Body)
	for _, secret := range forbiddenContent {
		if secret == "" {
			continue
		}
		if strings.Contains(string(plain), secret) || strings.Contains(string(req.Body), secret) {
			t.Fatalf("push payload leaked task content %q: plain=%q", secret, plain)
		}
	}
	var got webpush.Payload
	if err := json.Unmarshal(plain, &got); err != nil {
		t.Fatalf("decode decrypted push payload %q: %v", plain, err)
	}
	if got.Type != webpush.EventTypeTaskReminder ||
		wire.ValidateReference(got.Reference) != nil ||
		wire.ValidateCollapseID(got.CollapseID) != nil {
		t.Fatalf("unexpected task reminder push payload: %+v", got)
	}
	if strings.Contains(string(plain), "tsk_") {
		t.Fatalf("task push payload leaked legacy task ID: %q", plain)
	}
	return got
}

// waitTaskReminderPollCycle waits on the Admin SSE stream until one
// webpush.poll_task_reminders run finishes AND its next periodic run has been
// queued, guaranteeing the scheduler has settled without any time.Sleep.
func waitTaskReminderPollCycle(t *testing.T, reader *bufio.Reader) {
	t.Helper()
	succeeded := false
	for {
		ev, err := readAdminSSEEvent(reader)
		if err != nil {
			t.Fatalf("read admin SSE event while waiting for task reminder poll: %v", err)
		}
		if ev.Event != adminstream.EventJobUpdated {
			continue
		}
		var payload httpapi.AdminJobUpdatedEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			continue
		}
		if payload.Job.Kind != webpush.JobKindPollTaskReminders {
			continue
		}
		switch payload.Job.Status {
		case "failed", "cancelled":
			t.Fatalf("task reminder poll job ended unexpectedly: %+v", payload.Job)
		case "succeeded":
			succeeded = true
		case "queued":
			if succeeded {
				return
			}
		}
	}
}

func assertTaskPushQueueState(t *testing.T, ti *testutil.TestInstance, wantDeliverJobs, wantSentRows int) {
	t.Helper()
	var deliverJobs int
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE kind = ?`, webpush.JobKindDeliverPush,
	).Scan(&deliverJobs); err != nil {
		t.Fatalf("count webpush.deliver jobs: %v", err)
	}
	if deliverJobs != wantDeliverJobs {
		t.Fatalf("webpush.deliver job count = %d, want %d", deliverJobs, wantDeliverJobs)
	}
	var sentRows int
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM task_reminder_pushes`,
	).Scan(&sentRows); err != nil {
		t.Fatalf("count task_reminder_pushes rows: %v", err)
	}
	if sentRows != wantSentRows {
		t.Fatalf("task_reminder_pushes row count = %d, want %d", sentRows, wantSentRows)
	}
}

func countTaskReminderPushRowsForTask(t *testing.T, ti *testutil.TestInstance, taskID string) int {
	t.Helper()
	var n int
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM task_reminder_pushes WHERE task_id = ?`, taskID,
	).Scan(&n); err != nil {
		t.Fatalf("count task_reminder_pushes for %s: %v", taskID, err)
	}
	return n
}

func TestWebPushTaskRemindersHTTP(t *testing.T) {
	t.Parallel()

	// Start at 2027-03-14T12:29:00Z. In America/New_York (EDT = UTC-4 after
	// 02:00 spring-forward), 12:29:00Z is 08:29 EDT.
	startTime := time.Date(2027, 3, 14, 12, 29, 0, 0, time.UTC)
	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)

	dataDir := t.TempDir()
	f := newIsolationFixture(t,
		testutil.WithDataDir(dataDir),
		testutil.WithStartTime(startTime),
		testutil.WithProviderNetwork(fakePush.network(pushHosts)),
	)

	// Alice enables Task desktop reminders in America/New_York with date-only
	// reminder time 08:30; Bob leaves Task desktop reminders OFF.
	setTaskReminderPrefsHTTP(t, f.ti, f.aliceCookie, true, "America/New_York", "at_time", "none", "08:30")
	setTaskReminderPrefsHTTP(t, f.ti, f.bobCookie, false, "UTC", "at_time", "none", "09:00")

	_, alicePriv, aliceAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-tasks", "Alice Chrome")
	_, _, _ = createTestPushSubscriptionHTTP(t, f.ti, f.bobCookie, "https://fcm.googleapis.com/fcm/send/bob-tasks", "Bob Chrome")

	resp, body := doJSONReq(t, f.ti, http.MethodGet, pushVAPIDKeyPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	vapidPub := decodeIsolation[struct {
		PublicKey string `json:"public_key"`
	}](t, body).PublicKey

	// 1. Default timed task due at 08:30 EDT (12:30:00Z) — no explicit reminder
	//    supplied, so Settings default (at_time) applies automatically.
	timedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Confidential Tax Filing",
		"due_date": "2027-03-14",
		"due_time": "08:30",
	})
	if timedTask.Reminder == nil || timedTask.Reminder.Kind != tasks.ReminderKindAtTime {
		t.Fatalf("expected default timed task reminder at_time, got %+v", timedTask.Reminder)
	}

	// 2. Date-only task with no explicit reminder — default date reminder is none,
	//    so it must NOT fire at 08:30 EDT.
	dateOnlyDefault := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Date Only No Reminder",
		"due_date": "2027-03-14",
	})
	if dateOnlyDefault.Reminder != nil {
		t.Fatalf("expected nil reminder for date-only task with default none, got %+v", dateOnlyDefault.Reminder)
	}

	// 3. Timed task with explicit reminder=none — must NOT fire at 08:30 EDT.
	silentTimed := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Silent Timed Task",
		"due_date": "2027-03-14",
		"due_time": "08:30",
		"reminder": map[string]any{"kind": "none"},
	})
	if silentTimed.Reminder != nil {
		t.Fatalf("expected nil reminder when explicit kind=none, got %+v", silentTimed.Reminder)
	}

	// 4. Date-only task with explicit on_day reminder (no per-task time, so uses
	//    Alice's tasks_date_reminder_time = 08:30 -> 12:30:00Z, but for 2027-03-15
	//    with day_before? Let's test day_before on 2027-03-15 at explicit 08:35 EDT = 12:35:00Z).
	dateReminderTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Passport Renewal Secret",
		"due_date": "2027-03-15",
		"reminder": map[string]any{"kind": "day_before", "time": "08:35"},
	})

	// 5. Completed, archived, trashed, and waiting-recurring tasks all due at 08:30 EDT:
	//    none of them may fire.
	completedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Already Completed Task",
		"due_date": "2027-03-14",
		"due_time": "08:30",
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+completedTask.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	archivedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Already Archived Task",
		"due_date": "2027-03-14",
		"due_time": "08:30",
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+archivedTask.ID+"/archive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	trashedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Already Trashed Task",
		"due_date": "2027-03-14",
		"due_time": "08:30",
	})
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+trashedTask.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// Recurring task due 2027-03-13 08:30 completed today -> next due 2027-03-14 08:30
	// with return_date 2027-03-15 (waiting in Done, not returned yet).
	recurringWaiting := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Daily Waiting Habit",
		"due_date": "2027-03-13",
		"due_time": "08:30",
		"recurrence": map[string]any{
			"frequency": "daily",
			"interval":  1,
		},
	})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+recurringWaiting.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Bob has a timed task due at 12:30:00Z, but his tasks_desktop_notifications is OFF.
	_ = createTaskHTTP(t, f, f.bobCookie, map[string]any{
		"title":    "Bob Private Task",
		"due_date": "2027-03-14",
		"due_time": "12:30",
	})

	// Open Admin SSE stream to observe periodic task reminder polls deterministically.
	adminCtx, cancelAdmin := context.WithCancel(t.Context())
	defer cancelAdmin()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	// Before due time (12:29:30Z): zero pushes.
	f.ti.Clock.Advance(webpush.TaskReminderPollInterval)
	waitTaskReminderPollCycle(t, adminReader)
	assertTaskPushQueueState(t, f.ti, 0, 0)
	if got := fakePush.count(); got != 0 {
		t.Fatalf("expected 0 pushes before due time, got %d", got)
	}

	// At 12:30:00Z (08:30 EDT): ONLY Alice's timedTask fires ONCE; Bob and all
	// inactive/silent/waiting tasks produce zero pushes.
	f.ti.Clock.Advance(webpush.TaskReminderPollInterval)
	waitTaskReminderPollCycle(t, adminReader)
	assertTaskPushQueueState(t, f.ti, 1, 1)
	reqs := fakePush.waitForPath(t, "/fcm/send/alice-tasks", 1)
	if len(reqs) != 1 || fakePush.count() != 1 {
		t.Fatalf("expected exactly 1 push at 12:30:00Z, got path=%d total=%d", len(reqs), fakePush.count())
	}
	verifyVAPIDHeaderForTest(t, reqs[0].Authorization, vapidPub, "https://fcm.googleapis.com")
	p1 := decodeTaskPushPayload(t, alicePriv, aliceAuth, reqs[0], "Confidential Tax Filing", timedTask.ID)

	// Service worker fetches notification detail with Alice's session; Bob gets 404.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+p1.Reference+"?type=task_reminder", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail1 := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if detail1.Type != webpush.EventTypeTaskReminder ||
		detail1.ID != timedTask.ID ||
		detail1.Reference != p1.Reference ||
		detail1.CollapseID != p1.CollapseID ||
		detail1.TargetKind != "task" ||
		detail1.TargetID != timedTask.ID ||
		detail1.Title != "Confidential Tax Filing" ||
		detail1.Body != "Task reminder" ||
		detail1.URL != "/tasks/"+timedTask.Ref ||
		detail1.Tag != "outpost-task-"+timedTask.ID {
		t.Fatalf("unexpected task notification detail: %+v", detail1)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+p1.Reference+"?type=task_reminder", nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Second tick at 12:30:30Z (inside 15m lookback): NO duplicate push or job.
	f.ti.Clock.Advance(webpush.TaskReminderPollInterval)
	waitTaskReminderPollCycle(t, adminReader)
	assertTaskPushQueueState(t, f.ti, 1, 1)
	if got := fakePush.count(); got != 1 {
		t.Fatalf("second tick resent already-pushed task reminder: total=%d, want 1", got)
	}

	// Full Instance restart with the same dataDir and clock (12:30:30Z).
	cancelAdmin()
	_ = adminResp.Body.Close()
	restartAt := f.ti.Clock.Now()
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatalf("close instance before restart: %v", err)
	}

	restarted := testutil.NewTestInstance(t,
		testutil.WithDataDir(dataDir),
		testutil.WithStartTime(restartAt),
		testutil.WithProviderNetwork(fakePush.network(pushHosts)),
	)
	restartAdminCtx, cancelRestartAdmin := context.WithCancel(t.Context())
	defer cancelRestartAdmin()
	restartAdminResp, restartAdminReader := openSSEWithCookie(t, restarted, restartAdminCtx, adminEventsPath, f.adminCookie)
	defer restartAdminResp.Body.Close()

	// Advance to 12:31:00Z on restarted Instance: 12:30:00Z is still inside the
	// 15-minute lookback, so task_reminder_pushes MUST suppress any resend.
	restarted.Clock.Advance(webpush.TaskReminderPollInterval)
	waitTaskReminderPollCycle(t, restartAdminReader)
	assertTaskPushQueueState(t, restarted, 1, 1)
	if got := fakePush.count(); got != 1 {
		t.Fatalf("restarted Instance resent task reminder: total=%d, want 1", got)
	}

	// Advance to 12:35:00Z (08:35 EDT): date-only day_before reminder fires as push #2.
	restarted.Clock.Advance(4 * time.Minute)
	waitTaskReminderPollCycle(t, restartAdminReader)
	assertTaskPushQueueState(t, restarted, 2, 2)
	reqs = fakePush.waitForPath(t, "/fcm/send/alice-tasks", 2)
	p2 := decodeTaskPushPayload(t, alicePriv, aliceAuth, reqs[1], "Passport Renewal Secret", dateReminderTask.ID)
	resp, body = doJSONReq(t, restarted, http.MethodGet, pushNotificationsPath+"/"+p2.Reference+"?type=task_reminder", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if gotID := decodeIsolation[httpapi.PushNotificationDetail](t, body).ID; gotID != dateReminderTask.ID {
		t.Fatalf("second push hydrated task ID = %q, want %q", gotID, dateReminderTask.ID)
	}

	// Disabling Alice's tasks_desktop_notifications suppresses due pushes.
	setTaskReminderPrefsHTTP(t, restarted, f.aliceCookie, false, "America/New_York", "at_time", "none", "08:30")
	fRestart := isolationFixture{ti: restarted, alice: f.alice, aliceCookie: f.aliceCookie}
	_ = createTaskHTTP(t, fRestart, f.aliceCookie, map[string]any{
		"title":    "Suppressed While Pref Off",
		"due_date": "2027-03-14",
		"due_time": "08:55",
		"reminder": map[string]any{"kind": "minutes_before", "offset_minutes": 15},
	})
	restarted.Clock.Advance(5 * time.Minute) // 12:40:00Z (08:40 EDT)
	waitTaskReminderPollCycle(t, restartAdminReader)
	assertTaskPushQueueState(t, restarted, 2, 2)
	if got := fakePush.count(); got != 2 {
		t.Fatalf("expected no push while tasks_desktop_notifications is off, got %d", got)
	}

	// Turning Admin web_push_enabled off suppresses due pushes even when User pref is on.
	setTaskReminderPrefsHTTP(t, restarted, f.aliceCookie, true, "America/New_York", "at_time", "none", "08:30")
	stepUpAccount(t, restarted, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, restarted, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"web_push_enabled": false,
	}, f.adminCookie, sameOriginHeaders(restarted))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	_ = createTaskHTTP(t, fRestart, f.aliceCookie, map[string]any{
		"title":    "Suppressed While Admin Off",
		"due_date": "2027-03-14",
		"due_time": "08:45",
	})
	restarted.Clock.Advance(5 * time.Minute) // 12:45:00Z (08:45 EDT)
	waitTaskReminderPollCycle(t, restartAdminReader)
	assertTaskPushQueueState(t, restarted, 2, 2)
	if got := fakePush.count(); got != 2 {
		t.Fatalf("expected no push while admin web_push_enabled is off, got %d", got)
	}

	// Re-enable Admin web_push_enabled and advance past the 15-minute lookback
	// of the suppressed reminders to a sentinel reminder at 09:05 EDT (13:05:00Z).
	resp, body = doJSONReq(t, restarted, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"web_push_enabled": true,
	}, f.adminCookie, sameOriginHeaders(restarted))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	sentinel := createTaskHTTP(t, fRestart, f.aliceCookie, map[string]any{
		"title":    "Sentinel After Re-Enable",
		"due_date": "2027-03-14",
		"due_time": "09:20",
		"reminder": map[string]any{"kind": "minutes_before", "offset_minutes": 15},
	})
	restarted.Clock.Advance(20 * time.Minute) // 13:05:00Z (09:05 EDT)
	waitTaskReminderPollCycle(t, restartAdminReader)
	assertTaskPushQueueState(t, restarted, 3, 3)
	reqs = fakePush.waitForPath(t, "/fcm/send/alice-tasks", 3)
	p3 := decodeTaskPushPayload(t, alicePriv, aliceAuth, reqs[2], "Sentinel After Re-Enable", sentinel.ID)
	resp, body = doJSONReq(t, restarted, http.MethodGet, pushNotificationsPath+"/"+p3.Reference+"?type=task_reminder", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if gotID := decodeIsolation[httpapi.PushNotificationDetail](t, body).ID; gotID != sentinel.ID {
		t.Fatalf("sentinel push hydrated task ID = %q, want %q", gotID, sentinel.ID)
	}

	// Advance past 24h retention (25h) and verify old task_reminder_pushes rows are pruned.
	restarted.Clock.Advance(25 * time.Hour)
	waitTaskReminderPollCycle(t, restartAdminReader)
	var remainingOld int
	if err := restarted.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM task_reminder_pushes WHERE due_at < ?`,
		"2027-03-14T23:59:59.000000Z",
	).Scan(&remainingOld); err != nil {
		t.Fatalf("count old task_reminder_pushes after prune: %v", err)
	}
	if remainingOld != 0 {
		t.Fatalf("expected all 2027-03-14 task reminder push records to be pruned after 25h, got %d", remainingOld)
	}
}

func TestWebPushTaskRemindersClearingOnMutationsHTTP(t *testing.T) {
	t.Parallel()

	startTime := time.Date(2027, 5, 1, 9, 59, 0, 0, time.UTC)
	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithProviderNetwork(fakePush.network(pushHosts)),
	)
	setTaskReminderPrefsHTTP(t, f.ti, f.aliceCookie, true, "UTC", "at_time", "none", "09:00")
	_, alicePriv, aliceAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-clear", "Alice Chrome")

	// Create five tasks all firing at 10:00:00Z.
	snoozeTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Snooze Me",
		"due_date": "2027-05-01",
		"due_time": "10:15",
		"reminder": map[string]any{"kind": "minutes_before", "offset_minutes": 15},
	})
	editTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Edit Me",
		"due_date": "2027-05-01",
		"due_time": "10:00",
	})
	completeTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Complete Me",
		"due_date": "2027-05-01",
		"due_time": "10:00",
	})
	deleteTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Delete Me",
		"due_date": "2027-05-01",
		"due_time": "10:00",
	})
	archiveTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Archive Me",
		"due_date": "2027-05-01",
		"due_time": "10:00",
	})

	adminCtx, cancelAdmin := context.WithCancel(t.Context())
	defer cancelAdmin()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	// Advance to 10:00:00Z -> all 5 reminders fire and record 5 rows in task_reminder_pushes.
	f.ti.Clock.Advance(time.Minute)
	waitTaskReminderPollCycle(t, adminReader)
	assertTaskPushQueueState(t, f.ti, 5, 5)
	_ = fakePush.waitForPath(t, "/fcm/send/alice-clear", 5)

	// 1. Snooze snoozeTask to 10:20 (keeping 15m lead time -> fires at 10:05:00Z) -> clears prior dedupe row.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+snoozeTask.ID+"/snooze", map[string]any{
		"due_date": "2027-05-01",
		"due_time": "10:20",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if n := countTaskReminderPushRowsForTask(t, f.ti, snoozeTask.ID); n != 0 {
		t.Fatalf("snooze did not clear task_reminder_pushes: got %d rows", n)
	}

	// 2. Edit editTask's due_time to 10:05 -> clears prior dedupe row.
	h := sameOriginHeaders(f.ti)
	h["If-Match"] = editTask.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+editTask.ID, map[string]any{
		"due_time": "10:05",
	}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if n := countTaskReminderPushRowsForTask(t, f.ti, editTask.ID); n != 0 {
		t.Fatalf("edit did not clear task_reminder_pushes: got %d rows", n)
	}

	// 3. Complete completeTask -> clears prior dedupe row.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+completeTask.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if n := countTaskReminderPushRowsForTask(t, f.ti, completeTask.ID); n != 0 {
		t.Fatalf("complete did not clear task_reminder_pushes: got %d rows", n)
	}

	// 4. Delete (Trash) deleteTask -> clears prior dedupe row AND notification detail returns 404.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+deleteTask.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	if n := countTaskReminderPushRowsForTask(t, f.ti, deleteTask.ID); n != 0 {
		t.Fatalf("delete did not clear task_reminder_pushes: got %d rows", n)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+deleteTask.ID+"?type=task_reminder", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 5. Archive archiveTask -> clears prior dedupe row.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+archiveTask.ID+"/archive", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if n := countTaskReminderPushRowsForTask(t, f.ti, archiveTask.ID); n != 0 {
		t.Fatalf("archive did not clear task_reminder_pushes: got %d rows", n)
	}

	// Advance to 10:05:00Z -> snoozeTask (10:20 - 15m) and editTask (10:05) fire cleanly!
	f.ti.Clock.Advance(5 * time.Minute)
	waitTaskReminderPollCycle(t, adminReader)
	assertTaskPushQueueState(t, f.ti, 7, 2)
	reqs := fakePush.waitForPath(t, "/fcm/send/alice-clear", 7)
	gotIDs := map[string]bool{}
	for _, r := range reqs[5:] {
		p := decodeTaskPushPayload(t, alicePriv, aliceAuth, r, "Snooze Me", "Edit Me")
		resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+p.Reference+"?type=task_reminder", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		gotIDs[decodeIsolation[httpapi.PushNotificationDetail](t, body).ID] = true
	}
	if !gotIDs[snoozeTask.ID] || !gotIDs[editTask.ID] {
		t.Fatalf("expected rescheduled snoozeTask and editTask to fire at 10:05:00Z, got %v", gotIDs)
	}
}

func TestWebPushTaskRemindersDefaultTimezoneAndPreSignupHTTP(t *testing.T) {
	t.Parallel()

	// Start at 2027-03-15T09:59:00Z. In America/Los_Angeles (PDT = UTC-7),
	// floating 10:00 local is 17:00:00Z (NOT 10:00:00Z UTC!).
	startTime := time.Date(2027, 3, 15, 9, 59, 0, 0, time.UTC)
	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithProviderNetwork(fakePush.network(pushHosts)),
	)

	// Leave calendar_timezone empty ("Browser time zone").
	setTaskReminderPrefsHTTP(t, f.ti, f.aliceCookie, true, "", "at_time", "none", "09:00")

	// 1. Pre-signup task that came due 5 minutes before browser sign-up in LA
	//    (02:54 PDT == 09:54:00Z, inside 15m lookback): must NOT replay late.
	_ = createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Missed Before Signup",
		"due_date": "2027-03-15",
		"due_time": "02:54",
	})

	// 2. Floating timed task at 10:00 local -> due at 17:00:00Z in America/Los_Angeles.
	floatingTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "LA Coffee Standup",
		"due_date": "2027-03-15",
		"due_time": "10:00",
	})

	// Sign up Alice's browser at 09:59:00Z reporting X-Outpost-Timezone: America/Los_Angeles.
	priv, authSecret, p256dh, authB64 := generateTestPushKeys(t)
	headers := sameOriginHeaders(f.ti)
	headers["X-Outpost-Timezone"] = "America/Los_Angeles"
	subResp, subBody := doJSONReq(t, f.ti, http.MethodPost, pushSubscriptionsPath, map[string]any{
		"endpoint":     "https://fcm.googleapis.com/fcm/send/alice-la-tasks",
		"p256dh":       p256dh,
		"auth":         authB64,
		"device_label": "Alice LA Chrome",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, subResp, subBody, http.StatusCreated, "")

	adminCtx, cancelAdmin := context.WithCancel(t.Context())
	defer cancelAdmin()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	// At 10:00:00Z (03:00 PDT): neither the pre-signup 02:54 PDT task nor the
	// floating 10:00 LA task should fire.
	f.ti.Clock.Advance(time.Minute)
	waitTaskReminderPollCycle(t, adminReader)
	assertTaskPushQueueState(t, f.ti, 0, 0)

	// Advance 7 hours to 17:00:00Z (10:00 PDT): floatingTask fires now!
	f.ti.Clock.Advance(7 * time.Hour)
	waitTaskReminderPollCycle(t, adminReader)
	assertTaskPushQueueState(t, f.ti, 1, 1)
	reqs := fakePush.waitForPath(t, "/fcm/send/alice-la-tasks", 1)
	payload := decodeTaskPushPayload(t, priv, authSecret, reqs[0], "LA Coffee Standup", floatingTask.ID)
	resp, body := doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+payload.Reference+"?type=task_reminder", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if gotID := decodeIsolation[httpapi.PushNotificationDetail](t, body).ID; gotID != floatingTask.ID {
		t.Fatalf("floating push hydrated task ID = %q, want %q", gotID, floatingTask.ID)
	}
}

func TestTasksRemindersWindowedEndpointHTTP(t *testing.T) {
	t.Parallel()

	startTime := time.Date(2027, 6, 10, 14, 0, 0, 0, time.UTC)
	f := newIsolationFixture(t, testutil.WithStartTime(startTime))

	// Leave calendar_timezone empty so the query timezone parameter is used,
	// and configure tasks_date_reminder_time = 09:30.
	setTaskReminderPrefsHTTP(t, f.ti, f.aliceCookie, false, "", "at_time", "none", "09:30")

	// Parent task due at 10:00 America/New_York (EDT = UTC-4 -> 14:00:00Z).
	parent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Ship release",
		"due_date": "2027-06-10",
		"due_time": "10:00",
	})
	// Subtask due at 10:10 EDT (14:10:00Z) with 5m lead time -> fires at 14:05:00Z.
	sub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Tag container",
		"parent_id": parent.ID,
		"due_date":  "2027-06-10",
		"due_time":  "10:10",
		"reminder":  map[string]any{"kind": "minutes_before", "offset_minutes": 5},
	})
	// Date-only task with on_day reminder using configured 09:30 EDT (13:30:00Z).
	dateTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Check invoices",
		"due_date": "2027-06-10",
		"reminder": map[string]any{"kind": "on_day"},
	})
	// Completed task due at 10:00 EDT must be excluded.
	doneTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Finished earlier",
		"due_date": "2027-06-10",
		"due_time": "10:00",
	})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+doneTask.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Validation: window > 1 hour or bad timezone returns 422.
	resp, body = doJSONReq(t, f.ti, http.MethodGet,
		tasksAPIPath+"/reminders?from=2027-06-10T12:00:00Z&through=2027-06-10T14:00:00Z&timezone=America/New_York",
		nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	resp, body = doJSONReq(t, f.ti, http.MethodGet,
		tasksAPIPath+"/reminders?from=2027-06-10T13:30:00Z&through=2027-06-10T14:15:00Z&timezone=Not/AZone",
		nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Window (13:30:00Z, 14:10:00Z] in America/New_York:
	// - dateTask at 13:30:00Z is on the EXCLUSIVE `from` boundary -> excluded!
	// - parent at 14:00:00Z -> included!
	// - sub at 14:05:00Z -> included with parent_id & parent_title!
	q := url.Values{}
	q.Set("from", "2027-06-10T13:30:00Z")
	q.Set("through", "2027-06-10T14:10:00Z")
	q.Set("timezone", "America/New_York")
	q.Set("limit", "1")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/reminders?"+q.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	page1 := decodeIsolation[pagination.Page[tasks.TaskReminderItem]](t, body)
	if len(page1.Items) != 1 || !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("expected page 1 with 1 item and next_cursor, got %+v", page1)
	}
	if page1.Items[0].TaskID != parent.ID || page1.Items[0].Ref != parent.Ref || page1.Items[0].URL != "/tasks/"+parent.Ref {
		t.Fatalf("unexpected page 1 item: %+v", page1.Items[0])
	}

	q.Set("after", *page1.NextCursor)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/reminders?"+q.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	page2 := decodeIsolation[pagination.Page[tasks.TaskReminderItem]](t, body)
	if len(page2.Items) != 1 || page2.HasMore {
		t.Fatalf("expected final page 2 with 1 item, got %+v", page2)
	}
	gotSub := page2.Items[0]
	if gotSub.TaskID != sub.ID || gotSub.ParentID == nil || *gotSub.ParentID != parent.ID ||
		gotSub.ParentTitle == nil || *gotSub.ParentTitle != "Ship release" ||
		gotSub.URL != "/tasks/"+sub.Ref {
		t.Fatalf("unexpected subtask reminder item: %+v", gotSub)
	}

	// Window (13:29:00Z, 13:30:00Z] includes dateTask on the INCLUSIVE `through` boundary.
	q2 := url.Values{}
	q2.Set("from", "2027-06-10T13:29:00Z")
	q2.Set("through", "2027-06-10T13:30:00Z")
	q2.Set("timezone", "America/New_York")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, tasksAPIPath+"/reminders?"+q2.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	pageDate := decodeIsolation[pagination.Page[tasks.TaskReminderItem]](t, body)
	if len(pageDate.Items) != 1 || pageDate.Items[0].TaskID != dateTask.ID {
		t.Fatalf("expected dateTask on inclusive through boundary, got %+v", pageDate)
	}
}

func TestWebPushTaskRemindersReturnedRecurringHTTP(t *testing.T) {
	t.Parallel()

	// Start on Day 1 (2027-08-01 08:00:00Z).
	startTime := time.Date(2027, 8, 1, 8, 0, 0, 0, time.UTC)
	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithProviderNetwork(fakePush.network(pushHosts)),
	)
	setTaskReminderPrefsHTTP(t, f.ti, f.aliceCookie, true, "UTC", "at_time", "none", "09:00")
	_, alicePriv, aliceAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-recurring", "Alice Chrome")

	// Daily recurring parent due 2027-08-01 09:00 with a dated subtask due 2027-08-02 09:00.
	parent := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Daily Backup Check",
		"due_date": "2027-08-01",
		"due_time": "09:00",
		"recurrence": map[string]any{
			"frequency": "daily",
			"interval":  1,
		},
	})
	sub := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":     "Verify Offsite Snapshot",
		"parent_id": parent.ID,
		"due_date":  "2027-08-02",
		"due_time":  "09:00",
	})

	// Complete parent on Day 1 -> cascades to subtask; parent moves to Done with
	// next due 2027-08-02 09:00 and return_date 2027-08-02.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+parent.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	completed := decodeIsolation[tasks.CompleteTaskResource](t, body)
	if completed.ReturnDate == nil || *completed.ReturnDate != "2027-08-02" {
		t.Fatalf("expected return_date 2027-08-02, got %v", completed.ReturnDate)
	}

	adminCtx, cancelAdmin := context.WithCancel(t.Context())
	defer cancelAdmin()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	// Advance to Day 2 09:00:00Z (25 hours): parent has returned (return_date <= today)
	// lazily without any write, so BOTH parent and subtask reminders MUST fire once.
	f.ti.Clock.Advance(25 * time.Hour)
	waitTaskReminderPollCycle(t, adminReader)
	assertTaskPushQueueState(t, f.ti, 2, 2)
	reqs := fakePush.waitForPath(t, "/fcm/send/alice-recurring", 2)
	fired := map[string]bool{}
	for _, r := range reqs {
		p := decodeTaskPushPayload(t, alicePriv, aliceAuth, r, "Daily Backup Check", "Verify Offsite Snapshot")
		resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+p.Reference+"?type=task_reminder", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		detail := decodeIsolation[httpapi.PushNotificationDetail](t, body)
		if detail.Resolved {
			t.Fatalf("returned recurring task %s reported resolved=true before write materialization: %+v", detail.ID, detail)
		}
		fired[detail.ID] = true
	}
	if !fired[parent.ID] || !fired[sub.ID] {
		t.Fatalf("expected both returned recurring parent and subtask to fire, got %v", fired)
	}

	// First edit (title-only PATCH) on the lazily-returned recurring task inside the
	// 15-minute lookback window MUST materialize the return WITHOUT clearing the
	// recorded push dedupe row or re-sending the 09:00 reminder.
	freshParent := getTaskHTTP(t, f, f.aliceCookie, parent.ID)
	h := sameOriginHeaders(f.ti)
	h["If-Match"] = freshParent.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, tasksAPIPath+"/"+parent.ID, map[string]any{
		"title": "Daily Backup Check (Edited)",
	}, f.aliceCookie, h)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	if n := countTaskReminderPushRowsForTask(t, f.ti, parent.ID); n != 1 {
		t.Fatalf("title-only edit on returned recurring task cleared dedupe row: got %d, want 1", n)
	}

	// Advance 30s (still inside 15m lookback): zero duplicate pushes!
	f.ti.Clock.Advance(webpush.TaskReminderPollInterval)
	waitTaskReminderPollCycle(t, adminReader)
	assertTaskPushQueueState(t, f.ti, 2, 2)
	if got := fakePush.count(); got != 2 {
		t.Fatalf("editing returned recurring task caused duplicate push: total=%d, want 2", got)
	}
}

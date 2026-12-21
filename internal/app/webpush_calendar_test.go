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
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

func setCalendarReminderPrefsHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, desktop bool, timezone string) {
	t.Helper()
	resp, raw := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/preferences", nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	prefs := decodeIsolation[struct {
		ETag string `json:"etag"`
	}](t, raw)
	h := sameOriginHeaders(ti)
	h["If-Match"] = prefs.ETag
	patch := map[string]any{
		"calendar_desktop_notifications": desktop,
	}
	if timezone != "" {
		patch["calendar_timezone"] = timezone
	}
	resp, raw = doJSONReq(t, ti, http.MethodPatch, "/api/v1/me/preferences", patch, cookie, h)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
}

func decodeCalendarPushPayload(t *testing.T, priv *ecdh.PrivateKey, auth []byte, req capturedPushRequest, forbiddenContent ...string) webpush.Payload {
	t.Helper()
	if req.Urgency != "high" || req.TTL != "3600" || req.ContentEncoding != "aes128gcm" {
		t.Fatalf("unexpected calendar push headers: urgency=%q ttl=%q enc=%q", req.Urgency, req.TTL, req.ContentEncoding)
	}
	plain := decryptPushCiphertext(t, priv, auth, req.Body)
	for _, secret := range forbiddenContent {
		if secret == "" {
			continue
		}
		if strings.Contains(string(plain), secret) || strings.Contains(string(req.Body), secret) {
			t.Fatalf("push payload leaked event content %q: plain=%q", secret, plain)
		}
	}
	var got webpush.Payload
	if err := json.Unmarshal(plain, &got); err != nil {
		t.Fatalf("decode decrypted push payload %q: %v", plain, err)
	}
	if got.Type != webpush.EventTypeCalendarReminder ||
		wire.ValidateReference(got.Reference) != nil ||
		wire.ValidateCollapseID(got.CollapseID) != nil {
		t.Fatalf("unexpected calendar reminder push payload: %+v", got)
	}
	if strings.Contains(string(plain), "evt_") {
		t.Fatalf("calendar push payload leaked legacy event ID: %q", plain)
	}
	return got
}

// waitCalendarReminderPollCycle waits on the Admin SSE stream until one
// webpush.poll_calendar_reminders run finishes AND its next periodic run has
// been queued, guaranteeing the scheduler has settled before the next clock
// advance or assertion without any time.Sleep.
func waitCalendarReminderPollCycle(t *testing.T, reader *bufio.Reader) {
	t.Helper()
	succeeded := false
	for {
		ev, err := readAdminSSEEvent(reader)
		if err != nil {
			t.Fatalf("read admin SSE event while waiting for calendar reminder poll: %v", err)
		}
		if ev.Event != adminstream.EventJobUpdated {
			continue
		}
		var payload httpapi.AdminJobUpdatedEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			continue
		}
		if payload.Job.Kind != webpush.JobKindPollCalendarReminders {
			continue
		}
		switch payload.Job.Status {
		case "failed", "cancelled":
			t.Fatalf("calendar reminder poll job ended unexpectedly: %+v", payload.Job)
		case "succeeded":
			succeeded = true
		case "queued":
			if succeeded {
				return
			}
		}
	}
}

// assertCalendarPushQueueState checks SQLite directly right after a poll job
// completes (before or regardless of async I/O delivery) so "never sends twice"
// assertions prove no duplicate webpush.deliver job or reminder record was
// queued in the first place.
func assertCalendarPushQueueState(t *testing.T, ti *testutil.TestInstance, wantDeliverJobs, wantSentRows int) {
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
		`SELECT COUNT(*) FROM calendar_reminder_pushes`,
	).Scan(&sentRows); err != nil {
		t.Fatalf("count calendar_reminder_pushes rows: %v", err)
	}
	if sentRows != wantSentRows {
		t.Fatalf("calendar_reminder_pushes row count = %d, want %d", sentRows, wantSentRows)
	}
}

func TestWebPushCalendarRemindersHTTP(t *testing.T) {
	t.Parallel()

	// Start at 2027-03-14T04:59:00Z. In America/New_York, DST springs forward at
	// 02:00 EST (07:00Z), so 2027-03-14 00:00:00 local is EST (UTC-5) == 05:00:00Z.
	startTime := time.Date(2027, 3, 14, 4, 59, 0, 0, time.UTC)
	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)

	dataDir := t.TempDir()
	f := newIsolationFixture(t,
		testutil.WithDataDir(dataDir),
		testutil.WithStartTime(startTime),
		testutil.WithProviderNetwork(fakePush.network(pushHosts)),
	)

	// Alice enables Calendar desktop reminders in America/New_York; Bob leaves
	// Calendar desktop reminders OFF even though he has a push subscription.
	setCalendarReminderPrefsHTTP(t, f.ti, f.aliceCookie, true, "America/New_York")
	setCalendarReminderPrefsHTTP(t, f.ti, f.bobCookie, false, "UTC")

	_, alicePriv, aliceAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-cal", "Alice Chrome")
	_, _, _ = createTestPushSubscriptionHTTP(t, f.ti, f.bobCookie, "https://fcm.googleapis.com/fcm/send/bob-cal", "Bob Chrome")

	resp, body := doJSONReq(t, f.ti, http.MethodGet, pushVAPIDKeyPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	vapidPub := decodeIsolation[struct {
		PublicKey string `json:"public_key"`
	}](t, body).PublicKey

	cal := createCalendarHTTP(t, f)

	// 1. All-day event on 2027-03-15 with -P1D alarm: in America/New_York,
	//    1 day before 2027-03-15 00:00 is 2027-03-14 00:00 EST (UTC-5) == 05:00:00Z.
	//    (In UTC it would have been 00:00:00Z, proving User timezone is honored!)
	allDayICS := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:allday-tz-push@example.test",
		"DTSTAMP:20270301T000000Z",
		"SUMMARY:Secret Garden Planning",
		"DTSTART;VALUE=DATE:20270315",
		"DTEND;VALUE=DATE:20270316",
		"BEGIN:VALARM",
		"ACTION:DISPLAY",
		"TRIGGER:-P1D",
		"DESCRIPTION:All-day secret details",
		"END:VALARM",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	allDayEvent := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID,
		"icalendar":   allDayICS,
	}, "")

	// 2. Recurring series with a moved/renamed detached exception due at 05:05:00Z.
	seriesICS := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:series-push@example.test",
		"DTSTAMP:20270301T000000Z",
		"SUMMARY:Daily Standup",
		"DTSTART:20270313T060000Z",
		"DTEND:20270313T063000Z",
		"RRULE:FREQ=DAILY;COUNT=3",
		"BEGIN:VALARM",
		"ACTION:DISPLAY",
		"TRIGGER:-PT15M",
		"DESCRIPTION:Standup reminder",
		"END:VALARM",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:series-push@example.test",
		"DTSTAMP:20270301T000000Z",
		"RECURRENCE-ID:20270314T060000Z",
		"DTSTART:20270314T052000Z",
		"DTEND:20270314T055000Z",
		"SUMMARY:Moved Confidential Standup",
		"BEGIN:VALARM",
		"ACTION:DISPLAY",
		"TRIGGER:-PT15M",
		"DESCRIPTION:Moved reminder",
		"END:VALARM",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	seriesEvent := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID,
		"icalendar":   seriesICS,
	}, "")

	// Bob also has an event due at 05:00:00Z, but his desktop reminder pref is OFF.
	bobCalResp, bobCalBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/calendars", map[string]string{
		"name": "Bob Calendar",
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, bobCalResp, bobCalBody, http.StatusCreated, "")
	bobCal := decodeIsolation[struct{ ID string }](t, bobCalBody)
	bobEvResp, bobEvBody := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath, map[string]any{
		"calendar_id":   bobCal.ID,
		"summary":       "Bob Private Meeting",
		"start":         "2027-03-14T05:15:00",
		"timezone":      "UTC",
		"alarm_offsets": []map[string]int{{"minutes_before": 15}},
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, bobEvResp, bobEvBody, http.StatusCreated, "")

	// Open Admin SSE stream to observe periodic reminder polls deterministically.
	adminCtx, cancelAdmin := context.WithCancel(t.Context())
	defer cancelAdmin()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	// Before due time (04:59:30Z): poll runs and enqueues/sends zero pushes.
	f.ti.Clock.Advance(webpush.CalendarReminderPollInterval)
	waitCalendarReminderPollCycle(t, adminReader)
	assertCalendarPushQueueState(t, f.ti, 0, 0)
	if got := fakePush.count(); got != 0 {
		t.Fatalf("expected 0 pushes before due time, got %d", got)
	}

	// At 05:00:00Z: Alice's timezone-resolved all-day reminder fires ONCE; Bob gets nothing.
	f.ti.Clock.Advance(webpush.CalendarReminderPollInterval)
	waitCalendarReminderPollCycle(t, adminReader)
	assertCalendarPushQueueState(t, f.ti, 1, 1)
	reqs := fakePush.waitForPath(t, "/fcm/send/alice-cal", 1)
	if len(reqs) != 1 || fakePush.count() != 1 {
		t.Fatalf("expected exactly 1 push at 05:00:00Z, got path=%d total=%d", len(reqs), fakePush.count())
	}
	verifyVAPIDHeaderForTest(t, reqs[0].Authorization, vapidPub, "https://fcm.googleapis.com")
	p1 := decodeCalendarPushPayload(t, alicePriv, aliceAuth, reqs[0], "Secret Garden Planning", "All-day secret details", allDayEvent.ID)

	// Service worker fetches notification details with Alice's session; Bob gets 404.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+p1.Reference+"?type=calendar_reminder", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail1 := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if detail1.ID != allDayEvent.ID ||
		detail1.Reference != p1.Reference ||
		detail1.CollapseID != p1.CollapseID ||
		detail1.TargetKind != "calendar_event" ||
		detail1.Occurrence != "" ||
		detail1.Title != "Secret Garden Planning" || detail1.Body != "Calendar reminder" ||
		!strings.Contains(detail1.URL, "date=2027-03-15") || !strings.Contains(detail1.URL, "event="+allDayEvent.ID) {
		t.Fatalf("unexpected all-day notification detail: %+v", detail1)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+p1.Reference+"?type=calendar_reminder", nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// Second tick at 05:00:30Z (still inside the 15-minute lookback): NO duplicate push or job.
	f.ti.Clock.Advance(webpush.CalendarReminderPollInterval)
	waitCalendarReminderPollCycle(t, adminReader)
	assertCalendarPushQueueState(t, f.ti, 1, 1)
	if got := fakePush.count(); got != 1 {
		t.Fatalf("second tick resent already-pushed reminder: total=%d, want 1", got)
	}

	// Full Instance restart with the same data directory and clock (05:00:30Z).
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

	// Advance to 05:01:00Z on the restarted Instance: the 05:00:00Z reminder is still
	// within the 15-minute lookback window, so SQLite's calendar_reminder_pushes
	// record MUST suppress any duplicate job or send.
	restarted.Clock.Advance(webpush.CalendarReminderPollInterval)
	waitCalendarReminderPollCycle(t, restartAdminReader)
	assertCalendarPushQueueState(t, restarted, 1, 1)
	if got := fakePush.count(); got != 1 {
		t.Fatalf("restarted Instance resent already-pushed reminder: total=%d, want 1", got)
	}

	// Advance to 05:05:00Z: the moved/renamed recurring exception triggers push #2.
	restarted.Clock.Advance(4 * time.Minute)
	waitCalendarReminderPollCycle(t, restartAdminReader)
	assertCalendarPushQueueState(t, restarted, 2, 2)
	reqs = fakePush.waitForPath(t, "/fcm/send/alice-cal", 2)
	if len(reqs) != 2 || fakePush.count() != 2 {
		t.Fatalf("expected 2 pushes after moved exception due time, got path=%d total=%d", len(reqs), fakePush.count())
	}
	p2 := decodeCalendarPushPayload(t, alicePriv, aliceAuth, reqs[1], "Moved Confidential Standup", "Daily Standup", seriesEvent.ID)

	// Service worker fetches the recurring exception's overridden title & deep link purely via prf_ reference.
	const wantOccurrence = "2027-03-14T06:00:00Z"
	detailPath := pushNotificationsPath + "/" + p2.Reference + "?type=calendar_reminder"
	resp, body = doJSONReq(t, restarted, http.MethodGet, detailPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail2 := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if detail2.ID != seriesEvent.ID ||
		detail2.Reference != p2.Reference ||
		detail2.CollapseID != p2.CollapseID ||
		detail2.TargetKind != "calendar_event" ||
		detail2.Occurrence != wantOccurrence ||
		detail2.Title != "Moved Confidential Standup" ||
		!strings.Contains(detail2.URL, "event="+seriesEvent.ID) ||
		!strings.Contains(detail2.URL, "occurrence="+url.QueryEscape(wantOccurrence)) ||
		!strings.Contains(detail2.URL, "date=2027-03-14") {
		t.Fatalf("unexpected recurring exception detail: %+v", detail2)
	}

	// Disabling Alice's Calendar desktop notification preference suppresses due pushes.
	setCalendarReminderPrefsHTTP(t, restarted, f.aliceCookie, false, "America/New_York")
	fRestart := isolationFixture{ti: restarted, alice: f.alice, aliceCookie: f.aliceCookie}
	_ = createCalendarEventHTTP(t, fRestart, map[string]any{
		"calendar_id":   cal.ID,
		"summary":       "Suppressed while pref off",
		"start":         "2027-03-14T05:25:00",
		"timezone":      "UTC",
		"alarm_offsets": []map[string]int{{"minutes_before": 15}},
	}, "")
	restarted.Clock.Advance(5 * time.Minute) // 05:10:00Z
	waitCalendarReminderPollCycle(t, restartAdminReader)
	assertCalendarPushQueueState(t, restarted, 2, 2)
	if got := fakePush.count(); got != 2 {
		t.Fatalf("expected no push while calendar_desktop_notifications is off, got %d", got)
	}

	// Turning Admin web_push_enabled off suppresses due pushes even when User pref is on.
	setCalendarReminderPrefsHTTP(t, restarted, f.aliceCookie, true, "America/New_York")
	stepUpAccount(t, restarted, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, restarted, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"web_push_enabled": false,
	}, f.adminCookie, sameOriginHeaders(restarted))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	_ = createCalendarEventHTTP(t, fRestart, map[string]any{
		"calendar_id":   cal.ID,
		"summary":       "Suppressed while admin off",
		"start":         "2027-03-14T05:30:00",
		"timezone":      "UTC",
		"alarm_offsets": []map[string]int{{"minutes_before": 15}},
	}, "")
	restarted.Clock.Advance(5 * time.Minute) // 05:15:00Z
	waitCalendarReminderPollCycle(t, restartAdminReader)
	assertCalendarPushQueueState(t, restarted, 2, 2)
	if got := fakePush.count(); got != 2 {
		t.Fatalf("expected no push while admin web_push_enabled is off, got %d", got)
	}

	// Re-enable Admin web_push_enabled and advance to a sentinel reminder past the
	// 15-minute lookback of the suppressed 05:10/05:15 reminders (05:35:00Z).
	resp, body = doJSONReq(t, restarted, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"web_push_enabled": true,
	}, f.adminCookie, sameOriginHeaders(restarted))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	sentinel := createCalendarEventHTTP(t, fRestart, map[string]any{
		"calendar_id":   cal.ID,
		"summary":       "Sentinel after re-enable",
		"start":         "2027-03-14T05:50:00",
		"timezone":      "UTC",
		"alarm_offsets": []map[string]int{{"minutes_before": 15}},
	}, "")
	restarted.Clock.Advance(20 * time.Minute) // 05:35:00Z
	waitCalendarReminderPollCycle(t, restartAdminReader)
	assertCalendarPushQueueState(t, restarted, 3, 3)
	reqs = fakePush.waitForPath(t, "/fcm/send/alice-cal", 3)
	if len(reqs) != 3 || fakePush.count() != 3 {
		t.Fatalf("expected 3 pushes total (including sentinel), got path=%d total=%d", len(reqs), fakePush.count())
	}
	p3 := decodeCalendarPushPayload(t, alicePriv, aliceAuth, reqs[2], "Sentinel after re-enable", sentinel.ID)
	resp, body = doJSONReq(t, restarted, http.MethodGet, pushNotificationsPath+"/"+p3.Reference+"?type=calendar_reminder", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if gotID := decodeIsolation[httpapi.PushNotificationDetail](t, body).ID; gotID != sentinel.ID {
		t.Fatalf("sentinel payload hydrated event ID = %q, want %q", gotID, sentinel.ID)
	}

	// Verify old records in calendar_reminder_pushes are pruned once past retention.
	var beforePrune int
	if err := restarted.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM calendar_reminder_pushes`).Scan(&beforePrune); err != nil {
		t.Fatalf("count calendar_reminder_pushes before prune: %v", err)
	}
	if beforePrune < 3 {
		t.Fatalf("expected at least 3 recorded reminder pushes before prune, got %d", beforePrune)
	}
	// Advance past 24h retention (to 2027-03-15T06:35:00Z) and verify the
	// 2027-03-14 records older than 24h were pruned cleanly.
	restarted.Clock.Advance(25 * time.Hour)
	waitCalendarReminderPollCycle(t, restartAdminReader)
	var remainingOld int
	if err := restarted.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM calendar_reminder_pushes WHERE due_at < ?`,
		"2027-03-14T23:59:59.000000Z",
	).Scan(&remainingOld); err != nil {
		t.Fatalf("count old calendar_reminder_pushes after prune: %v", err)
	}
	if remainingOld != 0 {
		t.Fatalf("expected all 2027-03-14 reminder push records to be pruned after 25h, got %d", remainingOld)
	}
}

func TestWebPushCalendarRemindersDefaultTimezoneAndPreSignupHTTP(t *testing.T) {
	t.Parallel()

	// Start at 2027-03-15T09:44:00Z. In America/Los_Angeles (PDT = UTC-7),
	// 10:00 local with a 15-minute alarm is due at 09:45 PDT == 16:45:00Z
	// (NOT 09:45:00Z UTC!).
	startTime := time.Date(2027, 3, 15, 9, 44, 0, 0, time.UTC)
	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithProviderNetwork(fakePush.network(pushHosts)),
	)

	// Leave calendar_timezone at its default empty value ("Browser time zone").
	setCalendarReminderPrefsHTTP(t, f.ti, f.aliceCookie, true, "")

	cal := createCalendarHTTP(t, f)

	// 1. Pre-signup reminder that came due 5 minutes before the browser signed up
	//    (09:39:00Z, inside the 15-minute lookback window): must NOT fire late!
	_ = createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id":   cal.ID,
		"summary":       "Already Missed Before Sign-Up",
		"start":         "2027-03-15T09:54:00",
		"timezone":      "UTC",
		"alarm_offsets": []map[string]int{{"minutes_before": 15}},
	}, "")

	// 2. Floating timed event (no Z, no TZID) at 10:00 local with -PT15M alarm.
	floatingICS := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:floating-la-push@example.test",
		"DTSTAMP:20270301T000000Z",
		"SUMMARY:Floating LA Coffee",
		"DTSTART:20270315T100000",
		"DTEND:20270315T103000",
		"BEGIN:VALARM",
		"ACTION:DISPLAY",
		"TRIGGER:-PT15M",
		"DESCRIPTION:Floating reminder",
		"END:VALARM",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	floatingEvent := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID,
		"icalendar":   floatingICS,
	}, "")

	// Sign up Alice's browser at 09:44:00Z reporting X-Outpost-Timezone: America/Los_Angeles.
	priv, authSecret, p256dh, authB64 := generateTestPushKeys(t)
	headers := sameOriginHeaders(f.ti)
	headers["X-Outpost-Timezone"] = "America/Los_Angeles"
	subResp, subBody := doJSONReq(t, f.ti, http.MethodPost, pushSubscriptionsPath, map[string]any{
		"endpoint":     "https://fcm.googleapis.com/fcm/send/alice-la-default-tz",
		"p256dh":       p256dh,
		"auth":         authB64,
		"device_label": "Alice LA Chrome",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, subResp, subBody, http.StatusCreated, "")

	adminCtx, cancelAdmin := context.WithCancel(t.Context())
	defer cancelAdmin()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	// At 09:45:00Z (02:45 PDT in LA): neither the pre-signup 09:39Z reminder nor
	// the floating 10:00 LA event should fire!
	f.ti.Clock.Advance(time.Minute)
	waitCalendarReminderPollCycle(t, adminReader)
	assertCalendarPushQueueState(t, f.ti, 0, 0)
	if got := fakePush.count(); got != 0 {
		t.Fatalf("expected 0 pushes at 09:45:00Z UTC (LA floating event is 7h later), got %d", got)
	}

	// Advance 7 hours to 16:45:00Z (09:45 PDT in America/Los_Angeles): floating
	// event reminder MUST fire now!
	f.ti.Clock.Advance(7 * time.Hour)
	waitCalendarReminderPollCycle(t, adminReader)
	assertCalendarPushQueueState(t, f.ti, 1, 1)
	reqs := fakePush.waitForPath(t, "/fcm/send/alice-la-default-tz", 1)
	payload := decodeCalendarPushPayload(t, priv, authSecret, reqs[0], "Floating LA Coffee", floatingEvent.ID)
	resp, body := doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+payload.Reference+"?type=calendar_reminder", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if gotID := decodeIsolation[httpapi.PushNotificationDetail](t, body).ID; gotID != floatingEvent.ID {
		t.Fatalf("floating push hydrated event ID = %q, want %q", gotID, floatingEvent.ID)
	}

	// Verify /api/v1/push/notifications/{id} uses the browser's stored timezone
	// when calendar_timezone is empty (check a near-midnight UTC event on
	// 2027-03-16T02:00:00Z -> 2027-03-15 19:00 PDT in America/Los_Angeles!).
	lateUTCEvent := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Evening LA Dinner",
		"start":       "2027-03-16T02:00:00",
		"timezone":    "UTC",
	}, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+lateUTCEvent.ID+"?type=calendar_reminder", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if !strings.Contains(detail.URL, "date=2027-03-15") {
		t.Fatalf("expected notification detail URL to resolve 2027-03-16T02:00Z to LA date=2027-03-15, got %+v", detail)
	}
}

func TestWebPushCalendarRemindersMultiTimezoneDevicesHTTP(t *testing.T) {
	t.Parallel()
	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)
	start := time.Date(2027, 4, 10, 14, 40, 0, 0, time.UTC)

	f := newIsolationFixture(t,
		testutil.WithStartTime(start),
		testutil.WithProviderNetwork(fakePush.network(pushHosts)),
	)
	cal := createCalendarHTTP(t, f)

	// Enable Calendar desktop notifications while leaving calendar_timezone on
	// its default empty ("Browser time zone") setting.
	setCalendarReminderPrefsHTTP(t, f.ti, f.aliceCookie, true, "")

	// Sign up two devices for Alice in different browser time zones.
	laPriv, laAuth, laP256, laAuthB64 := generateTestPushKeys(t)
	laHeaders := sameOriginHeaders(f.ti)
	laHeaders["X-Outpost-Timezone"] = "America/Los_Angeles"
	resp, body := doJSONReq(t, f.ti, http.MethodPost, pushSubscriptionsPath, map[string]any{
		"endpoint":     "https://fcm.googleapis.com/fcm/send/alice-multi-tz-la",
		"p256dh":       laP256,
		"auth":         laAuthB64,
		"device_label": "Desktop LA",
	}, f.aliceCookie, laHeaders)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")

	ldnPriv, ldnAuth, ldnP256, ldnAuthB64 := generateTestPushKeys(t)
	ldnHeaders := sameOriginHeaders(f.ti)
	ldnHeaders["X-Outpost-Timezone"] = "Europe/London"
	resp, body = doJSONReq(t, f.ti, http.MethodPost, pushSubscriptionsPath, map[string]any{
		"endpoint":     "https://fcm.googleapis.com/fcm/send/alice-multi-tz-london",
		"p256dh":       ldnP256,
		"auth":         ldnAuthB64,
		"device_label": "Laptop London",
	}, f.aliceCookie, ldnHeaders)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")

	// Create one UTC timed event starting at 15:00Z with a 15-minute reminder (due at 14:45Z).
	timedICS := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:multi-tz-timed@example.test",
		"DTSTAMP:20270401T000000Z",
		"SUMMARY:Cross-Timezone Sync",
		"DTSTART:20270410T150000Z",
		"DTEND:20270410T153000Z",
		"BEGIN:VALARM",
		"ACTION:DISPLAY",
		"TRIGGER:-PT15M",
		"DESCRIPTION:Sync starts soon",
		"END:VALARM",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	ev := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID,
		"icalendar":   timedICS,
	}, "")

	adminCtx, cancelAdmin := context.WithCancel(t.Context())
	defer cancelAdmin()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	// Advance to 14:45:00Z: both LA and London devices MUST receive the push,
	// with a single recorded calendar_reminder_pushes row and 2 deliver jobs.
	f.ti.Clock.Advance(5 * time.Minute)
	waitCalendarReminderPollCycle(t, adminReader)
	assertCalendarPushQueueState(t, f.ti, 2, 1)

	laReqs := fakePush.waitForPath(t, "/fcm/send/alice-multi-tz-la", 1)
	ldnReqs := fakePush.waitForPath(t, "/fcm/send/alice-multi-tz-london", 1)
	laPayload := decodeCalendarPushPayload(t, laPriv, laAuth, laReqs[0], "Cross-Timezone Sync", ev.ID)
	ldnPayload := decodeCalendarPushPayload(t, ldnPriv, ldnAuth, ldnReqs[0], "Cross-Timezone Sync", ev.ID)
	if laPayload.Reference != ldnPayload.Reference || laPayload.CollapseID != ldnPayload.CollapseID {
		t.Fatalf("multi-device payloads diverged: la=%+v ldn=%+v", laPayload, ldnPayload)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+laPayload.Reference+"?type=calendar_reminder", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if gotID := decodeIsolation[httpapi.PushNotificationDetail](t, body).ID; gotID != ev.ID {
		t.Fatalf("multi-tz hydrated event ID = %q, want %q", gotID, ev.ID)
	}

	// Next poll tick must not enqueue duplicate pushes for either device.
	f.ti.Clock.Advance(webpush.CalendarReminderPollInterval)
	waitCalendarReminderPollCycle(t, adminReader)
	assertCalendarPushQueueState(t, f.ti, 2, 1)
}

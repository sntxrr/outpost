package app_test

import (
	"context"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/pushcoord"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

type stubMobileTransport struct {
	mu      sync.Mutex
	enabled bool
	targets map[string][]pushcoord.Target
	events  chan pushcoord.EnqueueInput
}

func newStubMobileTransport(enabled bool) *stubMobileTransport {
	return &stubMobileTransport{
		enabled: enabled,
		targets: make(map[string][]pushcoord.Target),
		events:  make(chan pushcoord.EnqueueInput, 16),
	}
}

func (s *stubMobileTransport) Name() string { return "mobilepush" }

func (s *stubMobileTransport) Enabled() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.enabled
}

func (s *stubMobileTransport) addTarget(wsID string, tgt pushcoord.Target) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.targets[wsID] = append(s.targets[wsID], tgt)
}

func (s *stubMobileTransport) ListWorkspacesWithTargets(_ context.Context) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, 0, len(s.targets))
	for wsID, list := range s.targets {
		if len(list) > 0 {
			out = append(out, wsID)
		}
	}
	return out, nil
}

func (s *stubMobileTransport) ListTargetsTx(_ context.Context, _ *sqlcgen.Queries, workspaceID string) ([]pushcoord.Target, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.targets[workspaceID]
	out := make([]pushcoord.Target, len(list))
	copy(out, list)
	return out, nil
}

func (s *stubMobileTransport) FilterNewTargetsTx(_ context.Context, _ *sqlcgen.Queries, _ string, targets []pushcoord.Target, _ string) ([]pushcoord.Target, error) {
	return targets, nil
}

func (s *stubMobileTransport) EnqueueTx(_ context.Context, _ *sqlcgen.Queries, in pushcoord.EnqueueInput) (int, error) {
	s.events <- in
	return len(in.TargetIDs), nil
}

func TestPushCoordMobileOnlyRemindersAndDismissalObserverHTTP(t *testing.T) {
	t.Parallel()

	// Start at 2027-04-10T16:44:00Z == 09:44 America/Los_Angeles (PDT = UTC-7).
	// Floating 10:00 local Calendar event with -PT15M alarm is due at 09:45 PDT (16:45Z).
	// Floating 10:00 local Task with at_time reminder is due at 10:00 PDT (17:00Z).
	startTime := time.Date(2027, 4, 10, 16, 44, 0, 0, time.UTC)

	f := newIsolationFixture(t,
		testutil.WithStartTime(startTime),
		testutil.WithEnv(map[string]string{
			"OUTPOST_WEB_PUSH_ENABLED": "false",
		}),
	)

	// Confirm Web Push is disabled while PushCoord is wired on the Instance.
	if f.ti.Instance.WebPush().Enabled() {
		t.Fatal("expected Web Push to be disabled")
	}
	coord := f.ti.Instance.PushCoord()
	if coord == nil {
		t.Fatal("expected Instance.PushCoord() to be non-nil")
	}

	// Register a mobile transport with a single LA mobile device for Alice (zero browser subs).
	mobile := newStubMobileTransport(true)
	mobile.addTarget(f.alice.WorkspaceID, pushcoord.Target{
		ID:        "mpd_alice_ios",
		UserID:    f.alice.ID,
		Timezone:  "America/Los_Angeles",
		CreatedAt: db.FormatTime(startTime),
	})
	coord.RegisterTransport(mobile)

	dismissedCh := make(chan pushcoord.DismissalEvent, 8)
	coord.RegisterDismissalListener(func(_ context.Context, _ *sqlcgen.Queries, ev pushcoord.DismissalEvent) error {
		dismissedCh <- ev
		return nil
	})
	evalDoneCh := make(chan int, 8)
	coord.SetOnEvaluationDone(func(workspaceID string, resolvedCount int, evalErr error) {
		if workspaceID == f.alice.WorkspaceID && evalErr == nil && resolvedCount > 0 {
			evalDoneCh <- resolvedCount
		}
	})

	// Enable Calendar & Task notifications for Alice with empty workspace timezone (uses device TZ).
	setCalendarReminderPrefsHTTP(t, f.ti, f.aliceCookie, true, "")
	setTaskReminderPrefsHTTP(t, f.ti, f.aliceCookie, true, "", "at_time", "none", "09:00")

	cal := createCalendarHTTP(t, f)
	floatingICS := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:mobile-only-cal@example.test\r\nSUMMARY:LA Standup\r\nDTSTART:20270410T100000\r\nDTEND:20270410T103000\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	ev := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID,
		"icalendar":   floatingICS,
	}, "")
	task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "LA Task Reminder",
		"due_date": "2027-04-10",
		"due_time": "10:00",
	})

	adminCtx, cancelAdmin := context.WithCancel(t.Context())
	defer cancelAdmin()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	// 1. Advance 1 minute to 16:45Z (09:45 PDT): Calendar reminder poller runs
	//    even though Web Push is OFF, using Alice's mobile device timezone!
	f.ti.Clock.Advance(time.Minute)
	waitCalendarReminderPollCycle(t, adminReader)

	var calPush pushcoord.EnqueueInput
	select {
	case calPush = <-mobile.events:
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for mobile calendar reminder push")
	}
	if calPush.Ref.EventType != webpush.EventTypeCalendarReminder || calPush.Ref.ResourceID != ev.ID {
		t.Fatalf("unexpected mobile calendar push: %+v", calPush)
	}

	// Verify GET /api/v1/push/notifications/{ref} hydrates cleanly and uses the
	// mobile device's fallback timezone when calendar_timezone is empty.
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+calPush.Ref.Reference, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	calDetail := decodeIsolation[httpapi.PushNotificationDetail](t, raw)
	if calDetail.ID != ev.ID || calDetail.Resolved {
		t.Fatalf("unexpected hydrated calendar detail: %+v", calDetail)
	}

	// 2. Dismiss the Calendar reminder via PUT /api/v1/me/notifications/dismissals:
	//    triggers the debounced dismissal observer and dispatches DismissalEvent!
	resp, raw = doJSONReq(t, f.ti, http.MethodPut, "/api/v1/me/notifications/dismissals", map[string]any{
		"items": []map[string]any{
			{
				"item_id":          "calendar:" + ev.ID,
				"revision":         "1",
				"notification_tag": calPush.Ref.Tag,
			},
		},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	f.ti.Clock.Advance(pushcoord.DefaultDismissalDebounce)
	var calDismiss pushcoord.DismissalEvent
	select {
	case calDismiss = <-dismissedCh:
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for calendar DismissalEvent")
	}
	if calDismiss.WorkspaceID != f.alice.WorkspaceID || len(calDismiss.Refs) != 1 || calDismiss.Refs[0].Reference != calPush.Ref.Reference {
		t.Fatalf("unexpected calendar DismissalEvent: %+v", calDismiss)
	}

	// 3. Advance to 17:00Z (10:00 PDT): Task reminder poller runs with Web Push OFF!
	f.ti.Clock.Advance(15 * time.Minute)
	waitTaskReminderPollCycle(t, adminReader)

	var taskPush pushcoord.EnqueueInput
	select {
	case taskPush = <-mobile.events:
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for mobile task reminder push")
	}
	if taskPush.Ref.EventType != webpush.EventTypeTaskReminder || taskPush.Ref.ResourceID != task.ID {
		t.Fatalf("unexpected mobile task push: %+v", taskPush)
	}

	// 4. Complete the Task via HTTP: syncSvc.Subscribe triggers debounced
	//    dismissal observer, stamps resolved_at, and dispatches DismissalEvent!
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+task.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	f.ti.Clock.Advance(pushcoord.DefaultDismissalDebounce)
	var taskDismiss pushcoord.DismissalEvent
	select {
	case taskDismiss = <-dismissedCh:
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for task DismissalEvent")
	}
	if len(taskDismiss.Refs) != 1 || taskDismiss.Refs[0].Reference != taskPush.Ref.Reference || len(taskDismiss.CollapseIDs) != 1 || taskDismiss.CollapseIDs[0] != taskPush.Ref.CollapseID {
		t.Fatalf("unexpected task DismissalEvent: %+v", taskDismiss)
	}

	// Wait until both debounced evaluations have committed their WriteTx
	// before inspecting the SQLite WAL reader pool.
	for i := 0; i < 2; i++ {
		select {
		case <-evalDoneCh:
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for post-commit evaluation %d", i+1)
		}
	}

	// Verify resolved_at was stamped in SQLite for both refs.
	var unresolvedCount int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM push_notification_refs WHERE workspace_id = ? AND resolved_at IS NULL`,
		f.alice.WorkspaceID,
	).Scan(&unresolvedCount); err != nil {
		t.Fatalf("count unresolved refs: %v", err)
	}
	if unresolvedCount != 0 {
		t.Fatalf("unresolved push_notification_refs = %d, want 0", unresolvedCount)
	}
}

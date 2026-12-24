package app_test

import (
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// Cross-Workspace isolation cases for calendars and events.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, calendarEventsPath + "/{id}/response"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			cal := createCalendarHTTP(t, f)
			event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": searchSeries}, "")
			// A local event has no invitation to answer, so Alice gets 409 while
			// Bob and Admin get 404.
			return isolationTarget{
				id:      event.ID,
				headers: map[string]string{"If-Match": event.ETag},
				payload: map[string]string{"status": "accepted", "scope": "occurrence", "recurrence_id": "2027-03-10T23:30:00Z"},
			}
		}, allowed: 409},
		{http.MethodPost, calendarEventsPath + "/{id}/counter"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			cal := createCalendarHTTP(t, f)
			event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": searchSeries}, "")
			// A local event has no email invitation to counter, so Alice gets 409 while Bob and Admin get 404.
			return isolationTarget{
				id:      event.ID,
				headers: map[string]string{"If-Match": event.ETag},
				payload: map[string]any{
					"start":         "2027-03-11T10:00:00Z",
					"end":           "2027-03-11T11:00:00Z",
					"status":        "tentative",
					"recurrence_id": "2027-03-10T23:30:00Z",
				},
			}
		}, allowed: http.StatusConflict},
		{http.MethodPost, calendarImportsPath + "/preview"}:       {target: calendarImportIsolationTarget, allowed: http.StatusOK},
		{http.MethodPost, calendarImportsPath}:                    {target: calendarImportIsolationTarget, allowed: http.StatusAccepted},
		{http.MethodGet, calendarsPath + "/{id}/export"}:          {target: calendarIsolationTarget, allowed: http.StatusOK},
		{http.MethodGet, calendarEventsPath + "/{id}/export"}:     {target: calendarEventIsolationTarget, allowed: http.StatusOK},
		{http.MethodGet, calendarsPath + "/{id}"}:                 {target: calendarIsolationTarget, allowed: http.StatusOK},
		{http.MethodPatch, calendarsPath + "/{id}"}:               {target: renameCalendarIsolationTarget, allowed: http.StatusOK},
		{http.MethodDelete, calendarsPath + "/{id}"}:              {target: calendarIsolationTarget, allowed: http.StatusNoContent},
		{http.MethodPost, calendarEventsPath}:                     {target: calendarEventCreateIsolationTarget, allowed: http.StatusCreated},
		{http.MethodGet, calendarEventsPath + "/{id}"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			cal := createCalendarHTTP(t, f)
			event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": searchSeries}, "")
			return isolationTarget{
				id:    event.ID,
				query: url.Values{"recurrence_id": {"2027-03-10T23:30:00Z"}},
			}
		}, allowed: http.StatusOK},
		{http.MethodPatch, calendarEventsPath + "/{id}"}:          {target: editCalendarEventIsolationTarget, allowed: http.StatusOK},
		{http.MethodPost, calendarEventsPath + "/{id}/duplicate"}: {target: duplicateCalendarEventIsolationTarget, allowed: http.StatusCreated},
		{http.MethodDelete, calendarEventsPath + "/{id}"}:         {target: calendarEventIsolationTarget, allowed: http.StatusNoContent},
		{http.MethodGet, calendarSearchPath}:                      {target: calendarIsolationTarget, queryID: "calendar_id", allowed: http.StatusOK},
		{http.MethodGet, calendarEventsPath + "/{id}/occurrence"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				cal := createCalendarHTTP(t, f)
				event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": searchSeries}, "")
				return isolationTarget{id: event.ID, query: url.Values{
					"date": {"2027-03-20"}, "recurrence_id": {"2027-03-10T23:30:00Z"},
				}}
			}, allowed: http.StatusOK,
		},
		{http.MethodPost, "/api/v1/calendar/trash/{id}/restore"}:           {target: calendarTrashIsolationTarget, allowed: http.StatusOK},
		{http.MethodDelete, "/api/v1/calendar/trash/{id}"}:                 {target: calendarTrashIsolationTarget, allowed: http.StatusNoContent},
		{http.MethodGet, "/api/v1/calendar/trash/calendars/{id}"}:          {target: calendarCollectionTrashIsolationTarget, allowed: http.StatusOK},
		{http.MethodPost, "/api/v1/calendar/trash/calendars/{id}/restore"}: {target: calendarCollectionTrashIsolationTarget, allowed: http.StatusOK},
		{http.MethodDelete, "/api/v1/calendar/trash/calendars/{id}"}:       {target: calendarCollectionTrashIsolationTarget, allowed: http.StatusNoContent},
	})
}

func TestCalendarTrashRestoreForeignCalendarIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	aliceEvt := calendarTrashIsolationTarget(t, f)

	resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarsPath, map[string]any{"name": "Bob Cal"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobCal := decodeIsolation[httpapi.CalendarResource](t, body)

	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/calendar/trash/"+aliceEvt.id+"/restore?calendar_id="+url.QueryEscape(bobCal.ID), nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
}

func calendarCollectionTrashIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	target := calendarIsolationTarget(t, f)
	headers := sameOriginHeaders(f.ti)
	for k, v := range target.headers {
		headers[k] = v
	}
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, calendarsPath+"/"+target.id, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	return isolationTarget{id: target.id}
}

func calendarTrashIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	target := calendarEventIsolationTarget(t, f)
	headers := sameOriginHeaders(f.ti)
	for k, v := range target.headers {
		headers[k] = v
	}
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, calendarEventsPath+"/"+target.id, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	return isolationTarget{id: target.id}
}

func calendarImportIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	cal := createCalendarHTTP(t, f)
	return isolationTarget{id: cal.ID, payload: map[string]string{"calendar_id": cal.ID, "icalendar": gardenEvent}}
}

// TestCalendarLinkedEmailWorkspaceIsolation verifies that foreign-workspace
// Mail message IDs are rejected with 404 on both POST and PATCH and that
// Message-ID header fallback never crosses workspace boundaries.
func TestCalendarLinkedEmailWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	start := time.Date(2027, 3, 14, 10, 0, 0, 0, time.UTC)
	f := newIsolationFixture(t, testutil.WithStartTime(start))

	aliceAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Mail",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "secret-password",
	})
	aliceWS, _ := lookupWorkspaceForMailAccount(t, f, aliceAcct.ID)
	const sharedMsgIDHeader = "shared-rfc-id@example.test"
	aliceMsgID := seedMailMessageInWorkspace(
		t, f, aliceWS, aliceAcct.ID, "INBOX", "inbox", 1,
		sharedMsgIDHeader, "Alice Private Email", "Alice Contact", "contact@alice.example", start,
	)

	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name":          "Bob Mail",
		"email":         "bob@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "bob@example.test",
		"imap_password": "secret-password",
	})
	bobWS, _ := lookupWorkspaceForMailAccount(t, f, bobAcct.ID)
	_ = seedMailMessageInWorkspace(
		t, f, bobWS, bobAcct.ID, "INBOX", "inbox", 1,
		sharedMsgIDHeader, "Bob Matching Header Email", "Bob Contact", "contact@bob.example", start,
	)

	resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarsPath, map[string]any{"name": "Bob Cal"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobCal := decodeIsolation[httpapi.CalendarResource](t, body)

	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarsPath, map[string]any{"name": "Admin Cal"}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	adminCal := decodeIsolation[httpapi.CalendarResource](t, body)

	// 1. Bob cannot POST an event referencing Alice's message ID -> 404 and no event created.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath, map[string]any{
		"calendar_id":     bobCal.ID,
		"summary":         "Stolen link attempt",
		"start":           "2027-03-16T09:00:00",
		"end":             "2027-03-16T10:00:00",
		"linked_email_id": aliceMsgID,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	var bobEvents int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM calendar_events WHERE workspace_id = ?`, bobWS).Scan(&bobEvents); err != nil {
		t.Fatalf("count bob events: %v", err)
	}
	if bobEvents != 0 {
		t.Fatalf("expected 0 events in Bob's workspace after rejected create, got %d", bobEvents)
	}

	// 2. Admin cannot POST an event referencing Alice's message ID -> 404.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath, map[string]any{
		"calendar_id":     adminCal.ID,
		"summary":         "Admin cross-workspace attempt",
		"start":           "2027-03-16T09:00:00",
		"end":             "2027-03-16T10:00:00",
		"linked_email_id": aliceMsgID,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 3. Bob creates a legitimate event, then tries PATCH with Alice's message ID -> 404 and untouched.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath, map[string]any{
		"calendar_id": bobCal.ID,
		"summary":     "Bob meeting",
		"start":       "2027-03-16T11:00:00",
		"end":         "2027-03-16T12:00:00",
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobEvt := decodeIsolation[httpapi.CalendarEventDocument](t, body)

	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = bobEvt.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+bobEvt.ID, map[string]any{
		"summary":         "Should roll back",
		"linked_email_id": aliceMsgID,
	}, f.bobCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+bobEvt.ID, nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobAfter := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if bobAfter.Summary != "Bob meeting" || bobAfter.LinkedEmail != nil {
		t.Fatalf("Bob's event was mutated after rejected PATCH: %+v", bobAfter)
	}

	// 4. Message-ID header fallback must never resolve across workspaces.
	aliceCal := createCalendarHTTP(t, f)
	aliceEvt := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id":     aliceCal.ID,
		"summary":         "Alice event",
		"start":           "2027-03-16T13:00:00",
		"end":             "2027-03-16T14:00:00",
		"linked_email_id": aliceMsgID,
	}, "")
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE id = ?`, aliceMsgID); err != nil {
		t.Fatalf("delete Alice message: %v", err)
	}
	aliceGot := readScopedEvent(t, f, aliceEvt.ID)
	if aliceGot.LinkedEmail == nil || aliceGot.LinkedEmail.Status != "deleted" || aliceGot.LinkedEmail.Subject != "Alice Private Email" {
		t.Fatalf("Alice's link leaked or failed to mark deleted when Bob held same Message-ID: %+v", aliceGot.LinkedEmail)
	}
}

func TestLocalCalendarBundleTrashRelinksFollowingTask(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)

	cal := createCalendarHTTP(t, f)
	evt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"icalendar":   scopedCalendarFixture("UID:bundle-follow-task@example.test", "DTSTART;VALUE=DATE:20270515", "SUMMARY:Launch Day"),
	}, "")
	following := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title": "Prep launch checklist",
		"follow": map[string]any{
			"kind":     "event",
			"event_id": evt.ID,
		},
	})

	// Move local Calendar to Trash -> Task stays alive, keeps its due date,
	// and sets follow_event_deleted=true while preserving follow_event_uid.
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, calendarsPath+"/"+cal.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	afterDelete := getTaskHTTP(t, f, f.aliceCookie, following.ID)
	if !afterDelete.FollowEventDeleted || afterDelete.DueDate == nil || *afterDelete.DueDate != "2027-05-15" {
		t.Fatalf("following task after local Calendar delete = %+v, want follow_event_deleted=true due=2027-05-15", afterDelete)
	}

	// Atomically restore the Calendar bundle -> Task relinks automatically!
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/calendar/trash/calendars/"+cal.ID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	afterRestore := getTaskHTTP(t, f, f.aliceCookie, following.ID)
	if afterRestore.FollowEventDeleted || afterRestore.Follow == nil || afterRestore.Follow.EventID == nil || *afterRestore.Follow.EventID != evt.ID {
		t.Fatalf("following task after local Calendar restore = %+v, want relinked to event %s", afterRestore, evt.ID)
	}
}

func TestCalendarPartialTrashWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	cal := createCalendarHTTP(t, f)
	series := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"icalendar":   searchSeries,
	}, "")

	// Alice deletes a single occurrence -> receives X-Outpost-Trash-Id != series.ID.
	delHeaders := sameOriginHeaders(f.ti)
	delHeaders["If-Match"] = series.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodDelete,
		calendarEventsPath+"/"+series.ID+"?scope=occurrence&recurrence_id="+url.QueryEscape("2027-03-10T23:30:00Z"),
		nil, f.aliceCookie, delHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	trashID := resp.Header.Get("X-Outpost-Trash-Id")
	if trashID == "" || trashID == series.ID {
		t.Fatalf("expected unique X-Outpost-Trash-Id header, got %q (series=%q)", trashID, series.ID)
	}

	// Bob and Admin cannot restore or permanently delete Alice's partial Trash entry.
	for _, actor := range []struct {
		name   string
		cookie *http.Cookie
	}{
		{"bob", f.bobCookie},
		{"admin", f.adminCookie},
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/calendar/trash/"+trashID+"/restore", nil, actor.cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		resp, body = doJSONReq(t, f.ti, http.MethodDelete, "/api/v1/calendar/trash/"+trashID, nil, actor.cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	// Alice can restore her partial occurrence cleanly back into the parent series.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/calendar/trash/"+trashID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	restored := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if restored.ID != series.ID {
		t.Fatalf("expected Alice restore to re-attach into parent %s, got %s", series.ID, restored.ID)
	}
}
